// ============================================================
// GOZY — ROUTINE / SCHEDULE CREATION
// File: apps/api/src/dispatch/schedule-create.ts   (NEW)
//
// Creates the PLAN (group + templates/occurrences). Called by the
// confirm-button handler after the customer taps Confirm. Raw SQL
// (these tables are outside the Drizzle schema).
//
// Group + templates/occurrences are created in ONE transaction, so a
// partial failure can never leave an orphaned ACTIVE group that would
// generate trips on its own. The generator runs AFTER commit (it's
// idempotent — safe to retry, safe to skip).
//
// Result access via rowsOf() (postgres-js returns arrays, not {rows}).
// ============================================================

import { db } from '@gozy/db';
import { sql } from 'drizzle-orm';
import { dubaiToUtc } from './schedule-time';
import { runGenerator } from './schedule-generator';
import { materializeDue } from './schedule-reconciler';

function rowsOf(res: any): any[] {
  return res?.rows ?? (Array.isArray(res) ? res : []);
}

// recurring_bookings has two legacy NOT-NULL columns the generator never
// reads (slot_code, recurrence_rule). We fill both with valid, unique
// values so the insert satisfies the constraints. 0=Sun … 6=Sat → iCal day.
const RRULE_DOW = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export interface RoutineLegInput { timeHHMM: string; waypoints: unknown; daysOfWeek?: number[]; }   // B2: a leg may run on fewer days ("no Friday evening")
export interface CreateRoutineInput {
  subscriberId: string;
  daysOfWeek: number[];           // 0=Sun … 6=Sat
  legs: RoutineLegInput[];
  label?: string;
  startYMD?: string;              // first day it may run (YYYY-MM-DD); null = next matching day
  ridesThrough?: string;          // B3 commute: rides only up to this day (the first week's last day)
}

export async function createRoutine(input: CreateRoutineInput): Promise<{ groupRef: string; templates: number }> {
  const { subscriberId, daysOfWeek, legs, label, startYMD, ridesThrough } = input;
  if (!daysOfWeek.length || !legs.length) throw new Error('createRoutine: need at least one day and one leg');

  let groupRef = '';
  let templates = 0;
  await db.transaction(async (tx: any) => {
    const g = rowsOf(await tx.execute(sql`
      insert into schedule_groups (group_type, subscriber_id, label, start_date, rides_through)
      values ('routine', ${subscriberId}::uuid, ${label ?? null}, ${startYMD ?? null}::date, ${ridesThrough ?? null}::date)
      returning group_ref
    `))[0];
    groupRef = g.group_ref;

    for (const dow of daysOfWeek) {
      for (const leg of legs) {
        if (leg.daysOfWeek && !leg.daysOfWeek.includes(dow)) continue   // B2: this leg's own days
        // Unique per (group, day, time); group_ref is globally unique so
        // slot_code can never collide across subscribers or re-creations.
        const slotCode = `${groupRef}-${dow}-${leg.timeHHMM}`;
        const recurrenceRule = `FREQ=WEEKLY;BYDAY=${RRULE_DOW[dow] ?? 'MO'}`;
        await tx.execute(sql`
          insert into recurring_bookings
            (subscriber_id, slot_code, recurrence_rule, day_of_week, pickup_time, waypoints, status, group_ref)
          values
            (${subscriberId}::uuid, ${slotCode}, ${recurrenceRule}, ${dow}, ${leg.timeHHMM},
             ${JSON.stringify(leg.waypoints)}::jsonb, 'active', ${groupRef})
        `);
        templates++;
      }
    }
    if (!templates) throw new Error('createRoutine: no ride on any day')   // never an empty plan
  });

  try { await runGenerator(14); } catch (e: any) { console.error('[ScheduleCreate] post-create generate failed (nightly will catch up):', e?.message); }
  // Materialize the full horizon so all trips appear right after confirm
  // (assigned to their main driver). Fire-and-forget so the green card isn't
  // delayed; the 5-min reconciler catches up, and concurrent runs are safe
  // (FOR UPDATE SKIP LOCKED + unique occurrence index).
  void materializeDue().catch((e: any) => console.error('[ScheduleCreate] post-create materialize failed (reconciler will catch up):', e?.message));
  console.log(`[ScheduleCreate] routine ${groupRef} — ${templates} template(s)`);
  return { groupRef, templates };
}

export interface ScheduleLegInput { timeHHMM: string; waypoints: unknown; }
export interface CreateScheduleInput {
  subscriberId: string;
  dateYMD: string;
  legs: ScheduleLegInput[];
  label?: string;
}

export async function createSchedule(input: CreateScheduleInput): Promise<{ groupRef: string; occurrences: number }> {
  const { subscriberId, dateYMD, legs, label } = input;
  if (!legs.length) throw new Error('createSchedule: need at least one leg');

  let groupRef = '';
  let occurrences = 0;
  await db.transaction(async (tx: any) => {
    const g = rowsOf(await tx.execute(sql`
      insert into schedule_groups (group_type, subscriber_id, label)
      values ('schedule', ${subscriberId}::uuid, ${label ?? null})
      returning group_ref
    `))[0];
    groupRef = g.group_ref;

    for (const leg of legs) {
      const pickupAt = dubaiToUtc(dateYMD, leg.timeHHMM);
      const r = rowsOf(await tx.execute(sql`
        insert into schedule_occurrences (group_ref, subscriber_id, pickup_at, waypoints)
        values (${groupRef}, ${subscriberId}::uuid, ${pickupAt.toISOString()}::timestamptz, ${JSON.stringify(leg.waypoints)}::jsonb)
        on conflict (group_ref, pickup_at) do nothing
        returning id
      `));
      if (r.length) occurrences++;
    }
  });

  // Materialize this day's trips so they appear right after confirm (assigned
  // to the main driver). Fire-and-forget; the reconciler catches up, and
  // concurrent runs are safe (FOR UPDATE SKIP LOCKED + unique occurrence index).
  void materializeDue().catch((e: any) => console.error('[ScheduleCreate] post-create materialize failed (reconciler will catch up):', e?.message));
  console.log(`[ScheduleCreate] schedule ${groupRef} — ${occurrences} occurrence(s) on ${dateYMD}`);
  return { groupRef, occurrences };
}
