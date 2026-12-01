// ============================================================
// GOZY — ROUTINE / SCHEDULE CONFIRM BUTTONS
// File: apps/api/src/routineButtons.ts   (NEW)
//
// Handles Confirm / Change / Cancel taps on the yellow routine card, and the
// Cancel button on the green schedule card (Build 6).
// On Confirm: atomically claim the pending row, create the plan, send
// the green card. A successful create is NEVER rolled back to "retry"
// (that would duplicate the group). Result access via rowsOf (postgres-js).
// ============================================================

import { db } from '@gozy/db';
import { sql, eq } from 'drizzle-orm';
import { sendWhatsAppMessage } from './whatsapp';
import { sendRoutineConfirmedCard } from './sendRoutineCard';
import { loadConversation, saveToConversation } from './conversation';
import { cancelRideCascade } from './dispatch/reminder-queue';
import { buildRoutineCardModel, type ScheduleSpec } from './routineCardModel';
import { createRoutine, createSchedule } from './dispatch/schedule-create';
import { loadMainDriverPanel } from './mainDriverPanel';
import { checkPlanAllows } from './tools';
import { sendTopUp } from './tokens';   // Commute B1: [Top up tokens] button
import { subscribers } from '@gozy/db/schema';
import { forgetCancelQuote } from './cancelQuoteMemory';   // hotfix 2

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []); }

export type RoutineAction = 'confirm' | 'edit' | 'cancel' | 'sched_cancel' | 'sched_cancel_yes' | 'sched_keep';

// Yellow schedule card: routine_(confirm|edit|cancel):<pending id>
// Green schedule card (Build 6): sched_cancel:<group ref> → sched_cancel_yes / sched_keep
export function extractRoutineButton(message: any): { action: RoutineAction; pendingId: string } | null {
  const id: string | undefined = message?.interactive?.button_reply?.id ?? message?.button?.payload ?? undefined;
  if (!id) return null;
  const m = /^routine_(confirm|edit|cancel):(.+)$/.exec(id);
  if (m) return { action: m[1] as RoutineAction, pendingId: m[2] };
  const g = /^(sched_cancel_yes|sched_cancel|sched_keep):(.+)$/.exec(id);
  if (g) return { action: g[1] as RoutineAction, pendingId: g[2] };   // pendingId carries the GROUP ref here
  return null;
}

export async function handleRoutineButton(
  from: string,
  action: RoutineAction,
  pendingId: string,
): Promise<void> {
  forgetCancelQuote(from);   // a schedule tap closes any open typed-cancel quote (hotfix 2)
  // Green schedule card taps carry the group ref, not a pending id.
  if (action === 'sched_cancel' || action === 'sched_cancel_yes' || action === 'sched_keep') {
    return handleScheduleCancel(from, action, pendingId);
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
  // B2: a commute card is confirmed only by its own ✅ Confirm (commute/buttons.ts) — never here
  if ((spec as any)?.commute) {
    await sendWhatsAppMessage(from, 'Please use the ✅ Confirm button on your latest commute card 👇');
    return;
  }

  if (action === 'cancel') {
    await db.execute(sql`update pending_schedules set status='cancelled' where id=${pendingId}::uuid`);
    await sayAndRemember(from, 'No problem — nothing set up. Just say the word when you’re ready. 👍');
    await remember(from, 'That routine request is cancelled — nothing is scheduled and nothing is pending.');
    return;
  }
  if (action === 'edit') {
    // Build 6: "Change" — close the card and ask one line; the typed answer
    // goes to the assistant, which sends a new yellow schedule card.
    await db.execute(sql`update pending_schedules set status='superseded' where id=${pendingId}::uuid`);
    await sayAndRemember(from, SCHEDULE_CHANGE_PROMPT, false);
    return;
  }

  // PLAN GATE — the package must allow rides before a whole routine/schedule is
  // created. Checked BEFORE the claim so the card stays alive for a retry.
  try {
    const [rSub] = await db.select().from(subscribers).where(eq(subscribers.id, subscriberId));
    const block = rSub ? await checkPlanAllows(rSub, 1.0) : null;
    if (block) {
      console.warn(`🚫 Plan gate (routine confirm): ${block.reason} for ${subscriberId}`);
      // The refusal is sent in its own try: a send failure must never fall into the
      // "check failed → allow" path below.
      try { if (block.button) await sendTopUp(from, block.message); else await sendWhatsAppMessage(from, block.message); }
      catch (se: any) { console.error('[plan] refusal send failed:', se?.message); }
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
  // Build 6 (AK): one short line + a Cancel button (whole schedule, free).
  // AK 20 Nov (review 5.4b): "Free to cancel anytime" was not true — each ride is free until 1 hour before it, then 1 token.
  const caption = spec.kind === 'schedule'
    ? 'Your schedule is set ✅\nFree cancellation until 1 hour\nbefore each ride.'
    : 'Your routine is set ✅\nFree cancellation until 1 hour\nbefore each ride.';
  try { await sendRoutineConfirmedCard(from, model, caption, groupRef); }
  catch (e: any) {
    console.warn('[routineButtons] green card failed, text fallback:', e?.message);
    try { await sendWhatsAppMessage(from, `${caption} Schedule number ${groupRef}.`); } catch { /* ignore */ }
  }
  // Memory: the request is closed — set up.
  await remember(from, `${caption} Schedule number ${groupRef} — nothing else is pending.`);
}

// ============================================================
// GREEN schedule card — Cancel the whole schedule (free)
// ============================================================
export const SCHEDULE_CHANGE_PROMPT = 'What should I change? Just write it — day, time, pickup, drop-off, entrance or stop.';

async function sayAndRemember(from: string, text: string, memo = true): Promise<void> {
  await sendWhatsAppMessage(from, text);
  await remember(from, text, memo);   // memo (default): a closed request — the AI sees only the latest such line
}

// Memory-only line after a button tap (never throws, never delays the tap).
async function remember(from: string, text: string, memo = true): Promise<void> {
  try {
    const { conversationId } = await loadConversation(from);
    await saveToConversation(from, conversationId, 'assistant', text, 'outbound', memo);   // memo: not shown to the AI more than once
  } catch (e: any) {
    console.warn('[routineButtons] could not save to context:', e?.message);
  }
}

async function sendButtons(to: string, body: string, buttons: Array<{ id: string; title: string }>): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('routineButtons: 360dialog env not set');
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: to.replace(/\+/g, '').replace(/\s/g, ''), type: 'interactive',
      interactive: { type: 'button', body: { text: body },
        action: { buttons: buttons.slice(0, 3).map(b => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) } },
    }),
  });
  if (!res.ok) throw new Error(`routineButtons: buttons send ${res.status} — ${await res.text()}`);
}

// The group must belong to the tapping customer (phone → subscriber).
async function loadOwnGroup(from: string, groupRef: string): Promise<any | null> {
  if (!/^[A-Za-z0-9-]{1,32}$/.test(groupRef)) return null;
  const phone = from.replace(/\+/g, '').replace(/\s/g, '');
  const rows = rowsOf(await db.execute(sql`
    select g.group_ref, g.group_type, g.status, g.subscriber_id
    from schedule_groups g join subscribers s on s.id = g.subscriber_id
    where g.group_ref = ${groupRef} and (s.phone = ${phone} or s.phone = ${'+' + phone})
    limit 1`));
  return rows[0] ?? null;
}

// Rides still ahead in this group (not done, not already cancelled).
async function ridesAhead(groupRef: string): Promise<number> {
  const r = rowsOf(await db.execute(sql`
    select count(*)::int as n from schedule_occurrences
    where group_ref = ${groupRef} and status not in ('completed','cancelled') and pickup_at > now()`));
  return Number(r[0]?.n ?? 0);
}

// Cancels everything in the group — templates, occurrences and any rides
// already created from them — with NO charge (AK, 22 Sep 2026). Idempotent.
export async function cancelScheduleGroup(groupRef: string): Promise<{ occurrences: number; bookings: number }> {
  await db.execute(sql`update schedule_groups set status='cancelled' where group_ref = ${groupRef}`);
  try { await db.execute(sql`update recurring_bookings set status='cancelled' where group_ref = ${groupRef} and status = 'active'`); } catch (e: any) { console.warn('[routineButtons] templates cancel:', e?.message); }
  const occ = rowsOf(await db.execute(sql`
    update schedule_occurrences set status='cancelled', updated_at=now()
    where group_ref = ${groupRef} and status not in ('completed','cancelled')
    returning booking_id`));
  let bookings = 0;
  for (const o of occ) {
    if (!o.booking_id) continue;
    try {
      const done = rowsOf(await db.execute(sql`
        update bookings set status='cancelled', rides_deducted='0.0'
        where id = ${o.booking_id}::uuid and status not in ('active','completed','cancelled','reset')
        returning id`));
      if (done.length) { bookings++; try { await cancelRideCascade(o.booking_id); } catch { /* non-fatal */ } }
    } catch (e: any) { console.warn('[routineButtons] booking cancel:', e?.message); }
  }
  // Safety sweep: a ride the reconciler created in the same moment (occurrence
  // was 'materializing') has no booking_id on the row we just updated — catch
  // it by the group ref on the booking itself.
  try {
    const extra = rowsOf(await db.execute(sql`
      update bookings set status='cancelled', rides_deducted='0.0'
      where group_ref = ${groupRef} and status not in ('active','completed','cancelled','reset')
      returning id`));
    for (const b of extra) { bookings++; try { await cancelRideCascade(b.id); } catch { /* non-fatal */ } }
  } catch (e: any) { console.warn('[routineButtons] booking sweep:', e?.message); }
  console.log(`🚫 Schedule ${groupRef} cancelled — ${occ.length} occurrence(s), ${bookings} booking(s), no charge`);
  return { occurrences: occ.length, bookings };
}

async function handleScheduleCancel(from: string, action: RoutineAction, groupRef: string): Promise<void> {
  const g = await loadOwnGroup(from, groupRef);
  if (!g) { await sendWhatsAppMessage(from, 'I couldn’t find that schedule. Tell me which one and I’ll help. 🙂'); return; }
  if (action === 'sched_keep') {
    // Buttons on a WhatsApp message work once — re-send a live Cancel with the "Kept" line.
    try { await sendButtons(from, 'Kept 👍 Your schedule is on.', [{ id: `sched_cancel:${groupRef}`, title: 'Cancel' }]); }
    catch { await sendWhatsAppMessage(from, 'Kept 👍 Your schedule is on.'); }
    await remember(from, 'Kept 👍 Your schedule is on.');
    return;
  }
  if (g.status === 'cancelled') { await sendWhatsAppMessage(from, 'That schedule is already cancelled. ✅'); return; }
  const what = g.group_type === 'routine' ? 'routine' : 'schedule';
  if (action === 'sched_cancel') {
    const n = await ridesAhead(groupRef);
    const rides = n === 1 ? '1 ride' : `${n} rides`;
    const text = `Cancel the whole ${what} (${rides})? Nothing is charged 🆓`;
    try {
      await sendButtons(from, text, [
        { id: `sched_cancel_yes:${groupRef}`, title: 'Yes, cancel all' },
        { id: `sched_keep:${groupRef}`, title: `Keep my ${what}` },
      ]);
    } catch (e: any) {
      console.warn('[routineButtons] cancel buttons failed:', e?.message);
      await sendWhatsAppMessage(from, text + ' Reply "yes, cancel all" to confirm.');
    }
    return;
  }
  // sched_cancel_yes
  await cancelScheduleGroup(groupRef);
  await sayAndRemember(from, 'Cancelled ✅ No charge. See you next time 🚗');
}
