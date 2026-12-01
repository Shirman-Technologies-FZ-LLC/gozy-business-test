// ============================================================
// GOZY — REMINDER QUEUE
// File: apps/api/src/dispatch/reminder-queue.ts
//
// BullMQ cascade for every scheduled ride.
// Handles all timed notifications from T-12h to ride complete.
//
// Scheduled rides cascade:
//   12h before   → driver name + car details
//    1h before   → driver preparing, pickup confirmed
//   15min before → driver on the way + tracking link (EVERY ride)
//   On arrival   → driver here, start 10min wait counter
//   Ride start   → deduct 1 ride, "have a great ride"
//   Ride end     → balance remaining + queue rating prompt
//
// On-demand rides cascade:
//   Immediately  → booking confirmed, driver name + car (NO link yet)
//   15min before → driver on the way + tracking link (same as scheduled)
//
// Tracking link rule (LOCKED):
//   Sent ONCE per ride — always at T-15 min.
//   Never sent at any other time.
//   Never sent by Claude.
//
// Late driver protocol:
//    5-10 min behind → auto updated ETA
//   10-20 min behind → auto ETA + ops alert
//      20+ min behind → replacement driver + ops alert
//         No-show     → ops emergency
// ============================================================

import { Queue, Worker, Job } from 'bullmq'
import { db } from '@gozy/db'
import { bookings, subscribers, drivers, dispatches } from '@gozy/db/schema'
import { eq, and, isNull, sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from '../whatsapp'
import { sendArrivalCard } from '../arrivalCard'
import { sendConfirmedCard } from '../confirmedCard'

// postgres-js returns arrays; guard for both shapes.
function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

// ─── ROUTE LABEL (pickup → drop-off) FOR THE T-15 CARD ───────
// Builds "Home → Dubai Mall" from a booking's waypoints. Uses the SAVED LABEL
// when a stop matches one of the subscriber's saved places (by coordinates or
// exact address), otherwise a SHORT place name (first segment) — never the full
// street address. Returns '' if it can't build both ends, so the caller simply
// omits the route line. Fully best-effort: never throws.
function titleCaseLabel(s: string): string {
  return String(s || '').trim().split(/\s+/).map(w => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ')
}
function shortPlaceName(addr: string): string {
  const t = String(addr || '').trim()
  if (!t) return ''
  let seg = (t.split(/\s*,\s*|\s+-\s+/)[0] || t).trim()
  // Guard: an address with no comma/" - " delimiter must not dump the whole
  // street line — cap it to the first few words so we never show a long address.
  const words = seg.split(/\s+/)
  if (words.length > 4) seg = words.slice(0, 4).join(' ')
  return seg
}
function waypointLabel(wp: any, places: any[]): string {
  const la = Number(wp?.lat), ln = Number(wp?.lng)
  const addr = String(wp?.address ?? '')
  const TOL = 0.0006   // ~65 m at Dubai's latitude — same tolerance as the duplicate guard
  for (const p of places) {
    const pla = Number(p.lat), pln = Number(p.lng)
    const coordMatch =
      Number.isFinite(la) && Number.isFinite(ln) && Number.isFinite(pla) && Number.isFinite(pln)
      && Math.abs(la - pla) < TOL && Math.abs(ln - pln) < TOL
    const addrMatch =
      !!addr && !!p.address_text && addr.toLowerCase() === String(p.address_text).toLowerCase()
    if (coordMatch || addrMatch) {
      const lbl = titleCaseLabel(p.label)
      if (lbl) return lbl
      break   // matched a place but its label is empty — use the short name instead
    }
  }
  return shortPlaceName(addr)
}
async function buildRouteLabel(waypoints: any, subscriberId: string | null): Promise<string> {
  try {
    let wps: any = waypoints
    if (typeof wps === 'string') { try { wps = JSON.parse(wps) } catch { return '' } }
    if (!Array.isArray(wps) || wps.length < 2 || !subscriberId) return ''
    const places = rowsOf(await db.execute(
      sql`select label, address_text, lat, lng from subscriber_places where subscriber_id = ${subscriberId}::uuid`
    ))
    const pick = waypointLabel(wps[0], places)
    const drop = waypointLabel(wps[wps.length - 1], places)
    if (!pick || !drop) return ''
    return `${pick} → ${drop}`
  } catch (e: any) {
    console.warn('[ReminderQueue] route label build failed:', e?.message)
    return ''
  }
}

// ─── BULLMQ CONNECTION ───────────────────────────────────────

const connection = {
  host: process.env.REDIS_HOST ?? 'localhost',
  port: parseInt(process.env.REDIS_PORT ?? '6379'),
}

// ─── QUEUES ──────────────────────────────────────────────────

export const reminderQueue = new Queue('ride-reminders', { connection })
export const ratingQueue   = new Queue('ride-ratings',   { connection })

// ─── JOB TYPES ───────────────────────────────────────────────

export type ReminderJobType =
  | 'reminder-12h'
  | 'reminder-1h'
  | 'reminder-15min'
  | 'reminder-ondemand-confirm'
  | 'late-driver-check'
  | 'rating-prompt'

export interface ReminderJobData {
  bookingId:  string
  driverId:   string
  type:       ReminderJobType
  pickupTime: string // ISO string
}

// ─── QUEUE CASCADE FOR A SINGLE RIDE ─────────────────────────
// Called by scheduler.ts after each assignment.
// Queues all reminder jobs with correct delays.

export async function queueRideCascade(
  bookingId:   string,
  driverId:    string,
  pickupTime:  Date,
  bookingType: 'recurring' | 'day_before' | 'same_day' | 'event_triggered' | 'on_demand' | 'routine' | 'schedule',
): Promise<void> {
  const now        = new Date()
  const pickup     = pickupTime
  const msToPickup = pickup.getTime() - now.getTime()
  const hoursOut   = msToPickup / (1000 * 60 * 60)

  // Routine/Schedule trips: green card at T-60 + link at T-15 only.
  // (No 12h text — the 8pm nightly reminder covers night-before.)
  const isGroup = bookingType === 'routine' || bookingType === 'schedule'

  const base: Omit<ReminderJobData, 'type'> = {
    bookingId,
    driverId,
    pickupTime: pickup.toISOString(),
  }

  if (bookingType === 'on_demand') {
   

    // On-demand also gets the 15min reminder with tracking link
    // On-demand minimum is 30 min — so 15min job always fires
    if (hoursOut > 0.25) {
      await reminderQueue.add(
        'reminder-15min',
        { ...base, type: 'reminder-15min' },
        {
          delay: msToPickup - 15 * 60 * 1000,
          jobId: `15min-${bookingId}`,
        },
      )
    }

  } else {
    // Scheduled rides: full cascade based on how far out the ride is

    // 12h reminder — only if ride is more than 12h away, and NOT a
    // routine/schedule trip (those use the 8pm nightly reminder instead).
    if (hoursOut > 12 && !isGroup) {
      await reminderQueue.add(
        'reminder-12h',
        { ...base, type: 'reminder-12h' },
        {
          delay: msToPickup - 12 * 60 * 60 * 1000,
          jobId: `12h-${bookingId}`,
        },
      )
    }

    // 1h reminder — only if ride is more than 1h away
    if (hoursOut > 1) {
      await reminderQueue.add(
        'reminder-1h',
        { ...base, type: 'reminder-1h' },
        {
          delay: msToPickup - 60 * 60 * 1000,
          jobId: `1h-${bookingId}`,
        },
      )
    }

    // 15min reminder — always (minimum cascade for any scheduled ride)
    // THIS is the only place the tracking link is sent
    if (hoursOut > 0.25) {
      await reminderQueue.add(
        'reminder-15min',
        { ...base, type: 'reminder-15min' },
        {
          delay: msToPickup - 15 * 60 * 1000,
          jobId: `15min-${bookingId}`,
        },
      )
    }
  }

  // Late driver check — fires at pickup time + 5 min
  await reminderQueue.add(
    'late-driver-check',
    { ...base, type: 'late-driver-check' },
    {
      delay: msToPickup + 5 * 60 * 1000,
      jobId: `late-check-${bookingId}`,
    },
  )

  console.log(`[ReminderQueue] Cascade queued for booking ${bookingId} — pickup ${pickup.toISOString()}`)
}
// ─── DRIVER ASSIGNED → QUEUE CASCADE ─────────────────────────
// Called by the /api/internal/driver-assigned webhook when ops
// assigns a driver (sets booking.driver_id). Idempotent: queues
// the cascade exactly ONCE per booking (cascade_queued_at claim).
export async function handleDriverAssigned(bookingId: string) {
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1)

  if (!booking)               return { skipped: 'not_found' }
  if (!booking.driver_id)     return { skipped: 'no_driver' }
  if (!booking.scheduled_for) return { skipped: 'no_pickup_time' }
  if (!['scheduled', 'confirmed', 'assigned'].includes(booking.status ?? ''))
    return { skipped: `bad_status:${booking.status}` }

  // Atomic claim — queue the cascade only ONCE (no link spam).
  const claimed = await db
    .update(bookings)
    .set({ cascade_queued_at: new Date() })
    .where(and(
      eq(bookings.id, bookingId),
      isNull(bookings.cascade_queued_at),
    ))
    .returning({ id: bookings.id })

  if (claimed.length === 0) return { skipped: 'already_queued' }

  // Group bookings (routine/schedule) get the scheduled cascade so the
  // T-60 GREEN card fires. group_ref lives outside the Drizzle schema →
  // read it raw. On-demand is unchanged.
  const grpRes = await db.execute(sql`select group_ref from bookings where id = ${bookingId}::uuid limit 1`)
  const groupRef = rowsOf(grpRes)[0]?.group_ref ?? null

  await queueRideCascade(
    bookingId,
    booking.driver_id,
    new Date(booking.scheduled_for),
    groupRef ? 'routine' : 'on_demand',
  )
  return { queued: true, booking_id: bookingId }
}
// ─── CANCEL CASCADE ──────────────────────────────────────────
// Call this when a ride is cancelled — removes all pending jobs

export async function cancelRideCascade(bookingId: string): Promise<void> {
  const jobIds = [
    `12h-${bookingId}`,
    `1h-${bookingId}`,
    `15min-${bookingId}`,
    `late-check-${bookingId}`,
  ]

  for (const jobId of jobIds) {
    const job = await reminderQueue.getJob(jobId)
    if (job) {
      await job.remove()
      console.log(`[ReminderQueue] Cancelled job ${jobId}`)
    }
  }
}

// ─── WORKER ──────────────────────────────────────────────────

export function registerReminderWorker(): void {
  const worker = new Worker<ReminderJobData>(
    'ride-reminders',
    async (job: Job<ReminderJobData>) => {
      const { bookingId, driverId, type, pickupTime } = job.data

      // Stale job protection
      const [booking] = await db
        .select({
          status:         bookings.status,
          subscriber_id:  bookings.subscriber_id,
          tracking_token: bookings.tracking_token,
          driver_id:      bookings.driver_id,
        })
        .from(bookings)
        .where(eq(bookings.id, bookingId))
        .limit(1)

      if (!booking) {
        console.log(`[ReminderQueue] Booking ${bookingId} not found — skipping`)
        return
      }

      if (['cancelled', 'completed', 'reset'].includes(booking.status as string)) {
        console.log(`[ReminderQueue] Booking ${bookingId} is ${booking.status} — skipping ${type}`)
        return
      }

      // Routine/schedule fields live outside the Drizzle schema — read raw.
      const gext = rowsOf(await db.execute(
        sql`select group_ref, waypoints, scheduled_for from bookings where id = ${bookingId}::uuid limit 1`
      ))[0] ?? {}
      const groupRef = gext.group_ref ?? null

      // Get subscriber phone
      const [subscriber] = await db
        .select({ phone: subscribers.phone, name: subscribers.name })
        .from(subscribers)
        .where(eq(subscribers.id, booking.subscriber_id as string))
        .limit(1)

      if (!subscriber?.phone) return

      // Use the CURRENT assigned driver on the booking (ops can swap the
      // driver after the reminders were queued). Fall back to the driver the
      // job was queued with only if the booking has none.
      const currentDriverId = (booking.driver_id as string | null) ?? driverId

      // Get driver details for the current assigned driver
      const [driver] = await db
        .select({
          name:          drivers.name,
          vehicle_plate: drivers.vehicle_plate,
          vehicle_model: drivers.vehicle_model,
        })
        .from(drivers)
        .where(eq(drivers.id, currentDriverId))
        .limit(1)

      const pickup = new Date(pickupTime)
      const name   = firstName(subscriber.name)

      switch (type) {

        // ── 12h reminder ────────────────────────────────────
        case 'reminder-12h':
          await sendWhatsAppMessage(
            subscriber.phone,
            `Good ${getTimeOfDay(pickup)}, ${name}. ` +
            `Tomorrow's ${formatTime(pickup)} ride is confirmed. 📅\n` +
            (driver
              ? `${driver.name} driving — ${driver.vehicle_model}, plate ${driver.vehicle_plate}.`
              : 'Driver will be assigned shortly.') +
            `\nI'll send a heads-up an hour out.`,
          )
          break

        // ── 1h reminder ─────────────────────────────────────
        // Routine/schedule trip (group_ref set) → the GREEN single-ride
        // card (driver + child ref). On-demand keeps the plain text.
        case 'reminder-1h': {
          const oneHourText =
            `${name} — ${formatTime(pickup)} pickup in about an hour. ⏰\n` +
            (driver ? `${driver.name} is heading your way soon.` : 'Your driver is preparing now.')
          if (groupRef) {
            try {
              await sendConfirmedCard(
                subscriber.phone,
                booking.subscriber_id as string,
                { waypoints: gext.waypoints, scheduled_for: gext.scheduled_for },
                bookingId,
              )
            } catch (cardErr: any) {
              console.warn('[ReminderQueue] T-60 green card failed, text fallback:', cardErr?.message)
              await sendWhatsAppMessage(subscriber.phone, oneHourText)
            }
          } else {
            await sendWhatsAppMessage(subscriber.phone, oneHourText)
          }
          break
        }

        // ── 15min reminder — TRACKING LINK SENT HERE ONLY ───
        // Same template for every ride — scheduled and on-demand.
        // tracking_token is the secure UUID — never bookingId.
        case 'reminder-15min': {
          const trackingLink = buildTrackingLink(booking.tracking_token)
          // Send the teal "driver on the way" CARD (assigned driver + photos),
          // link in the image caption. If the card fails for any reason, fall
          // back to the plain-text message so the customer always gets the link.
          // routeLabel is computed inside the try so any failure lands in the
          // fallback (which uses routeLabel='') instead of skipping the send.
          let routeLabel = ''
          try {
            routeLabel = await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null)
            await sendArrivalCard(subscriber.phone, currentDriverId, booking.tracking_token, pickup, routeLabel)
          } catch (cardErr: any) {
            console.warn('[ReminderQueue] arrival card failed, text fallback:', cardErr?.message)
            await sendWhatsAppMessage(
              subscriber.phone,
              (driver
                ? `${driver.name} is on the way. ${driver.vehicle_model} · ${driver.vehicle_plate}`
                : 'Your driver is on the way.') +
              (routeLabel ? `\n${routeLabel}` : '') +
              `\n\nTrack here: ${trackingLink} 🗺️`,
            )
          }
          break
        }

        // ── On-demand confirm — NO tracking link ─────────────
        // Tracking link comes at T-15min job above, not here.
        case 'reminder-ondemand-confirm':
          await sendWhatsAppMessage(
            subscriber.phone,
            `Booked. ✅\n` +
            (driver
              ? `${driver.name} is on the way — ${driver.vehicle_model}, plate ${driver.vehicle_plate}.`
              : 'Driver assigned and on the way.') +
            `\nETA ${formatTime(pickup)}.`,
          )
          break

        // ── Late driver check ────────────────────────────────
        case 'late-driver-check':
          await handleLateDriverCheck(bookingId, currentDriverId, subscriber.phone, pickup)
          break

        // ── Rating prompt ────────────────────────────────────
        case 'rating-prompt':
          await sendWhatsAppMessage(
            subscriber.phone,
            `How was your ride${driver ? ` with ${driver.name}` : ''}? 🙏\n` +
            `Reply 1–5 to rate your driver.`,
          )
          break
      }
    },
    { connection, concurrency: 50 },
  )

  worker.on('completed', job => {
    console.log(`[ReminderQueue] Job ${job.id} (${job.data.type}) completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`[ReminderQueue] Job ${job?.id} failed:`, err.message)
  })

  console.log('[ReminderQueue] Worker registered — concurrency 50')
}

// ─── LATE DRIVER HANDLER ─────────────────────────────────────

async function handleLateDriverCheck(
  bookingId:       string,
  driverId:        string,
  subscriberPhone: string,
  scheduledPickup: Date,
): Promise<void> {
  const [dispatch] = await db
    .select({ status: dispatches.status, arrived_at: dispatches.arrived_at })
    .from(dispatches)
    .where(
      and(
        eq(dispatches.booking_id, bookingId),
        eq(dispatches.driver_id, driverId),
      ),
    )
    .limit(1)

  if (!dispatch || ['arrived', 'in_progress', 'completed'].includes(dispatch.status as string)) {
    return
  }

  const now          = new Date()
  const minutesLate  = (now.getTime() - scheduledPickup.getTime()) / (1000 * 60)
  const opsPhone     = process.env.OPS_WHATSAPP_NUMBER

  if (minutesLate >= 5 && minutesLate < 10) {
    await sendWhatsAppMessage(
      subscriberPhone,
      `Your driver is running a few minutes behind. ⏰\n` +
      `Updated ETA: ${formatTime(addMinutes(scheduledPickup, 10))}.`,
    )

  } else if (minutesLate >= 10 && minutesLate < 20) {
    await sendWhatsAppMessage(
      subscriberPhone,
      `Apologies — your driver is delayed. ⚠️\n` +
      `Updated ETA: ${formatTime(addMinutes(scheduledPickup, 15))}.`,
    )
    if (opsPhone) {
      await sendWhatsAppMessage(
        opsPhone,
        `⚠️ LATE DRIVER\nBooking: ${bookingId}\nDriver: ${driverId}\n${Math.round(minutesLate)} min late. Monitor.`,
      )
    }

  } else if (minutesLate >= 20) {
    await sendWhatsAppMessage(
      subscriberPhone,
      `We're sorry for the delay. ⚠️\n` +
      `We're arranging a replacement driver and will confirm shortly.`,
    )
    if (opsPhone) {
      await sendWhatsAppMessage(
        opsPhone,
        `🚨 DRIVER NO-SHOW / 20+ MIN LATE\nBooking: ${bookingId}\nDriver: ${driverId}\n${Math.round(minutesLate)} min late. Reassign driver. URGENT.`,
      )
    }
  }
}

// ─── QUEUE RATING PROMPT ─────────────────────────────────────

export async function queueRatingPrompt(
  bookingId: string,
  driverId:  string,
): Promise<void> {
  await ratingQueue.add(
    'rating-prompt',
    { bookingId, driverId, type: 'rating-prompt', pickupTime: new Date().toISOString() },
    { delay: 2 * 60 * 1000 },
  )
}

// ─── UTILITY ─────────────────────────────────────────────────

function firstName(fullName: string | null): string {
  if (!fullName) return 'there'
  return fullName.split(' ')[0]
}

function formatTime(d: Date): string {
  return d.toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Dubai',
    hour:     '2-digit',
    minute:   '2-digit',
  })
}

function getTimeOfDay(d: Date): string {
  const hour = parseInt(
    d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', hour12: false }),
  )
  if (hour < 12) return 'morning'
  if (hour < 18) return 'afternoon'
  return 'evening'
}

// Uses booking.tracking_token — NOT bookingId
// tracking_token is the secure UUID generated at booking creation
function buildTrackingLink(trackingToken: string | null): string {
  const base = process.env.APP_BASE_URL ?? 'https://gozy.ai'
  if (!trackingToken) return base
  return `${base}/track/${trackingToken}`
}

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60 * 1000)
}
