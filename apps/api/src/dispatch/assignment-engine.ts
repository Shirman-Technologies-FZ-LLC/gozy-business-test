// ============================================================
// GOZY — ASSIGNMENT ENGINE
// File: apps/api/src/dispatch/assignment-engine.ts   (NEW)
//
// Gets trips from "booked to a driver" to "driver has confirmed".
//
//   scheduled = a driver is BOOKED to the trip (system or ops)
//   assigned  = the driver CONFIRMED it (only a driver can do this)
//
// RS / S trips: booked to the main driver at materialize (unchanged).
//   The driver confirms tomorrow's trips by 17:00 Dubai. Anything still
//   unconfirmed at 17:00 is released and offered to backup 2 + backup 3
//   at once for 15 minutes. Nobody takes it -> ops.
//
// A trips: no driver at creation. Main offered 5 min -> both backups
//   5 min -> ops.   (Build 31: was 2 + 2)
//
// HARD RULES
//   • This file NEVER writes status='cancelled'. Not once.
//   • This file NEVER touches a trip that is already resolved
//     (assigned / confirmed / completed / cancelled).
//   • This file NEVER assigns a driver itself — accepts go through the
//     respond_offer database function, which guarantees one winner.
//   • Every function re-checks state and is safe to run twice.
//   • Nothing runs unless push is actually configured. Without push no
//     driver can confirm, and a deadline nobody can meet would strip
//     the driver off every trip in the system.
//
// Style matches schedule-reconciler.ts: raw SQL via db.execute + rowsOf,
// because group_ref / declined_by / backup_driver_* live outside the
// Drizzle schema.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { handleDriverAssigned } from './reminder-queue'
import { pushDriver, pushConfigured } from './driver-push'   // pushDriver: only runConfirmPush (never registered since Build 28)
import { pushOffer } from '../push/messages'                 // Build 28: the one offer sender (loud channel, tag)
import { sendOpsAlert } from '../opsAlert'                   // Build 28: WhatsApp to ops when nobody accepts

// Build 28 — the engine is ON by default. Only an explicit 'off' disables a
// behaviour; an unset variable means on. CONFIRM_PUSH alone stays opt-in
// (default off): the notifier owns the 09:00 / 15:30 / 16:45 confirm rings.
function switchedOff(name: 'ASSIGNMENT_ENGINE' | 'ASSIGNMENT_ADHOC' | 'ASSIGNMENT_SCHEDULED'): boolean {
  return (process.env[name] ?? '').trim().toLowerCase() === 'off'
}

// ─── CONSTANTS ───────────────────────────────────────────────

export const CLASH_MINUTES        = 60   // two trips closer than this clash
export const ADHOC_MAIN_TTL_MIN   = 5    // live offer to the main driver   (Build 31: 2 → 5, AK 8 Oct 2026)
export const ADHOC_BACKUP_TTL_MIN = 5    // live offer to the backups       (Build 31: 2 → 5)
export const SCHED_BACKUP_TTL_MIN = 15   // the 17:00 cascade
const GATE_BATCH = 100

// A trip in any of these states is finished as far as this engine is
// concerned. 'confirmed' is the legacy word for "driver is on it" and
// must be treated as resolved, never re-offered.
const RESOLVED = ['assigned', 'confirmed', 'completed', 'cancelled', 'reset']

const NEVER_UUID = '00000000-0000-0000-0000-000000000000'

function rowsOf(res: any): any[] {
  return res?.rows ?? (Array.isArray(res) ? res : [])
}

function iso(d: any): string {
  return new Date(d).toISOString()
}

function dubai(d: Date | string): string {
  return new Date(d).toLocaleString('en-GB', {
    timeZone: 'Asia/Dubai', day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit',
  })
}

// On-demand rides have a customer waiting: short windows. Routine and
// scheduled trips are hours or days out: give backups a real chance.
// Decided by trip type, never by lead time.
function ttlForTrip(groupRef: string | null, stage: 'main' | 'backup'): number {
  if (groupRef) return SCHED_BACKUP_TTL_MIN
  return stage === 'main' ? ADHOC_MAIN_TTL_MIN : ADHOC_BACKUP_TTL_MIN
}

// ─── AVAILABILITY ────────────────────────────────────────────
// Available = driver is active and has no other live trip closer than
// CLASH_MINUTES to this pickup. Strict < and > means exactly 60 min
// apart is ALLOWED, so a customer's back-to-back rides stay together.

/** Gozy Business: company trips are assigned by business/dispatch.ts, never by this engine. */
async function isBusinessTrip(bookingId: string): Promise<boolean> {
  try { return rowsOf(await db.execute(sql`select 1 from bookings where id = ${bookingId}::uuid and company_id is not null`)).length > 0 }
  catch { return false }
}

export async function isAvailable(
  driverId: string,
  pickupIso: string,
  excludeBookingId?: string | null,
): Promise<boolean> {
  const row = rowsOf(await db.execute(sql`
    select d.status as driver_status,
           exists (
             select 1 from bookings b
              where b.driver_id = ${driverId}::uuid
                and b.status not in ('completed','cancelled','reset')
                and b.id <> ${excludeBookingId ?? NEVER_UUID}::uuid
                and b.scheduled_for > ${pickupIso}::timestamptz
                                     - (${CLASH_MINUTES} || ' minutes')::interval
                and b.scheduled_for < ${pickupIso}::timestamptz
                                     + (${CLASH_MINUTES} || ' minutes')::interval
           ) as clash
      from drivers d
     where d.id = ${driverId}::uuid
  `))[0]

  if (!row) return false
  if (row.driver_status !== 'active') return false
  if (row.clash === true) return false

  // DCM (planner_version = 2): a COMMUTE ride is not offered to a driver on a
  // day off, nor — once his shifts are entered — to one who is not on that block.
  // Sat / Sun (AK 14 Nov): the same check for EVERY ride, so a weekend ride only goes to a driver inside his
  // weekend time range (17_dcm_weekend.sql). Other on-demand rides are untouched. Before 15_dcm.sql is run this simply fails → as before.
  if (excludeBookingId) {
    try {
      const dcm = rowsOf(await db.execute(sql`
        select (gozy_driver_is_off(${driverId}::uuid, (${pickupIso}::timestamptz at time zone 'Asia/Dubai')::date)
                or not gozy_driver_on_shift(${driverId}::uuid, ${pickupIso}::timestamptz)) as blocked
          from bookings b
         where b.id = ${excludeBookingId}::uuid
           and (b.group_ref like 'RS%'                                                                      -- commute rides, every day
                or extract(isodow from (${pickupIso}::timestamptz at time zone 'Asia/Dubai')) in (6, 7))   -- AK 14 Nov: every Sat / Sun ride (on-demand, schedule): his weekend time range
           and (select value from gozy_settings where key = 'planner_version') = '2'
      `))[0]
      if (dcm?.blocked === true) return false
    } catch { /* DCM not installed → the rule above is all there is */ }
  }
  return true
}

// ─── MAKE AN OFFER ───────────────────────────────────────────
// Creates the offer, marks the trip "waiting for driver", and pushes
// the driver's phone. If we cannot reach him (no device, dead token)
// the offer expires straight away so the cascade moves on in seconds
// instead of burning the window on a phone that will never ring.
//
// Returns true if the offer is live — either the push landed, or an
// identical offer already existed.

export async function createOffer(
  bookingId: string,
  driverId: string,
  stage: 'main' | 'backup',
  ttlMinutes: number,
): Promise<boolean> {
  let offerId: string
  try {
    // Re-check under the same statement that the trip is still free.
    // A unique partial index on (booking_id, driver_id) where pending
    // makes a duplicate offer impossible even under a race.
    const offer = rowsOf(await db.execute(sql`
      insert into assignment_offers (booking_id, driver_id, stage, status, offered_at, expires_at)
      select ${bookingId}::uuid, ${driverId}::uuid, ${stage}, 'pending', now(),
             now() + (${ttlMinutes} || ' minutes')::interval
        from bookings b
       where b.id = ${bookingId}::uuid
         and b.driver_id is null
         and b.status not in ('assigned','confirmed','completed','cancelled','reset')
      on conflict do nothing
      returning id
    `))[0]

    if (!offer) {
      // Either the trip is no longer free, or this driver already has a
      // live offer on it. Both mean "do nothing" — never escalate here.
      return true
    }
    offerId = offer.id

    await db.execute(sql`
      update bookings
         set awaiting_driver_since = coalesce(awaiting_driver_since, now())
       where id = ${bookingId}::uuid
    `)
  } catch (e: any) {
    console.error('[Assignment] could not create offer:', e?.message)
    return false
  }

  const trip = rowsOf(await db.execute(sql`
    select booking_ref, scheduled_for from bookings where id = ${bookingId}::uuid
  `))[0]

  // Build 28 — ONE sender. The notifier's 10-second offer loop rings every
  // pending offer it has not yet logged in gozy_push_log, so if the engine
  // also pushed, the driver would get two alarms for one trip. The ledger row
  // (booking_id, driver_id, kind 'offer_<id>') is the lock: whoever inserts
  // it first sends; the other sees the conflict and stays quiet.
  const ledgerKind = `offer_${offerId}`
  let delivered = false
  let weHoldTheSlot = false
  try {
    const claimed = rowsOf(await db.execute(sql`
      insert into gozy_push_log (booking_id, driver_id, kind)
      values (${bookingId}::uuid, ${driverId}::uuid, ${ledgerKind})
      on conflict do nothing
      returning 1
    `))
    if (!claimed.length) {
      // The notifier got there first (it ticks every 10 s) — it has rung him.
      delivered = true
    } else {
      weHoldTheSlot = true
      const r = await pushOffer({
        driverId,
        offerId,
        bookingId,
        bookingRef:       trip?.booking_ref ?? '',
        pickupAt:         new Date(trip?.scheduled_for ?? Date.now()),
        expiresInMinutes: ttlMinutes,
        ttlSeconds:       ttlMinutes * 60,
        isBackup:         stage === 'backup',
      })
      delivered = r.sent > 0
    }
  } catch (e: any) {
    console.error('[Assignment] push threw:', e?.message)
  }

  if (!delivered) {
    console.warn(`[Assignment] driver ${driverId} unreachable — expiring offer immediately`)
    await db.execute(sql`
      update assignment_offers set status='expired', responded_at=now() where id=${offerId}::uuid
    `)
    // Build 28: give the ledger slot back, otherwise the notifier would
    // believe this offer was rung and never retry it.
    if (weHoldTheSlot) {
      try {
        await db.execute(sql`
          delete from gozy_push_log
           where booking_id = ${bookingId}::uuid and driver_id = ${driverId}::uuid and kind = ${ledgerKind}
        `)
      } catch (e: any) {
        console.error('[Assignment] could not release the push ledger row:', e?.message)
      }
    }
    // NOT added to declined_by. A phone that is off today may be on
    // tomorrow, and with a handful of drivers a permanent ban would
    // empty the candidate list. seekReplacement skips him for the next
    // few minutes via the recent-offer check instead.
    return false
  }

  console.log(`[Assignment] offered ${trip?.booking_ref ?? bookingId} to ${driverId} (${stage}, ${ttlMinutes}m)`)
  return true
}

async function addDeclined(bookingId: string, driverId: string): Promise<void> {
  await db.execute(sql`
    update bookings
       set declined_by = array_append(coalesce(declined_by, '{}'::uuid[]), ${driverId}::uuid)
     where id = ${bookingId}::uuid
       and status not in ('assigned','confirmed','completed','cancelled','reset')
       and array_position(coalesce(declined_by, '{}'::uuid[]), ${driverId}::uuid) is null
  `)
}

// NOTE — THE CUSTOMER FLOW IS NEVER TOUCHED.
//
// Once the customer has been shown the green card, the ride is promised
// and the system must deliver it. So this engine does not cancel, delay,
// re-queue or alter a single customer message. The T-60 and T-15 cards
// fire exactly as they do today, whatever is happening with drivers
// underneath. A trip that loses its driver stays in the system, stays on
// the ops board, and ops closes the gap.
//
// Concretely: cascade_queued_at is never cleared and cancelRideCascade
// is never called from here. When a backup accepts, the already-queued
// cascade stays as it is — the T-15 arrival card reads the CURRENT
// driver off the booking, so it names whoever actually took the trip.

// ─── OFFER THE BACKUPS ───────────────────────────────────────
// Both backups at the same time. First to accept wins — the database
// function decides. Nobody available or reachable -> ops.
//
// `defer` collects escalation lines instead of sending one WhatsApp
// per trip, so the 17:00 gate produces one message, not fifty.

export async function seekReplacement(
  bookingId: string,
  ttlMinutes?: number,
  defer?: string[],
): Promise<void> {
  if (await isBusinessTrip(bookingId)) return    // Gozy Business: business/dispatch.ts assigns company trips
  const b = rowsOf(await db.execute(sql`
    select b.id, b.status, b.scheduled_for, b.booking_ref, b.driver_id, b.group_ref,
           coalesce(b.declined_by, '{}'::uuid[]) as declined_by,
           s.id as subscriber_ok,
           s.backup_driver_2_id, s.backup_driver_3_id
      from bookings b
      left join subscribers s on s.id = b.subscriber_id
     where b.id = ${bookingId}::uuid
  `))[0]

  if (!b) return
  if (RESOLVED.includes(b.status)) return       // already resolved
  if (b.driver_id) return                       // somebody already has it

  // Pickup has passed and there is still no driver. Never silent.
  if (new Date(b.scheduled_for).getTime() <= Date.now()) {
    await escalateToOps(bookingId, 'pickup time passed with no driver', defer)
    return
  }

  if (!b.subscriber_ok) {
    await escalateToOps(bookingId, 'customer record missing — cannot find backups', defer)
    return
  }

  // Somebody is still thinking about it — let them answer.
  const pending = rowsOf(await db.execute(sql`
    select 1 from assignment_offers
     where booking_id = ${bookingId}::uuid and status = 'pending' and expires_at > now() limit 1
  `))
  if (pending.length) return

  const ttl = ttlMinutes ?? ttlForTrip(b.group_ref, 'backup')
  const declined: string[] = b.declined_by ?? []
  const pickupIso = iso(b.scheduled_for)

  // Somebody we just tried and could not reach. Skip him for a few
  // minutes rather than banning him from the trip for good.
  const recent = rowsOf(await db.execute(sql`
    select distinct driver_id from assignment_offers
     where booking_id = ${bookingId}::uuid
       and status <> 'pending'
       and offered_at > now() - interval '10 minutes'
  `)).map((r: any) => r.driver_id)

  const candidates: string[] = []
  for (const id of [b.backup_driver_2_id, b.backup_driver_3_id]) {
    if (!id) continue
    if (declined.includes(id)) continue
    if (recent.includes(id)) continue
    if (!(await isAvailable(id, pickupIso, bookingId))) continue
    candidates.push(id)
  }

  if (!candidates.length) {
    await escalateToOps(bookingId, 'no backup driver available', defer)
    return
  }

  let anyLive = false
  for (const id of candidates) {
    const ok = await createOffer(bookingId, id, 'backup', ttl)
    anyLive = anyLive || ok
  }

  // Every backup's phone was unreachable — don't wait for nothing.
  if (!anyLive) await escalateToOps(bookingId, 'no backup driver reachable', defer)
}

// ─── RELEASE A TRIP AND START THE CASCADE ────────────────────
// Used by the 17:00 gate and by a driver declining a trip he is booked
// on. Only ever acts on a trip that is still 'scheduled'.

export async function releaseAndCascade(
  bookingId: string,
  reason: string,
  ttlMinutes?: number,
  defer?: string[],
): Promise<void> {
  const released = rowsOf(await db.execute(sql`
    update bookings
       set declined_by = case
             when driver_id is not null
              and array_position(coalesce(declined_by, '{}'::uuid[]), driver_id) is null
             then array_append(coalesce(declined_by, '{}'::uuid[]), driver_id)
             else coalesce(declined_by, '{}'::uuid[])
           end,
           driver_id = null,
           awaiting_driver_since = now(),
           ops_alerted_at = null
     where id = ${bookingId}::uuid
       and status = 'scheduled'
       and driver_id is not null
       and scheduled_for > now()
    returning booking_ref
  `))

  if (!released.length) return   // already confirmed, cancelled, or in the past

  // cascade_queued_at is deliberately left alone — see the note above.
  console.log(`[Assignment] released ${released[0].booking_ref} — ${reason}`)
  await seekReplacement(bookingId, ttlMinutes, defer)
}

// ─── AD-HOC: START THE LIVE OFFER ────────────────────────────
// Called right after an on-demand booking is created.

export async function startAdhocOffer(bookingId: string): Promise<void> {
  if (switchedOff('ASSIGNMENT_ADHOC')) return   // Build 28: default on
  if (await isBusinessTrip(bookingId)) return    // Gozy Business: business/dispatch.ts assigns company trips
  if (!pushConfigured()) {
    console.warn('[Assignment] ad-hoc offer skipped — push not configured')
    return
  }

  try {
    const b = rowsOf(await db.execute(sql`
      select b.id, b.status, b.scheduled_for, b.driver_id, b.group_ref,
             coalesce(b.declined_by, '{}'::uuid[]) as declined_by,
             s.main_driver_id
        from bookings b
        left join subscribers s on s.id = b.subscriber_id
       where b.id = ${bookingId}::uuid
    `))[0]

    if (!b) return
    if (RESOLVED.includes(b.status)) return
    if (b.driver_id) return                                        // ops already placed it
    if (new Date(b.scheduled_for).getTime() <= Date.now()) return

    const main = b.main_driver_id
    const pickupIso = iso(b.scheduled_for)
    const declined: string[] = b.declined_by ?? []

    if (main && !declined.includes(main) && await isAvailable(main, pickupIso, bookingId)) {
      const ok = await createOffer(bookingId, main, 'main', ttlForTrip(b.group_ref, 'main'))
      if (ok) return
    }
    await seekReplacement(bookingId, ttlForTrip(b.group_ref, 'backup'))
  } catch (e: any) {
    // This runs on the booking-creation request path — it must never
    // break a customer's booking.
    console.error('[Assignment] startAdhocOffer failed:', e?.message)
  }
}

// ─── ESCALATE TO OPS ─────────────────────────────────────────
// Marks once per trip. driver_id stays null — the trip is visibly
// unscheduled, never cancelled. The marker is cleared again whenever
// the trip gets a driver, so a later failure alerts again.
//
// With `defer`, the line is collected for a batched message instead of
// sending immediately.

export async function escalateToOps(
  bookingId: string,
  reason: string,
  defer?: string[],
): Promise<void> {
  const claimed = rowsOf(await db.execute(sql`
    update bookings
       set ops_alerted_at = now(), awaiting_driver_since = null
     where id = ${bookingId}::uuid
       -- Build 28: alert again when the trip went back to "waiting for a
       -- driver" AFTER the last alert (ops placed a driver who then declined
       -- within minutes). Still once-only: the claim nulls awaiting_driver_since.
       and (ops_alerted_at is null
            or (awaiting_driver_since is not null and ops_alerted_at < awaiting_driver_since))
       and status not in ('assigned','confirmed','completed','cancelled','reset')
    returning booking_ref, scheduled_for, subscriber_id
  `))[0]

  if (!claimed) return   // already told them

  const sub = rowsOf(await db.execute(sql`
    select name from subscribers where id = ${claimed.subscriber_id}::uuid
  `))[0]

  console.warn(`[Assignment] ESCALATE ${claimed.booking_ref} — ${reason}`)

  const line = `${claimed.booking_ref} — ${sub?.name ?? 'customer'} — ` +
               `${dubai(claimed.scheduled_for)} — ${reason}`

  // The trip is now visibly unscheduled in the database: driver_id is
  // null and ops_alerted_at is stamped. That is what the Command Center
  // reads.
  if (defer) {
    defer.push(`• ${line}`)
    return
  }

  // Build 28 — no batch: tell ops on WhatsApp right now. sendOpsAlert never
  // throws and repeats the same problem for the same ride at most hourly.
  try {
    await sendOpsAlert(
      'No driver accepted',
      `${claimed.booking_ref} · ${dubai(claimed.scheduled_for)}`,
      `${sub?.name ?? 'customer'} — main and backups did not accept. Assign in Command Center.`,
    )
  } catch (e: any) {
    console.error('[Assignment] ops alert failed:', e?.message)
  }
}

// ─── THE 17:00 GATE ──────────────────────────────────────────
// Every trip for tomorrow still 'scheduled' loses its driver and goes
// to the backups. This is where a driver's double-booking resolves:
// he confirmed one trip, the other one cascades.
//
// Runs on a short repeat between 17:00 and midnight Dubai rather than
// once at 17:00, so a trip created after the deadline still gets gated,
// and a redeploy at 17:00 sharp cannot make the whole night's gate
// silently not happen. Already-released trips have driver_id null and
// are skipped, so repeating is harmless.

export async function runConfirmDeadline(): Promise<void> {
  if (switchedOff('ASSIGNMENT_SCHEDULED')) return   // Build 28: default on

  // Without push nobody can confirm, so every trip would look
  // unconfirmed and the gate would strip the driver off all of them.
  if (!pushConfigured()) {
    console.error('[Assignment] 17:00 GATE SKIPPED — push is not configured. ' +
                  'No driver can confirm, so releasing them would unassign everything.')
    return
  }

  // Configured is not the same as reachable. If no driver has ever
  // registered a device, nobody can confirm anything and the gate would
  // strip the driver off every trip tomorrow night.
  const devices = rowsOf(await db.execute(sql`
    select count(*)::int as n from driver_devices
  `))[0]
  if (!devices?.n) {
    console.error('[Assignment] 17:00 GATE SKIPPED — no driver has registered a device yet.')
    return
  }

  // Wall-clock guard. The job repeats every 10 minutes through the
  // evening; if a firing is delivered late enough to cross midnight
  // Dubai, the date maths below would target the day AFTER tomorrow and
  // the created_at cutoff would move into the future — releasing a whole
  // extra day of trips. Refuse to run outside the window.
  const win = rowsOf(await db.execute(sql`
    select ((now() at time zone 'Asia/Dubai')::time >= time '17:00') as ok
  `))[0]
  if (!win?.ok) {
    console.log('[Assignment] gate skipped — outside the 17:00-to-midnight window')
    return
  }

  const escalations: string[] = []
  let total = 0

  for (let pass = 0; pass < 10; pass++) {
    const due = rowsOf(await db.execute(sql`
      select id, booking_ref from bookings
       where status = 'scheduled'
         and driver_id is not null
         and scheduled_for > now()
         and (scheduled_for at time zone 'Asia/Dubai')::date
             = ((now() at time zone 'Asia/Dubai')::date + 1)
         -- Only trips that already existed when the deadline passed.
         -- A Schedule booked at 10 PM tonight for tomorrow never had a
         -- chance to be confirmed, so it keeps its driver and goes on
         -- the ops list instead of being released 10 minutes later.
         and created_at < (((now() at time zone 'Asia/Dubai')::date + time '17:00')
                            at time zone 'Asia/Dubai')
         -- DCM: a driver ops just put on the ride (Board / change driver) gets
         -- one hour to confirm before the gate takes the ride away again.
         and not coalesce(plan_reason = 'ops' and planned_at > now() - interval '60 minutes', false)
       order by scheduled_for
       limit ${GATE_BATCH}
    `))

    if (!due.length) break
    total += due.length

    for (const t of due) {
      try {
        await releaseAndCascade(t.id, 'not confirmed by 17:00', SCHED_BACKUP_TTL_MIN, escalations)
      } catch (e: any) {
        console.error(`[Assignment] gate failed for ${t.booking_ref}:`, e?.message)
      }
    }

    if (due.length < GATE_BATCH) break
  }

  // Build 28 — LATE S. A schedule for tomorrow that was created after
  // today's 17:00 gate is deliberately skipped by the query above: it keeps
  // its main driver and nothing cascades. The rule says ops must be told.
  // One WhatsApp per trip, once — the gozy_push_log ledger (kind
  // 'late_s_ops') is the once-only guard, because ops_alerted_at is wiped
  // by the sweep whenever a trip has a driver (which this one does).
  try {
    const late = rowsOf(await db.execute(sql`
      select b.id, b.driver_id, b.booking_ref, b.scheduled_for, b.group_ref, s.name as customer
        from bookings b
        left join subscribers s on s.id = b.subscriber_id
       where b.status = 'scheduled'
         and b.driver_id is not null
         and b.group_ref is not null
         and b.scheduled_for > now()
         and (b.scheduled_for at time zone 'Asia/Dubai')::date
             = ((now() at time zone 'Asia/Dubai')::date + 1)
         and b.created_at >= (((now() at time zone 'Asia/Dubai')::date + time '17:00')
                               at time zone 'Asia/Dubai')
         and not exists (select 1 from gozy_push_log l
                          where l.booking_id = b.id and l.kind = 'late_s_ops')
       order by b.scheduled_for
       limit 25
    `))
    for (const t of late) {
      const claimed = rowsOf(await db.execute(sql`
        insert into gozy_push_log (booking_id, driver_id, kind)
        values (${t.id}::uuid, ${t.driver_id}::uuid, 'late_s_ops')
        on conflict do nothing
        returning 1
      `))
      if (!claimed.length) continue
      console.warn(`[Assignment] late schedule ${t.booking_ref} (${t.group_ref}) — booked after the 17:00 gate, stays with main driver, ops told`)
      await sendOpsAlert(
        'Late schedule — unconfirmed',
        `${t.booking_ref} · ${dubai(t.scheduled_for)}`,
        `${t.customer ?? 'customer'} — booked after the 5 PM gate, kept with the main driver. No backup cascade. Check he confirms.`,
      )
    }
  } catch (e: any) {
    console.error('[Assignment] late-schedule alert failed:', e?.message)
  }

  // Build 28 — the batched escalations used to be console-only, so ops never
  // heard about a released trip whose backups were missing or unreachable.
  // One WhatsApp for the whole pass. ' | ' between lines, never a newline:
  // WhatsApp template parameters reject newlines.
  if (escalations.length) {
    try {
      await sendOpsAlert(
        'Unconfirmed trips released — no backup',
        `${escalations.length} trip(s) for tomorrow`,
        escalations.map(s => s.replace(/^• /, '')).join(' | ').slice(0, 1000),
      )
    } catch {}
  }

  if (!total) return
  console.warn(`[Assignment] gate — released ${total} unconfirmed trip(s) for tomorrow`)
  if (escalations.length) {
    console.warn(`[Assignment] ${escalations.length} trip(s) now unscheduled — visible in the Command Center:\n`
      + escalations.join('\n'))
  }
}

// ─── "CONFIRM TOMORROW'S TRIPS" PUSH ─────────────────────────
// 09:00 Dubai, and a nudge at 15:00 for whoever hasn't done it.

export async function runConfirmPush(isNudge: boolean): Promise<void> {
  if (process.env.CONFIRM_PUSH !== 'on') return   // stays opt-in (Build 28: the notifier rings, not the engine)
  // Never tell a driver "confirm or you lose the trip" while the 17:00
  // gate is switched off — nothing would actually happen.
  if (switchedOff('ASSIGNMENT_SCHEDULED')) return
  if (!pushConfigured()) return

  const perDriver = rowsOf(await db.execute(sql`
    select driver_id, count(*)::int as n, min(scheduled_for) as first_pickup
      from bookings
     where status = 'scheduled'
       and driver_id is not null
       and scheduled_for > now()
       and (scheduled_for at time zone 'Asia/Dubai')::date
           = ((now() at time zone 'Asia/Dubai')::date + 1)
     group by driver_id
  `))

  for (const d of perDriver) {
    try {
      await pushDriver(d.driver_id, {
        kind: 'confirm_tomorrow',
        count: d.n,
        firstPickupAt: iso(d.first_pickup),
        isNudge,
      })
    } catch (e: any) {
      console.error(`[Assignment] confirm push to ${d.driver_id} failed:`, e?.message)
    }
  }

  if (perDriver.length) {
    console.log(`[Assignment] confirm ${isNudge ? 'nudge' : 'push'} sent to ${perDriver.length} driver(s)`)
  }
}

// ─── THE 10-SECOND TICK ──────────────────────────────────────
// Three jobs: notice what drivers did, time out offers nobody
// answered, and pick up trips a driver released. No BullMQ delayed
// jobs anywhere in this engine — nothing to lose if Redis drops
// something.

export async function runOfferTick(): Promise<void> {
  // The master switch alone is READ-ONLY: it gives the clash scan and
  // the digests and nothing else. The tick only starts changing things
  // once one of the two behaviour flags is on.
  if (switchedOff('ASSIGNMENT_ADHOC') &&
      switchedOff('ASSIGNMENT_SCHEDULED')) return   // Build 28: both default on

  await processOfferResponses()
  await expireStaleOffers()
  await pickUpReleasedTrips()
  await pickUpNewAdhocTrips()
}

async function processOfferResponses(): Promise<void> {
  const answered = rowsOf(await db.execute(sql`
    select o.id, o.booking_id, o.driver_id, o.status, b.driver_id as booking_driver
      from assignment_offers o
      join bookings b on b.id = o.booking_id
     where o.engine_processed_at is null
       and o.status in ('accepted','declined')
     order by o.responded_at nulls first
     limit 50
  `))

  for (const o of answered) {
    try {
      // Work first, mark second. Both actions are idempotent, so a
      // crash in between costs a harmless repeat rather than a
      // silently dropped response.
      if (o.status === 'accepted') {
        // respond_offer already set driver_id + status='assigned' and
        // superseded the sibling offer. All that's left is the
        // customer's reminder cascade.
        await handleDriverAssigned(o.booking_id)
        console.log(`[Assignment] ${o.driver_id} accepted booking ${o.booking_id}`)
      } else {
        console.log(`[Assignment] ${o.driver_id} declined booking ${o.booking_id}`)
        // Belt and braces — respond_offer records this too.
        await addDeclined(o.booking_id, o.driver_id)
        if (o.booking_driver === o.driver_id) {
          // He was the booked driver, not just an offer recipient.
          await releaseAndCascade(o.booking_id, 'driver declined')
        } else {
          await seekReplacement(o.booking_id)
        }
      }

      await db.execute(sql`
        update assignment_offers set engine_processed_at = now() where id = ${o.id}::uuid
      `)
    } catch (e: any) {
      console.error(`[Assignment] processing offer ${o.id} failed:`, e?.message)
    }
  }
}

async function expireStaleOffers(): Promise<void> {
  const expired = rowsOf(await db.execute(sql`
    update assignment_offers
       set status = 'expired', responded_at = now()
     where id in (
       select id from assignment_offers
        where status = 'pending' and expires_at <= now()
        order by expires_at
        limit 100
        for update skip locked
     )
    returning booking_id, driver_id
  `))

  if (!expired.length) return

  const bookingIds = new Set<string>()
  for (const e of expired) {
    await addDeclined(e.booking_id, e.driver_id)
    bookingIds.add(e.booking_id)
  }

  for (const id of Array.from(bookingIds)) {
    try { await seekReplacement(id) }
    catch (e: any) { console.error(`[Assignment] cascade after timeout for ${id} failed:`, e?.message) }
  }
}

// A driver declining a future trip in the app clears driver_id and sets
// awaiting_driver_since (see decline_trip in SQL). Pick those up fast
// rather than waiting for the 5-minute sweep.
async function pickUpReleasedTrips(): Promise<void> {
  const rows = rowsOf(await db.execute(sql`
    select b.id from bookings b
     where b.awaiting_driver_since is not null
       and b.driver_id is null
       and b.company_id is null                        -- Gozy Business trips: business/dispatch.ts
       and b.status not in ('assigned','confirmed','completed','cancelled','reset')
       and b.scheduled_for > now()
       and not exists (
         select 1 from assignment_offers o
          where o.booking_id = b.id and o.status = 'pending' and o.expires_at > now())
     order by b.scheduled_for
     limit 25
  `))

  for (const r of rows) {
    try {
      await seekReplacement(r.id)
    } catch (e: any) {
      console.error(`[Assignment] pickup for ${r.id} failed:`, e?.message)
    }
  }
}

// New on-demand booking with no driver -> start the live offer.
//
// Deliberately done by polling rather than by hooking into the WhatsApp
// booking code. That keeps this engine completely separate from the
// customer flow: not one line of tools.ts, claude.ts or the card code
// changes. A new ride is picked up within 10 seconds of being created.
async function pickUpNewAdhocTrips(): Promise<void> {
  if (switchedOff('ASSIGNMENT_ADHOC')) return   // Build 28: default on

  const rows = rowsOf(await db.execute(sql`
    select b.id from bookings b
     where b.booking_type is null                    -- on-demand only
       and b.group_ref is null
       and b.driver_id is null
       and b.company_id is null                        -- Gozy Business trips: business/dispatch.ts
       and b.status = 'scheduled'
       and b.scheduled_for > now()
       and b.awaiting_driver_since is null           -- never offered
       and b.ops_alerted_at is null
       and coalesce(array_length(b.declined_by, 1), 0) = 0
       and b.created_at > now() - interval '24 hours'
       and not exists (select 1 from assignment_offers o where o.booking_id = b.id)
     order by b.scheduled_for
     limit 10
  `))

  for (const r of rows) {
    try { await startAdhocOffer(r.id) }
    catch (e: any) { console.error(`[Assignment] adhoc pickup for ${r.id} failed:`, e?.message) }
  }
}

// ─── SAFETY SWEEP — called by the 5-minute reconciler ────────
// Repairs anything the tick missed, cleans up after ops, and notices
// if the tick itself has stopped.

export async function runAssignmentSweep(): Promise<void> {
  if (switchedOff('ASSIGNMENT_ENGINE')) return   // Build 28: default on
  // Read-only under the master switch alone, same as the tick.
  if (switchedOff('ASSIGNMENT_ADHOC') &&
      switchedOff('ASSIGNMENT_SCHEDULED')) return

  // 1. Ops scheduled a driver while offers were out -> ops always wins.
  try {
    const overridden = rowsOf(await db.execute(sql`
      select distinct o.booking_id
        from assignment_offers o
        join bookings b on b.id = o.booking_id
       where o.status = 'pending'
         and (b.driver_id is not null
              or b.status in ('assigned','confirmed','completed','cancelled'))
    `))
    for (const r of overridden) {
      await db.execute(sql`
        update assignment_offers set status='superseded', responded_at=now()
         where booking_id = ${r.booking_id}::uuid and status = 'pending'
      `)
      await db.execute(sql`
        update bookings set awaiting_driver_since = null
         where id = ${r.booking_id}::uuid
           and awaiting_driver_since is not null
           and status = 'scheduled'
      `)
      console.log(`[Assignment] ops override — cleared offers on ${r.booking_id}`)
    }
  } catch (e: any) { console.error('[Assignment] override repair failed:', e?.message) }

  // 2. A trip that has a driver again must be able to alert a SECOND
  //    time if that driver also falls through.
  try {
    await db.execute(sql`
      update bookings set ops_alerted_at = null
       where ops_alerted_at is not null
         and driver_id is not null
         and status = 'scheduled'
    `)
  } catch (e: any) { console.error('[Assignment] alert-marker reset failed:', e?.message) }

  // 3. Anything still waiting with no live offer and no resolution.
  try { await pickUpReleasedTrips() }
  catch (e: any) { console.error('[Assignment] stranded sweep failed:', e?.message) }

  // 3b. A trip whose pickup time arrived while it was still looking for
  //     a driver. Nothing else covers this — never let it pass silently.
  try {
    const missed = rowsOf(await db.execute(sql`
      select id from bookings
       where awaiting_driver_since is not null
         and driver_id is null
         and company_id is null
         and ops_alerted_at is null
         and status not in ('assigned','confirmed','completed','cancelled','reset')
         and scheduled_for <= now()
       limit 25
    `))
    for (const r of missed) await escalateToOps(r.id, 'pickup time passed with no driver')
  } catch (e: any) { console.error('[Assignment] missed-pickup sweep failed:', e?.message) }

  // 4. Is the 10-second tick alive? If offers are sitting well past
  //    their expiry, it is not, and nothing else would ever say so.
  try {
    const dead = rowsOf(await db.execute(sql`
      select count(*)::int as n from assignment_offers
       where status = 'pending' and expires_at < now() - interval '5 minutes'
    `))[0]
    if (dead?.n > 0) {
      console.error(`[Assignment] TICK APPEARS DEAD — ${dead.n} offer(s) expired over 5 min ago. ` +
                    `The trip health query will show this as ENGINE STALLED.`)
    }
  } catch (e: any) { console.error('[Assignment] heartbeat check failed:', e?.message) }
}

// ─── DOUBLE-BOOKING SCAN — 02:30 Dubai ───────────────────────
// The auto-book puts the main driver on every trip without checking
// clashes. This finds them across the whole horizon so ops can move a
// schedule days ahead instead of discovering it at 17:00.
// Read-only: it changes nothing, it just tells you.

export async function runClashScan(): Promise<void> {
  const clashes = rowsOf(await db.execute(sql`
    select a.booking_ref as ref_a, b.booking_ref as ref_b,
           d.name as driver_name, a.scheduled_for
      from bookings a
      join bookings b
        on b.driver_id = a.driver_id
       and b.id > a.id
       and b.status not in ('completed','cancelled','reset')
       and b.scheduled_for > now()
       and b.scheduled_for > a.scheduled_for - (${CLASH_MINUTES} || ' minutes')::interval
       and b.scheduled_for < a.scheduled_for + (${CLASH_MINUTES} || ' minutes')::interval
      join drivers d on d.id = a.driver_id
     where a.driver_id is not null
       and a.status not in ('completed','cancelled','reset')
       and a.scheduled_for > now()
     order by a.scheduled_for
     limit 30
  `))

  if (!clashes.length) {
    console.log('[Assignment] clash scan — none')
    return
  }

  console.warn(
    `[Assignment] clash scan — ${clashes.length} double-booking(s):\n` +
    clashes.map((c: any) =>
      `  ${dubai(c.scheduled_for)} — ${c.driver_name}: ${c.ref_a} + ${c.ref_b}`).join('\n'))
  // TODO: write these into driver_conflicts so they land in the Command
  // Center's Dispatch queue. Needs that table's columns.
}

// ─── "NEEDS ATTENTION" DIGEST — 21:00 and 06:00 Dubai ────────
// One message, not one per trip.
//   • trips in the next 24h with no driver at all
//   • trips whose 17:00 gate has passed and are still unconfirmed
//     (only once the gate is switched on — before that every trip is
//      unconfirmed and the list would be meaningless)

export async function runUnscheduledDigest(): Promise<void> {
  const noDriver = rowsOf(await db.execute(sql`
    select booking_ref, scheduled_for
      from bookings
     where driver_id is null
       and company_id is null
       and (booking_type is null or booking_type = 'routine')
       and status not in ('cancelled','completed','reset')
       and scheduled_for > now()
       and scheduled_for < now() + interval '24 hours'
     order by scheduled_for
     limit 30
  `))

  let overdue: any[] = []
  if (!switchedOff('ASSIGNMENT_SCHEDULED')) {   // Build 28: default on
    // "Past its deadline" is a property of the trip, not of the clock
    // right now — otherwise the 06:00 run could never report anything.
    // A trip is overdue when its own 17:00 gate has already passed.
    overdue = rowsOf(await db.execute(sql`
      select booking_ref, scheduled_for
        from bookings
       where status = 'scheduled'
         and driver_id is not null
         and scheduled_for > now()
         and now() > (
           ((scheduled_for at time zone 'Asia/Dubai')::date - 1)
             + time '17:00'
         ) at time zone 'Asia/Dubai'
       order by scheduled_for
       limit 30
    `))
  }

  if (!noDriver.length && !overdue.length) {
    console.log('[Assignment] digest — nothing needs attention')
    return
  }

  if (noDriver.length) {
    console.warn(`[Assignment] ${noDriver.length} trip(s) in the next 24h with no driver:\n` +
      noDriver.map((r: any) => `  ${r.booking_ref} — ${dubai(r.scheduled_for)}`).join('\n'))
  }
  if (overdue.length) {
    console.warn(`[Assignment] ${overdue.length} trip(s) past the 5 PM deadline, still unconfirmed:\n` +
      overdue.map((r: any) => `  ${r.booking_ref} — ${dubai(r.scheduled_for)}`).join('\n'))
  }
}
