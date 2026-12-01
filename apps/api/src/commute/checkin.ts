// ============================================================
// GOZY — COMMUTE CHECK-IN CARD   (B3, 1 Nov 2026)
// File: apps/api/src/commute/checkin.ts   (NEW)
//
// Design (AK, step 4): today's green ride card with the banner COMMUTE RIDE,
// ONE RIDE AT A TIME:
//   • the first ride of a day → its card at 8 PM the evening before;
//   • after that: when a ride finishes (or is cancelled) → the card of the NEXT
//     ride right away. Never two check-in cards open.
//   • "Your commute ride is confirmed ✅ Please check in so your driver knows
//     you're coming 🙏" [✅ Check in] [❌ Cancel]
//   • ✅ Check in → a ✅ reaction on the card + "Checked in ✅ Your driver will
//     arrive at 07:30 AM 🚗". Again → "You're already checked in ✅".
//   • The card's reaction = the ride's status: ✅ checked in · ❌ cancelled · 🏁 done.
//   • No check-in changes NOTHING: the driver comes as planned.
//   • ❌ Cancel → the P1 question (free until 1 hour before, then 1 token).
// Sent only inside the WhatsApp 24-hour window (templates come at the end).
// Checked every minute; a ride completed / cancelled nudges it at once.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { isWindowOpen } from '../window'
import { trace } from '../trace'
import { buildConfirmedCardModel } from '../confirmedCard'
import { renderConfirmedCardPng } from '../templates/confirmedCardRenderer'
import { uploadWhatsAppImage } from '../sendPreBookingCard'
import { sendToDriver } from '../push/fcm'
import { sendImageButtons, sendReaction, remember, say } from './send'
import { sendRichTemplate, richTemplateUsable } from '../templates'   // 20 Nov: the card as a template for a quiet customer
import { sendGreen, addDaysYmd } from './plan'
import { weekLabelOf } from '../routineCardModel'
import { dubaiNow, blockStart } from './week'
import * as T from './texts'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
const norm = (p: string) => String(p || '').replace(/\D/g, '')
const OPEN = ['pending', 'scheduled', 'assigned', 'confirmed']
const DONE = ['completed', 'cancelled', 'reset', 'no_show']
const STUCK_MS = 3 * 3600_000                 // a ride 3 h past its pickup no longer holds the next card back
export const CARD_HOUR = 20                   // 8 PM: the first card of the next day

function timeLabel(d: Date): string {        // "07:30 AM"
  return new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit', hour12: true }).format(d)
}
const dubaiYmd = (d: Date) => new Date(d.getTime() + 4 * 3600_000).toISOString().slice(0, 10)
/** "Mon 7 Dec, 07:45 AM" — the ride's own day and time (AK 19 Nov: day names, never "tomorrow / today"). */
export function rideWhen(d: Date): string { return `${T.dayLabel(dubaiYmd(d))}, ${timeLabel(d)}` }

// ── which ride gets the card now (pure) ──────────────────────
export interface CardRide { id: string; status: string; at: Date; cardAt: Date | null }

/**
 * The ride whose check-in card goes out now, or null. rides = this customer's commute rides of
 * today and tomorrow (any status), in time order.
 */
export function nextCardRide(rides: CardRide[], now = Date.now()): CardRide | null {
  const t = dubaiNow(now)
  const recent = (r: CardRide) => r.at.getTime() > now - STUCK_MS
  // a card still open (its ride not done) or a ride under way → wait
  if (rides.some(r => recent(r) && !DONE.includes(r.status) && (r.cardAt || !OPEN.includes(r.status)))) return null
  const next = rides.find(r => OPEN.includes(r.status) && !r.cardAt && r.at.getTime() > now)
  if (!next) return null
  const day = dubaiYmd(next.at)
  if (day === t.ymd) return next
  if (day === addDaysYmd(t.ymd, 1) && t.hour >= CARD_HOUR) return next
  return null
}

async function commuteRides(subscriberId: string, from: string, to: string): Promise<any[]> {
  return rowsOf(await db.execute(sql`
    select b.id, b.status, b.scheduled_for, b.waypoints, b.driver_id, b.checkin_card_at, b.checkin_wamid, b.checked_in_at
      from bookings b join schedule_groups g on g.group_ref = b.group_ref and g.label = 'commute'
     where b.subscriber_id = ${subscriberId}::uuid
       and (b.scheduled_for at time zone 'Asia/Dubai')::date between ${from}::date and ${to}::date
     order by b.scheduled_for`))
}

// a card that keeps failing: 3 quick tries, then one try every 10 minutes until the ride (never given up)
const failures = new Map<string, { n: number; at: number }>()
const backingOff = (id: string, now: number) => { const f = failures.get(id); return !!f && f.n >= 3 && now - f.at < 10 * 60_000 }

/** Send this customer's next check-in card if one is due. */
export async function sendNextCard(subscriberId: string, now = Date.now()): Promise<boolean> {
  const t = dubaiNow(now)
  const rows = await commuteRides(subscriberId, t.ymd, addDaysYmd(t.ymd, 1))
  const pick = nextCardRide(rows.map((r: any) => ({ id: String(r.id), status: String(r.status), at: new Date(r.scheduled_for), cardAt: r.checkin_card_at ? new Date(r.checkin_card_at) : null })), now)
  if (!pick || backingOff(pick.id, Date.now())) return false
  const ride = rows.find((r: any) => String(r.id) === pick.id)
  const phone = norm(rowsOf(await db.execute(sql`select phone from subscribers where id = ${subscriberId}::uuid`))[0]?.phone ?? '')
  if (!phone) return false
  // AK 20 Nov: the window is closed (quiet for 24 hours) → the SAME card as the approved template `commute_checkin`.
  // Template not approved yet / refused a moment ago → no card, exactly as before (the 8 PM `routine_tomorrow` text still goes).
  const open = await isWindowOpen(phone)
  if (!open && !richTemplateUsable('commute_checkin')) return false
  const claimed = rowsOf(await db.execute(sql`
    update bookings set checkin_card_at = now() where id = ${pick.id}::uuid and checkin_card_at is null
       and status in ('pending','scheduled','assigned','confirmed') returning id`))
  if (!claimed.length) return false
  try {
    const at = new Date(ride.scheduled_for)
    // the card's day pill shows the DATE ("MON 7 DEC"), not TOMORROW / TODAY — commute check-in card only (AK, 19–20 Nov)
    const model = await buildConfirmedCardModel(subscriberId, { waypoints: ride.waypoints, scheduled_for: ride.scheduled_for, when_label: `${T.dayLabel(dubaiYmd(at))} · ${timeLabel(at)}` }, pick.id,
      { driverId: ride.driver_id ?? null, allowNoDriver: true })   // no driver on the ride yet → the MAIN driver (AK, 1 Nov: the 15-min card shows the final one)
    // the ride's own driver; "YOUR DRIVER" when he is not the main one (a backup that day) or not set yet
    const main = rowsOf(await db.execute(sql`select main_driver_id from subscribers where id = ${subscriberId}::uuid`))[0]?.main_driver_id ?? null
    const isMain = !ride.driver_id || String(ride.driver_id) === String(main ?? '')
    const png = renderConfirmedCardPng({ ...model, bannerTitle: 'COMMUTE RIDE', ...(isMain ? {} : { driverLabel: 'YOUR DRIVER:' }) })
    const mediaId = await uploadWhatsAppImage(png)
    const body = T.CHECKIN_BODY(at)
    const wamid = open
      ? await sendImageButtons(phone, mediaId, body, [
          { id: `ck_in:${pick.id}`, title: T.CHECKIN_TITLE },
          { id: `ck_x:${pick.id}`, title: T.CHECKIN_CANCEL_TITLE },
        ])
      // template buttons [Check in] [Cancel] carry the same ids, so a tap works like a normal tap
      : await sendRichTemplate(phone, 'commute_checkin', { mediaId, values: [T.commuteRideName(at)], payloads: [`ck_in:${pick.id}`, `ck_x:${pick.id}`] })
    if (wamid) await db.execute(sql`update bookings set checkin_wamid = ${wamid} where id = ${pick.id}::uuid`)
    await remember(phone, `${body} [check-in card: commute ride ${model.when_label}]`)
    trace.event({ stage: 'net', name: 'commute_checkin_card', ok: true, payload: { bookingId: pick.id, how: open ? 'card' : 'template' } })
    failures.delete(pick.id)
    return true
  } catch (e: any) {
    failures.set(pick.id, { n: (failures.get(pick.id)?.n ?? 0) + 1, at: Date.now() })
    await db.execute(sql`update bookings set checkin_card_at = null where id = ${pick.id}::uuid and checkin_wamid is null`)
    console.warn('[checkin] card failed:', e?.message)
    trace.event({ stage: 'net', name: 'commute_checkin_card', ok: false, error: e?.message, payload: { bookingId: pick.id } })
    return false
  }
}

/** Every minute: customers with a commute ride today (or tomorrow, from 8 PM) still without its card. */
export async function checkinTick(now = Date.now(), only?: string): Promise<number> {
  const t = dubaiNow(now)
  const last = t.hour >= CARD_HOUR ? addDaysYmd(t.ymd, 1) : t.ymd
  const subs = rowsOf(await db.execute(sql`
    select b.subscriber_id, min(b.scheduled_for) as first from bookings b
      join schedule_groups g on g.group_ref = b.group_ref and g.label = 'commute'
      join subscribers s on s.id = b.subscriber_id
     where b.status in ('pending','scheduled','assigned','confirmed') and b.checkin_card_at is null and b.scheduled_for > now()
       and (b.scheduled_for at time zone 'Asia/Dubai')::date between ${t.ymd}::date and ${last}::date
       -- open WhatsApp window; a quiet customer only while the commute_checkin template can be sent (so closed ones never block the list)
       and (s.last_inbound_at > now() - interval '23 hours' or ${richTemplateUsable('commute_checkin')}::boolean)
       and (${only ?? null}::uuid is null or b.subscriber_id = ${only ?? null}::uuid)
     group by b.subscriber_id order by first limit 200`))
  let n = 0
  for (const s of subs) {
    try { if (await sendNextCard(String(s.subscriber_id), now)) n++ }
    catch (e: any) { console.warn('[checkin] tick failed for a customer:', e?.message) }
  }
  return n
}

// ── reactions: the ride's status on its card ─────────────────
export async function reactionsTick(only?: string): Promise<number> {
  const rows = rowsOf(await db.execute(sql`
    select b.id, b.status, b.checkin_wamid, b.checkin_reaction, s.phone
      from bookings b join subscribers s on s.id = b.subscriber_id
     where b.checkin_wamid is not null and b.status in ('cancelled','completed')
       and coalesce(b.checkin_reaction, '') <> (case when b.status = 'cancelled' then '❌' else '🏁' end)
       and b.scheduled_for > now() - interval '2 days'
       and s.last_inbound_at > now() - interval '23 hours'
       and (${only ?? null}::uuid is null or b.subscriber_id = ${only ?? null}::uuid)
     order by b.scheduled_for limit 100`))
  let n = 0
  for (const r of rows) {
    const emoji = r.status === 'cancelled' ? '❌' : '🏁'
    try {
      if (!(await isWindowOpen(norm(r.phone)))) continue
      const got = rowsOf(await db.execute(sql`update bookings set checkin_reaction = ${emoji}
        where id = ${r.id}::uuid and checkin_reaction is not distinct from ${r.checkin_reaction ?? null} returning id`))
      if (!got.length) continue
      try { await sendReaction(norm(r.phone), String(r.checkin_wamid), emoji); n++ }
      catch (e: any) {
        await db.execute(sql`update bookings set checkin_reaction = ${r.checkin_reaction ?? null} where id = ${r.id}::uuid and checkin_reaction = ${emoji}`)
        console.warn('[checkin] reaction failed:', e?.message)
      }
    } catch (e: any) { console.warn('[checkin] reaction step failed:', e?.message) }
  }
  return n
}

/** A commute ride just finished or was cancelled: its reaction, then the next ride's card. Never throws. */
export async function commuteNudge(subscriberId: string): Promise<void> {
  try { await reactionsTick(subscriberId) } catch (e: any) { console.warn('[checkin] nudge reactions:', e?.message) }
  try { await checkinTick(Date.now(), subscriberId) } catch (e: any) { console.warn('[checkin] nudge card:', e?.message) }
}

// ── taps ─────────────────────────────────────────────────────
export interface CheckinTap { kind: 'in' | 'x' | 'undo'; bookingId: string }
export function extractCheckinTap(message: any): CheckinTap | null {
  const id: string = message?.interactive?.button_reply?.id ?? message?.button?.payload ?? ''
  const m = /^ck_(in|x|undo):([0-9a-f-]{36})$/i.exec(id)
  return m ? { kind: m[1].toLowerCase() as 'in' | 'x' | 'undo', bookingId: m[2] } : null
}

export async function handleCheckinTap(from: string, tap: CheckinTap): Promise<void> {
  try {
    const p = norm(from)
    const b = rowsOf(await db.execute(sql`
      select b.id, b.status, b.scheduled_for, b.checked_in_at, b.checkin_wamid, b.checkin_reaction, b.driver_id, b.booking_ref, s.id as sid, s.name
        from bookings b join subscribers s on s.id = b.subscriber_id
       where b.id = ${tap.bookingId}::uuid and (s.phone = ${p} or s.phone = ${'+' + p}) limit 1`))[0]
    if (!b) { await say(from, 'I couldn’t find that ride. Tell me which one and I’ll help 🙂'); return }
    if (tap.kind === 'undo') {     // [↩️ Undo] under "Your ride … is cancelled ❌" (AK 19–20 Nov)
      const { undoCancel, subscriberByPhone } = await import('../planActions')
      const sub = await subscriberByPhone(from)
      if (sub) {
        const r = await undoCancel(sub, String(b.id))
        trace.event({ stage: 'net', name: 'commute_cancel_undo', ok: true, payload: { bookingId: String(b.id), result: r } })
      }
      return
    }
    if (tap.kind === 'x') {
      // FREE (1 hour or more before, driver not on the way) → no question: cancelled at once, [↩️ Undo] for 5 minutes.
      // It costs a token → the question with the price, as before.
      const { askSkip, holdCancel, subscriberByPhone } = await import('../planActions')
      const sub = await subscriberByPhone(from)
      if (!sub) return
      let r: 'held' | 'ask' | 'done' = 'ask'
      try { r = await holdCancel(sub, String(b.id)) }
      catch (e: any) { console.warn('[checkin] free cancel not held, asking instead:', e?.message) }
      if (r === 'ask') await askSkip(sub, { part: 'both', rideRef: String(b.id), wording: 'cancel' })
      trace.event({ stage: 'net', name: 'commute_checkin_cancel', ok: true, payload: { bookingId: String(b.id), result: r } })
      return
    }
    const status = String(b.status)
    if (DONE.includes(status)) { await say(from, T.CHECKIN_GONE(status)); return }
    // cancelled a moment ago (inside the Undo time) → the same answer as a cancelled ride
    { const { heldRideIds } = await import('../planActions')
      if ((await heldRideIds(String(b.sid))).includes(String(b.id))) { await say(from, T.CHECKIN_GONE('cancelled')); return } }
    const got = rowsOf(await db.execute(sql`
      update bookings set checked_in_at = now() where id = ${b.id}::uuid and checked_in_at is null returning id`))
    if (!got.length) { await say(from, T.ALREADY_CHECKED_IN); return }
    // ✅ on the card and the reply, together
    if (b.checkin_wamid) {
      try {
        await sendReaction(p, String(b.checkin_wamid), '✅')
        await db.execute(sql`update bookings set checkin_reaction = '✅' where id = ${b.id}::uuid and checkin_reaction is null`)
      } catch (e: any) { console.warn('[checkin] ✅ reaction failed (reply still sent):', e?.message) }
    }
    await say(from, T.CHECKED_IN(rideWhen(new Date(b.scheduled_for))))
    trace.event({ stage: 'net', name: 'commute_checked_in', ok: true, payload: { bookingId: String(b.id) } })
    // the driver hears it (no app change: a plain notification)
    if (b.driver_id) {
      void sendToDriver(String(b.driver_id), {
        title: 'Customer checked in ✅',
        body: `${b.booking_ref ?? 'Trip'} at ${timeLabel(new Date(b.scheduled_for))} — ${String(b.name ?? '').trim().split(/\s+/)[0] || 'your customer'} is coming.`,
        data: { kind: 'customer_checked_in', bookingId: String(b.id), bookingRef: String(b.booking_ref ?? '') },
      }).catch(() => {})
    }
  } catch (e: any) {
    console.error('[checkin] tap failed:', e?.message)
    try { await say(from, 'Something went wrong on our side. Mind trying once more? 🙏') } catch { /* ignore */ }
  }
}

// ── "my plan" ────────────────────────────────────────────────
/** The green card of this week's commute plan (weekend: next week when it is set).
 *  'sent' · 'no_plan' (no commute plan) · 'no_rides' (every ride of the week is cancelled) · 'unknown' (no week on file). */
export async function sendPlanCard(subscriberId: string, phone: string): Promise<'sent' | 'no_plan' | 'no_rides' | 'unknown'> {
  const g = rowsOf(await db.execute(sql`
    select group_ref from schedule_groups where subscriber_id = ${subscriberId}::uuid and status = 'active' and group_type = 'routine' and label = 'commute' limit 1`))[0]
  if (!g) return 'no_plan'
  const { currentWeekSpec, buildWeekSpec } = await import('./week')
  // D9 (AK 20 Nov): always this week's card. No week row on file (an older plan, a week not made yet) → this week built from the plan.
  const planned = await currentWeekSpec(String(g.group_ref))
    ?? await buildWeekSpec(String(g.group_ref), blockStart(dubaiNow().ymd), { light: true }).catch(() => null)
  if (!planned) return 'unknown'
  const spec = await withRealRides(String(g.group_ref), planned)   // AK 8 Nov: the card shows the week's REAL rides (a cancelled day is off)
  if (!spec) return 'no_rides'                                     // every ride of the week cancelled → the short text (caller)
  await sendGreen(phone, subscriberId, spec, String(g.group_ref), T.MY_PLAN_BODY)
  // a normal Gozy line (not a hidden memo), so the AI knows the card went out (AK 8 Nov, root fix)
  await remember(phone, `[Sent: your commute plan card, ${spec.week ? weekLabelOf(spec.week.start, spec.week.end) : 'this week'}]`)
  return 'sent'
}

/** The confirmed week, with each ride that is cancelled / skipped taken off its day.
 *  The week's rides not made yet → the plan as confirmed. Every ride gone → null. */
export async function withRealRides(groupRef: string, spec: any): Promise<any | null> {
  try {
    const ws: string | undefined = spec?.week?.start
    if (!ws || !Array.isArray(spec.legs) || !spec.legs.length) return spec
    const rides = rowsOf(await db.execute(sql`
      select id, to_char(scheduled_for at time zone 'Asia/Dubai', 'YYYY-MM-DD') as d, to_char(scheduled_for at time zone 'Asia/Dubai', 'HH24:MI') as t, status
        from bookings where group_ref = ${groupRef}
         and (scheduled_for at time zone 'Asia/Dubai')::date between ${ws}::date and ${addDaysYmd(ws, 4)}::date`))
    if (!rides.length) return spec
    // a ride cancelled a moment ago on the check-in card (inside the Undo time) already counts as cancelled
    const held = new Set<string>()
    try {
      const sid = rowsOf(await db.execute(sql`select subscriber_id from schedule_groups where group_ref = ${groupRef} limit 1`))[0]?.subscriber_id
      if (sid) { const { heldRideIds } = await import('../planActions'); for (const id of await heldRideIds(String(sid))) held.add(id) }
    } catch { /* nothing hidden */ }
    const mins = (hhmm: string) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + (m || 0) }
    const legOf = (t: string, dow: number) => {  // the leg whose time is nearest (a moved time still belongs to its leg); at a tie, the one that runs that weekday
      let best = 0
      const dist = (i: number) => Math.abs(mins(spec.legs[i].timeHHMM) - mins(t))
      const runs = (i: number) => ((spec.legs[i].daysOfWeek ?? spec.daysOfWeek ?? []) as number[]).includes(dow)
      spec.legs.forEach((_l: any, i: number) => { if (dist(i) < dist(best) || (dist(i) === dist(best) && runs(i) && !runs(best))) best = i })
      return best
    }
    const live = new Set<string>()
    for (const r of rides) if (!['cancelled', 'reset'].includes(String(r.status)) && !held.has(String(r.id))) { const dow = new Date(`${r.d}T12:00:00Z`).getUTCDay(); live.add(`${legOf(String(r.t), dow)}:${dow}`) }
    const legs = spec.legs
      .map((l: any, i: number) => ({ ...l, daysOfWeek: (l.daysOfWeek ?? spec.daysOfWeek ?? []).filter((d: number) => live.has(`${i}:${d % 7}`)) }))
      .filter((l: any) => l.daysOfWeek.length)
    if (!legs.length) return null
    const days = [...new Set<number>(legs.flatMap((l: any) => l.daysOfWeek))].sort((a, b) => a - b)
    const commute = spec.commute ? JSON.parse(JSON.stringify(spec.commute)) : spec.commute
    if (commute) {
      const { rolesOf, legMeta } = await import('./plan')
      for (const role of rolesOf(commute)) {
        const l = legs.find((x: any, i: number) => (x.role ?? (i === 0 ? 'w' : 'h')) === role)
        legMeta(commute, role).days = l ? l.daysOfWeek : []
      }
    }
    return { ...spec, legs, daysOfWeek: days, commute }
  } catch (e: any) {
    console.warn('[checkin] real rides not read, the plan as confirmed:', e?.message)
    return spec
  }
}
