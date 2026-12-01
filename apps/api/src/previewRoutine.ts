// ============================================================
// GOZY — PREVIEW ROUTINE / SCHEDULE (yellow confirm card)
// File: apps/api/src/previewRoutine.ts   (NEW)
//
// Called by the preview_routine tool once the AI has a complete
// routine/schedule (days/date + legs with resolved waypoints). Stores
// the spec in pending_schedules and sends the yellow CONFIRM card with
// Confirm / Edit / Cancel buttons. The tap is handled in routineButtons.ts.
// Mirrors preview_booking → pending_bookings for on-demand.
// ============================================================

import { db } from '@gozy/db';
import { sql } from 'drizzle-orm';
import { sendRoutineConfirmCard } from './sendRoutineCard';
import { buildRoutineCardModel, type ScheduleSpec } from './routineCardModel';
import { dubaiToUtc } from './dispatch/schedule-time';

function firstRow(res: any): any | undefined {
  return res?.rows?.[0] ?? (Array.isArray(res) ? res[0] : undefined);
}

export async function previewRoutine(
  subscriberId: string,
  phone: string,
  spec: ScheduleSpec,
): Promise<{ ok: boolean; pending_id?: string; error?: string }> {
  // Basic validation
  if (!spec?.legs?.length) return { ok: false, error: 'need at least one leg' };
  for (const leg of spec.legs) {
    if (!/^\d{2}:\d{2}$/.test(leg.timeHHMM ?? '')) return { ok: false, error: `bad time "${leg.timeHHMM}" (need HH:MM)` };
    if (!Array.isArray(leg.waypoints) || leg.waypoints.length < 2) return { ok: false, error: 'each leg needs a pickup and a drop-off' };
  }
  // Two legs at the exact same minute would collide on the ledger's
  // unique(group_ref, pickup_at) — reject so no leg is silently lost.
  const times = spec.legs.map(l => l.timeHHMM);
  if (new Set(times).size !== times.length) return { ok: false, error: 'two trips share the same time — give each a different pickup time' };
  if (spec.kind === 'routine' && !(spec.daysOfWeek?.length)) return { ok: false, error: 'routine needs at least one weekday' };
  if (spec.kind === 'schedule') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(spec.dateYMD ?? '')) return { ok: false, error: 'schedule needs a date YYYY-MM-DD' };
    // No trip in the past: the last leg of the day must still be ahead.
    const latest = [...times].sort().pop()!;
    if (dubaiToUtc(spec.dateYMD!, latest).getTime() <= Date.now()) {
      return { ok: false, error: 'that day/time has already passed — pick a future time' };
    }
  }

  // Retire any still-open preview for this subscriber (anti-mixing).
  await db.execute(sql`
    update pending_schedules set status='superseded'
    where subscriber_id=${subscriberId}::uuid and status='awaiting_confirmation'
      and not (spec ? 'commute')   -- B2: a waiting commute card is replaced only by a new commute card
  `);

  // Store the spec.
  const row = firstRow(await db.execute(sql`
    insert into pending_schedules (subscriber_id, kind, spec)
    values (${subscriberId}::uuid, ${spec.kind}, ${JSON.stringify(spec)}::jsonb)
    returning id
  `));
  const pendingId: string = row.id;

  // Send the yellow confirm card.
  const model = buildRoutineCardModel(spec, { confirmed: false });
  try {
    await sendRoutineConfirmCard(phone, model, pendingId);
  } catch (e: any) {
    await db.execute(sql`update pending_schedules set status='cancelled' where id=${pendingId}::uuid`);
    return { ok: false, error: `could not send card: ${e?.message}` };
  }
  return { ok: true, pending_id: pendingId };
}
