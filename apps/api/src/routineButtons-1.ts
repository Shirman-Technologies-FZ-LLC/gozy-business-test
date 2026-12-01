// ============================================================
// GOZY — ROUTINE / SCHEDULE CONFIRM BUTTONS
// File: apps/api/src/routineButtons.ts   (NEW)
//
// Handles Confirm / Edit / Cancel taps on the yellow routine card.
// On Confirm: atomically claim the pending row, create the plan, send
// the green card. A successful create is NEVER rolled back to "retry"
// (that would duplicate the group). Result access via rowsOf (postgres-js).
// ============================================================

import { db } from '@gozy/db';
import { sql, eq } from 'drizzle-orm';
import { sendWhatsAppMessage } from './whatsapp';
import { sendRoutinePlainCard } from './sendRoutineCard';
import { buildRoutineCardModel, type ScheduleSpec } from './routineCardModel';
import { createRoutine, createSchedule } from './dispatch/schedule-create';
import { loadMainDriverPanel } from './mainDriverPanel';
import { checkPlanAllows } from './tools';
import { subscribers } from '@gozy/db/schema';
import { restartRoutine, specForGroup } from './dispatch/plan-pause';

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []); }

export type RoutineButtonAction = 'confirm' | 'edit' | 'cancel' | 'resume' | 'resumeedit' | 'resumeno';

export function extractRoutineButton(message: any): { action: RoutineButtonAction; pendingId: string } | null {
  const id: string | undefined = message?.interactive?.button_reply?.id ?? message?.button?.payload ?? undefined;
  if (!id) return null;
  // NOTE: resume* ids carry a GROUP REF, not a pending uuid — order matters,
  // 'resumeedit' and 'resumeno' must be matched before the bare 'resume'.
  const m = /^routine_(confirm|edit|cancel|resumeedit|resumeno|resume):(.+)$/.exec(id);
  if (!m) return null;
  return { action: m[1] as RoutineButtonAction, pendingId: m[2] };
}

export async function handleRoutineButton(
  from: string,
  action: RoutineButtonAction,
  pendingId: string,
): Promise<void> {
  // ── Restart of a PAUSED routine. `pendingId` is the group ref here, so
  //    this must run before any pending_schedules lookup (that casts to uuid).
  if (action === 'resume' || action === 'resumeedit' || action === 'resumeno') {
    await handleRestartButton(from, action, pendingId);
    return;
  }

  const pending = rowsOf(await db.execute(sql`
    select id, subscriber_id, kind, spec, status
    from pending_schedules where id = ${pendingId}::uuid limit 1
  `))[0];

  if (!pending) {
    await sendWhatsAppMessage(from, 'That setup has expired. Tell me your routine again and I’ll set it up. 📅');
    return;
  }
  if (pending.status !== 'awaiting_confirmation') return; // already handled — stay quiet

  const spec: ScheduleSpec = pending.spec;
  const subscriberId: string = pending.subscriber_id;

  if (action === 'cancel') {
    await db.execute(sql`update pending_schedules set status='cancelled' where id=${pendingId}::uuid`);
    await sendWhatsAppMessage(from, 'No problem — nothing set up. Just say the word when you’re ready. 👍');
    return;
  }
  if (action === 'edit') {
    await db.execute(sql`update pending_schedules set status='superseded' where id=${pendingId}::uuid`);
    await sendWhatsAppMessage(from, 'Sure — what would you like to change?');
    return;
  }

  // PLAN GATE — the package must allow rides before a whole routine/schedule is
  // created. Checked BEFORE the claim so the card stays alive for a retry.
  try {
    const [rSub] = await db.select().from(subscribers).where(eq(subscribers.id, subscriberId));
    const block = rSub ? await checkPlanAllows(rSub, 1.0) : null;
    if (block) {
      console.warn(`🚫 Plan gate (routine confirm): ${block.reason} for ${subscriberId}`);
      await sendWhatsAppMessage(from, block.message);
      return;
    }
  } catch (e: any) {
    // Never refuse on a failed read — fall through and let the normal flow run.
    console.warn('[routineButtons] plan check failed (allowing):', e?.message);
  }

  // confirm — claim atomically so a double-tap can't double-create.
  const claimed = rowsOf(await db.execute(sql`
    update pending_schedules set status='confirmed'
    where id=${pendingId}::uuid and status='awaiting_confirmation'
    returning id
  `));
  if (!claimed.length) return; // another tap won

  // Create the plan. If THIS fails, release the claim so they can retry.
  let groupRef: string;
  try {
    if (spec.kind === 'schedule') {
      groupRef = (await createSchedule({
        subscriberId, dateYMD: spec.dateYMD!, label: spec.label,
        legs: spec.legs.map(l => ({ timeHHMM: l.timeHHMM, waypoints: l.waypoints })),
      })).groupRef;
    } else {
      groupRef = (await createRoutine({
        subscriberId, daysOfWeek: spec.daysOfWeek!, startYMD: spec.startYMD, label: spec.label,
        legs: spec.legs.map(l => ({ timeHHMM: l.timeHHMM, waypoints: l.waypoints })),
      })).groupRef;
    }
  } catch (e: any) {
    console.error('[routineButtons] create failed:', e?.message);
    await db.execute(sql`update pending_schedules set status='awaiting_confirmation' where id=${pendingId}::uuid`);
    await sendWhatsAppMessage(from, 'Something went wrong setting that up. Mind trying once more?');
    return;
  }

  // Created — from here NOTHING resets the pending row (no duplicate group).
  try { await db.execute(sql`update pending_schedules set group_ref=${groupRef} where id=${pendingId}::uuid`); } catch { /* best-effort */ }

  const dp = await loadMainDriverPanel(subscriberId);   // main driver panel (null → fallback note)
  const model = buildRoutineCardModel(spec, {
    confirmed: true, bookingRef: groupRef,
    driver: dp?.driver, faceDataUri: dp?.faceDataUri, carDataUri: dp?.carDataUri,
  });
  const caption = spec.kind === 'schedule'
    ? `Your schedule is set ✅ Schedule number ${groupRef}. We’ll send you a reminder before every ride — just message us anytime to change or cancel the whole schedule or any single ride.`
    : `Your routine schedule is set ✅ Routine schedule number ${groupRef}. We’ll line up your rides automatically and send you a reminder before every ride — just message us anytime to change or cancel the whole schedule or any single ride.`;
  try { await sendRoutinePlainCard(from, model, caption); }
  catch (e: any) {
    console.warn('[routineButtons] green card failed, text fallback:', e?.message);
    try { await sendWhatsAppMessage(from, caption); } catch { /* ignore */ }
  }
}

// ============================================================
// RESTART OF A PAUSED ROUTINE  (Build 4 task 2)
//
// The member ran out of trips, gozy paused the routine and cancelled the
// upcoming rides, and the routine itself was kept. Once they topped up,
// plan-pause.ts sent the saved routine back with these three buttons.
//   ✅ Restart  → unfreeze; the 5-minute engine rebuilds the trips
//   ✏️ Change   → hand over to the AI, routine stays paused
//   ✕ Not now   → stay paused; we offer again in a few days
// ============================================================
async function handleRestartButton(
  from: string,
  action: 'resume' | 'resumeedit' | 'resumeno',
  groupRef: string,
): Promise<void> {
  const grp = rowsOf(await db.execute(sql`
    select g.subscriber_id, s.phone
    from schedule_groups g
    join subscribers s on s.id = g.subscriber_id
    where g.group_ref = ${groupRef} limit 1
  `))[0];
  if (!grp) {
    await sendWhatsAppMessage(from, 'I can\u2019t find that routine any more. Tell me your routine again and I\u2019ll set it up. \ud83d\udcc5');
    return;
  }
  const subscriberId: string = grp.subscriber_id;

  // The button id travels in the message, so check the tapper actually owns
  // this routine before touching it.
  const norm = (p: any) => String(p ?? '').replace(/[^0-9]/g, '');
  if (norm(grp.phone) !== norm(from)) {
    console.warn(`[routineButtons] restart tap for ${groupRef} came from ${from}, owner is ${grp.phone} \u2014 ignored`);
    const ops = process.env.OPS_WHATSAPP_NUMBER;
    if (ops) { try { await sendWhatsAppMessage(ops, `\u26a0\ufe0f RESTART TAP IGNORED \u2014 ${from} tapped Restart on routine ${groupRef}, which belongs to ${grp.phone}. Nothing was changed.`); } catch { /* ignore */ } }
    return;
  }

  // An old card can be tapped long after the routine is already running
  // again — check before answering, so we never contradict ourselves.
  const stillPaused = rowsOf(await db.execute(sql`
    select 1 from plan_pause_notices where subscriber_id = ${subscriberId}::uuid limit 1
  `)).length > 0;

  if (action === 'resumeno') {
    await sendWhatsAppMessage(from, stillPaused
      ? 'No problem \u2014 your routine stays saved and paused. Message me whenever you\u2019re ready and I\u2019ll start it again. \ud83d\udc4d'
      : 'All good \u2014 your routine is already running. \ud83d\udc4d');
    return;
  }
  if (action === 'resumeedit') {
    await sendWhatsAppMessage(from, 'Sure \u2014 what would you like to change in your routine?');
    return;
  }

  // ✅ Restart. restartRoutine is the claim: it deletes the pause row, so a
  // double-tap finds nothing and we stay quiet rather than answering twice.
  if (!stillPaused) {
    await sendWhatsAppMessage(from, `Your routine ${groupRef} is already running \u2705 Nothing to restart \u2014 message me anytime to change it.`);
    return;
  }

  const out = await restartRoutine(subscriberId);
  if (!out.ok) {
    if (out.why === 'still_blocked' && out.message) await sendWhatsAppMessage(from, out.message);
    return;
  }

  // The trips are rebuilt by the reconciler on its next tick (\u2264 5 min).
  // Nothing heavy runs here \u2014 this is the webhook path.
  const spec = await specForGroup(groupRef);
  const caption =
    `Your routine is back on \u2705 ${groupRef}. I\u2019m lining your rides back up now \u2014 give me a few minutes \u2014 ` +
    `and I\u2019ll remind you before every one. Message me anytime to change or cancel.`;
  if (!spec) { await sendWhatsAppMessage(from, caption); return; }

  const dp = await loadMainDriverPanel(subscriberId);
  const model = buildRoutineCardModel(spec, {
    confirmed: true, bookingRef: groupRef,
    driver: dp?.driver, faceDataUri: dp?.faceDataUri, carDataUri: dp?.carDataUri,
  });
  try { await sendRoutinePlainCard(from, model, caption); }
  catch (e: any) {
    console.warn('[routineButtons] restart green card failed, text fallback:', e?.message);
    try { await sendWhatsAppMessage(from, caption); } catch { /* ignore */ }
  }
}
