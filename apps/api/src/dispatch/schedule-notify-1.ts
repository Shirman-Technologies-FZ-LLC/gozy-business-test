// ============================================================
// GOZY — SCHEDULE NOTIFICATIONS (nightly 8pm + Sunday 6pm)
// File: apps/api/src/dispatch/schedule-notify.ts   (NEW)
//
//  • runNightlyReminder() — 8pm Dubai: ONE light text per subscriber
//    listing tomorrow's routine trips. No confirmation; silence = keep.
//  • runSundayCard() — Sunday 6pm Dubai: the green ROUTINE SCHEDULE
//    card for the coming week per active routine group (edit window).
//
// Per-trip green cards (T-60) are NOT here — they ride the existing
// reminder-1h cascade. These are the two extra touches only.
// ============================================================

import { db } from '@gozy/db';
import { sql } from 'drizzle-orm';
import { sendWhatsAppMessage } from '../whatsapp';
import { sendRoutinePlainCard } from '../sendRoutineCard';
import { buildRoutineCardModel, type ScheduleSpec } from '../routineCardModel';
import { loadMainDriverPanel } from '../mainDriverPanel';
import { dubaiTimeLabel } from './schedule-time';
import { loadConversation, saveToConversation } from '../conversation';

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []); }

function firstName(n: any): string { return (String(n ?? '').split(' ')[0]) || 'there'; }

// 1–9 as keycap emoji; 10 and above fall back to plain numbering, because
// there is no keycap beyond 9 and a broken glyph looks worse than "10.".
// A keycap is THREE code points — digit + U+FE0F + U+20E3. Leaving out the
// FE0F renders as a bare digit with a stray box on some phones.
const KEYCAPS = ['1\ufe0f\u20e3', '2\ufe0f\u20e3', '3\ufe0f\u20e3', '4\ufe0f\u20e3', '5\ufe0f\u20e3', '6\ufe0f\u20e3', '7\ufe0f\u20e3', '8\ufe0f\u20e3', '9\ufe0f\u20e3'];
function numberEmoji(n: number): string {
  return n >= 1 && n <= 9 ? KEYCAPS[n - 1] : `${n}.`;
}

function shortTag(w: any): string {
  const pn = w?.place_name && String(w.place_name).trim();
  if (pn) return pn;
  return String(w?.address ?? '').split(',')[0].trim() || 'stop';
}
function tripLine(waypoints: any[]): string {
  const wp = Array.isArray(waypoints) ? waypoints : [];
  const from = wp[0], to = wp[wp.length - 1];
  return `${shortTag(from)} → ${shortTag(to)}`;
}

// ─── 8pm — tomorrow's routine trips, one light text per subscriber ──
export async function runNightlyReminder(): Promise<void> {
  // Tomorrow (Dubai) occurrences for ROUTINE groups, with phone.
  const res: any = await db.execute(sql`
    select s.phone, s.name, o.pickup_at, o.waypoints, o.child_ref
    from schedule_occurrences o
    join schedule_groups g on g.group_ref = o.group_ref and g.group_type = 'routine' and g.status = 'active'
    join subscribers s on s.id = o.subscriber_id
    where o.status in ('pending','booked','notified_1h','notified_15m')
      and (o.pickup_at at time zone 'Asia/Dubai')::date
          = ((now() at time zone 'Asia/Dubai')::date + interval '1 day')::date
    order by s.phone, o.pickup_at
  `);
  const rows: any[] = rowsOf(res);
  if (!rows.length) return;

  // group by phone
  const byPhone = new Map<string, any[]>();
  for (const r of rows) {
    if (!r.phone) continue;
    (byPhone.get(r.phone) ?? byPhone.set(r.phone, []).get(r.phone)!).push(r);
  }

  for (const [phone, trips] of byPhone) {
    const first = new Date(trips[0].pickup_at);
    const dubai = new Date(first.getTime() + 4 * 3600 * 1000);
    const dateLabel = `${WD[dubai.getUTCDay()]} ${dubai.getUTCDate()} ${MO[dubai.getUTCMonth()]}`;
    const who = firstName(trips[0].name);
    const count = trips.length;
    // Each ride is numbered so the customer can change one by replying with
    // its number, and carries its own ride reference so they can quote that
    // instead — and so ops and the customer are looking at the same thing.
    const lines = trips.map((t, i) => {
      const ref = t.child_ref ? ` · ${t.child_ref}` : '';
      return `${numberEmoji(i + 1)} ${dubaiTimeLabel(new Date(t.pickup_at))}${ref} — ${tripLine(t.waypoints)}`;
    });
    const msg =
      `🌙 Tomorrow, ${dateLabel} — ${count} ${count === 1 ? 'ride' : 'rides'}\n` +
      lines.join('\n') +
      `\n\nAll set, ${who} 👍 To change one, just reply with its number — like "1" — ` +
      `or its ride number. Otherwise there's nothing to do.`;
    try {
      await sendWhatsAppMessage(phone, msg);
      // The message INVITES a reply of "1" or "3", so the list has to be part
      // of the conversation the AI can see — otherwise a bare number arrives
      // with nothing to match it against and the AI guesses. Best-effort: a
      // failure here must not cost the customer their reminder.
      try {
        const { conversationId } = await loadConversation(phone);
        await saveToConversation(phone, conversationId, 'assistant', msg, 'outbound');
      } catch (e: any) {
        console.warn('[schedule-notify] could not save the 8pm list to context:', e?.message);
      }
    }
    catch (e: any) { console.error('[schedule-notify] 8pm send failed:', e?.message); }
  }
  console.log(`[schedule-notify] 8pm reminder sent to ${byPhone.size} subscriber(s)`);
}

// ─── Sunday 6pm — green weekly ROUTINE SCHEDULE card per group ──────
export async function runSundayCard(): Promise<void> {
  const groups: any = await db.execute(sql`
    select g.group_ref, g.subscriber_id, s.phone, s.name
    from schedule_groups g
    join subscribers s on s.id = g.subscriber_id
    where g.group_type = 'routine' and g.status = 'active'
  `);
  const grows: any[] = rowsOf(groups);

  for (const g of grows) {
    if (!g.phone) continue;
    // Build the spec from this group's templates.
    const t: any = await db.execute(sql`
      select day_of_week, pickup_time, waypoints
      from recurring_bookings
      where group_ref = ${g.group_ref} and status = 'active'
      order by day_of_week, pickup_time
    `);
    const trows: any[] = rowsOf(t);
    if (!trows.length) continue;

    const daysOfWeek = Array.from(new Set(trows.map(r => r.day_of_week))).sort();
    // Distinct legs = distinct pickup_time (with its waypoints).
    const legMap = new Map<string, any>();
    for (const r of trows) if (!legMap.has(r.pickup_time)) legMap.set(r.pickup_time, r.waypoints);
    const legs = [...legMap.entries()].map(([timeHHMM, waypoints]) => ({ timeHHMM, waypoints }));

    const spec: ScheduleSpec = { kind: 'routine', daysOfWeek, legs };
    const dp = await loadMainDriverPanel(g.subscriber_id);   // main driver panel (null → fallback note)
    const model = buildRoutineCardModel(spec, {
      confirmed: true, bookingRef: g.group_ref,
      driver: dp?.driver, faceDataUri: dp?.faceDataUri, carDataUri: dp?.carDataUri,
    });
    // Use the card's own figure, never a second count of our own — the card
    // computes days × legs, which is not the number of template rows when a
    // routine is not a neat grid. Two numbers in one message is worse than
    // none.
    const rideCount = Number(model.ridesPerWeek || 0) || daysOfWeek.length * legs.length;
    const caption =
      `Your week ahead, ${firstName(g.name)} — routine ${g.group_ref}, ` +
      `${rideCount} ${rideCount === 1 ? 'ride' : 'rides'}. ` +
      `Nothing to do; just reply if anything changes. 📅`;
    try { await sendRoutinePlainCard(g.phone, model, caption); }
    catch (e: any) {
      console.error('[schedule-notify] Sunday card failed:', e?.message);
      try { await sendWhatsAppMessage(g.phone, caption); } catch { /* ignore */ }
    }
  }
  console.log(`[schedule-notify] Sunday card sent for ${grows.length} group(s)`);
}
