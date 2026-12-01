// ============================================================
// GOZY - WAIT & NO-SHOW CHARGES (Build 27, 7 Oct 2026)
// File: apps/api/src/billing/wait-charges.ts   (NEW)
//
// The Rulebook charges the customer for making the driver wait. Until now
// the minutes were recorded (wait_charged_mins) but no ride was ever taken
// from the balance. This worker closes that gap - numbers only, no messages.
//
//   PICKUP   free 10 min, then 0.5 ride, once.        clock = later of booked time / arrival
//   STOP     free 5 min,  then 0.5 ride, once per stop. clock = stop arrival
//   NO-SHOW  driver closed the trip as no-show -> total 1.0 ride
//            (0.5 more if the pickup 0.5 was already taken)
//   LATE     driver arrived 15+ min after the booked time -> no pickup / no-show charge
//
// Where "once" is remembered (no table changes):
//   pickup  -> one incidents row, type 'wait_charged_pickup' (level 4, resolved)
//   stop    -> stops.rides_penalty (existing column, 0 -> 0.5)
//   no-show -> one incidents row, type 'no_show_billed'  (level 4, resolved)
// Every charge runs in one transaction under a Postgres advisory lock, so two
// API tasks (rolling deploy) can never charge the same thing twice.
//
// ride-complete.ts adds these charges to the trip's final rides_deducted but
// does NOT deduct them again - they were taken live, here.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

// Commute B1 (28 Oct 2026): a wait charge is ½ TOKEN (1 token = 1 ride).
// Written inside the caller's transaction: balance first (rides_remaining
// follows through the DB trigger), then one token_ledger row.
async function takeTokens(run: (q: ReturnType<typeof sql>) => Promise<unknown[]>, subscriberId: string, bookingId: string,
  amount: number, reason: 'wait_pickup' | 'wait_stop' | 'no_show', note: string): Promise<void> {
  await run(sql`select set_config('gozy.ledger', '1', true)`)   // this transaction writes its own ledger row
  const rows = await run(sql`
    with b as (select coalesce(tokens_remaining, 0) as before from subscribers where id = ${subscriberId}::uuid for update)
    update subscribers s set tokens_remaining = greatest(0, coalesce(s.tokens_remaining, 0) - ${amount})
      from b
     where s.id = ${subscriberId}::uuid
     returning s.tokens_remaining, b.before`)
  const r0 = (rows as any[])?.[0]
  if (!r0) return
  const after = Number(r0.tokens_remaining ?? 0), before = Number(r0.before ?? 0)
  if (after === before) return                       // nothing was taken (already at 0)
  await run(sql`
    insert into token_ledger (subscriber_id, booking_id, delta, balance_after, reason, note, created_by)
    values (${subscriberId}::uuid, ${bookingId}::uuid, ${after - before}, ${after}, ${reason}, ${note}, 'wait-charges')`)
}

const TICK_MS            = 30_000
const WAIT_CHARGE        = 0.5
const NO_SHOW_TOTAL      = 1.0
const LATE_GRACE_MIN     = 15      // driver this late -> customer owes nothing for waiting
const LOOKBACK_LIVE      = '6 hours' // a live wait never spans longer than this
const LOOKBACK_NOSHOW    = '2 days'  // no-show closes are billed once, within this window
const QUERY_LIMIT_MS     = 8000

export const INC_PICKUP  = 'wait_charged_pickup'
export const INC_NOSHOW  = 'no_show_billed'
export const INC_STOP    = 'wait_charged_stop'

function rowsOf<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[]
  const r = (res as { rows?: unknown })?.rows
  return Array.isArray(r) ? (r as T[]) : []
}

// Every statement here has a hard timeout; a stuck query can never hold a
// connection for good (same guard as push/notifier.ts).
async function tx<T>(what: string, fn: (run: (q: ReturnType<typeof sql>) => Promise<unknown[]>) => Promise<T>): Promise<T | null> {
  try {
    return await db.transaction(async (t) => {
      await t.execute(sql`set local statement_timeout = ${sql.raw(String(QUERY_LIMIT_MS))}`)
      return fn(async (q) => rowsOf(await t.execute(q)))
    })
  } catch (e) {
    console.error(`[wait-charges] ${what}: ${(e as Error).message}`)
    return null
  }
}

interface PickupRow { id: string; subscriber_id: string; driver_id: string | null; booking_ref: string | null; waited_min: number }
interface StopRow   { stop_id: string; sequence: number; booking_id: string; subscriber_id: string; driver_id: string | null; booking_ref: string | null; waited_min: number }
interface NoShowRow { id: string; subscriber_id: string; driver_id: string | null; booking_ref: string | null; late: boolean }

// ─── 1. PICKUP WAIT ──────────────────────────────────────────
// Clock starts at the later of booked time and driver arrival. The wait ends
// when the passenger boards (journey_started_at) or now. Charged once the wait
// is past the free minutes - even if boarding happened between two ticks.
async function pickupCharges(): Promise<number> {
  const due = await tx('read pickup waits', (run) => run(sql`
      with cfg as (select gozy_config_num('pickup_wait_free_mins', 10)::int as free_min)
      select b.id, b.subscriber_id, b.driver_id, b.booking_ref,
             floor(extract(epoch from (coalesce(b.journey_started_at, now())
                    - greatest(b.arrived_at, coalesce(b.scheduled_for, b.arrived_at)))) / 60.0)::int as waited_min
        from bookings b, cfg
       where b.status in ('assigned','confirmed')
         and b.completed_at is null
         and b.subscriber_id is not null
         and b.arrived_at is not null
         and b.arrived_at > now() - ${sql.raw(`interval '${LOOKBACK_LIVE}'`)}
         -- driver 15+ min late: the customer owes nothing for waiting
         and b.arrived_at <= coalesce(b.scheduled_for, b.arrived_at) + make_interval(mins => ${LATE_GRACE_MIN}::int)
         -- past the free window
         and coalesce(b.journey_started_at, now())
             >= greatest(b.arrived_at, coalesce(b.scheduled_for, b.arrived_at)) + make_interval(mins => cfg.free_min)
         and not exists (select 1 from incidents i where i.booking_id = b.id and i.type = ${INC_PICKUP})
       order by b.arrived_at
       limit 50`)) as PickupRow[] | null
  if (!due || !due.length) return 0

  let n = 0
  for (const b of due) {
    const ok = await tx(`charge pickup wait ${b.booking_ref}`, async (run) => {
      // One lock per trip, shared with the no-show bill, so pickup 0.5 and
      // no-show 1.0 can never be taken at the same moment by two tasks.
      await run(sql`select pg_advisory_xact_lock(hashtext(${'bill:' + b.id}))`)
      const again = await run(sql`
        select 1 from bookings b
         where b.id = ${b.id}::uuid
           and b.status in ('assigned','confirmed') and b.completed_at is null
           and not exists (select 1 from incidents i where i.booking_id = b.id and i.type in (${INC_PICKUP}, ${INC_NOSHOW}))
         limit 1`)
      if (!again.length) return false                                  // charged already, or trip moved on
      await run(sql`
        insert into incidents (booking_id, driver_id, subscriber_id, type, level, title, status, resolved_at, resolved_by)
        values (${b.id}::uuid, ${b.driver_id}::uuid, ${b.subscriber_id}::uuid, ${INC_PICKUP}, 4,
                ${`WAIT CHARGE — ${WAIT_CHARGE} ride, passenger kept the driver waiting ${b.waited_min} min at pickup (${b.booking_ref ?? '?'})`},
                'resolved', now(), 'wait-charges')`)
      await takeTokens(run, b.subscriber_id, b.id, WAIT_CHARGE, 'wait_pickup', `waited ${b.waited_min} min at pickup`)
      return true
    })
    if (ok) { n++; console.log(`[wait-charges] pickup ${b.booking_ref}: ${WAIT_CHARGE} token after ${b.waited_min} min`) }
  }
  return n
}

// ─── 2. STOP WAIT ────────────────────────────────────────────
// Clock starts when the driver confirms arrival at the stop; ends at departure
// or now. stops.rides_penalty is the once-only marker (0 -> 0.5), claimed
// atomically so two tasks cannot both charge.
async function stopCharges(): Promise<number> {
  const due = await tx('read stop waits', (run) => run(sql`
      with cfg as (select gozy_config_num('stop_wait_free_mins', 5)::int as free_min)
      select s.id as stop_id, s.sequence, b.id as booking_id, b.subscriber_id, b.driver_id, b.booking_ref,
             floor(extract(epoch from (coalesce((s.departure_at at time zone 'utc'), now())
                    - (s.stop_confirmed_at at time zone 'utc'))) / 60.0)::int as waited_min
        from stops s
        join bookings b on b.id = s.booking_id, cfg
       where b.status in ('assigned','confirmed')
         and b.journey_started_at is not null
         and b.completed_at is null
         and b.subscriber_id is not null
         and s.sequence >= 0
         and s.stop_confirmed_at is not null
         and (s.stop_confirmed_at at time zone 'utc') > now() - ${sql.raw(`interval '${LOOKBACK_LIVE}'`)}
         and coalesce((s.departure_at at time zone 'utc'), now())
             >= (s.stop_confirmed_at at time zone 'utc') + make_interval(mins => cfg.free_min)
         and coalesce(s.rides_penalty, 0) = 0
       order by s.stop_confirmed_at
       limit 50`)) as StopRow[] | null
  if (!due || !due.length) return 0

  let n = 0
  for (const s of due) {
    const ok = await tx(`charge stop wait ${s.booking_ref}#${s.sequence}`, async (run) => {
      const claimed = await run(sql`
        update stops set rides_penalty = ${WAIT_CHARGE}
         where id = ${s.stop_id}::uuid and coalesce(rides_penalty, 0) = 0
           and exists (select 1 from bookings b where b.id = stops.booking_id
                        and b.status in ('assigned','confirmed') and b.completed_at is null)
         returning id`)
      if (!claimed.length) return false                                // already charged
      await run(sql`
        insert into incidents (booking_id, driver_id, subscriber_id, type, level, title, status, resolved_at, resolved_by)
        values (${s.booking_id}::uuid, ${s.driver_id}::uuid, ${s.subscriber_id}::uuid, ${INC_STOP}, 4,
                ${`WAIT CHARGE — ${WAIT_CHARGE} ride, passenger kept the driver waiting ${s.waited_min} min at stop ${s.sequence} (${s.booking_ref ?? '?'})`},
                'resolved', now(), 'wait-charges')`)
      await takeTokens(run, s.subscriber_id, s.booking_id, WAIT_CHARGE, 'wait_stop', `waited ${s.waited_min} min at stop ${s.sequence}`)
      return true
    })
    if (ok) { n++; console.log(`[wait-charges] stop ${s.booking_ref}#${s.sequence}: ${WAIT_CHARGE} token after ${s.waited_min} min`) }
  }
  return n
}

// ─── 3. NO-SHOW ──────────────────────────────────────────────
// driver_abort_trip (Supabase) already sets status = cancelled, rides_deducted = 1
// and writes the 'no_show_closed' incident - but never touches the balance.
// Here: total 1.0 ride, minus the 0.5 already taken at minute 11. A driver who
// arrived 15+ min late earns the customer no charge at all.
async function noShowCharges(): Promise<number> {
  const due = await tx('read no-shows', (run) => run(sql`
      select b.id, b.subscriber_id, b.driver_id, b.booking_ref,
             (b.arrived_at is not null and b.scheduled_for is not null
              and b.arrived_at > b.scheduled_for + make_interval(mins => ${LATE_GRACE_MIN}::int)) as late
        from bookings b
       where b.status = 'cancelled'
         and b.subscriber_id is not null
         -- anchored on the no-show incident itself, not on updated_at
         and exists     (select 1 from incidents i where i.booking_id = b.id and i.type = 'no_show_closed'
                            and i.created_at > now() - ${sql.raw(`interval '${LOOKBACK_NOSHOW}'`)})
         and not exists (select 1 from incidents i where i.booking_id = b.id and i.type = ${INC_NOSHOW})
       order by b.updated_at
       limit 50`)) as NoShowRow[] | null
  if (!due || !due.length) return 0

  let n = 0
  for (const b of due) {
    const total = b.late ? 0 : NO_SHOW_TOTAL
    let   already = 0
    let   take    = 0
    const ok = await tx(`bill no-show ${b.booking_ref}`, async (run) => {
      await run(sql`select pg_advisory_xact_lock(hashtext(${'bill:' + b.id}))`)   // same key as the pickup charge
      const again = await run(sql`select 1 from incidents where booking_id = ${b.id}::uuid and type = ${INC_NOSHOW} limit 1`)
      if (again.length) return false
      // Re-read under the lock: the pickup 0.5 may have landed a moment ago.
      const pc = await run(sql`select 1 from incidents where booking_id = ${b.id}::uuid and type = ${INC_PICKUP} limit 1`)
      already = pc.length ? WAIT_CHARGE : 0
      take    = Math.max(0, total - already)
      await run(sql`
        insert into incidents (booking_id, driver_id, subscriber_id, type, level, title, status, resolved_at, resolved_by)
        values (${b.id}::uuid, ${b.driver_id}::uuid, ${b.subscriber_id}::uuid, ${INC_NOSHOW}, 4,
                ${b.late
                  ? `NO-SHOW — no charge, driver arrived ${LATE_GRACE_MIN}+ min late (${b.booking_ref ?? '?'})`
                  : `NO-SHOW — ${total} ride total (${take} taken now, ${already} taken while waiting) (${b.booking_ref ?? '?'})`},
                'resolved', now(), 'wait-charges')`)
      if (take > 0) {
        await takeTokens(run, b.subscriber_id, b.id, take, 'no_show', `no-show, ${total} total`)
      }
      // The trip row shows what was really charged for it, in total.
      await run(sql`
        update bookings
           set rides_deducted = ${total.toFixed(1)},
               balance_deducted_at = coalesce(balance_deducted_at, now()),
               updated_at = now()
         where id = ${b.id}::uuid`)
      return true
    })
    if (ok) { n++; console.log(`[wait-charges] no-show ${b.booking_ref}: ${total} ride total, ${take} taken now`) }
  }
  return n
}

// ─── THE TICK ────────────────────────────────────────────────
let running = false
async function tick(): Promise<void> {
  if (running) return            // never two ticks at once in one process
  running = true
  try {
    const a = await pickupCharges()
    const b = await stopCharges()
    const c = await noShowCharges()
    if (a + b + c > 0) console.log(`[wait-charges] tick: pickup ${a}, stop ${b}, no-show ${c}`)
  } catch (e) {
    console.error('[wait-charges] tick failed:', (e as Error).message)
  } finally {
    running = false
  }
}

export function registerWaitCharges(): void {
  void tick()
  setInterval(() => { void tick() }, TICK_MS)
  console.log('[wait-charges] started - pickup / stop / no-show charges every 30s')
}
