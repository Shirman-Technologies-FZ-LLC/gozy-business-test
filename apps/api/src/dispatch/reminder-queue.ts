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
import { trace } from '../trace'   // request tracing (Build 1b)
import { isWindowOpen } from '../window'      // Build 5b — 24-hour window
import { sendTemplate } from '../templates'   // Build 5b — approved templates
import { sendOpsAlert } from '../opsAlert'    // Build 5b — one door for ops alerts
import { TRIP_CHAT_ENABLED } from '../tripChat/poller'   // Build 24a
import { sendReplyButtons } from '../tripChat/send'       // Build 24a
import { BTN, t15FallbackBody } from '../tripChat/texts'  // Build 24a
import { callName } from '../callName'   // title + first name (11 Oct)

// ─── Build 24a: the driver chat exists from "T-15 sent" to "journey started".
// sendArrivalCard() claims t15_sent_at itself; the template and text fallbacks
// below call these two so the chat window opens even when the card did not go.
async function markT15Sent(bookingId: string): Promise<void> {
  if (!TRIP_CHAT_ENABLED) return
  try { await db.execute(sql`update bookings set t15_sent_at = coalesce(t15_sent_at, now()) where id = ${bookingId}::uuid`) }
  catch (e: any) { console.warn('[ReminderQueue] t15_sent_at mark failed:', e?.message) }
}
async function sendT15Buttons(phone: string, bookingId: string): Promise<void> {
  if (!TRIP_CHAT_ENABLED) return
  try {
    await sendReplyButtons(phone, t15FallbackBody(), [
      { id: `write_driver:${bookingId}`, title: BTN.writeDriver },
      { id: `cancel_ride:${bookingId}`,  title: BTN.cancelRide },
    ])
  } catch (e: any) { console.warn('[ReminderQueue] T-15 buttons failed:', e?.message) }
}

// ─── T-15 GATE (AK, 9 Oct 2026; condition changed to CONFIRM on 11 Oct) ──
// The driver card goes out only once the driver has CONFIRMED the trip in the
// app (bookings.status 'assigned'/'confirmed' — set by confirm_trip / an
// accepted offer — or he is already on the way). Not confirmed at T-15 → one
// fixed delay line, and the card follows within seconds of his confirm.
// Kill switch: T15_GATE=off.
/** SQL: the driver has confirmed (or is already past that point). */
const CONFIRMED_SQL = sql.raw(`(coalesce(status,'') in ('assigned','confirmed') or en_route_at is not null or arrived_at is not null or journey_started_at is not null)`)
function driverConfirmed(status: unknown, g: any): boolean {
  return ['assigned', 'confirmed'].includes(String(status ?? '')) || !!g?.en_route_at || !!g?.arrived_at || !!g?.journey_started_at
}
export const T15_GATE = process.env.T15_GATE !== 'off'
/** The ONE delay line (AK 20 Nov, review 3.4): the driver has not accepted yet, or no driver is on the ride at T-15.
 *  No name, no route, no tracking link — the driver card follows when he accepts. */
export function t15DelayText(pickupTime: string): string {
  return `Your *${pickupTime}* pickup may be delayed.\nWe will update you here shortly 🙏`
}
/** false = could not mark (SQL not applied / DB blip) → caller sends the card as today, never a delay line with no card after it. */
async function markT15Waiting(bookingId: string): Promise<boolean> {
  try {
    const r = rowsOf(await db.execute(sql`
      update bookings set t15_waiting_at = coalesce(t15_waiting_at, now())
       where id = ${bookingId}::uuid and not ${CONFIRMED_SQL}
       returning id`))
    return r.length > 0      // 0 rows = he confirmed a moment ago → send the card now
  }
  catch (e: any) { console.warn('[ReminderQueue] t15_waiting_at mark failed — sending the card as before:', e?.message); return false }
}
/**
 * Driver has confirmed and the card is owed → queue it once.
 * The claim (t15_waiting_at → null) is atomic, so the webhook and the 5 s scan
 * can both call this without sending two cards.
 */
export async function queueStartCard(bookingId: string): Promise<boolean> {
  // No flag check: with T15_GATE=off, customers already waiting still get their card.
  const claimed = rowsOf(await db.execute(sql`
    update bookings set t15_waiting_at = null
     where id = ${bookingId}::uuid
       and t15_waiting_at is not null
       and ${CONFIRMED_SQL}
       and journey_started_at is null
       and driver_id is not null
       and scheduled_for > now() - interval '2 hours'
       and coalesce(status, '') not in ('cancelled', 'completed', 'reset')
     returning id, driver_id, scheduled_for`))[0]
  if (!claimed?.driver_id) return false
  try {
    // A finished/failed scard job with the same id would make BullMQ ignore this add.
    const old = await reminderQueue.getJob(`scard-${bookingId}`)
    if (old) { try { await old.remove() } catch { /* running right now — it will send */ } }
    await reminderQueue.add(
      'driver-assigned-card',
      { bookingId, driverId: String(claimed.driver_id), type: 'driver-assigned-card', pickupTime: new Date(claimed.scheduled_for).toISOString() },
      { jobId: `scard-${bookingId}`, attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
    )
    console.log(`[ReminderQueue] Driver confirmed after T-15 for ${bookingId} — card queued`)
    return true
  } catch (e) {
    try { await db.execute(sql`update bookings set t15_waiting_at = now() where id = ${bookingId}::uuid`) } catch { /* best effort */ }
    throw e
  }
}
let gateScanBusy = false
let gateScanPausedUntil = 0
async function t15GateScan(): Promise<void> {
  if (gateScanBusy || Date.now() < gateScanPausedUntil) return
  gateScanBusy = true
  try {
    const ready = rowsOf(await db.execute(sql`
      select id from bookings
       where t15_waiting_at is not null and ${CONFIRMED_SQL}
       limit 20`))
    for (const r of ready) {
      try { await queueStartCard(String(r.id)) } catch (e: any) { console.warn('[ReminderQueue] start card queue failed:', e?.message) }
    }
    // Never started / ride over: stop waiting (2 h after pickup, or a dead booking).
    await db.execute(sql`
      update bookings set t15_waiting_at = null
       where t15_waiting_at is not null
         and (scheduled_for < now() - interval '2 hours'
              or coalesce(status, '') in ('cancelled', 'completed', 'reset')
              or journey_started_at is not null)`)
  } catch (e: any) {
    console.warn('[ReminderQueue] T-15 gate scan failed (pausing 60 s):', e?.message)
    gateScanPausedUntil = Date.now() + 60_000
  } finally { gateScanBusy = false }
}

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
// TRACE — record every scheduled reminder. Inside a customer request (booking
// created from WhatsApp) it inherits that request id; from cron/schedule engine
// it is filed under bk_<bookingId> so the booking's timeline is still complete.
{
  const _origAdd = reminderQueue.add.bind(reminderQueue)
  ;(reminderQueue as any).add = async (name: string, data: any, opts?: any) => {
    const job = await _origAdd(name, data, opts)
    try {
      const fireAt = opts?.delay != null ? new Date(Date.now() + Number(opts.delay)).toISOString() : undefined
      trace.event({ stage: 'reminder_scheduled', name, rid: trace.current()?.rid ?? `bk_${data?.bookingId ?? 'unknown'}`,
                    payload: { bookingId: data?.bookingId, driverId: data?.driverId, type: data?.type, pickupTime: data?.pickupTime, fireAt, jobId: job?.id } })
    } catch { /* logging only */ }
    return job
  }
}
export const ratingQueue   = new Queue('ride-ratings',   { connection })

// ─── JOB TYPES ───────────────────────────────────────────────

export type ReminderJobType =
  | 'reminder-12h'
  | 'reminder-1h'
  | 'reminder-15min'
  | 'reminder-ondemand-confirm'
  | 'late-driver-check'
  | 'rating-prompt'
  | 'driver-assigned-card'   // driver attached inside the last 15 min → send the arrival card now

export interface ReminderJobData {
  bookingId:  string
  driverId:   string | null   // null = no driver yet; the worker reads booking.driver_id at fire time
  type:       ReminderJobType
  pickupTime: string // ISO string
}

// ─── QUEUE CASCADE FOR A SINGLE RIDE ─────────────────────────
// Called by scheduler.ts after each assignment.
// Queues all reminder jobs with correct delays.

export async function queueRideCascade(
  bookingId:   string,
  driverId:    string | null,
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
// ─── ENSURE CASCADE (driver or not) ──────────────────────────
// The customer's reminders belong to the BOOKING, not to the driver. This is
// called the moment a booking is created (create_booking) and again whenever a
// driver is attached (driver-assigned webhook / reconciler). It queues the
// cascade exactly ONCE per booking (cascade_queued_at claim). The T-15 job
// reads booking.driver_id when it fires: card with driver if there is one,
// text + tracking link if there isn't.
export async function ensureRideCascade(bookingId: string) {
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1)

  if (!booking)               return { skipped: 'not_found' }
  // Gozy Business: company trips have their own messages (business/tripMessages.ts).
  if ((booking as any).company_id) return { skipped: 'business_trip' }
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

  try {
    await queueRideCascade(
      bookingId,
      (booking.driver_id as string | null) ?? null,
      new Date(booking.scheduled_for),
      groupRef ? 'routine' : 'on_demand',
    )
  } catch (err) {
    // Redis/BullMQ failed AFTER we claimed — release the claim so a later
    // create/assign call can queue the cascade instead of finding "already_queued".
    try { await db.update(bookings).set({ cascade_queued_at: null }).where(eq(bookings.id, bookingId)) } catch (_) { /* best effort */ }
    throw err
  }
  return { queued: true, booking_id: bookingId }
}

// ─── DRIVER ASSIGNED ─────────────────────────────────────────
// Called by the /api/internal/driver-assigned webhook and the schedule
// reconciler when ops attaches a driver (sets booking.driver_id).
//  1. make sure the cascade exists (no-op if it was queued at creation)
//  2. if the T-15 moment has ALREADY passed (the customer got the driver-less
//     text), send the "driver on the way" card now — once (jobId dedupe).
export async function handleDriverAssigned(bookingId: string) {
  const ensured = await ensureRideCascade(bookingId)
  // Gozy Business: the driver card / tracking link for a company trip are sent by business/tripMessages.ts.
  if ((ensured as any)?.skipped === 'business_trip') {
    try { await (await import('../business/tripMessages')).ensureTripMessages(bookingId) }
    catch (e: any) { console.warn('[business] trip messages failed (non-fatal):', e?.message) }
    return ensured
  }

  try {
    const [b] = await db
      .select({ driver_id: bookings.driver_id, scheduled_for: bookings.scheduled_for, status: bookings.status })
      .from(bookings).where(eq(bookings.id, bookingId)).limit(1)
    if (b?.driver_id && b.scheduled_for && ['scheduled', 'confirmed', 'assigned'].includes(b.status ?? '')) {
      const msToPickup = new Date(b.scheduled_for).getTime() - Date.now()
      const fifteen = await reminderQueue.getJob(`15min-${bookingId}`)
      const fifteenState = fifteen ? await fifteen.getState() : 'missing'
      // The bookings-row webhook fires on ANY update (driver taps, alert levels…),
      // so this runs many times per ride. Send the late card ONLY when the T-15
      // job already ran WITHOUT a driver (returnvalue 'no_driver') or never ran
      // (booking inside 15 min / job lost) — never when the customer already got
      // the card with a driver. Window: pickup still ahead, or ≤10 min behind.
      const t15Driverless = fifteenState === 'completed' && fifteen?.returnvalue === 'no_driver'
      const t15NeverRan   = fifteenState === 'missing' || fifteenState === 'unknown' || fifteenState === 'failed'
      // T-15 gate: a card owed after the confirm belongs to queueStartCard (scard-), never to dcard.
      const waitingRow = rowsOf(await db.execute(sql`select t15_waiting_at from bookings where id = ${bookingId}::uuid`).catch(() => [] as any))[0]
      const gateOwnsCard = !!waitingRow?.t15_waiting_at
      if (!gateOwnsCard && (t15Driverless || t15NeverRan) && msToPickup > -10 * 60 * 1000 && msToPickup <= 15 * 60 * 1000) {
        await reminderQueue.add(
          'driver-assigned-card',
          { bookingId, driverId: b.driver_id as string, type: 'driver-assigned-card', pickupTime: new Date(b.scheduled_for).toISOString() },
          { jobId: `dcard-${bookingId}` },
        )
        console.log(`[ReminderQueue] Driver attached inside T-15 for ${bookingId} — arrival card queued now`)
      }
    }
  } catch (e: any) {
    console.warn('[ReminderQueue] driver-assigned late card check failed (non-fatal):', e?.message)
  }
  try { await queueStartCard(bookingId) }   // T-15 gate: he just confirmed → card now (the 5 s scan is the backup)
  catch (e: any) { console.warn('[ReminderQueue] start card check failed (non-fatal):', e?.message) }
  return ensured
}
// ─── CANCEL CASCADE ──────────────────────────────────────────
// Call this when a ride is cancelled — removes all pending jobs

export async function cancelRideCascade(bookingId: string): Promise<void> {
  const jobIds = [
    `12h-${bookingId}`,
    `1h-${bookingId}`,
    `15min-${bookingId}`,
    `late-check-${bookingId}`,
    `dcard-${bookingId}`,
    `scard-${bookingId}`,   // T-15 gate: card owed after the confirm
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
  setInterval(() => { void t15GateScan() }, 5_000).unref?.()   // T-15 gate: card within ~5 s of the driver's confirm (runs even with T15_GATE=off so nobody waiting is stranded)
  const worker = new Worker<ReminderJobData>(
    'ride-reminders',
    // TRACE — each fired reminder runs in its own request context (job_<id>),
    // so its DB reads, card sends and errors are all filed together.
    async (job: Job<ReminderJobData>) => trace.run({ rid: `job_${job.id}`, kind: 'job' }, async () => {
      const { bookingId, driverId, type, pickupTime } = job.data
      trace.event({ stage: 'reminder_fired', name: type, payload: { bookingId, driverId, pickupTime, jobId: job.id } })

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
        sql`select group_ref, waypoints, scheduled_for, booking_ref, en_route_at, arrived_at, journey_started_at from bookings where id = ${bookingId}::uuid limit 1`
      ))[0] ?? {}
      const groupRef = gext.group_ref ?? null
      const rideRef: string = gext.booking_ref ? String(gext.booking_ref) : bookingId.slice(0, 8)   // Build 5b: refs in ops alerts, never uuids

      // Get subscriber phone
      const [subscriber] = await db
        .select({ phone: subscribers.phone, name: subscribers.name, title: subscribers.title })
        .from(subscribers)
        .where(eq(subscribers.id, booking.subscriber_id as string))
        .limit(1)

      if (!subscriber?.phone) return
      trace.setSubscriber(booking.subscriber_id as string, subscriber.phone)

      // Use the CURRENT assigned driver on the booking (ops can swap the
      // driver after the reminders were queued). Fall back to the driver the
      // job was queued with only if the booking has none.
      const currentDriverId: string | null = (booking.driver_id as string | null) ?? driverId ?? null

      // Get driver details for the current assigned driver (none yet → undefined;
      // never query with an empty id — that is a uuid cast error).
      const [driver] = currentDriverId
        ? await db
            .select({
              name:          drivers.name,
              vehicle_plate: drivers.vehicle_plate,
              vehicle_model: drivers.vehicle_model,
            })
            .from(drivers)
            .where(eq(drivers.id, currentDriverId))
            .limit(1)
        : [undefined]

      const pickup = new Date(pickupTime)
      const name   = callName(subscriber.name, subscriber.title)   // 'Mr Alishir' (AK, 11 Oct)

      switch (type) {

        // ── 12h reminder ────────────────────────────────────
        case 'reminder-12h': {
          // Build 5b — customer quiet for 24 h → WhatsApp blocks the text; send the approved template instead.
          if (!(await isWindowOpen(subscriber.phone))) {
            const route = await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null)
            await sendTemplate(subscriber.phone, 'ride_tomorrow', [name, formatTime(pickup), route || 'your ride'])
            break
          }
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
        }

        // ── 1h reminder ─────────────────────────────────────
        // Routine/schedule trip (group_ref set) → the GREEN single-ride
        // card (driver + child ref). On-demand keeps the plain text.
        case 'reminder-1h': {
          // B3: a commute ride has its own check-in card (commute/checkin.ts) — nothing an hour before.
          // Checked FIRST (20 Nov fix): before, a quiet commute customer still got the 1-hour template.
          if (groupRef && (process.env.COMMUTE_CHECKIN ?? 'on').toLowerCase() !== 'off' && (process.env.COMMUTE_JOBS ?? 'on').toLowerCase() !== 'off') {
            const cm = rowsOf(await db.execute(sql`select 1 from schedule_groups where group_ref = ${groupRef} and label = 'commute' limit 1`))
            if (cm.length) break
          }
          // Build 5b — window shut → template (a card cannot be delivered either).
          if (!(await isWindowOpen(subscriber.phone))) {
            const route = await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null)
            // AK 20 Nov: the short template `ride_soon_short` ("Your ride is in about an hour ⏰ / Pickup at *07:45 AM* · Home → Office 📍").
            // Not approved yet / refused → the old `ride_soon`, exactly as before.
            try { await sendTemplate(subscriber.phone, 'ride_soon_short', [formatTime(pickup), route || 'your ride']) }
            catch (e: any) {
              console.warn('[ReminderQueue] ride_soon_short not sent, old template instead:', e?.message)
              const who = driver ? `${firstName(driver.name)}, ${driver.vehicle_model ?? ''}`.replace(/,\s*$/, '') : 'being confirmed now'
              await sendTemplate(subscriber.phone, 'ride_soon', [name, formatTime(pickup), route || 'your ride', who])
            }
            break
          }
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
          // T-15 gate (AK): driver assigned but has NOT confirmed in the app → one
          // fixed delay line, no card. The card follows when he confirms
          // (queueStartCard). Window shut → nothing now; the template goes then.
          if (T15_GATE && currentDriverId && !driverConfirmed(booking.status, gext) && await markT15Waiting(bookingId)) {
            if (await isWindowOpen(subscriber.phone)) {
              await sendWhatsAppMessage(subscriber.phone, t15DelayText(formatTime(pickup)))
            }
            trace.event({ stage: 'net', name: 't15_waiting_start', payload: { bookingId, driverId: currentDriverId } })
            return 'waiting_start'
          }
          // Build 5b — window shut → template with the live link (card/text would be blocked).
          if (!(await isWindowOpen(subscriber.phone))) {
            const route = await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null)
            const who = driver ? firstName(driver.name) : 'your driver'
            // AK 20 Nov: the quiet customer gets the same driver card, as the t15_driver_card template; old text template only if that cannot go.
            let cardSent = false
            if (currentDriverId) {
              try { await sendArrivalCard(subscriber.phone, currentDriverId, booking.tracking_token, pickup, route, bookingId, { templateOnly: true }); cardSent = true }
              catch (e: any) { console.warn('[ReminderQueue] T-15 card template not sent (quiet customer), old template:', e?.message) }
            }
            if (!cardSent) await sendTemplate(subscriber.phone, 'driver_on_the_way', [name, who, formatTime(pickup), route || 'your ride', trackingLink])
            if (!currentDriverId) return 'no_driver'
            await markT15Sent(bookingId)   // Build 24a: the customer can only reach the chat by replying (template quick replies come later)
            break
          }
          try {
            routeLabel = await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null)
            if (!currentDriverId) {
              // No driver attached yet — the same delay line as "driver has not accepted" (AK 20 Nov, review 3.4).
              // The card follows via handleDriverAssigned.
              await sendWhatsAppMessage(subscriber.phone, t15DelayText(formatTime(pickup)))
              // Job return value 'no_driver' tells handleDriverAssigned that the
              // customer only got the text, so the card is still owed.
              return 'no_driver'
            }
            await sendArrivalCard(subscriber.phone, currentDriverId, booking.tracking_token, pickup, routeLabel, bookingId)   // Build 24a: bookingId → buttons + sent-once claim
          } catch (cardErr: any) {
            console.warn('[ReminderQueue] arrival card failed, text fallback:', cardErr?.message)
            await sendWhatsAppMessage(
              subscriber.phone,
              !currentDriverId
                ? t15DelayText(formatTime(pickup))                 // no driver yet: the delay line only (AK 20 Nov)
                : (driver ? `${driver.name} is on the way. ${driver.vehicle_model} · ${driver.vehicle_plate}` : 'Your driver is on the way.') +
                  (routeLabel ? `\n${routeLabel}` : '') +
                  `\n\nTrack here: ${trackingLink} 🗺️`,
            )
            if (!currentDriverId) return 'no_driver'
            await markT15Sent(bookingId)                   // Build 24a
            await sendT15Buttons(subscriber.phone, bookingId)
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

        // ── Driver attached inside the last 15 min → card now ─
        case 'driver-assigned-card': {
          if (!currentDriverId) break
          if (gext.journey_started_at) break     // customer is already in the car — no "on the way" card
          if (T15_GATE && !driverConfirmed(booking.status, gext) && await markT15Waiting(bookingId)) {   // T-15 gate: card waits for his confirm (silent — the customer already has a T-15 line)
            return 'waiting_start'
          }
          let routeLabel = ''
          // Build 5b — quiet customer: the card cannot be delivered; send the template.
          if (!(await isWindowOpen(subscriber.phone))) {
            const route = await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null)
            let cardSent = false   // AK 20 Nov: same driver card as the template; old text template only if that cannot go
            try { await sendArrivalCard(subscriber.phone, currentDriverId, booking.tracking_token, pickup, route, bookingId, { templateOnly: true }); cardSent = true }
            catch (e: any) { console.warn('[ReminderQueue] T-15 card template not sent (quiet customer), old template:', e?.message) }
            if (!cardSent) await sendTemplate(subscriber.phone, 'driver_on_the_way', [name, driver ? firstName(driver.name) : 'your driver', formatTime(pickup), route || 'your ride', buildTrackingLink(booking.tracking_token)])
            await markT15Sent(bookingId)   // Build 24a
            break
          }
          try {
            routeLabel = await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null)
            await sendArrivalCard(subscriber.phone, currentDriverId, booking.tracking_token, pickup, routeLabel, bookingId)   // Build 24a: bookingId → buttons + sent-once claim
          } catch (cardErr: any) {
            console.warn('[ReminderQueue] late arrival card failed, text fallback:', cardErr?.message)
            await sendWhatsAppMessage(
              subscriber.phone,
              (driver ? `${driver.name} is on the way. ${driver.vehicle_model} · ${driver.vehicle_plate}` : 'Your driver is on the way.') +
              (routeLabel ? `\n${routeLabel}` : '') +
              `\n\nTrack here: ${buildTrackingLink(booking.tracking_token)} 🗺️`,
            )
            await markT15Sent(bookingId)                   // Build 24a
            await sendT15Buttons(subscriber.phone, bookingId)
          }
          break
        }

        // ── Late driver check ────────────────────────────────
        case 'late-driver-check': {
          if (!currentDriverId) {
            // Pickup time + 5 min and still no driver — this is an ops problem,
            // not a "driver is late" message.
            console.warn(`[ReminderQueue] Booking ${bookingId} passed pickup time with NO driver assigned`)
            const route = await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null)
            await sendOpsAlert('No driver assigned', `${rideRef} due ${formatTime(pickup)}`, `${name}, ${route || 'route unknown'}`)
            break
          }
          await handleLateDriverCheck(bookingId, currentDriverId, subscriber.phone, pickup, {
            rideRef, customer: name, driver: driver ? firstName(driver.name) : 'driver',
            route: await buildRouteLabel(gext.waypoints, booking.subscriber_id as string | null),
          })
          break
        }

        // ── Rating prompt ────────────────────────────────────
        case 'rating-prompt':
          await sendWhatsAppMessage(
            subscriber.phone,
            `How was your ride${driver ? ` with ${driver.name}` : ''}? 🙏\n` +
            `Reply 1–5 to rate your driver.`,
          )
          break
      }
    }),
    { connection, concurrency: 50 },
  )

  worker.on('completed', job => {
    console.log(`[ReminderQueue] Job ${job.id} (${job.data.type}) completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`[ReminderQueue] Job ${job?.id} failed:`, err.message)
    trace.event({ stage: 'error', name: `reminder_${job?.data?.type ?? 'unknown'}`, rid: `job_${job?.id}`, error: err.message, payload: job?.data })
  })

  console.log('[ReminderQueue] Worker registered — concurrency 50')
}

// ─── LATE DRIVER HANDLER ─────────────────────────────────────

async function handleLateDriverCheck(
  bookingId:       string,
  driverId:        string,
  subscriberPhone: string,
  scheduledPickup: Date,
  info?: { rideRef: string; customer: string; driver: string; route: string },   // Build 5b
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
  const ref   = info?.rideRef ?? bookingId.slice(0, 8)
  const who   = `${info?.driver ?? 'driver'}, ${info?.customer ?? 'customer'}${info?.route ? ', ' + info.route : ''}`

  // AK 20 Nov (review 3.4): the customer gets NO "driver is late" message any more — the driver card and
  // the live tracking link already show it. The ops alerts stay exactly as they were.
  void subscriberPhone
  if (minutesLate >= 10 && minutesLate < 20) {
    await sendOpsAlert(`Driver late ${Math.round(minutesLate)} min`, `${ref} due ${formatTime(scheduledPickup)}`, who)

  } else if (minutesLate >= 20) {
    await sendOpsAlert(`Driver ${Math.round(minutesLate)} min late — reassign now`, `${ref} due ${formatTime(scheduledPickup)}`, who)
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

/** "07:45 AM" (Dubai) — AM/PM everywhere (AK, 20 Nov). */
function formatTime(d: Date): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit', hour12: true }).format(d)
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
