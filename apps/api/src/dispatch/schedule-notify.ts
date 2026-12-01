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
import { dubaiTimeLabel, dubaiToUtc } from './schedule-time';
import { loadConversation, saveToConversation } from '../conversation';
import { isWindowOpen } from '../window';                                   // Build 5
import { sendTemplate, setPendingFollowup } from '../templates';             // Build 5
import { callName } from '../callName'

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const CHECKIN_OFF = ['COMMUTE_CHECKIN', 'COMMUTE_JOBS'].some(k => (process.env[k] ?? 'on').toLowerCase() === 'off');
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []); }

// How Gozy calls the customer: title + first name, else first name (AK, 11 Oct).
function firstName(n: any, title?: any): string { return callName(n, title); }

// 1–9 as keycap emoji; 10 and above fall back to plain numbering, because
// there is no keycap beyond 9 and a broken glyph looks worse than "10.".
// A keycap is THREE code points — digit + U+FE0F + U+20E3. Leaving out the
// FE0F renders as a bare digit with a stray box on some phones.
const KEYCAPS = ['1\ufe0f\u20e3', '2\ufe0f\u20e3', '3\ufe0f\u20e3', '4\ufe0f\u20e3', '5\ufe0f\u20e3', '6\ufe0f\u20e3', '7\ufe0f\u20e3', '8\ufe0f\u20e3', '9\ufe0f\u20e3'];
function numberEmoji(n: number): string {
  return n >= 1 && n <= 9 ? KEYCAPS[n - 1] : `${n}.`;
}

// The template the customer actually received goes into the conversation,
// so the assistant knows what was said if the reply is more than "ok".
async function rememberTemplate(phone: string, text: string): Promise<void> {
  try {
    const { conversationId } = await loadConversation(phone);
    await saveToConversation(phone, conversationId, 'assistant', text, 'outbound');
  } catch (e: any) { console.warn('[schedule-notify] could not save template to context:', e?.message); }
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
    select s.phone, s.name, s.title, s.id as sid, g.label, o.pickup_at, o.waypoints, o.child_ref
    from schedule_occurrences o
    join schedule_groups g on g.group_ref = o.group_ref and g.group_type = 'routine' and g.status = 'active'
    join subscribers s on s.id = o.subscriber_id
    where -- B3: a commute ride gets the check-in card instead — unless the card can't reach the customer
          -- (WhatsApp window closed → the routine_tomorrow template as before) or the check-in cards are off
          (g.label is distinct from 'commute' or ${CHECKIN_OFF} or s.last_inbound_at is null or s.last_inbound_at <= now() - interval '23 hours')
      and o.status in ('pending','booked','notified_1h','notified_15m')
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
    const who = firstName(trips[0].name, trips[0].title);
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
    // Build 5 — WhatsApp delivers this only if the customer wrote to us in
    // the last 24 h. If not, send the approved template `routine_tomorrow`
    // and park the full list; followup.ts delivers it on their next reply.
    if (!(await isWindowOpen(phone))) {
      // AK 20 Nov: a quiet COMMUTE customer gets the check-in card as the template `commute_checkin`
      // (commute/checkin.ts). Sent now, or already sent this evening → nothing more. Not approved yet /
      // refused → the `routine_tomorrow` text below, exactly as before.
      if (!CHECKIN_OFF && trips.every(t => t.label === 'commute') && trips[0].sid) {
        try {
          const { sendNextCard } = await import('../commute/checkin');
          const sentNow = await sendNextCard(String(trips[0].sid));
          const has = sentNow || rowsOf(await db.execute(sql`
            select 1 from bookings b join schedule_groups g on g.group_ref = b.group_ref and g.label = 'commute'
             where b.subscriber_id = ${String(trips[0].sid)}::uuid and b.checkin_card_at is not null
               and (b.scheduled_for at time zone 'Asia/Dubai')::date = ((now() at time zone 'Asia/Dubai')::date + interval '1 day')::date
             limit 1`)).length > 0;
          if (has) continue;
        } catch (e: any) { console.warn('[schedule-notify] check-in template not sent, the old template instead:', e?.message); }
      }
      try {
        const firstFrom = shortTag(Array.isArray(trips[0].waypoints) ? trips[0].waypoints[0] : null);
        await sendTemplate(phone, 'routine_tomorrow', [who, count, dateLabel, dubaiTimeLabel(first), firstFrom]);
        await setPendingFollowup(phone, { kind: 'text', text: msg });
        await rememberTemplate(phone, `Hi ${who}, you have ${count} gozy rides tomorrow, ${dateLabel} — first pickup ${dubaiTimeLabel(first)} from ${firstFrom}. Reply here and I'll send the full list. 🚗`);
      } catch (e: any) { console.error('[schedule-notify] 8pm template failed:', e?.message); }
      continue;
    }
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
    select g.group_ref, g.subscriber_id, s.phone, s.name, s.title
    from schedule_groups g
    join subscribers s on s.id = g.subscriber_id
    where g.group_type = 'routine' and g.status = 'active'
      and g.label is distinct from 'commute'      -- B3: commute plans have their own Saturday / Sunday cards (commute/week.ts)
  `);
  const grows: any[] = rowsOf(groups);

  for (const g of grows) {
    if (!g.phone) continue;
    await sendSundayCardForGroup(g, false);
  }
  console.log(`[schedule-notify] Sunday card sent for ${grows.length} group(s)`);
}

// One group's Sunday card. `force` = the customer just replied to the
// template, so the window is open now — send the card without asking.
export async function sendSundayCardForGroup(
  g: { group_ref: string; subscriber_id: string; phone: string; name: any; title?: any },
  force: boolean,
): Promise<void> {
  {
    // Build the spec from this group's templates.
    const t: any = await db.execute(sql`
      select day_of_week, pickup_time, waypoints
      from recurring_bookings
      where group_ref = ${g.group_ref} and status = 'active'
        and (valid_to is null or valid_to >= (now() at time zone 'Asia/Dubai')::date + 1)   -- B3: the plan version of the coming week
        and (valid_from is null or valid_from <= (now() at time zone 'Asia/Dubai')::date + 1)
      order by day_of_week, pickup_time
    `);
    const trows: any[] = rowsOf(t);
    if (!trows.length) return;

    const daysOfWeek = Array.from(new Set(trows.map(r => r.day_of_week))).sort();
    // Distinct legs = distinct pickup_time (with its waypoints) — B2: each with its OWN days
    // ("no Friday evening" → the evening leg runs Mon–Thu), so the card and its count are right.
    const legMap = new Map<string, { waypoints: any; days: number[] }>();
    for (const r of trows) {
      const k = String(r.pickup_time);
      if (!legMap.has(k)) legMap.set(k, { waypoints: r.waypoints, days: [] });
      legMap.get(k)!.days.push(Number(r.day_of_week));
    }
    const legs = [...legMap.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))).map(([timeHHMM, v], i) => ({   // by time: the first is the ride to work
      timeHHMM: String(timeHHMM).slice(0, 5), waypoints: v.waypoints, daysOfWeek: Array.from(new Set(v.days)).sort(),
      role: legMap.size === 1 ? (String(timeHHMM) < '12:00' ? 'w' : 'h') : (i === 0 ? 'w' : i === 1 ? 'h' : `r${i + 1}`),   // one ride only: morning = to work, else to home · T12: rides 3+
    }));
    // B2: a commute plan keeps the commute card look (no "or" pills on a green card)
    let commute: any = undefined;
    try {
      const c = rowsOf(await db.execute(sql`select 1 from pending_schedules where group_ref = ${g.group_ref} and status = 'confirmed' and spec ? 'commute' limit 1`));
      if (c.length) commute = { w: { alts: [] }, h: { alts: [] } };   // T12: any number of rides keeps the commute look
    } catch { /* plain routine card */ }

    const spec: ScheduleSpec = { kind: 'routine', daysOfWeek, legs: commute ? legs : legs.map(l => ({ ...l, role: undefined })), commute };
    const dp = await loadMainDriverPanel(g.subscriber_id);   // main driver panel (null → fallback note)
    const model = buildRoutineCardModel(spec, {
      confirmed: true, bookingRef: g.group_ref,
      driver: dp?.driver, faceDataUri: dp?.faceDataUri, carDataUri: dp?.carDataUri,
    });
    // Use the card's own figure, never a second count of our own — the card
    // computes days × legs, which is not the number of template rows when a
    // routine is not a neat grid. Two numbers in one message is worse than
    // none.
    const rideCount = trows.length;   // B2: the card's footer counts TOKENS now; the caption counts RIDES (one template row = one ride a week)
    const caption =
      `Your week ahead, ${firstName(g.name, g.title)} — routine ${g.group_ref}, ` +
      `${rideCount} ${rideCount === 1 ? 'ride' : 'rides'}. ` +
      `Nothing to do; just reply if anything changes. 📅`;
    // Build 5 — window shut → approved template `routine_week`; the card
    // itself is parked and sent by followup.ts when the customer replies.
    if (!force && !(await isWindowOpen(g.phone))) {
      try {
        const weekStart = new Date(Date.now() + 24 * 3600 * 1000 + 4 * 3600 * 1000);   // tomorrow (Mon) in Dubai
        const weekLabel = `${WD[weekStart.getUTCDay()]} ${weekStart.getUTCDate()} ${MO[weekStart.getUTCMonth()]}`;
        // First pickup of the week that starts on Monday: order the days
        // Mon..Sun (not Sun..Sat) and take that day's earliest leg.
        const order = [...daysOfWeek].map(Number).sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
        const firstDow = order[0];
        const firstRow = trows.find(r => Number(r.day_of_week) === firstDow) ?? trows[0];
        const hhmm = String(firstRow.pickup_time || '00:00').slice(0, 5);
        const firstPickup = `${WD[firstDow] ?? ''} ${dubaiTimeLabel(dubaiToUtc('2000-01-01', hhmm))} ${tripLine(firstRow.waypoints)}`.trim();
        await sendTemplate(g.phone, 'routine_week', [firstName(g.name, g.title), g.group_ref, weekLabel, rideCount, firstPickup]);
        await setPendingFollowup(g.phone, { kind: 'routine_week', group_ref: g.group_ref });
        await rememberTemplate(g.phone, `Hi ${firstName(g.name, g.title)}, your gozy routine ${g.group_ref} is set for the week from ${weekLabel} — ${rideCount} rides, first pickup ${firstPickup}. Reply here and I'll send the full week. 📅`);
      } catch (e: any) { console.error('[schedule-notify] Sunday template failed:', e?.message); }
      return;
    }
    try { await sendRoutinePlainCard(g.phone, model, caption); }
    catch (e: any) {
      console.error('[schedule-notify] Sunday card failed:', e?.message);
      try { await sendWhatsAppMessage(g.phone, caption); } catch { /* ignore */ }
    }
  }
}

/** Used by followup.ts: the customer replied to the `routine_week` template. */
export async function sendSundayCardByRef(phone: string, groupRef: string): Promise<boolean> {
  const res: any = await db.execute(sql`
    select g.group_ref, g.subscriber_id, s.phone, s.name, s.title
    from schedule_groups g
    join subscribers s on s.id = g.subscriber_id
    where g.group_ref = ${groupRef} and g.group_type = 'routine' and g.status = 'active'
    limit 1
  `);
  const g = rowsOf(res)[0];
  if (!g) return false;
  await sendSundayCardForGroup({ ...g, phone }, true);
  return true;
}
