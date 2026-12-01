// ============================================================
// GOZY - PUSH EVENTS (Build 26, 6 Oct 2026)
// File: apps/api/src/push/events.ts   (NEW)
//
// Two things that happen to a trip and must reach the driver's phone at once:
//
//   onDriverAssigned(bookingId)   a trip now has a driver   -> "New trip / schedule / routine"
//   onBookingCancelled(bookingId) a trip was cancelled      -> "Trip cancelled"
//
// Called from the places where those things already happen. Every call is
// fire-and-forget and swallows its own errors: a push that cannot be sent must
// NEVER break a booking, a cancel, or an HTTP response.
//
// Everything is read back from the database at the moment of the call - the
// caller only passes the id. That is what lets one function serve every path
// (ops in the command center, the AI's assign_driver tool, the schedule
// generator): they all end up in the same booking row.
//
// Dedupe is the same ledger the notifier uses (gozy_push_log). A schedule or
// routine is one push per driver per group, however many child trips it has
// and however many times the generator runs. A single trip is one push per
// driver per trip. A cancel is one push per trip.
//
// Writes: only gozy_push_log rows. Nothing else is ever changed here.
// ============================================================

import { db } from './db';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { pushIsConfigured } from './fcm';
import {
  pushTripAssigned,
  pushScheduleAssigned,
  pushRoutineAssigned,
  pushTripCancelled,
} from './messages';

function rowsOf<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[];
  const r = (res as { rows?: unknown })?.rows;
  return Array.isArray(r) ? (r as T[]) : [];
}

const QUERY_LIMIT_MS = 8000;

// Same hard-timeout wrapper as notifier.q: no query here can ever hold a
// connection for good.
async function q<T>(what: string, query: SQL): Promise<T[] | null> {
  try {
    return await db.transaction(async (tx: { execute: (x: SQL) => Promise<unknown> }) => {
      await tx.execute(sql`set local statement_timeout = ${sql.raw(String(QUERY_LIMIT_MS))}`);
      return rowsOf<T>(await tx.execute(query));
    });
  } catch (e) {
    console.error(`[push-events] ${what}: ${(e as Error).message}`);
    return null;
  }
}

async function claim(bookingId: string | null, driverId: string, kind: string): Promise<boolean> {
  const rows = await q<unknown>('could not claim', sql`
      insert into gozy_push_log (booking_id, driver_id, kind)
      values (${bookingId}::uuid, ${driverId}::uuid, ${kind})
      on conflict do nothing
      returning 1`);
  if (rows === null) return false;        // cannot tell -> do not send (never double)
  return rows.length > 0;
}

async function release(bookingId: string | null, driverId: string, kind: string): Promise<void> {
  await q('could not release', sql`
      delete from gozy_push_log
       where coalesce(booking_id, '00000000-0000-0000-0000-000000000000'::uuid)
             = coalesce(${bookingId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
         and driver_id = ${driverId}::uuid
         and kind = ${kind}`);
}

// A trip in any of these states is over. Never tell a driver about it.
const DEAD = ['completed', 'cancelled', 'reset', 'active', 'no_show', 'expired', 'failed'];

interface BookingRow {
  id:            string;
  booking_ref:   string | null;
  driver_id:     string | null;
  status:        string | null;
  scheduled_for: string | null;
  group_ref:     string | null;
  declined:      boolean;
  accepted_offer: boolean;   // this driver got here by ACCEPTING an offer
}

async function readBooking(bookingId: string): Promise<BookingRow | null> {
  const rows = await q<BookingRow>('could not read the booking', sql`
      select b.id, b.booking_ref, b.driver_id, b.status, b.scheduled_for, b.group_ref,
             b.plan_reason,
             (b.driver_id is not null
              and b.driver_id = any(coalesce(b.declined_by, '{}'::uuid[]))) as declined,
             exists (select 1 from assignment_offers o
                      where o.booking_id = b.id
                        and o.driver_id = b.driver_id
                        and o.status = 'accepted') as accepted_offer
        from bookings b
       where b.id = ${bookingId}::uuid
       limit 1`);
  return rows?.[0] ?? null;
}

// ─── A TRIP GOT A DRIVER ─────────────────────────────────────

export function onDriverAssigned(bookingId: string): void {
  void notifyAssigned(bookingId).catch((e) =>
    console.error('[push-events] onDriverAssigned failed:', (e as Error).message));
}

async function notifyAssigned(bookingId: string): Promise<void> {
  if (!pushIsConfigured()) return;
  if (!bookingId) return;

  const b = await readBooking(bookingId);
  if (!b || !b.driver_id || !b.scheduled_for) return;
  if (DEAD.includes(String(b.status ?? ''))) return;
  if (b.declined) return;                                   // he said no to this one
  if (new Date(b.scheduled_for).getTime() <= Date.now()) return;   // already in the past

  const driverId = b.driver_id;

  // He tapped Accept on an offer seconds ago - he already knows. Do not
  // follow his own accept with "New trip for you". Build 28: this now sits
  // BEFORE the group branch too - a backup who accepts ONE released S/RS trip
  // must not be told "New schedule for you - N trips" for a schedule that is
  // not his.
  if (b.accepted_offer) return;

  // P2.5: a ride the commute planner (or ops) placed is pushed PER TRIP ("New
  // trip for you"), never as "New routine — N trips" (a backup with one ride
  // must not be told he has the whole routine). At most one such push per
  // driver per hour — he sees the rest in his schedule.
  if ((b as any).plan_reason && b.group_ref) {
    if (['assigned', 'confirmed'].includes(String(b.status ?? ''))) return;    // he already has / confirmed it
    const perTrip = `assigned_${driverId}`;
    if (!(await claim(b.id, driverId, perTrip))) return;                       // told once per ride per driver
    const hour = new Date().toISOString().slice(0, 13);
    const perHour = `planned_${driverId}_${hour}`;
    if (!(await claim(null, driverId, perHour))) return;                       // the rest of this hour: he sees them in his schedule
    const r = await pushTripAssigned({ driverId, bookingId: b.id, bookingRef: b.booking_ref ?? '', pickupAt: new Date(b.scheduled_for) });
    if (r.sent === 0) { await release(b.id, driverId, perTrip); await release(null, driverId, perHour); }
    return;
  }

  // ── Single trip (A) ──
  // Kind carries the driver id: if ops move the trip from driver A to driver
  // B, B must still get his own "new trip" push even if the ledger index does
  // not include driver_id.
  if (!b.group_ref) {
    const kind = `assigned_${driverId}`;
    if (!(await claim(b.id, driverId, kind))) return;         // already told, or cannot tell
    const r = await pushTripAssigned({
      driverId,
      bookingId:  b.id,
      bookingRef: b.booking_ref ?? '',
      pickupAt:   new Date(b.scheduled_for),
    });
    if (r.sent === 0) {
      await release(b.id, driverId, kind);
      console.warn(`[push-events] assigned ${b.booking_ref}: ${r.reason ?? 'not delivered'}`);
    }
    return;
  }

  // ── Schedule / routine (S / RS): one push per driver per group ──
  // The generator inserts every child trip of a schedule within a few ms, so
  // this function is called once per child, all at the same moment. The
  // ledger (gozy_push_log) is the real lock; this in-memory gate just stops
  // the same process racing itself before the first ledger row is committed.
  const groupRef = b.group_ref;
  const gateKey  = `${driverId}:${groupRef}`;
  if (groupInFlight.has(gateKey)) return;
  groupInFlight.add(gateKey);
  try {
    await notifyGroupAssigned(driverId, groupRef, b.scheduled_for);
  } finally {
    groupInFlight.delete(gateKey);
  }
}

const groupInFlight = new Set<string>();

async function notifyGroupAssigned(driverId: string, groupRef: string, fallbackPickup: string): Promise<void> {
  const kind = `assigned_group_${groupRef}`;
  if (!(await claim(null, driverId, kind))) return;

  // How many trips? The generator inserts the children one by one and we are
  // called after the FIRST one, so counting bookings would say "1 trip".
  // The generator's own plan (schedule_occurrences) already holds every day,
  // so count there; fall back to bookings for groups that have no plan rows
  // (a plain S schedule booked in one go).
  const agg = await q<{ trips: number; first_pickup_at: string | null }>('could not count the group', sql`
      with planned as (
        select count(*)::int as trips, min(o.pickup_at) as first_pickup_at
          from schedule_occurrences o
         where o.group_ref = ${groupRef}
           and o.status in ('pending','materializing','booked')
           and o.pickup_at > now()
      ), booked as (
        select count(*)::int as trips, min(b.scheduled_for) as first_pickup_at
          from bookings b
         where b.group_ref = ${groupRef}
           and b.driver_id = ${driverId}::uuid
           and coalesce(b.status,'') not in ('completed','cancelled','reset','active','no_show','expired','failed')
           and b.scheduled_for > now()
      )
      select greatest(p.trips, k.trips)            as trips,
             least(p.first_pickup_at, k.first_pickup_at) as first_pickup_at
        from planned p, booked k`);
  const trips   = Math.max(1, agg?.[0]?.trips ?? 1);
  const firstAt = agg?.[0]?.first_pickup_at ? new Date(agg[0].first_pickup_at) : new Date(fallbackPickup);

  const isRoutine = groupRef.toUpperCase().startsWith('RS');
  const payload = { driverId, scheduleRef: groupRef, tripCount: trips, firstPickupAt: firstAt };
  const r = isRoutine ? await pushRoutineAssigned(payload) : await pushScheduleAssigned(payload);
  if (r.sent === 0) {
    await release(null, driverId, kind);
    console.warn(`[push-events] assigned group ${groupRef}: ${r.reason ?? 'not delivered'}`);
  }
}

// ─── A TRIP WAS CANCELLED ────────────────────────────────────
// Called AFTER the booking is already 'cancelled'. We read it back, so the
// caller does not need to pass anything but the id.

export function onBookingCancelled(bookingId: string): void {
  void notifyCancelled(bookingId).catch((e) =>
    console.error('[push-events] onBookingCancelled failed:', (e as Error).message));
}

async function notifyCancelled(bookingId: string): Promise<void> {
  if (!pushIsConfigured()) return;
  if (!bookingId) return;

  const b = await readBooking(bookingId);
  if (!b || !b.driver_id || !b.scheduled_for) return;
  if (String(b.status ?? '') !== 'cancelled') return;        // not actually cancelled
  if (b.declined) return;                                      // he had already handed it back
  // A trip that was due more than an hour ago is history - no need to ring.
  if (new Date(b.scheduled_for).getTime() < Date.now() - 60 * 60 * 1000) return;

  // If the DRIVER cancelled it himself (driver_abort_trip writes an incident),
  // do not tell him his own news.
  const own = await q<unknown>('could not read incidents', sql`
      select 1 from incidents i
       where i.booking_id = ${b.id}::uuid
         and i.driver_id = ${b.driver_id}::uuid
         and i.type in ('driver_cancelled','no_show_closed','driver_ended_early')
       limit 1`);
  if (own === null || own.length > 0) return;

  const kind = 'cancelled';
  if (!(await claim(b.id, b.driver_id, kind))) return;
  const r = await pushTripCancelled({
    driverId:   b.driver_id,
    bookingId:  b.id,
    bookingRef: b.booking_ref ?? '',
    pickupAt:   new Date(b.scheduled_for),
    groupRef:   b.group_ref,
  });
  if (r.sent === 0) {
    await release(b.id, b.driver_id, kind);
    console.warn(`[push-events] cancelled ${b.booking_ref}: ${r.reason ?? 'not delivered'}`);
  }
}
