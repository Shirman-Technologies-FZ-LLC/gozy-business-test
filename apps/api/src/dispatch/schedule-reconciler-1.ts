// ============================================================
// GOZY — SCHEDULE RECONCILER + WATCHDOG
// File: apps/api/src/dispatch/schedule-reconciler.ts   (NEW)
//
// The execution guarantee. Runs every 5 minutes:
//   1. Self-heal the near term from templates.
//   2. Recover stuck 'materializing' claims; cancel occurrences of
//      cancelled groups.
//   3. Materialize due occurrences into real bookings — idempotent:
//      claim with SKIP LOCKED, skip anything already booked, and a
//      unique index on bookings.occurrence_id backstops any race so a
//      trip can NEVER be double-booked.
//   4. Watchdog — alert ops only for genuine misses (past pickup, still
//      pending/materializing) and near-term unassigned trips.
//
// Driver assignment is MANUAL (ops). This file never assigns drivers.
// Result access uses rowsOf() because @gozy/db is postgres-js (rows are
// returned as an array, not { rows }).
// ============================================================

import { db } from '@gozy/db';
import { sql } from 'drizzle-orm';
import { sendWhatsAppMessage } from '../whatsapp';
import { runGenerator } from './schedule-generator';
import { handleDriverAssigned } from './reminder-queue';
import { runAssignmentSweep } from './assignment-engine';
import { runPlanPauseSweep } from './plan-pause';

// Bookings are now created EAGERLY across the whole horizon (15 days covers the
// 14-day ledger + a buffer) so the assigned main driver sees the full schedule
// ahead. The reminder CASCADE stays just-in-time (CASCADE_WINDOW_HOURS) so we
// never queue far-future Redis jobs — the driver sees the trip early, the
// customer's T-60/T-15 reminders still fire ~26h before each ride.
const MATERIALIZE_WINDOW_HOURS = 24 * 15;
const CASCADE_WINDOW_HOURS = 26;
const NEAR_TERM_UNASSIGNED_MIN = 90;
const OVERDUE_GRACE_MIN = 5;
const MAX_ATTEMPTS = 5;
const BATCH = 50;

function rowsOf(res: any): any[] {
  return res?.rows ?? (Array.isArray(res) ? res : []);
}

export async function runReconciler(): Promise<void> {
  // 0. PACKAGE BALANCE. Pause routines whose package has run out (cancel the
  //    upcoming trips, freeze the group, tell the member once) and offer a
  //    restart to anyone who has topped up. Runs FIRST so the steps below
  //    never re-create trips for a member who just ran out.
  try { await runPlanPauseSweep(); } catch (e: any) { console.error('[Reconciler] plan-pause sweep failed:', e?.message); }

  // 1. Self-heal the near term straight from templates (idempotent).
  try { await runGenerator(2); } catch (e: any) { console.error('[Reconciler] re-derive failed:', e?.message); }

  // 2a. Recover occurrences stuck in 'materializing' (process died mid-claim).
  try {
    await db.execute(sql`
      update schedule_occurrences set status='pending', updated_at=now()
      where status='materializing' and updated_at < now() - interval '10 minutes'
    `);
  } catch (e: any) { console.error('[Reconciler] stuck recovery failed:', e?.message); }

  // 2b. Cancel occurrences whose group is no longer active (cancelled).
  try {
    await db.execute(sql`
      update schedule_occurrences o set status='cancelled', updated_at=now()
      where o.status in ('pending','materializing')
        and exists (select 1 from schedule_groups g
                    where g.group_ref = o.group_ref and g.status = 'cancelled')
    `);
  } catch (e: any) { console.error('[Reconciler] cancel-cleanup failed:', e?.message); }

  // 3. Materialize.
  try { await materializeDue(); } catch (e: any) { console.error('[Reconciler] materialize failed:', e?.message); }

  // 4. Queue cascades for group trips you assigned a driver to (replaces the
  //    Supabase webhook — picks up manual assignment within ≤5 min).
  try { await queueAssignedCascades(); } catch (e: any) { console.error('[Reconciler] queue-cascades failed:', e?.message); }

  // 5. Watchdog.
  try { await watchdog(); } catch (e: any) { console.error('[Reconciler] watchdog failed:', e?.message); }

  // 6. Assignment safety sweep — repairs anything the 10-second tick missed
  //    and clears the engine's offers when ops schedules a driver by hand.
  //    Does nothing unless ASSIGNMENT_ENGINE=on.
  try { await runAssignmentSweep(); } catch (e: any) { console.error('[Reconciler] assignment sweep failed:', e?.message); }
}

// Any routine/schedule booking that now has a driver but no cascade yet →
// queue it. handleDriverAssigned is idempotent (claims cascade_queued_at once),
// so this can never double-queue.
async function queueAssignedCascades(): Promise<void> {
  // Only NEAR-TERM assigned trips get their reminder cascade queued — even
  // though a trip may be assigned to its main driver up to 15 days early, the
  // customer's T-60/T-15 reminders are queued only within CASCADE_WINDOW_HOURS,
  // so no far-future Redis jobs pile up (keeps Redis light + reliable).
  const rows = rowsOf(await db.execute(sql`
    select id from bookings
    where group_ref is not null
      and driver_id is not null
      and cascade_queued_at is null
      and status in ('scheduled','confirmed','assigned')
      and scheduled_for > now()
      and scheduled_for < now() + (${CASCADE_WINDOW_HOURS} || ' hours')::interval
    order by scheduled_for limit 100
  `));
  for (const r of rows) {
    try { await handleDriverAssigned(r.id); }
    catch (e: any) { console.error(`[Reconciler] cascade for ${r.id} failed:`, e?.message); }
  }
  if (rows.length) console.log(`[Reconciler] queued cascades for ${rows.length} newly-assigned trip(s)`);
}

// stop count from waypoints → rides_declared (matches on-demand: 1.0 + 0.5/stop)
function ridesDeclared(waypoints: any): string {
  const wp = Array.isArray(waypoints) ? waypoints : [];
  const stops = wp.filter((w: any) => String(w?.type ?? '').toLowerCase() === 'stop').length;
  return (1.0 + stops * 0.5).toFixed(1);
}

export async function materializeDue(): Promise<void> {
  // Claim a batch atomically. Only FUTURE, active-group, not-paused,
  // not-already-materialized occurrences are eligible. Pause + active
  // checks are done in SQL (Dubai-date semantics, matching the generator).
  const claimed = await db.execute(sql`
    update schedule_occurrences o
    set status = 'materializing', attempts = attempts + 1, updated_at = now()
    where o.id in (
      select oo.id
      from schedule_occurrences oo
      join schedule_groups g on g.group_ref = oo.group_ref and g.status = 'active'
      where oo.status = 'pending'
        and oo.pickup_at > now()
        and oo.pickup_at < now() + (${MATERIALIZE_WINDOW_HOURS} || ' hours')::interval
        and not exists (select 1 from bookings b where b.occurrence_id = oo.id)
        and not (
          g.pause_from is not null and g.pause_until is not null
          and (oo.pickup_at at time zone 'Asia/Dubai')::date between g.pause_from and g.pause_until
        )
      order by oo.pickup_at
      for update skip locked
      limit ${BATCH}
    )
    returning o.id, o.group_ref, o.subscriber_id, o.pickup_at, o.waypoints, o.attempts
  `);

  const rows = rowsOf(claimed);
  if (!rows.length) return;
  rows.sort((a, b) => new Date(a.pickup_at).getTime() - new Date(b.pickup_at).getTime());

  for (const occ of rows) {
    try {
      // Recovery: a booking may already exist for this occurrence (prior
      // partial run). If so, just relink — never insert a second one.
      const existing = rowsOf(await db.execute(sql`
        select id, booking_ref from bookings where occurrence_id = ${occ.id}::uuid limit 1
      `))[0];
      if (existing) {
        await db.execute(sql`
          update schedule_occurrences set status='booked', booking_id=${existing.id}::uuid,
            child_ref=${existing.booking_ref}, updated_at=now() where id=${occ.id}`);
        continue;
      }

      const pickup = new Date(occ.pickup_at);
      // driver_id defaults to the customer's MAIN driver so the trip is created
      // already assigned (driver sees the 14-day schedule). If they have no main
      // driver, this resolves to NULL and the command center assigns it later.
      const ins = rowsOf(await db.execute(sql`
        insert into bookings
          (subscriber_id, status, booking_type, waypoints, scheduled_for, rides_declared, group_ref, occurrence_id, tracking_token, driver_id)
        values
          (${occ.subscriber_id}::uuid, 'scheduled', 'routine', ${JSON.stringify(occ.waypoints)}::jsonb,
           ${pickup.toISOString()}::timestamptz, ${ridesDeclared(occ.waypoints)}, ${occ.group_ref}, ${occ.id}::uuid, gen_random_uuid(),
           (select main_driver_id from subscribers where id = ${occ.subscriber_id}::uuid))
        returning id, booking_ref
      `))[0];

      await db.execute(sql`
        update schedule_occurrences set status='booked', booking_id=${ins.id}::uuid,
          child_ref=${ins.booking_ref}, updated_at=now() where id=${occ.id}`);
      console.log(`[Reconciler] materialized ${ins.booking_ref} @ ${pickup.toISOString()}`);
    } catch (e: any) {
      // Race lost the unique index? A booking now exists → relink, no dupe.
      const after = rowsOf(await db.execute(sql`
        select id, booking_ref from bookings where occurrence_id = ${occ.id}::uuid limit 1`))[0];
      if (after) {
        await db.execute(sql`
          update schedule_occurrences set status='booked', booking_id=${after.id}::uuid,
            child_ref=${after.booking_ref}, updated_at=now() where id=${occ.id}`);
        continue;
      }
      // Genuine failure: park after too many attempts, else release for retry.
      const dead = (occ.attempts ?? 0) >= MAX_ATTEMPTS;
      console.error(`[Reconciler] materialize failed for ${occ.id} (attempt ${occ.attempts}):`, e?.message);
      await db.execute(sql`
        update schedule_occurrences
        set status=${dead ? 'failed' : 'pending'}, last_error=${String(e?.message ?? e)}, updated_at=now()
        where id=${occ.id}`);
    }
  }
}

async function watchdog(): Promise<void> {
  const opsPhone = process.env.OPS_WHATSAPP_NUMBER;

  // (a) TRUE misses only: past pickup, still not turned into a booking.
  //     Frozen groups are excluded: a routine paused because the package ran
  //     out is MEANT to have unmaterialized rows, and paging ops about them
  //     every 5 minutes would bury the real misses.
  const overdue = rowsOf(await db.execute(sql`
    select o.group_ref, o.pickup_at, o.status
    from schedule_occurrences o
    join schedule_groups g on g.group_ref = o.group_ref
    where o.pickup_at < now() - (${OVERDUE_GRACE_MIN} || ' minutes')::interval
      and o.status in ('pending','materializing','failed')
      and not (
        g.pause_from is not null and g.pause_until is not null
        and (o.pickup_at at time zone 'Asia/Dubai')::date between g.pause_from and g.pause_until
      )
    order by o.pickup_at limit 20
  `));

  // (b) Near-term trips with no driver assigned yet (manual-assign safety).
  const unassigned = rowsOf(await db.execute(sql`
    select booking_ref, scheduled_for
    from bookings
    where group_ref is not null and driver_id is null
      and status not in ('cancelled','completed')
      and scheduled_for < now() + (${NEAR_TERM_UNASSIGNED_MIN} || ' minutes')::interval
      and scheduled_for > now()
    order by scheduled_for limit 20
  `));

  if (opsPhone && overdue.length) {
    try {
      await sendWhatsAppMessage(opsPhone,
        `🚨 SCHEDULE WATCHDOG — ${overdue.length} trip(s) past pickup never materialized:\n` +
        overdue.map((r: any) => `• ${r.group_ref} @ ${r.pickup_at} (${r.status})`).join('\n'));
    } catch (e: any) { console.error('[Reconciler] ops alert (overdue) failed:', e?.message); }
  }
  if (opsPhone && unassigned.length) {
    try {
      await sendWhatsAppMessage(opsPhone,
        `⚠️ ASSIGN DRIVER — ${unassigned.length} routine/schedule trip(s) within ${NEAR_TERM_UNASSIGNED_MIN} min still unassigned:\n` +
        unassigned.map((r: any) => `• ${r.booking_ref} @ ${r.scheduled_for}`).join('\n'));
    } catch (e: any) { console.error('[Reconciler] ops alert (unassigned) failed:', e?.message); }
  }
  if (overdue.length) console.warn(`[Reconciler] WATCHDOG: ${overdue.length} missed, ${unassigned.length} unassigned`);
}
