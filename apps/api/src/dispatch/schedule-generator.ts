// ============================================================
// GOZY — SCHEDULE GENERATOR
// File: apps/api/src/dispatch/schedule-generator.ts   (NEW)
//
// Fills the occurrence ledger for ROUTINES on a rolling horizon.
// Idempotent: unique(group_ref, pickup_at) + ON CONFLICT DO NOTHING.
// One-day SCHEDULES insert their own occurrences at create time
// (schedule-create.ts), so this handles routines only.
//
// Dubai→UTC done in SQL via AT TIME ZONE 'Asia/Dubai' (UAE = UTC+4,
// no DST). Count via RETURNING + rowsOf (postgres-js has no rowCount).
//
// B3 (1 Nov 2026):
//   • COMMUTE plans (label 'commute') get rides only up to rides_through —
//     the last day of the newest week with a green card (commute/week.ts).
//     No green card → no rides; the 14-day horizon does not apply to them.
//   • A template is used only on the days it is valid (valid_from / valid_to):
//     a change "from next week" never touches this week's rides.
//   • Commute plans: no ride after the package's last day (a verified renewal counts), none on a public holiday.
// ============================================================

import { db } from '@gozy/db';
import { sql } from 'drizzle-orm';

const DEFAULT_HORIZON_DAYS = 14;

function rowsOf(res: any): any[] {
  return res?.rows ?? (Array.isArray(res) ? res : []);
}

export async function runGenerator(horizonDays: number = DEFAULT_HORIZON_DAYS, groupRef: string | null = null): Promise<{ inserted: number }> {
  const res = await db.execute(sql`
    insert into schedule_occurrences (group_ref, subscriber_id, template_id, pickup_at, waypoints)
    select
      rb.group_ref,
      rb.subscriber_id,
      rb.id,
      ((d::date + rb.pickup_time::time) at time zone 'Asia/Dubai') as pickup_at,
      rb.waypoints
    from recurring_bookings rb
    join schedule_groups g
      on g.group_ref = rb.group_ref
     and g.group_type = 'routine'
     and g.status = 'active'
    left join subscribers s on s.id = rb.subscriber_id
    cross join generate_series(
      current_date,
      current_date + ((${horizonDays} - 1) || ' days')::interval,
      interval '1 day'
    ) d
    where rb.status = 'active'
      and rb.group_ref is not null
      and (${groupRef}::text is null or rb.group_ref = ${groupRef})
      and rb.day_of_week is not null
      and rb.pickup_time is not null
      and extract(dow from d) = rb.day_of_week
      and ((d::date + rb.pickup_time::time) at time zone 'Asia/Dubai') > now()
      and d::date >= coalesce(g.start_date, current_date)
      and (g.label is distinct from 'commute' or (g.rides_through is not null and d::date <= g.rides_through))
      and (rb.valid_from is null or d::date >= rb.valid_from)
      and (rb.valid_to is null or d::date <= rb.valid_to)
      -- commute plans: never on a public holiday, never after the package (a verified renewal counts)
      and (g.label is distinct from 'commute' or not exists (select 1 from public_holidays h where h.day = d::date))
      and (g.label is distinct from 'commute' or s.package_expiry is null or d::date <= s.package_expiry
           or exists (select 1 from checkout_sessions cs where cs.subscriber_id = s.id and cs.status = 'verified' and cs.valid_until >= d::date))
      and not (
        g.pause_from is not null and g.pause_until is not null
        and d::date between g.pause_from and g.pause_until
      )
    on conflict (group_ref, pickup_at) do nothing
    returning id
  `);
  const inserted = rowsOf(res).length;
  console.log(`[ScheduleGenerator] horizon +${horizonDays}d — ${inserted} new occurrence(s)`);
  return { inserted };
}
