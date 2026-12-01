// ============================================================
// GOZY — P1 MANAGE & CANCEL: the ONE place a plan ride is skipped / cancelled
// File: apps/api/src/planActions.ts   (NEW, 30 Oct 2026)
//
// Rules confirmed by AK (Gozy_P1_Customer_Rules_CONFIRMED_30Oct2026.md,
// Gozy_P1_Ops_Actions_CONFIRMED_30Oct2026.md):
//   • The AI NEVER skips or cancels. It only asks CODE (tool plan_request) to
//     send the right question. A ride is skipped / cancelled ONLY after the
//     customer taps [Yes] (or types a bare "yes" — handled here, not by the AI),
//     or after an ops action through the ops API.
//   • After every action the rides are READ BACK from the database. "Skipped ✅"
//     / "Cancelled ✅" is sent only when the database really changed. Otherwise
//     the customer hears "something went wrong" and ops get a WhatsApp alert.
//   • Commute (RS) rides: free until 1 hour before, 1 token after (tools.ts
//     cancelChargeFor). Cancelling the whole plan is free. Ops skips are free.
//   • Rides that are not created yet (a holiday two weeks ahead) are skipped by
//     writing a 'skipped' occurrence: unique(group_ref, pickup_at) then stops
//     the generator from ever creating them.
//   • Every action is one plan_actions row + one system_events line (trace).
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'
import { sendReplyButtons, sendList, type ListRow } from './tripChat/send'
import { loadConversation, saveToConversation } from './conversation'
import { cancelRideWithCharge, balanceLine } from './tools'
import { cancelScheduleGroup } from './routineButtons'
import { cancelRideCascade, handleDriverAssigned, ensureRideCascade } from './dispatch/reminder-queue'
import { onBookingCancelled, onDriverAssigned } from './push/events'
import { pushTripCancelled, pushTripTimeChanged } from './push/messages'
import { tokenLabel } from './tokens'
import { sendOpsAlert } from './opsAlert'
import { isWindowOpen } from './window'
import { setPendingFollowup } from './templates'
import { callName } from './callName'
import { forgetCancelQuote, cancelledRecently } from './cancelQuoteMemory'
import { trace } from './trace'
import { SHIFT_SLOTS, shiftOf, dubaiTime, dubaiParts } from './dispatch/dcmRules'   // DCM Customer slots
import * as CT from './commute/texts'                    // check-in card: free cancel with Undo (20 Nov)
import { sendReaction } from './commute/send'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

export const OPEN = ['pending', 'scheduled', 'assigned', 'confirmed'] as const
const OPEN_SQL = sql`('pending','scheduled','assigned','confirmed')`
const QUOTE_TTL_MIN = 30
const MAX_RANGE_DAYS = 62
const DUBAI = 'Asia/Dubai'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type Part = 'both' | 'morning' | 'evening'

// ─── small helpers ───────────────────────────────────────────

function dayLabel(d: Date): string {        // "Wed 5 Nov"
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: DUBAI, weekday: 'short', day: 'numeric', month: 'short' }).formatToParts(d)
  const g = (t: string) => p.find(x => x.type === t)?.value ?? ''
  return `${g('weekday')} ${g('day')} ${g('month')}`
}
function timeLabel(d: Date): string {       // "07:30 AM"
  return new Intl.DateTimeFormat('en-US', { timeZone: DUBAI, hour: '2-digit', minute: '2-digit', hour12: true }).format(d)
}
function dubaiYmd(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DUBAI, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}
function dubaiHour(d: Date): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: DUBAI, hour: '2-digit', hour12: false }).format(d)) % 24
}
function inPart(d: Date, part: Part): boolean {
  if (part === 'both') return true
  return part === 'morning' ? dubaiHour(d) < 12 : dubaiHour(d) >= 12
}
const cap = (s: string) => s ? s.charAt(0).toUpperCase() + s.slice(1) : s
function placeName(w: any): string {
  const t = String(w?.tag ?? '').trim() || String(w?.place_name ?? '').trim()
    || String(w?.address ?? '').split(',')[0].trim()
  return cap(t) || 'your place'
}
export function routeLabel(waypoints: any): string {
  const w = Array.isArray(waypoints) ? waypoints : []
  if (w.length < 2) return ''
  return `${placeName(w[0])} → ${placeName(w[w.length - 1])}`
}
const isYmd = (s: any) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
function addDaysYmd(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
function daysBetween(a: string, b: string): number {
  return Math.round((new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()) / 86400000)
}

async function remember(phone: string, text: string): Promise<void> {
  try {
    const { conversationId } = await loadConversation(phone)
    // AK 8 Nov (root fix): what the customer was SENT is a normal Gozy line, never a hidden memo —
    // hidden, the AI saw only empty replies after its plan requests and copied that silence.
    await saveToConversation(phone, conversationId, 'assistant', text, 'outbound')
  } catch (e: any) { console.warn('[planActions] could not save to context:', e?.message) }
}
async function say(phone: string, text: string): Promise<void> {
  await sendWhatsAppMessage(phone, text)
  await remember(phone, text)
}
async function ask(phone: string, text: string, buttons: Array<{ id: string; title: string }>): Promise<void> {
  forgetCancelQuote(phone)   // one open question at a time: a typed "yes" answers THIS one
  try { await sendReplyButtons(phone, text, buttons) }
  catch (e: any) {
    console.warn('[planActions] buttons failed, sending text:', e?.message)
    await sendWhatsAppMessage(phone, `${text}\nReply "yes" or "no".`)
  }
  await remember(phone, text)
}

export interface Sub { id: string; phone: string; name: string | null; title: string | null }
export async function subscriberByPhone(phone: string): Promise<Sub | null> {
  const p = String(phone || '').replace(/\+/g, '').replace(/\s/g, '')
  if (!p) return null
  const r = rowsOf(await db.execute(sql`
    select id, phone, name, title from subscribers where phone = ${p} or phone = ${'+' + p} limit 1`))[0]
  return r ? { id: String(r.id), phone: p, name: r.name ?? null, title: r.title ?? null } : null
}
async function subscriberById(id: string): Promise<Sub | null> {
  const r = rowsOf(await db.execute(sql`select id, phone, name, title from subscribers where id = ${id}::uuid limit 1`))[0]
  return r ? { id: String(r.id), phone: String(r.phone ?? '').replace(/\+/g, ''), name: r.name ?? null, title: r.title ?? null } : null
}

/** Ops / system message to a customer: sent now if WhatsApp's 24 h window is
 *  open, otherwise parked and delivered when the customer next writes
 *  (WhatsApp templates for these come at the end of the build — AK). */
export async function notifyCustomer(subscriberId: string, text: string): Promise<'sent' | 'parked' | 'failed'> {
  const s = await subscriberById(subscriberId)
  if (!s?.phone) return 'failed'
  try {
    if (await isWindowOpen(s.phone)) { await say(s.phone, text); return 'sent' }
    await setPendingFollowup(s.phone, { kind: 'text', text })
    return 'parked'
  } catch (e: any) {
    console.error('[planActions] customer message failed:', e?.message)
    return 'failed'
  }
}

function log(name: string, payload: Record<string, unknown>, ok = true): void {
  try { trace.event({ stage: 'net', name: `plan_${name}`, ok, payload }) } catch { /* never blocks */ }
  console.log(`📋 [plan] ${name} ${ok ? '' : 'FAILED '}${JSON.stringify(payload).slice(0, 300)}`)
}

// ─── reading the rides ───────────────────────────────────────

export interface Ride {
  id: string; booking_ref: string | null; group_ref: string | null; scheduled_for: Date
  status: string; waypoints: any; driver_id: string | null; en_route_at: Date | null
  green_card_at: Date | null; created_at: Date | null; occurrence_id: string | null
}
function toRide(r: any): Ride {
  return {
    id: String(r.id), booking_ref: r.booking_ref ?? null, group_ref: r.group_ref ?? null,
    scheduled_for: new Date(r.scheduled_for), status: String(r.status ?? ''), waypoints: r.waypoints,
    driver_id: r.driver_id ?? null, en_route_at: r.en_route_at ? new Date(r.en_route_at) : null,
    green_card_at: r.green_card_at ? new Date(r.green_card_at) : null,
    created_at: r.created_at ? new Date(r.created_at) : null, occurrence_id: r.occurrence_id ?? null,
  }
}
const RIDE_COLS = sql`b.id, b.booking_ref, b.group_ref, b.scheduled_for, b.status, b.waypoints, b.driver_id,
                      b.en_route_at, b.green_card_at, b.created_at, b.occurrence_id`

/** Rides the customer cancelled on the check-in card a moment ago (free, inside the 5-minute Undo). The ride itself is
 *  untouched until the Undo time is over, but everywhere the customer looks it already counts as cancelled.
 *  Never throws: on any problem nothing is hidden. */
export async function heldRideIds(subscriberId: string): Promise<string[]> {
  try {
    return rowsOf(await db.execute(sql`
      select distinct unnest(booking_ids)::text as id from plan_actions
       where subscriber_id = ${subscriberId}::uuid and kind = 'skip'
         and (status = 'held' or (status = 'running' and result->>'hold' = 'true'))
         and created_at > now() - interval '1 day'`)).map((r: any) => String(r.id))
  } catch (e: any) { console.warn('[planActions] held rides not read:', e?.message); return [] }
}

/** Plan rides (RS / S) of this customer that are still open, between two Dubai dates. */
async function planRidesBetween(subscriberId: string, from: string, to: string, part: Part, includeHeld = false): Promise<Ride[]> {
  const held = includeHeld ? [] : await heldRideIds(subscriberId)
  const rows = rowsOf(await db.execute(sql`
    select ${RIDE_COLS} from bookings b
    where b.subscriber_id = ${subscriberId}::uuid and b.group_ref like 'RS%'
      and b.status in ${OPEN_SQL} and b.scheduled_for > now()
      and (b.scheduled_for at time zone ${DUBAI})::date between ${from}::date and ${to}::date
    order by b.scheduled_for`)).map(toRide)
  return rows.filter(r => inPart(r.scheduled_for, part) && !held.includes(r.id))
}

export interface FutureRide { template_id: string; group_ref: string; pickup_at: string; waypoints: any }

/** Routine rides in the range that are NOT created yet (no booking, no
 *  booked/skipped occurrence). Skipping them writes a 'skipped' occurrence. */
async function futureRidesBetween(subscriberId: string, from: string, to: string, part: Part, groupRef?: string | null): Promise<FutureRide[]> {
  const rows = rowsOf(await db.execute(sql`
    with days as (select d::date as d from generate_series(${from}::date, ${to}::date, interval '1 day') d)
    select rb.id as template_id, rb.group_ref, rb.waypoints,
           ((days.d + rb.pickup_time::time) at time zone ${DUBAI}) as pickup_at
    from recurring_bookings rb
    join schedule_groups g on g.group_ref = rb.group_ref and g.group_type = 'routine' and g.status = 'active'
    cross join days
    where g.subscriber_id = ${subscriberId}::uuid
      and (${groupRef ?? null}::text is null or g.group_ref = ${groupRef ?? null})
      and rb.status = 'active' and rb.day_of_week is not null and rb.pickup_time is not null
      and (rb.valid_from is null or days.d >= rb.valid_from) and (rb.valid_to is null or days.d <= rb.valid_to)   -- B3: plan versions
      and extract(dow from days.d) = rb.day_of_week
      and ((days.d + rb.pickup_time::time) at time zone ${DUBAI}) > now()
      and days.d >= coalesce(g.start_date, days.d)
      and not (g.pause_from is not null and g.pause_until is not null and days.d between g.pause_from and g.pause_until)
      and not exists (select 1 from schedule_occurrences o
                       where o.group_ref = rb.group_ref
                         and o.pickup_at = ((days.d + rb.pickup_time::time) at time zone ${DUBAI})
                         and o.status not in ('pending','failed','materializing'))
      and not exists (select 1 from bookings x
                       where x.group_ref = rb.group_ref
                         and x.scheduled_for = ((days.d + rb.pickup_time::time) at time zone ${DUBAI})
                         and x.status in ${OPEN_SQL})
    order by 4`))
  return rows
    .map((r: any) => ({ template_id: String(r.template_id), group_ref: String(r.group_ref), pickup_at: new Date(r.pickup_at).toISOString(), waypoints: r.waypoints }))
    .filter(f => inPart(new Date(f.pickup_at), part))
}

async function rideByRef(subscriberId: string | null, ref: string): Promise<Ride | null> {
  const v = String(ref || '').trim()
  if (!v) return null
  const isUuid = /^[0-9a-f-]{36}$/i.test(v)
  const rows = rowsOf(await db.execute(sql`
    select ${RIDE_COLS}, b.subscriber_id from bookings b
    where ${isUuid ? sql`b.id = ${v}::uuid` : sql`upper(b.booking_ref) = ${v.toUpperCase()}`}
      and (${subscriberId}::uuid is null or b.subscriber_id = ${subscriberId}::uuid)
    limit 1`))
  return rows[0] ? toRide(rows[0]) : null
}

async function nextOpenRide(subscriberId: string, onlyPlan = false): Promise<Ride | null> {
  const held = await heldRideIds(subscriberId)
  const r = rowsOf(await db.execute(sql`
    select ${RIDE_COLS} from bookings b
    where b.subscriber_id = ${subscriberId}::uuid and b.status in ${OPEN_SQL}
      and b.scheduled_for > now() - interval '10 minutes'
      and (${onlyPlan} = false or b.group_ref is not null)
    order by b.scheduled_for limit ${held.length + 1}`)).map(toRide).find(x => !held.includes(x.id))
  return r ?? null
}

/** Commute rule for the customer: free until 1 hour before, 1 token after.
 *  (Same rule as tools.ts cancelChargeFor for RS rides — kept in one place there.) */
async function chargeOf(r: Ride): Promise<number> {
  const q = await cancelRideWithCharge(r.id, { quoteOnly: true })
  return q.ok ? Number(q.charge) : 0
}

// ─── the action row ──────────────────────────────────────────

interface ActionRow {
  id: string; subscriber_id: string; kind: string; group_ref: string | null
  booking_ids: string[]; future: FutureRide[]; charge: number; status: string
  created_by: string; summary: string | null; result: any
}
function toAction(r: any): ActionRow {
  const ids = Array.isArray(r.booking_ids) ? r.booking_ids
    : String(r.booking_ids ?? '').replace(/[{}]/g, '').split(',').filter(Boolean)
  return {
    id: String(r.id), subscriber_id: String(r.subscriber_id), kind: String(r.kind), group_ref: r.group_ref ?? null,
    booking_ids: ids.map(String), future: Array.isArray(r.future) ? r.future : JSON.parse(r.future ?? '[]'),
    charge: Number(r.charge ?? 0), status: String(r.status), created_by: String(r.created_by), summary: r.summary ?? null,
    result: typeof r.result === 'string' ? JSON.parse(r.result) : (r.result ?? null),
  }
}
function uuidArray(ids: string[]) {
  return ids.length ? sql`array[${sql.join(ids.map(i => sql`${i}::uuid`), sql`, `)}]::uuid[]` : sql`'{}'::uuid[]`
}
async function insertAction(a: { subscriber_id: string; kind: string; group_ref?: string | null; booking_ids?: string[];
  future?: FutureRide[]; charge?: number; status?: string; created_by?: string; summary?: string; result?: Record<string, unknown> }): Promise<string> {
  if ((a.status ?? 'quoted') === 'quoted') {
    // One open question per customer: a new one replaces the old one.
    await db.execute(sql`update plan_actions set status = 'expired' where subscriber_id = ${a.subscriber_id}::uuid and status = 'quoted'`)
  }
  const r = rowsOf(await db.execute(sql`
    insert into plan_actions (subscriber_id, kind, group_ref, booking_ids, future, charge, status, created_by, summary, result)
    values (${a.subscriber_id}::uuid, ${a.kind}, ${a.group_ref ?? null}, ${uuidArray(a.booking_ids ?? [])},
            ${JSON.stringify(a.future ?? [])}::jsonb, ${a.charge ?? 0}, ${a.status ?? 'quoted'},
            ${a.created_by ?? 'customer'}, ${a.summary ?? null}, ${a.result ? JSON.stringify(a.result) : null}::jsonb)
    returning id`))[0]
  return String(r.id)
}
async function finishAction(id: string, status: 'done' | 'failed' | 'kept' | 'expired', result: Record<string, unknown>): Promise<void> {
  await db.execute(sql`update plan_actions set status = ${status}, result = ${JSON.stringify(result)}::jsonb,
                       done_at = now() where id = ${id}::uuid`)
}
/** Atomic claim: only ONE tap / typed yes can run a question (double tap = nothing). */
async function claimAction(id: string, subscriberId?: string): Promise<ActionRow | null | 'expired'> {
  const r = rowsOf(await db.execute(sql`
    update plan_actions set status = 'running'
    where id = ${id}::uuid and status = 'quoted'
      and (${subscriberId ?? null}::uuid is null or subscriber_id = ${subscriberId ?? null}::uuid)
      and created_at > now() - make_interval(mins => ${QUOTE_TTL_MIN})
    returning *`))[0]
  if (r) return toAction(r)
  const old = rowsOf(await db.execute(sql`select status, created_at from plan_actions where id = ${id}::uuid`))[0]
  if (old && old.status === 'quoted') {
    await finishAction(id, 'expired', { reason: 'too old' })
    return 'expired'
  }
  return null
}

// ─── CUSTOMER: questions (no change happens here) ────────────

export interface PlanRequest {
  action: 'skip' | 'cancel_plan' | 'next_ride' | 'change_ride' | 'change_plan' | 'day_rides' | 'my_plan'
  date_from?: string; date_to?: string; part?: Part; ride_ref?: string; request_text?: string
}

/** Called by the AI tool plan_request. Sends ONE message and changes NOTHING. */
export async function handlePlanRequest(phone: string, req: PlanRequest): Promise<{ sent: boolean; note: string }> {
  const sub = await subscriberByPhone(phone)
  if (!sub) return { sent: false, note: 'not a member' }
  const part: Part = req.part === 'morning' || req.part === 'evening' ? req.part : 'both'
  switch (req.action) {
    case 'skip':        return askSkip(sub, { from: req.date_from, to: req.date_to, part, rideRef: req.ride_ref })
    case 'cancel_plan': return askCancelPlan(sub)
    case 'next_ride':   return tellNextRide(sub)
    case 'change_ride': return tellChangeRide(sub, { from: req.date_from, part, rideRef: req.ride_ref })
    case 'change_plan': return passPlanChange(sub, req.request_text ?? '')
    case 'day_rides':   return tellDayRides(sub, req.date_from)
    case 'my_plan':     return sendMyPlan(sub)
    default:            return { sent: false, note: 'unknown action' }
  }
}

/** Skip: one ride (ref), a day, several days, mornings / evenings only. */
export async function askSkip(sub: Sub, o: { from?: string; to?: string; part: Part; rideRef?: string; wording?: 'cancel' }): Promise<{ sent: boolean; note: string }> {
  // One ride by its number (or a tap on the list / "Skip this ride" / B3: the check-in card's ❌ Cancel).
  if (o.rideRef) {
    const r = await rideByRef(sub.id, o.rideRef)
    if (!r) { await say(sub.phone, 'I couldn’t find that ride. Tell me which one and I’ll help 🙂'); return { sent: true, note: 'ride not found' } }
    if (!(OPEN as readonly string[]).includes(r.status)) {
      await say(sub.phone, r.status === 'cancelled' ? 'That ride is already cancelled ✅' : 'That ride can no longer be changed here.')
      return { sent: true, note: `ride ${r.status}` }
    }
    if ((await heldRideIds(sub.id)).includes(r.id)) {
      await say(sub.phone, 'That ride is already cancelled ✅')
      return { sent: true, note: 'ride already cancelled by the customer (inside the Undo time)' }
    }
    return quoteRides(sub, [r], [], 'both', null, o.wording)
  }
  // No day given → the list of the next rides to pick from.
  if (!isYmd(o.from)) return sendRideList(sub)
  let from = String(o.from), to = isYmd(o.to) ? String(o.to) : from
  if (to < from) [from, to] = [to, from]
  if (daysBetween(from, to) > MAX_RANGE_DAYS) to = addDaysYmd(from, MAX_RANGE_DAYS)
  const rides = await planRidesBetween(sub.id, from, to, o.part)
  const future = await futureRidesBetween(sub.id, from, to, o.part)
  if (!rides.length && !future.length) {
    await say(sub.phone, `I couldn’t find any planned rides ${from === to ? `on ${dayLabel(new Date(`${from}T08:00:00Z`))}` : 'on those days'}. Your plan stays as it is 🙂`)
    return { sent: true, note: 'nothing to skip' }
  }
  return quoteRides(sub, rides, future, o.part, { from, to })
}

async function sendRideList(sub: Sub): Promise<{ sent: boolean; note: string }> {
  const held = await heldRideIds(sub.id)
  const rows = rowsOf(await db.execute(sql`
    select ${RIDE_COLS} from bookings b
    where b.subscriber_id = ${sub.id}::uuid and b.group_ref like 'RS%' and b.status in ${OPEN_SQL}
      and b.scheduled_for > now()
    order by b.scheduled_for limit 12`)).map(toRide).filter(r => !held.includes(r.id)).slice(0, 10)
  if (!rows.length) { await say(sub.phone, 'You have no planned rides coming up.'); return { sent: true, note: 'no rides' } }
  const list: ListRow[] = rows.map(r => ({
    id: `pa_pick:${r.id}`,
    title: `${dayLabel(r.scheduled_for)} · ${timeLabel(r.scheduled_for)}`.slice(0, 24),
    description: routeLabel(r.waypoints).slice(0, 72) || undefined,
  }))
  const text = 'Which ride would you like to cancel?'
  try { await sendList(sub.phone, text, 'Choose', list) }
  catch (e: any) {
    console.warn('[planActions] list failed:', e?.message)
    await sendWhatsAppMessage(sub.phone, `${text}\n${rows.map(r => `• ${dayLabel(r.scheduled_for)} · ${timeLabel(r.scheduled_for)} ${routeLabel(r.waypoints)}`).join('\n')}\nTell me the day and time.`)
  }
  await remember(sub.phone, text)
  return { sent: true, note: 'list sent' }
}

async function quoteRides(sub: Sub, rides: Ride[], future: FutureRide[], part: Part, range: { from: string; to: string } | null, wording?: 'cancel'): Promise<{ sent: boolean; note: string }> {
  let charge = 0
  const late: Ride[] = []
  for (const r of rides) { const c = await chargeOf(r); charge += c; if (c > 0) late.push(r) }
  const n = rides.length + future.length
  const all = [...rides.map(r => r.scheduled_for), ...future.map(f => new Date(f.pickup_at))].sort((a, b) => a.getTime() - b.getTime())
  const first = all[0], last = all[all.length - 1]
  const sameDay = dubaiYmd(first) === dubaiYmd(last)
  let text: string, yes: string, keep = 'Keep my rides'
  if (n === 1 && rides.length === 1 && late.length === 1) {
    // Scenarios 10 / 11 — inside the last hour, or the driver is on the way: 1 token.
    const r = rides[0]
    const mins = Math.max(0, Math.round((r.scheduled_for.getTime() - Date.now()) / 60000))
    text = r.en_route_at
      ? `Driver is already on the way 🚗\nCancelling now costs *${tokenLabel(charge)}*.\nWould you like to cancel?`
      : `Your ${timeLabel(r.scheduled_for)} ride starts in ${mins} minutes.\nCancelling now costs *${tokenLabel(charge)}*.\nWould you like to cancel?`
    yes = '✅ Yes, cancel'; keep = 'Keep my ride'
  } else if (n === 1) {
    // one ride, free (typed, the list, or the check-in card) — AK 19 Nov: day name + date, the route on its own line
    const d = first, route = routeLabel(rides[0]?.waypoints ?? future[0]?.waypoints)
    text = `Cancel your ride on *${dayLabel(d)}, ${timeLabel(d)}*?${route ? `\n${route}` : ''}\nIt's free 🆓`
    yes = '✅ Yes, cancel'; keep = 'Keep my ride'
  } else {
    const costLine = charge > 0
      ? `It's free, except ${late.map(r => `the ${timeLabel(r.scheduled_for)} ride`).join(' and ')} (starts within the hour): ${tokenLabel(charge)}.`
      : `It's free 🆓`
    if (sameDay && part === 'both') {
      const lines = [...rides.map(r => ({ d: r.scheduled_for, w: r.waypoints })), ...future.map(f => ({ d: new Date(f.pickup_at), w: f.waypoints }))]
        .sort((a, b) => a.d.getTime() - b.d.getTime()).map(x => `• ${timeLabel(x.d)} ${routeLabel(x.w)}`)
      text = `Cancel ${n === 2 ? 'both' : 'all'} rides on *${dayLabel(first)}*?\n${lines.join('\n')}\n${costLine}`
      yes = n === 2 ? '✅ Yes, cancel both' : '✅ Yes, cancel all'
    } else {
      const span = sameDay ? dayLabel(first) : `${dayLabel(first).replace(/ [A-Za-z]{3}$/, m => dubaiYmd(first).slice(0, 7) === dubaiYmd(last).slice(0, 7) ? '' : m)} – ${dayLabel(last)}`
      const which = part === 'morning' ? 'the morning rides' : part === 'evening' ? 'the evening rides' : 'all rides'
      const stay = part === 'morning' ? '\nEvening rides stay.' : part === 'evening' ? '\nMorning rides stay.' : ''
      text = `Cancel ${which} *${span}* (${n} rides)?${stay}\n${costLine}`
      yes = part === 'both' ? '✅ Yes, cancel all' : '✅ Yes, cancel'
    }
  }
  const groupRef = rides[0]?.group_ref ?? future[0]?.group_ref ?? null
  const id = await insertAction({
    subscriber_id: sub.id, kind: 'skip', group_ref: groupRef, booking_ids: rides.map(r => r.id),
    future, charge, summary: text,
    result: { part, wording: wording ?? null, charges: Object.fromEntries(await Promise.all(rides.map(async r => [r.id, await chargeOf(r)] as const))) },
  })
  await ask(sub.phone, text, [{ id: `pa_yes:${id}`, title: yes }, { id: `pa_keep:${id}`, title: keep }])
  log('skip_asked', { action_id: id, subscriber_id: sub.id, rides: rides.length, future: future.length, charge, range })
  return { sent: true, note: `asked to skip ${n} ride(s)` }
}

async function activeGroups(subscriberId: string): Promise<Array<{ group_ref: string; group_type: string }>> {
  return rowsOf(await db.execute(sql`
    select group_ref, group_type from schedule_groups
    where subscriber_id = ${subscriberId}::uuid and status = 'active' and group_type = 'routine' order by group_ref`))
}
function planWord(groups: Array<{ group_ref: string; group_type: string }>): string {
  if (groups.length === 1) return `${groups[0].group_type === 'routine' ? 'commute plan' : 'schedule'} ${groups[0].group_ref}`
  return `plans ${groups.map(g => g.group_ref).join(' and ')}`
}

export async function askCancelPlan(sub: Sub): Promise<{ sent: boolean; note: string }> {
  const groups = await activeGroups(sub.id)
  if (!groups.length) { await say(sub.phone, 'You don’t have an active commute plan right now.'); return { sent: true, note: 'no plan' } }
  const text = `Cancel your whole commute plan?\nAll your coming rides will be cancelled.\nIt's free 🆓`   // AK 19 Nov (2.7)
  const id = await insertAction({ subscriber_id: sub.id, kind: 'cancel_plan', group_ref: groups.map(g => g.group_ref).join(','), summary: text })
  await ask(sub.phone, text, [{ id: `pa_yes:${id}`, title: '✅ Yes, cancel plan' }, { id: `pa_keep:${id}`, title: 'Keep my plan' }])
  log('cancel_plan_asked', { action_id: id, subscriber_id: sub.id, groups: groups.map(g => g.group_ref) })
  return { sent: true, note: 'asked to cancel the plan' }
}

async function driverFirstName(driverId: string | null): Promise<string> {
  if (!driverId) return ''
  const r = rowsOf(await db.execute(sql`select name from drivers where id = ${driverId}::uuid limit 1`))[0]
  return String(r?.name ?? '').trim().split(/\s+/)[0] ?? ''
}

export async function tellNextRide(sub: Sub): Promise<{ sent: boolean; note: string }> {
  const r = await nextOpenRide(sub.id)
  if (!r) { await say(sub.phone, 'You have no upcoming rides right now.'); return { sent: true, note: 'no ride' } }
  const drv = await driverFirstName(r.driver_id)
  const text = `Your next ride: *${dayLabel(r.scheduled_for)} · ${timeLabel(r.scheduled_for)}* ${routeLabel(r.waypoints)}${drv ? ` with ${drv}` : ''} 🚗${await balanceLine(sub.id)}`
  const btn = r.group_ref ? { id: `pa_skip1:${r.id}`, title: '❌ Cancel this ride' } : { id: `cancel_ride:${r.id}`, title: 'Cancel' }
  try { await sendReplyButtons(sub.phone, text, [btn]) } catch { await sendWhatsAppMessage(sub.phone, text) }
  await remember(sub.phone, text)
  return { sent: true, note: 'next ride sent' }
}

/** B3: "my rides tomorrow" — the plan rides of one day (default tomorrow), in order. */
export async function tellDayRides(sub: Sub, ymd?: string): Promise<{ sent: boolean; note: string }> {
  const day = isYmd(ymd) ? String(ymd) : addDaysYmd(dubaiYmd(new Date()), 1)
  const rides = await planRidesBetween(sub.id, day, day, 'both')
  const label = dayLabel(new Date(`${day}T08:00:00Z`))
  if (!rides.length) { await say(sub.phone, `You have no commute rides on *${label}* 🙂`); return { sent: true, note: 'no rides that day' } }
  const lines = rides.map(r => `• ${timeLabel(r.scheduled_for)} ${routeLabel(r.waypoints)}`)
  await say(sub.phone, `Your rides on *${label}*:\n${lines.join('\n')}`)
  return { sent: true, note: `${rides.length} ride(s) listed` }
}

/** "What is my plan?" — three answers (AK 19 Nov, review 2.5):
 *   • a plan with rides this week → the green card + "Here is your commute plan 👆"
 *   • no commute plan             → "You don't have a commute plan yet" + [🚗 Set my commute]
 *   • every ride of the week cancelled → "You have no rides this week … continues next week."
 *  Anything else (the card could not be made, another kind of weekly plan) → the rides of tomorrow, as before. */
export async function sendMyPlan(sub: Sub): Promise<{ sent: boolean; note: string }> {
  let got: 'sent' | 'no_plan' | 'no_rides' | 'unknown' = 'unknown'
  try {
    const { sendPlanCard } = await import('./commute/checkin')
    got = await sendPlanCard(sub.id, sub.phone)
  } catch (e: any) { console.warn('[planActions] plan card failed:', e?.message) }
  if (got === 'sent') return { sent: true, note: 'plan card sent' }
  if (got === 'no_rides') {
    await say(sub.phone, 'You have no rides this week 🙂\nYour plan continues next week.')
    return { sent: true, note: 'no rides this week (all cancelled) — the plan itself continues' }
  }
  if (got === 'no_plan' && !(await activeGroups(sub.id)).length) {
    const text = 'You don’t have a commute plan yet 🙂\nShall we set it up now?'
    try { await sendReplyButtons(sub.phone, text, [{ id: 'cm_set', title: '🚗 Set my commute' }]) }
    catch (e: any) { console.warn('[planActions] set-commute button failed, text only:', e?.message); await sendWhatsAppMessage(sub.phone, text) }
    await remember(sub.phone, text)
    return { sent: true, note: 'no commute plan — asked to set it up' }
  }
  return tellDayRides(sub)
}

export async function tellChangeRide(sub: Sub, o: { from?: string; part: Part; rideRef?: string }): Promise<{ sent: boolean; note: string }> {
  let r: Ride | null = null
  if (o.rideRef) r = await rideByRef(sub.id, o.rideRef)
  else if (isYmd(o.from)) {
    const rs = await planRidesBetween(sub.id, String(o.from), String(o.from), o.part)
    if (rs.length === 1) r = rs[0]
  }
  const text = 'This week’s times and places are fixed, so I can’t change this ride. You can cancel it instead, or change your plan for next week.'
  if (r && r.group_ref && (OPEN as readonly string[]).includes(r.status)) {
    await ask(sub.phone, text, [{ id: `pa_skip1:${r.id}`, title: '❌ Cancel this ride' }, { id: 'pa_noop', title: 'Keep' }])
  } else {
    await say(sub.phone, text)
  }
  return { sent: true, note: 'change explained' }
}

/** Change the plan from next week. The commute-plan editor comes with B2/B3;
 *  until then the request goes to ops, who update it and confirm (AK, P1). */
export async function passPlanChange(sub: Sub, requestText: string): Promise<{ sent: boolean; note: string }> {
  const groups = await activeGroups(sub.id)
  // B3: a commute plan (label 'commute') is changed by the customer with the card for NEXT week
  // (a customer who also has another weekly plan — gym, school — goes to ops as before: the AI uses plan_commute for the commute)
  const commute = rowsOf(await db.execute(sql`
    select 1 from schedule_groups where subscriber_id = ${sub.id}::uuid and status = 'active' and group_type = 'routine' and label = 'commute' limit 1`)).length > 0
  const others = groups.some(x => x.group_type === 'routine') && rowsOf(await db.execute(sql`
    select 1 from schedule_groups where subscriber_id = ${sub.id}::uuid and status = 'active' and group_type = 'routine' and label is distinct from 'commute' limit 1`)).length > 0
  if (commute && !others) return { sent: false, note: 'USE_PLAN_COMMUTE — a change of the commute plan from next week is made with plan_commute (only the change: times, days, a stop, home/office). Code sends the card for next week. Call plan_commute now; write nothing yourself.' }
  await say(sub.phone, 'Got it 👍 Our team will update your plan from next week and confirm with you.')
  await sendOpsAlert('Plan change request', groups.map(g => g.group_ref).join(', ') || '-',
    `${callName(sub.name, sub.title, 'Customer')} (${sub.phone}): ${String(requestText || '').slice(0, 300)}`)
  log('plan_change_requested', { subscriber_id: sub.id, groups: groups.map(g => g.group_ref), text: String(requestText || '').slice(0, 200) })
  return { sent: true, note: 'passed to ops' }
}

// ─── CUSTOMER: the [Yes] tap / typed yes (the ONLY customer path that changes rides) ──

export async function onYes(phone: string, actionId: string): Promise<void> {
  const sub = await subscriberByPhone(phone)
  if (!sub) return
  const a = await claimAction(actionId, sub.id)
  if (a === 'expired') { await say(phone, 'That request expired. Tell me again what you’d like to cancel 🙂'); return }
  if (!a) {
    const st = rowsOf(await db.execute(sql`select status from plan_actions where id = ${actionId}::uuid and subscriber_id = ${sub.id}::uuid`))[0]?.status
    if (st === 'done') await say(phone, 'Already done ✅')
    else if (st === 'expired' || st === 'kept') await say(phone, 'That question has closed — nothing was changed. Tell me again what you’d like to cancel 🙂')
    else if (st === 'failed') await say(phone, 'Our team is checking this one 🙏')
    return   // a tap that is running right now / someone else's id: nothing happens
  }
  if (a.kind === 'skip') {
    // The charge is judged NOW. If it went up since the question (the customer
    // waited into the last hour), nothing runs: the new price is asked again.
    // Per ride: a ride that went up since its quote → ask again. A ride that
    // started / finished meanwhile is left out (it can't be skipped any more).
    const quoted: Record<string, number> = a.result?.charges ?? {}
    let wentUp = false
    const stillOpen: Ride[] = [], keepIds: string[] = []
    for (const bid of a.booking_ids) {
      const r = await rideByRef(sub.id, bid)
      if (!r) continue
      if (r.status === 'cancelled') { keepIds.push(bid); continue }
      if (!(OPEN as readonly string[]).includes(r.status)) continue
      stillOpen.push(r); keepIds.push(bid)
      const c = await chargeOf(r)
      if (c > Number(quoted[bid] ?? (a.booking_ids.length === 1 ? a.charge : 0))) wentUp = true
    }
    a.booking_ids = keepIds
    if (!keepIds.length && !a.future.length) {
      await finishAction(a.id, 'failed', { reason: 'rides already started' })
      await say(phone, 'That ride has already started, so it can’t be cancelled now.')
      return
    }
    if (wentUp) {
      await finishAction(a.id, 'expired', { reason: 'price went up', quoted: a.charge })
      const part: Part = a.result?.part === 'morning' || a.result?.part === 'evening' ? a.result.part : 'both'
      await quoteRides(sub, stillOpen, a.future, part, null, a.result?.wording === 'cancel' ? 'cancel' : undefined)
      return
    }
    const res = await runSkip(a, { free: false })
    await reportSkip(sub, a, res, false)
    // B3: a cancelled commute ride → ❌ on its check-in card, and the next ride's card (if it is due)
    if (res.ok) void import('./commute/checkin').then(m => m.commuteNudge(sub.id)).catch(() => {})
  } else if (a.kind === 'cancel_plan') {
    const res = await runCancelPlan(a)
    if (res.ok) await say(phone, `Your commute plan is cancelled ✅\nWeekend rides still work.\nYou can set a new plan anytime.`)   // AK 19 Nov (2.7)
    else await failed(sub, a, res.problem)
  } else {
    await finishAction(a.id, 'failed', { reason: `unknown kind ${a.kind}` })
  }
}

export async function onKeep(phone: string, actionId: string): Promise<void> {
  const sub = await subscriberByPhone(phone)
  if (!sub) return
  const r = rowsOf(await db.execute(sql`
    update plan_actions set status = 'kept', done_at = now()
    where id = ${actionId}::uuid and subscriber_id = ${sub.id}::uuid and status = 'quoted'
    returning kind`))[0]
  if (!r) return
  await say(phone, r.kind === 'cancel_plan' ? 'Kept 👍 Your plan stays on.' : 'Kept 👍 Your rides stay as planned.')
  log('kept', { action_id: actionId, subscriber_id: sub.id })
}

/** A bare typed yes / no to an open question (answered by CODE, never the AI). */
const NO_RE = /^(no|nope|nah|keep( it| my (ride|rides|plan))?|don'?t|do not|cancel that|لا)[\s.!🙏🙂]*$/iu
export async function answerTypedPlanReply(phone: string, text: string, isYes: (t: string) => boolean): Promise<boolean> {
  try { return await typedPlanReply(phone, text, isYes) }
  catch (e: any) { console.error('[planActions] typed reply check failed (message goes on):', e?.message); return false }
}
async function typedPlanReply(phone: string, text: string, isYes: (t: string) => boolean): Promise<boolean> {
  const t = String(text || '').trim()
  const yes = isYes(t), no = !yes && NO_RE.test(t)
  const sub = await subscriberByPhone(phone)
  if (!sub) return false
  if (!yes && !no) {
    // The customer moved on: the open question is closed, so a later "ok"
    // (to something else) can never skip or cancel a ride.
    await db.execute(sql`update plan_actions set status = 'expired', done_at = now()
      where subscriber_id = ${sub.id}::uuid and status = 'quoted'`).catch(() => {})
    return false
  }
  const open = rowsOf(await db.execute(sql`
    select id, created_at from plan_actions
    where subscriber_id = ${sub.id}::uuid and status = 'quoted'
      and created_at > now() - make_interval(mins => ${QUOTE_TTL_MIN})
    order by created_at desc limit 1`))[0]
  if (!open) return false
  // A yellow card sent AFTER this question is the newer one: the yes is for it.
  const newerCard = rowsOf(await db.execute(sql`
    select 1 from pending_bookings where subscriber_id = ${sub.id}::uuid and status = 'awaiting_confirmation'
      and created_at > ${open.created_at} limit 1`))[0]
  if (newerCard) return false
  try {
    const { conversationId } = await loadConversation(phone)
    await saveToConversation(phone, conversationId, 'user', t, 'inbound')
  } catch { /* history only */ }
  if (yes) await onYes(phone, String(open.id)); else await onKeep(phone, String(open.id))
  return true
}

// ─── FREE CANCEL WITH UNDO — ❌ Cancel on the check-in card (AK 19–20 Nov, review 3.1) ──
// While the cancel is FREE (1 hour or more before the ride, driver not on the way) there is no question:
//   tap → ❌ mark on the card + "Your ride RS6237-05 is cancelled ❌ / Mon 7 Dec, 07:45 AM · Free cancellation" + [↩️ Undo].
// In the backend the ride is HELD for 5 minutes (it is not touched: the driver and the slot stay as they are).
//   • [↩️ Undo] inside the 5 minutes → the hold is dropped, the mark comes off, "Your ride … is back ✅".
//   • after 5 minutes the normal cancel runs ONCE (runSkip, free): driver told once, slot freed, read back.
// The hold is one plan_actions row (status 'held'), so it survives a restart; the minute job (commute/jobs.ts) runs it.
// A cancel that costs a token still asks first (askSkip), as before.
export const HOLD_MIN = 5
const rideWhen = (d: Date) => `${dayLabel(d)}, ${timeLabel(d)}`      // "Mon 7 Dec, 07:45 AM"
/** A fact for the AI (never shown to the customer). */
async function memo(phone: string, text: string): Promise<void> {
  try {
    const { conversationId } = await loadConversation(phone)
    await saveToConversation(phone, conversationId, 'assistant', text, 'outbound', true)
  } catch (e: any) { console.warn('[planActions] could not save the memo:', e?.message) }
}
async function cardOf(bookingId: string): Promise<{ wamid: string | null; reaction: string | null; checkedIn: boolean }> {
  try {
    const r = rowsOf(await db.execute(sql`select checkin_wamid, checkin_reaction, checked_in_at from bookings where id = ${bookingId}::uuid`))[0]
    return { wamid: r?.checkin_wamid ? String(r.checkin_wamid) : null, reaction: r?.checkin_reaction ?? null, checkedIn: !!r?.checked_in_at }
  } catch { return { wamid: null, reaction: null, checkedIn: false } }
}
/** The mark on the check-in card ('' takes it off). Best effort: the message under it is what counts. */
async function markCard(phone: string, bookingId: string, emoji: string): Promise<void> {
  const c = await cardOf(bookingId)
  if (!c.wamid) return
  try {
    await sendReaction(phone, c.wamid, emoji)
    await db.execute(sql`update bookings set checkin_reaction = ${emoji || null} where id = ${bookingId}::uuid`)
  } catch (e: any) { console.warn('[planActions] card mark failed:', e?.message) }
}

/**
 * ❌ Cancel on the check-in card. 'ask' = not a free cancel (or not an open ride) → the caller sends the usual
 * question (askSkip). 'held' = cancelled for the customer, Undo open for 5 minutes. 'done' = it was cancelled already.
 */
export async function holdCancel(sub: Sub, bookingId: string): Promise<'held' | 'ask' | 'done'> {
  const r = await rideByRef(sub.id, bookingId)
  if (!r || !r.group_ref || !(OPEN as readonly string[]).includes(r.status)) return 'ask'
  if ((await heldRideIds(sub.id)).includes(r.id)) { await say(sub.phone, 'That ride is already cancelled ✅'); return 'done' }
  if (r.en_route_at || (await chargeOf(r)) > 0) return 'ask'                 // costs a token → the question with the price, as before
  const ref = r.booking_ref ?? 'ride', when = rideWhen(r.scheduled_for)
  const text = CT.CANCELLED_FREE(ref, when)
  const card = await cardOf(r.id)
  // one hold per ride (a second tap in the same second finds this one)
  const got = rowsOf(await db.execute(sql`
    insert into plan_actions (subscriber_id, kind, group_ref, booking_ids, future, charge, status, created_by, summary, result)
    select ${sub.id}::uuid, 'skip', ${r.group_ref}, ${uuidArray([r.id])}, '[]'::jsonb, 0, 'held', 'customer', ${text},
           ${JSON.stringify({ hold: true, wording: 'cancel', part: 'both', ref, when, prev_reaction: card.reaction })}::jsonb
     where not exists (select 1 from plan_actions p where p.subscriber_id = ${sub.id}::uuid and p.kind = 'skip'
                        and p.status in ('held','running') and p.booking_ids @> ${uuidArray([r.id])})
    returning id`))[0]
  if (!got) return 'done'
  // an older open question would let a typed "yes" cancel something else by surprise → closed
  await db.execute(sql`update plan_actions set status = 'expired', done_at = now() where subscriber_id = ${sub.id}::uuid and status = 'quoted'`).catch(() => {})
  forgetCancelQuote(sub.phone)
  await markCard(sub.phone, r.id, '❌')
  try { await sendReplyButtons(sub.phone, text, [{ id: `ck_undo:${r.id}`, title: CT.UNDO_TITLE }]) }
  catch (e: any) { console.warn('[planActions] Undo button failed, text only:', e?.message); await sendWhatsAppMessage(sub.phone, text) }
  await remember(sub.phone, text)
  await memo(sub.phone, `[System: the customer tapped ❌ Cancel on the check-in card. Commute ride ${ref} (${when}) is cancelled, free of charge. For ${HOLD_MIN} minutes they can tap ↩️ Undo under that message to bring it back (only that button can). Do not cancel it again and do not ask them to confirm.]`)
  log('cancel_held', { action_id: String(got.id), subscriber_id: sub.id, booking_id: r.id, ref })
  return 'held'
}

/** [↩️ Undo] under "Your ride … is cancelled ❌". */
export async function undoCancel(sub: Sub, bookingId: string): Promise<'undone' | 'too_late'> {
  const rows = rowsOf(await db.execute(sql`
    update plan_actions set status = 'kept', done_at = now(), result = coalesce(result, '{}'::jsonb) || '{"undone": true}'::jsonb
     where subscriber_id = ${sub.id}::uuid and kind = 'skip' and status = 'held'
       and booking_ids @> ${uuidArray([bookingId])}
       and created_at > now() - make_interval(mins => ${HOLD_MIN})
    returning id`))
  const r = await rideByRef(sub.id, bookingId)
  const open = !!r && (OPEN as readonly string[]).includes(r.status)
  if (!rows.length) {
    // a second tap on Undo after it worked: the ride is on → the same answer; anything else → too late
    const still = (await heldRideIds(sub.id)).includes(bookingId)
    const undone = rowsOf(await db.execute(sql`
      select 1 from plan_actions where subscriber_id = ${sub.id}::uuid and kind = 'skip' and status = 'kept' and result->>'undone' = 'true'
         and booking_ids @> ${uuidArray([bookingId])} and done_at > now() - interval '1 day' limit 1`)).length > 0
    if (open && !still && undone) { await say(sub.phone, CT.UNDONE(r!.booking_ref ?? 'ride', rideWhen(r!.scheduled_for))); return 'undone' }
    await say(sub.phone, CT.UNDO_TOO_LATE)
    return 'too_late'
  }
  if (!open) {          // cancelled another way meanwhile (ops, the plan) → it cannot come back
    await say(sub.phone, CT.UNDO_TOO_LATE)
    log('cancel_undo_too_late', { subscriber_id: sub.id, booking_id: bookingId, status: r?.status ?? null })
    return 'too_late'
  }
  const c = await cardOf(bookingId)
  await markCard(sub.phone, bookingId, c.checkedIn ? '✅' : '')     // ❌ off; a checked-in ride gets its ✅ back
  const ref = r!.booking_ref ?? 'ride', when = rideWhen(r!.scheduled_for)
  await say(sub.phone, CT.UNDONE(ref, when))
  await memo(sub.phone, `[System: the customer tapped ↩️ Undo. Commute ride ${ref} (${when}) is back on as planned — nothing is cancelled and nothing is pending.]`)
  log('cancel_undone', { action_id: String(rows[0].id), subscriber_id: sub.id, booking_id: bookingId, ref })
  return 'undone'
}

/** Every minute: holds whose Undo time is over → the normal cancel (free), once. Survives restarts (the rows are in the database). */
export async function runCancelHolds(): Promise<number> {
  const due = rowsOf(await db.execute(sql`
    update plan_actions set status = 'running'
     where kind = 'skip' and result->>'hold' = 'true'
       and ((status = 'held' and created_at <= now() - make_interval(mins => ${HOLD_MIN}))
         or (status = 'running' and created_at <= now() - interval '20 minutes' and created_at > now() - interval '1 day'))   -- a run that died half-way: once more
    returning *`)).map(toAction)
  let n = 0
  for (const a of due) {
    const sub = await subscriberById(a.subscriber_id)
    try {
      const res = await runSkip(a, { free: true })
      if (!res.ok) {
        if (sub) await failed(sub, a, res.problem)
        continue
      }
      n++
      if (sub) {
        await memo(sub.phone, `[System: commute ride ${a.result?.ref ?? ''} (${a.result?.when ?? ''}) is now finally cancelled, free of charge. The Undo time is over — it cannot be brought back; a new ride can be booked instead.]`)
        void import('./commute/checkin').then(m => m.commuteNudge(sub.id)).catch(() => {})   // the next ride's check-in card, if it is due
      }
    } catch (e: any) {
      console.error('[planActions] cancel hold failed:', e?.message)
      try { await finishAction(a.id, 'failed', { ...(a.result ?? {}), error: String(e?.message ?? e).slice(0, 300) }) } catch { /* ignore */ }
      if (sub) { try { await failed(sub, a, e?.message) } catch { /* ignore */ } }
    }
  }
  return n
}

// ─── running a skip (customer Yes, or ops) ────────────────────

interface SkipResult { ok: boolean; cancelled: number; futureSkipped: number; charge: number; problem?: string }

async function runSkip(a: ActionRow, o: { free: boolean }): Promise<SkipResult> {
  let charge = 0, cancelled = 0, futureSkipped = 0
  const problems: string[] = []
  // 1. Rides that exist: the same cancel path as every other cancel
  //    (reminders dropped, driver push, ledger) — charge decided by CODE now.
  const soon = new Set(a.booking_ids.length ? rowsOf(await db.execute(sql`
    select id from bookings where id = any(${uuidArray(a.booking_ids)}) and scheduled_for < now() + interval '48 hours'`)).map((x: any) => String(x.id)) : [])
  for (const id of a.booking_ids) {
    // Driver: a push only for rides in the next 48 h; later ones leave his schedule quietly.
    const r = await cancelRideWithCharge(id, { ...(o.free ? { forceCharge: 0 as const } : {}), notifyDriver: soon.has(id) })
    if (!r.ok) { problems.push(`${id}: ${r.reason}`); continue }
    if (!r.already) { cancelled++; charge += Number(r.charge) }
  }
  if (a.booking_ids.length) {
    await db.execute(sql`
      update schedule_occurrences o set status = 'skipped', updated_at = now(), last_error = ${'skip:' + a.id}
      where o.status not in ('completed','skipped')
        and (o.booking_id = any(${uuidArray(a.booking_ids)})
             or o.id in (select b.occurrence_id from bookings b where b.id = any(${uuidArray(a.booking_ids)}) and b.occurrence_id is not null))`)
  }
  // 2. Rides not created yet: a 'skipped' occurrence blocks the generator.
  for (const f of a.future) {
    await db.execute(sql`
      insert into schedule_occurrences (group_ref, subscriber_id, template_id, pickup_at, waypoints, status, last_error)
      values (${f.group_ref}, ${a.subscriber_id}::uuid, ${f.template_id}::uuid, ${f.pickup_at}::timestamptz,
              ${JSON.stringify(f.waypoints ?? [])}::jsonb, 'skipped', ${'skip:' + a.id})
      on conflict (group_ref, pickup_at) do update set status = 'skipped', updated_at = now(), last_error = ${'skip:' + a.id}
        where schedule_occurrences.status in ('pending','failed')`)
    // The reconciler may be creating this ride right now ('materializing'):
    // wait for it to finish (max ~10 s), then cancel the ride it made.
    for (let i = 0; i < 5; i++) {
      const st = rowsOf(await db.execute(sql`
        select status from schedule_occurrences where group_ref = ${f.group_ref} and pickup_at = ${f.pickup_at}::timestamptz`))[0]?.status
      if (st !== 'materializing') break
      await new Promise(res => setTimeout(res, 2000))
    }
    // A ride created since the question (reconciler) → cancelled too, free
    // (it was a not-yet-created ride when the customer said yes).
    const raced = rowsOf(await db.execute(sql`
      select id from bookings where group_ref = ${f.group_ref} and scheduled_for = ${f.pickup_at}::timestamptz
        and status in ${OPEN_SQL}`))
    for (const x of raced) {
      const r = await cancelRideWithCharge(String(x.id), { forceCharge: 0, notifyDriver: new Date(f.pickup_at).getTime() - Date.now() < 48 * 3600 * 1000 })
      if (!r.ok) problems.push(`${x.id}: ${r.reason}`)
    }
    await db.execute(sql`
      update schedule_occurrences set status = 'skipped', updated_at = now(), last_error = ${'skip:' + a.id}
      where group_ref = ${f.group_ref} and pickup_at = ${f.pickup_at}::timestamptz and status in ('pending','failed','booked')`)
  }
  // 3. READ BACK — the only proof.
  const stillOpen = a.booking_ids.length ? Number(rowsOf(await db.execute(sql`
    select count(*)::int as n from bookings where id = any(${uuidArray(a.booking_ids)}) and status in ${OPEN_SQL}`))[0]?.n ?? 0) : 0
  for (const f of a.future) {
    const occ = rowsOf(await db.execute(sql`
      select status from schedule_occurrences where group_ref = ${f.group_ref} and pickup_at = ${f.pickup_at}::timestamptz`))[0]
    const open = rowsOf(await db.execute(sql`
      select 1 from bookings where group_ref = ${f.group_ref} and scheduled_for = ${f.pickup_at}::timestamptz and status in ${OPEN_SQL} limit 1`))[0]
    if (occ?.status === 'skipped' && !open) futureSkipped++
    else problems.push(`future ${f.group_ref} ${f.pickup_at}: ${occ?.status ?? 'missing'}${open ? ' + open ride' : ''}`)
  }
  const ok = stillOpen === 0 && problems.length === 0
  const result = { cancelled, future_skipped: futureSkipped, charge, still_open: stillOpen, problems }
  await finishAction(a.id, ok ? 'done' : 'failed', result)
  log('skip_done', { action_id: a.id, subscriber_id: a.subscriber_id, by: a.created_by, ...result }, ok)
  return { ok, cancelled, futureSkipped, charge, problem: ok ? undefined : (problems[0] ?? `${stillOpen} ride(s) still open`) }
}

async function nextPlanRideAfter(subscriberId: string, after: Date): Promise<Date | null> {
  const r = rowsOf(await db.execute(sql`
    select min(t) as t from (
      select b.scheduled_for as t from bookings b
       where b.subscriber_id = ${subscriberId}::uuid and b.group_ref is not null and b.status in ${OPEN_SQL} and b.scheduled_for > ${after.toISOString()}::timestamptz
      union all
      select o.pickup_at from schedule_occurrences o
       where o.subscriber_id = ${subscriberId}::uuid and o.status = 'pending' and o.pickup_at > ${after.toISOString()}::timestamptz) x`))[0]
  return r?.t ? new Date(r.t) : null
}

async function reportSkip(sub: Sub, a: ActionRow, res: SkipResult, byOps: boolean): Promise<void> {
  if (!res.ok) { await failed(sub, a, res.problem); return }
  const n = res.cancelled + res.futureSkipped
  const all = [...a.future.map(f => new Date(f.pickup_at))]
  const lastRows = a.booking_ids.length ? rowsOf(await db.execute(sql`
    select max(scheduled_for) as t from bookings where id = any(${uuidArray(a.booking_ids)})`)) : []
  if (lastRows[0]?.t) all.push(new Date(lastRows[0].t))
  const last = all.sort((x, y) => x.getTime() - y.getTime()).pop() ?? new Date()
  let text: string
  if (n === 1 && res.charge > 0) {
    text = `Cancelled. It was ${tokenLabel(res.charge)}.${await balanceLine(sub.id)}`
  } else if (n <= 1) {
    text = 'Cancelled ✅ No charge.\nYour driver is informed.'      // AK 19 Nov (2.6)
  } else {
    const cont = await nextPlanRideAfter(sub.id, last)
    const span = a.future.length + a.booking_ids.length
    const multiDay = span > 2
    text = `Cancelled ✅ ${n} rides.${res.charge > 0 ? ` It was ${tokenLabel(res.charge)}.` : ' No charge.'}`
    text += cont && multiDay ? `\nYour plan continues on ${dayLabel(cont)}.` : '\nYour plan continues as normal.'
    if (res.charge > 0) text += await balanceLine(sub.id)
  }
  if (byOps) await notifyCustomer(sub.id, text); else await say(sub.phone, text)
}

async function failed(sub: Sub, a: ActionRow, problem?: string): Promise<void> {
  await say(sub.phone, 'Something went wrong — our team is checking 🙏')
  await sendOpsAlert('Skip / cancel failed', a.group_ref ?? a.booking_ids[0] ?? '-',
    `${callName(sub.name, sub.title, 'Customer')} (${sub.phone}) · action ${a.id} · ${String(problem ?? '').slice(0, 200)}`)
}

// ─── running a plan cancel ───────────────────────────────────

async function runCancelPlan(a: ActionRow): Promise<{ ok: boolean; planWord: string; problem?: string }> {
  const refs = String(a.group_ref ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const groups = rowsOf(await db.execute(sql`
    select group_ref, group_type from schedule_groups
    where subscriber_id = ${a.subscriber_id}::uuid and group_ref in (${sql.join(refs.length ? refs.map(r => sql`${r}`) : [sql`''`], sql`, `)})`))
  const word = planWord(groups.length ? groups : refs.map(r => ({ group_ref: r, group_type: r.toUpperCase().startsWith('RS') ? 'routine' : 'schedule' })))
  // Rides with a driver BEFORE the cancel — they get the "Trip cancelled" push after.
  const withDriver = rowsOf(await db.execute(sql`
    select id from bookings where group_ref in (${sql.join(refs.length ? refs.map(r => sql`${r}`) : [sql`''`], sql`, `)})
      and subscriber_id = ${a.subscriber_id}::uuid and status in ${OPEN_SQL} and driver_id is not null
      and scheduled_for < now() + interval '48 hours'`)).map((r: any) => String(r.id))
  const problems: string[] = []
  for (const ref of refs) {
    try { await cancelScheduleGroup(ref) } catch (e: any) { problems.push(`${ref}: ${e?.message}`) }
  }
  for (const id of withDriver) onBookingCancelled(id)
  // READ BACK
  const left = rowsOf(await db.execute(sql`
    select
      (select count(*)::int from schedule_groups where group_ref in (${sql.join(refs.length ? refs.map(r => sql`${r}`) : [sql`''`], sql`, `)}) and status <> 'cancelled') as groups,
      (select count(*)::int from bookings where group_ref in (${sql.join(refs.length ? refs.map(r => sql`${r}`) : [sql`''`], sql`, `)}) and status in ${OPEN_SQL}) as rides`))[0]
  const ok = problems.length === 0 && Number(left?.groups ?? 1) === 0 && Number(left?.rides ?? 1) === 0
  const result = { groups: refs, open_groups: Number(left?.groups ?? -1), open_rides: Number(left?.rides ?? -1), pushed: withDriver.length, problems }
  await finishAction(a.id, ok ? 'done' : 'failed', result)
  log('cancel_plan_done', { action_id: a.id, subscriber_id: a.subscriber_id, by: a.created_by, ...result }, ok)
  return { ok, planWord: word, problem: ok ? undefined : (problems[0] ?? `${left?.groups} plan(s) / ${left?.rides} ride(s) still open`) }
}

// ─── OPS actions (ops API) — same code, same read-back, logged with the ops name ──

export type OpsResult = { ok: true; message: string; action_id?: string; customer?: string } | { ok: false; error: string }

async function opsRide(ref: string): Promise<(Ride & { subscriber_id: string }) | null> {
  const v = String(ref || '').trim()
  if (!v) return null
  const isUuid = /^[0-9a-f-]{36}$/i.test(v)
  const r = rowsOf(await db.execute(sql`
    select ${RIDE_COLS}, b.subscriber_id from bookings b
    where ${isUuid ? sql`b.id = ${v}::uuid` : sql`upper(b.booking_ref) = ${v.toUpperCase()}`} limit 1`))[0]
  return r ? { ...toRide(r), subscriber_id: String(r.subscriber_id) } : null
}

export async function opsCancelRide(ref: string, chargeOne: boolean, by: string): Promise<OpsResult> {
  const r = await opsRide(ref)
  if (!r) return { ok: false, error: 'ride not found' }
  const id = await insertAction({ subscriber_id: r.subscriber_id, kind: 'ops_cancel_ride', group_ref: r.group_ref,
    booking_ids: [r.id], charge: chargeOne ? 1 : 0, status: 'running', created_by: `ops:${by}` })
  const c = await cancelRideWithCharge(r.id, { forceCharge: chargeOne ? 1 : 0 })
  // B3: the plan slot is marked like a skip, so a later plan change never brings this ride back
  if (c.ok && r.occurrence_id) {
    try { await db.execute(sql`update schedule_occurrences set status = 'skipped', last_error = ${'skip:' + id}, updated_at = now()
      where id = ${r.occurrence_id}::uuid and status in ('pending','booked','notified_1h','notified_15m')`) } catch { /* the weekly sync also reads the cancelled booking */ }
  }
  const back = rowsOf(await db.execute(sql`select status from bookings where id = ${r.id}::uuid`))[0]
  const ok = c.ok && back?.status === 'cancelled'
  await finishAction(id, ok ? 'done' : 'failed', { cancel: c, status_after: back?.status })
  log('ops_cancel_ride', { action_id: id, ride: r.booking_ref, by, charge: chargeOne ? 1 : 0 }, ok)
  if (!ok) return { ok: false, error: c.ok ? `status after: ${back?.status}` : c.reason }
  if (c.ok && c.already) return { ok: true, message: 'already cancelled', action_id: id }
  const text = `Your ride ${r.booking_ref ?? ''} on ${dayLabel(r.scheduled_for)} · ${timeLabel(r.scheduled_for)} is cancelled.${chargeOne ? ` It was 1 token.${await balanceLine(r.subscriber_id)}` : ''}`
  const customer = await notifyCustomer(r.subscriber_id, text)
  return { ok: true, message: 'cancelled', action_id: id, customer }
}

export async function opsCancelPlan(groupRef: string, by: string): Promise<OpsResult> {
  const g = rowsOf(await db.execute(sql`select group_ref, group_type, subscriber_id, status from schedule_groups where group_ref = ${groupRef} limit 1`))[0]
  if (!g) return { ok: false, error: 'plan not found' }
  if (g.status === 'cancelled') return { ok: true, message: 'already cancelled' }
  const id = await insertAction({ subscriber_id: String(g.subscriber_id), kind: 'cancel_plan', group_ref: g.group_ref, status: 'running', created_by: `ops:${by}` })
  const a = toAction(rowsOf(await db.execute(sql`select * from plan_actions where id = ${id}::uuid`))[0])
  const res = await runCancelPlan(a)
  if (!res.ok) return { ok: false, error: res.problem ?? 'cancel failed' }
  const customer = await notifyCustomer(String(g.subscriber_id), `Your ${res.planWord} is cancelled.`)
  return { ok: true, message: 'plan cancelled', action_id: id, customer }
}

/** One ride to another driver. Customer: no message (sees the driver on the T-15 card). */
export async function opsChangeDriver(ref: string, driverId: string, by: string): Promise<OpsResult> {
  const r = await opsRide(ref)
  if (!r) return { ok: false, error: 'ride not found' }
  if (!(OPEN as readonly string[]).includes(r.status)) return { ok: false, error: `ride is ${r.status}` }
  if (!UUID_RE.test(driverId)) return { ok: false, error: 'driver_id must be the driver id' }
  const d = rowsOf(await db.execute(sql`select id from drivers where id = ${driverId}::uuid limit 1`))[0]
  if (!d) return { ok: false, error: 'driver not found' }
  if (r.driver_id === driverId) return { ok: true, message: 'already this driver' }
  const old = r.driver_id
  const id = await insertAction({ subscriber_id: r.subscriber_id, kind: 'ops_driver', group_ref: r.group_ref, booking_ids: [r.id], status: 'running', created_by: `ops:${by}` })
  // Back to 'scheduled': the new driver confirms it himself (17:00 rule unchanged).
  await db.execute(sql`update bookings set driver_id = ${driverId}::uuid,
      status = case when status in ('assigned','confirmed') then 'scheduled' else status end,
      plan_reason = 'ops', planned_at = now()                      -- P2.5: the planner never moves a driver ops placed
    where id = ${r.id}::uuid and status in ${OPEN_SQL}`)
  await db.execute(sql`update assignment_offers set status = 'superseded' where booking_id = ${r.id}::uuid and status = 'pending'`).catch(() => {})
  const back = rowsOf(await db.execute(sql`select driver_id from bookings where id = ${r.id}::uuid`))[0]
  const ok = String(back?.driver_id ?? '') === driverId
  await finishAction(id, ok ? 'done' : 'failed', { from: old, to: back?.driver_id ?? null })
  log('ops_change_driver', { action_id: id, ride: r.booking_ref, by, from: old, to: driverId }, ok)
  if (!ok) return { ok: false, error: 'driver not changed' }
  if (old) void pushTripCancelled({ driverId: old, bookingId: r.id, bookingRef: r.booking_ref ?? '', pickupAt: r.scheduled_for, groupRef: r.group_ref, moved: true }).catch(() => {})
  // The new driver: "New trip for you" for THIS trip — through the one push path (plan_reason = 'ops' → per trip, once).
  onDriverAssigned(r.id)
  return { ok: true, message: 'driver changed', action_id: id }
}

// ─── DCM Board (12 Nov 2026) ─────────────────────────────────
/** Unpin: the planner may move this ride again (a driver ops placed is otherwise never moved). */
export async function opsUnpin(ref: string, by: string): Promise<OpsResult> {
  const r = await opsRide(ref)
  if (!r) return { ok: false, error: 'ride not found' }
  const upd = rowsOf(await db.execute(sql`update bookings set plan_reason = 'kept', planned_at = now()
    where id = ${r.id}::uuid and plan_reason = 'ops' and status in ${OPEN_SQL} returning id`))
  if (!upd.length) {
    // a ride ops parked in Unassigned: hand it back to the planner
    const held = rowsOf(await db.execute(sql`update bookings set plan_reason = null, ops_alerted_at = null
      where id = ${r.id}::uuid and plan_reason = 'hold' and driver_id is null and status in ${OPEN_SQL} returning id`))
    if (!held.length) return { ok: true, message: 'not pinned' }
  }
  const id = await insertAction({ subscriber_id: r.subscriber_id, kind: 'ops_unpin', group_ref: r.group_ref, booking_ids: [r.id], status: 'done', created_by: `ops:${by}`, result: { driver: r.driver_id } })
  log('ops_unpin', { action_id: id, ride: r.booking_ref, by })
  return { ok: true, message: 'unpinned', action_id: id }
}

/** Unpin every commute ride of one Dubai day. */
export async function opsUnpinDay(day: string, by: string): Promise<OpsResult & { rides?: number }> {
  if (!isYmd(day)) return { ok: false, error: 'day must be YYYY-MM-DD' }
  const upd = rowsOf(await db.execute(sql`update bookings set plan_reason = 'kept', planned_at = now()
    where plan_reason = 'ops' and status in ${OPEN_SQL} and group_ref like 'RS%'
      and scheduled_for >= ${day + 'T00:00:00+04:00'}::timestamptz and scheduled_for < ${day + 'T00:00:00+04:00'}::timestamptz + interval '1 day'
    returning id`))
  log('ops_unpin_day', { day, by, rides: upd.length })
  return { ok: true, message: `${upd.length} ride(s) unpinned`, rides: upd.length }
}

/** Before "Auto-assign day": rides ops parked in Unassigned go back to the planner. */
export async function opsReleaseHolds(day: string): Promise<number> {
  if (!isYmd(day)) return 0
  return rowsOf(await db.execute(sql`update bookings set plan_reason = null, ops_alerted_at = null
    where plan_reason = 'hold' and driver_id is null and status in ${OPEN_SQL} and group_ref like 'RS%'
      and scheduled_for >= ${day + 'T00:00:00+04:00'}::timestamptz and scheduled_for < ${day + 'T00:00:00+04:00'}::timestamptz + interval '1 day'
    returning id`)).length
}

/** Hold: take the driver off and keep the ride in "Unassigned" for ops.
 *  No offers go out and the planner leaves it alone (same state as a ride ops were alerted about). */
export async function opsHold(ref: string, by: string): Promise<OpsResult> {
  const r = await opsRide(ref)
  if (!r) return { ok: false, error: 'ride not found' }
  if (!(OPEN as readonly string[]).includes(r.status)) return { ok: false, error: `ride is ${r.status}` }
  if (r.scheduled_for.getTime() <= Date.now()) return { ok: false, error: 'ride is in the past' }
  const old = r.driver_id
  const id = await insertAction({ subscriber_id: r.subscriber_id, kind: 'ops_hold', group_ref: r.group_ref, booking_ids: [r.id], status: 'running', created_by: `ops:${by}` })
  await db.execute(sql`update bookings set driver_id = null,
      status = case when status in ('assigned','confirmed') then 'scheduled' else status end,
      plan_reason = 'hold', planned_at = now(), awaiting_driver_since = null, ops_alerted_at = now()
    where id = ${r.id}::uuid and status in ${OPEN_SQL}`)
  await db.execute(sql`update assignment_offers set status = 'superseded' where booking_id = ${r.id}::uuid and status = 'pending'`).catch(() => {})
  const back = rowsOf(await db.execute(sql`select driver_id, plan_reason from bookings where id = ${r.id}::uuid`))[0]
  const ok = back && back.driver_id == null && back.plan_reason === 'hold'
  await finishAction(id, ok ? 'done' : 'failed', { from: old, to: null })
  log('ops_hold', { action_id: id, ride: r.booking_ref, by, from: old }, !!ok)
  if (!ok) return { ok: false, error: 'driver not removed' }
  if (old) void pushTripCancelled({ driverId: old, bookingId: r.id, bookingRef: r.booking_ref ?? '', pickupAt: r.scheduled_for, groupRef: r.group_ref, moved: true }).catch(() => {})
  return { ok: true, message: 'driver removed — ride is in Unassigned', action_id: id }
}

/** Swap day: two drivers exchange all their open rides of one Dubai day (both sets pinned). */
export async function opsSwapDay(day: string, driverA: string, driverB: string, by: string): Promise<OpsResult & { rides?: number }> {
  if (!isYmd(day)) return { ok: false, error: 'day must be YYYY-MM-DD' }
  if (!UUID_RE.test(driverA) || !UUID_RE.test(driverB) || driverA === driverB) return { ok: false, error: 'two different driver ids are required' }
  const found = rowsOf(await db.execute(sql`select id from drivers where id in (${driverA}::uuid, ${driverB}::uuid)`))
  if (found.length !== 2) return { ok: false, error: 'driver not found' }
  const moved = rowsOf(await db.execute(sql`
    with prev as (
      select id, driver_id from bookings
       where driver_id in (${driverA}::uuid, ${driverB}::uuid) and status in ${OPEN_SQL} and scheduled_for > now()
         and scheduled_for >= ${day + 'T00:00:00+04:00'}::timestamptz and scheduled_for < ${day + 'T00:00:00+04:00'}::timestamptz + interval '1 day'
       for update)
    update bookings b set driver_id = case when prev.driver_id = ${driverA}::uuid then ${driverB}::uuid else ${driverA}::uuid end,
        status = case when b.status in ('assigned','confirmed') then 'scheduled' else b.status end,
        plan_reason = 'ops', planned_at = now()
      from prev where b.id = prev.id
    returning b.id, b.subscriber_id, b.booking_ref, b.scheduled_for, b.group_ref, prev.driver_id as old_driver, b.driver_id as new_driver`))
  for (const m of moved) {
    await db.execute(sql`update assignment_offers set status = 'superseded' where booking_id = ${m.id}::uuid and status = 'pending'`).catch(() => {})
    try {
      await insertAction({ subscriber_id: String(m.subscriber_id), kind: 'ops_driver', group_ref: m.group_ref ?? null, booking_ids: [String(m.id)], status: 'done',
        created_by: `ops:${by}`, result: { from: m.old_driver, to: m.new_driver, swap_day: day } })
    } catch (e: any) { console.warn('[planActions] swap log failed:', e?.message) }
    void pushTripCancelled({ driverId: String(m.old_driver), bookingId: String(m.id), bookingRef: m.booking_ref ?? '', pickupAt: new Date(m.scheduled_for), groupRef: m.group_ref, moved: true }).catch(() => {})
    onDriverAssigned(String(m.id))
  }
  log('ops_swap_day', { day, by, a: driverA, b: driverB, rides: moved.length })
  return { ok: true, message: `${moved.length} ride(s) swapped`, rides: moved.length }
}

/** The customer's main driver: future rides he has not confirmed yet move to the
 *  new driver. Customer: no message now — the new driver shows on the next card. */
export async function opsSetMainDriver(subscriberRef: string, driverId: string, by: string): Promise<OpsResult> {
  const v = String(subscriberRef || '').trim()
  const s = rowsOf(await db.execute(sql`
    select id, main_driver_id from subscribers
    where ${/^[0-9a-f-]{36}$/i.test(v) ? sql`id = ${v}::uuid` : sql`upper(member_ref) = ${v.toUpperCase()}`} limit 1`))[0]
  if (!s) return { ok: false, error: 'customer not found' }
  if (!UUID_RE.test(driverId)) return { ok: false, error: 'driver_id must be the driver id' }
  const d = rowsOf(await db.execute(sql`select id from drivers where id = ${driverId}::uuid limit 1`))[0]
  if (!d) return { ok: false, error: 'driver not found' }
  const old = s.main_driver_id ? String(s.main_driver_id) : null
  const id = await insertAction({ subscriber_id: String(s.id), kind: 'ops_main_driver', status: 'running', created_by: `ops:${by}` })
  await db.execute(sql`update subscribers set main_driver_id = ${driverId}::uuid where id = ${s.id}::uuid`)
  const moved = rowsOf(await db.execute(sql`
    with prev as (
      select id, driver_id from bookings
      where subscriber_id = ${s.id}::uuid and group_ref is not null and scheduled_for > now()
        and status in ('pending','scheduled')
        and (driver_id is null or ${old}::uuid is null or driver_id = ${old}::uuid)
        and driver_id is distinct from ${driverId}::uuid
      for update)
    update bookings b set driver_id = ${driverId}::uuid from prev where b.id = prev.id
    returning b.id, b.booking_ref, b.scheduled_for, b.group_ref, prev.driver_id as old_driver`))
  const back = rowsOf(await db.execute(sql`select main_driver_id from subscribers where id = ${s.id}::uuid`))[0]
  const ok = String(back?.main_driver_id ?? '') === driverId
  await finishAction(id, ok ? 'done' : 'failed', { from: old, to: driverId, rides_moved: moved.length })
  log('ops_main_driver', { action_id: id, subscriber_id: s.id, by, from: old, to: driverId, rides_moved: moved.length }, ok)
  if (!ok) return { ok: false, error: 'main driver not changed' }
  // Old driver: told about the trips of the next 48 h only (no banner storm); the rest leave his schedule quietly.
  for (const m of moved) {
    if (m.old_driver && new Date(m.scheduled_for).getTime() - Date.now() <= 48 * 3600 * 1000) {
      void pushTripCancelled({ driverId: String(m.old_driver), bookingId: String(m.id), bookingRef: m.booking_ref ?? '', pickupAt: new Date(m.scheduled_for), groupRef: m.group_ref, moved: true }).catch(() => {})
    }
  }
  if (moved[0]) onDriverAssigned(String(moved[0].id))   // one "New routine for you" for the group
  return { ok: true, message: `main driver set, ${moved.length} ride(s) moved`, action_id: id }
}

export async function opsChangeTime(ref: string, pickupIso: string, by: string, silent = false): Promise<OpsResult> {
  const r = await opsRide(ref)
  if (!r) return { ok: false, error: 'ride not found' }
  if (!(OPEN as readonly string[]).includes(r.status)) return { ok: false, error: `ride is ${r.status}` }
  // The time must say its zone ("…T08:30:00+04:00" or "…Z"), never server-local.
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(String(pickupIso || '').trim())) return { ok: false, error: 'pickup_at must include the zone, e.g. 2026-11-02T08:30:00+04:00' }
  const t = new Date(pickupIso)
  if (isNaN(t.getTime()) || t.getTime() <= Date.now()) return { ok: false, error: 'new time must be in the future' }
  if (r.group_ref) {
    const clash = rowsOf(await db.execute(sql`select 1 from bookings where group_ref = ${r.group_ref} and scheduled_for = ${t.toISOString()}::timestamptz
      and status in ${OPEN_SQL} and id <> ${r.id}::uuid limit 1`))[0]
    if (clash) return { ok: false, error: 'this plan already has a ride at that time' }
  }
  const id = await insertAction({ subscriber_id: r.subscriber_id, kind: 'ops_time', group_ref: r.group_ref, booking_ids: [r.id], status: 'running', created_by: `ops:${by}` })
  try { await cancelRideCascade(r.id) } catch { /* the worker also checks the time */ }
  // Only the RIDE moves. The occurrence keeps its original slot (status
  // 'booked'), so the generator never re-creates a ride at the old time.
  // cascade_queued_at = null → the reminder cards are queued again for the new time.
  try {
    await db.execute(sql`update bookings set scheduled_for = ${t.toISOString()}::timestamptz, cascade_queued_at = null,
      checkin_card_at = null, checkin_wamid = null, checkin_reaction = null where id = ${r.id}::uuid`)   // B3: a new check-in card for the new time
  } catch (e: any) {
    await finishAction(id, 'failed', { error: e?.message })
    return { ok: false, error: String(e?.message) }
  }
  const back = rowsOf(await db.execute(sql`select scheduled_for from bookings where id = ${r.id}::uuid`))[0]
  const ok = back && new Date(back.scheduled_for).getTime() === t.getTime()
  await finishAction(id, ok ? 'done' : 'failed', { from: r.scheduled_for.toISOString(), to: t.toISOString() })
  log('ops_change_time', { action_id: id, ride: r.booking_ref, by, to: t.toISOString() }, !!ok)
  if (!ok) return { ok: false, error: 'time not changed' }
  if (r.driver_id) void pushTripTimeChanged({ driverId: r.driver_id, bookingId: r.id, bookingRef: r.booking_ref ?? '', pickupAt: t }).catch(() => {})
  // Reminder cards for the new time (on-demand always; plan rides inside 26 h —
  // later ones are queued by the reconciler as before).
  if (!r.group_ref || t.getTime() - Date.now() < 26 * 3600 * 1000) {
    try { if (r.driver_id) await handleDriverAssigned(r.id); else await ensureRideCascade(r.id) }
    catch (e: any) { console.warn('[planActions] re-queue reminders failed:', e?.message) }
  }
  if (silent) return { ok: true, message: 'time changed', action_id: id }                       // DCM Customer slots: a ride the customer was never told about
  const customer = await notifyCustomer(r.subscriber_id, `Your ride ${r.booking_ref ?? ''} on ${dayLabel(t)} is now ${timeLabel(t)}.`)
  return { ok: true, message: 'time changed', action_id: id, customer }
}

// ─── DCM Customer slots (13 Nov 2026) ────────────────────────
// Ops give a customer a slot, or change it, from the Command Center — without waiting for WhatsApp.
// The WhatsApp flow is not touched: nothing here reads or writes a customer's plan, card or chat.
//   • a morning slot = Home → Office, an afternoon / evening slot = Office → Home (his saved places);
//   • one ride per block (morning / afternoon / evening) per day: a ride already there is MOVED;
//   • a NEW ride is only made for a customer who has no WhatsApp plan — his rides come from his plan;
//   • new rides have no driver: the planner (or ops on the Board) places them. No limit is checked here;
//   • rides made here (group RSX…) were never announced to the customer, so moving or removing them sends
//     him nothing. A ride from a WhatsApp plan is moved / cancelled exactly as the ops API always did
//     (the customer is told) — the page asks before it does that.
const MADE_HERE = (groupRef: string | null | undefined): boolean => String(groupRef ?? '').toUpperCase().startsWith('RSX')
export interface SlotDay { day: string; did: 'created' | 'moved' | 'same' | 'removed' | 'skipped'; ride?: string; from?: string; told?: boolean; why?: string }
const SLOT_SET = new Set<string>([...SHIFT_SLOTS.M, ...SHIFT_SLOTS.A, ...SHIFT_SLOTS.E])
const hhmmDubai = (ms: number): string => { const m = dubaiParts(ms).minutes; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` }
const isHomeSql = sql`(lower(coalesce(p.place_type, '')) = 'home' or lower(trim(p.label)) in ('home', 'house'))`
const isOfficeSql = sql`(lower(coalesce(p.place_type, '')) in ('office', 'work') or lower(trim(p.label)) in ('office', 'work'))`

/** Customers for the Customer slots page: name, Home and Office area, WhatsApp plan or not. */
export async function opsSlotCustomers(): Promise<OpsResult & { customers?: any[] }> {
  const rows = rowsOf(await db.execute(sql`
    select s.id, s.name, s.member_ref, s.main_driver_id,
           exists (select 1 from schedule_groups g where g.subscriber_id = s.id and g.group_type = 'routine' and g.status = 'active') as has_plan,
           h.area as home_area, h.cluster_id as home_cluster, o.area as office_area, o.cluster_id as office_cluster
      from subscribers s
      left join lateral (
        select coalesce(nullif(trim(p.area_name), ''), nullif(trim(p.place_name), ''), split_part(p.address_text, ',', 1)) as area, p.cluster_id
          from subscriber_places p where p.subscriber_id = s.id and p.lat is not null and p.lng is not null and ${isHomeSql}
         order by p.last_used_at desc nulls last, p.created_at desc limit 1) h on true
      left join lateral (
        select coalesce(nullif(trim(p.area_name), ''), nullif(trim(p.place_name), ''), split_part(p.address_text, ',', 1)) as area, p.cluster_id
          from subscriber_places p where p.subscriber_id = s.id and p.lat is not null and p.lng is not null and ${isOfficeSql}
         order by p.last_used_at desc nulls last, p.created_at desc limit 1) o on true
     where s.status = 'active'
     order by s.name limit 2000`))
  return { ok: true, message: `${rows.length} customers`, customers: rows.map((r: any) => ({
    id: String(r.id), name: String(r.name ?? ''), member_ref: r.member_ref ?? null, main_driver_id: r.main_driver_id ?? null,
    has_plan: !!r.has_plan, home: r.home_area ?? null, home_cluster: r.home_cluster ?? null, office: r.office_area ?? null, office_cluster: r.office_cluster ?? null,
  })) }
}

/** Give this customer this slot on these days (Mon–Fri dates): move the ride he has in that block, or make one. */
export async function opsAssignSlot(customer: string, days: string[], slot: string, by: string):
  Promise<OpsResult & { created?: number; moved?: number; same?: number; skipped?: string[]; days?: SlotDay[] }> {
  if (!UUID_RE.test(String(customer || ''))) return { ok: false, error: 'customer must be the customer id' }
  if (!SLOT_SET.has(slot)) return { ok: false, error: `slot must be one of ${[...SLOT_SET].join(' ')}` }
  const list = [...new Set((days ?? []).map(String))].filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(0, 7)
  if (!list.length) return { ok: false, error: 'days [YYYY-MM-DD] are required' }
  const sub = rowsOf(await db.execute(sql`
    select s.id, s.name, s.status,
           exists (select 1 from schedule_groups g where g.subscriber_id = s.id and g.group_type = 'routine' and g.status = 'active') as has_plan
      from subscribers s where s.id = ${customer}::uuid limit 1`))[0]
  if (!sub) return { ok: false, error: 'customer not found' }
  const block = shiftOf(dubaiTime(list[0], slot))                                   // M | A | E
  const goes = block === 'M'                                                         // morning: Home → Office
  let places: { home: any; office: any } | null = null
  const loadPlaces = async (): Promise<{ home: any; office: any }> => {
    if (places) return places
    const one = async (cond: any) => rowsOf(await db.execute(sql`
      select p.label, p.address_text, p.place_name, p.lat, p.lng, p.cluster_id from subscriber_places p
       where p.subscriber_id = ${customer}::uuid and p.lat is not null and p.lng is not null and ${cond}
       order by p.last_used_at desc nulls last, p.created_at desc limit 1`))[0] ?? null
    places = { home: await one(isHomeSql), office: await one(isOfficeSql) }
    return places
  }
  const wp = (p: any, type: 'pickup' | 'destination') => ({
    type, address: p.address_text, lat: Number(p.lat), lng: Number(p.lng),
    place_name: p.place_name ?? undefined, tag: String(p.label ?? '').trim() || undefined, v: 6,
  })
  const groupRef = 'RSX' + rowsOf(await db.execute(sql`select upper(substr(md5(${customer}), 1, 6)) as h`))[0].h   // his rides made here (no WhatsApp plan)
  const id = await insertAction({ subscriber_id: customer, kind: 'ops_slot', group_ref: groupRef, status: 'running', created_by: `ops:${by}`, summary: `${slot} on ${list.join(' ')}` })
  let created = 0, moved = 0, same = 0
  const skipped: string[] = [], touched: string[] = [], detail: SlotDay[] = []
  const skip = (day: string, why: string): void => { skipped.push(`${day}: ${why}`); detail.push({ day, did: 'skipped', why }) }
  for (const day of list) {
    const at = dubaiTime(day, slot)
    const dow = dubaiParts(at).dow
    if (dow === 0 || dow === 6) { skip(day, 'weekend'); continue }
    if (at <= Date.now()) { skip(day, 'that slot is in the past'); continue }
    const { from, to } = { from: new Date(dubaiTime(day, '00:00')).toISOString(), to: new Date(dubaiTime(day, '00:00') + 86400_000).toISOString() }
    const have = rowsOf(await db.execute(sql`
      select b.id, b.booking_ref, b.scheduled_for, b.group_ref from bookings b
       where b.subscriber_id = ${customer}::uuid and b.group_ref like 'RS%' and b.status in ${OPEN_SQL}
         and b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz
       order by b.scheduled_for`)).filter((r: any) => shiftOf(new Date(r.scheduled_for).getTime()) === block)
    if (have.length) {
      const r = have[0]
      if (new Date(r.scheduled_for).getTime() === at) { same++; detail.push({ day, did: 'same', ride: String(r.id) }); continue }
      const told = !MADE_HERE(r.group_ref)
      const m = await opsChangeTime(String(r.id), new Date(at).toISOString(), by, !told)
      if (m.ok) { moved++; touched.push(String(r.id)); detail.push({ day, did: 'moved', ride: String(r.id), from: hhmmDubai(new Date(r.scheduled_for).getTime()), told }) }
      else skip(day, String(m.error))
      continue
    }
    if (sub.has_plan) { skip(day, 'he has a WhatsApp plan — new rides come from his plan'); continue }
    const pl = await loadPlaces()
    if (!pl.home || !pl.office) {
      await finishAction(id, 'failed', { error: 'no Home / Office saved', created, moved })
      return { ok: false, error: `${sub.name} has no ${!pl.home ? 'Home' : 'Office'} saved — a slot needs both`, created, moved, same, skipped, days: detail }
    }
    const a = goes ? pl.home : pl.office, b = goes ? pl.office : pl.home
    try {
      const ins = rowsOf(await db.execute(sql`
        insert into bookings (subscriber_id, status, booking_type, waypoints, scheduled_for, rides_declared, group_ref, tracking_token,
                              pickup_cluster_id, dropoff_cluster_id)
        values (${customer}::uuid, 'scheduled', 'routine', ${JSON.stringify([wp(a, 'pickup'), wp(b, 'destination')])}::jsonb,
                ${new Date(at).toISOString()}::timestamptz, 1.0, ${groupRef}, gen_random_uuid(), ${a.cluster_id ?? null}, ${b.cluster_id ?? null})
        returning id`))[0]
      created++; touched.push(String(ins.id)); detail.push({ day, did: 'created', ride: String(ins.id) })
    } catch (e: any) { skip(day, String(e?.message ?? 'not saved').slice(0, 120)) }
  }
  const ok = created + moved + same > 0 || !skipped.length
  await finishAction(id, ok ? 'done' : 'failed', { slot, days: list, created, moved, same, skipped, rides: touched })
  log('ops_slot', { action_id: id, customer, by, slot, created, moved, same, skipped: skipped.length }, ok)
  if (!ok) return { ok: false, error: skipped[0]?.replace(/^\d{4}-\d{2}-\d{2}: /, '') ?? 'nothing changed', created, moved, same, skipped, days: detail }
  return { ok: true, message: `${created} new · ${moved} moved · ${same} already there${skipped.length ? ` · ${skipped.length} not done` : ''}`, action_id: id, created, moved, same, skipped, days: detail }
}

/** Take this customer's ride out of one block (M / A / E) on these days. */
export async function opsRemoveSlot(customer: string, days: string[], block: string, by: string):
  Promise<OpsResult & { removed?: number; skipped?: string[]; days?: SlotDay[] }> {
  if (!UUID_RE.test(String(customer || ''))) return { ok: false, error: 'customer must be the customer id' }
  if (!['M', 'A', 'E'].includes(block)) return { ok: false, error: 'block must be M, A or E' }
  const list = [...new Set((days ?? []).map(String))].filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(0, 7)
  if (!list.length) return { ok: false, error: 'days [YYYY-MM-DD] are required' }
  let removed = 0
  const skipped: string[] = [], detail: SlotDay[] = [], made: string[] = []
  for (const day of list) {
    const from = new Date(dubaiTime(day, '00:00')).toISOString(), to = new Date(dubaiTime(day, '00:00') + 86400_000).toISOString()
    const have = rowsOf(await db.execute(sql`
      select b.id, b.booking_ref, b.scheduled_for, b.group_ref, b.subscriber_id from bookings b
       where b.subscriber_id = ${customer}::uuid and b.group_ref like 'RS%' and b.status in ${OPEN_SQL}
         and b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz and b.scheduled_for > now()
       order by b.scheduled_for`)).filter((r: any) => shiftOf(new Date(r.scheduled_for).getTime()) === block)
    for (const r of have) {
      const was = hhmmDubai(new Date(r.scheduled_for).getTime())
      if (MADE_HERE(r.group_ref)) {
        const c = await cancelRideWithCharge(String(r.id), { forceCharge: 0 })        // free, the driver (if any) is told, the customer is not
        if (c.ok) { removed++; made.push(String(r.id)); detail.push({ day, did: 'removed', ride: String(r.id), from: was, told: false }) }
        else { skipped.push(`${day}: ${c.reason}`); detail.push({ day, did: 'skipped', why: c.reason }) }
      } else {
        const c = await opsCancelRide(String(r.id), false, by)                        // a WhatsApp-plan ride: the ops cancel as it always was
        if (c.ok) { removed++; detail.push({ day, did: 'removed', ride: String(r.id), from: was, told: true }) }
        else { skipped.push(`${day}: ${c.error}`); detail.push({ day, did: 'skipped', why: c.error }) }
      }
    }
  }
  if (made.length) {
    const id = await insertAction({ subscriber_id: customer, kind: 'ops_slot_remove', booking_ids: made, status: 'running', created_by: `ops:${by}`, summary: `${block} on ${list.join(' ')}` })
    await finishAction(id, 'done', { block, days: list, removed: made.length })
  }
  log('ops_slot_remove', { customer, by, block, removed, skipped: skipped.length }, removed > 0 || !skipped.length)
  if (!removed && skipped.length) return { ok: false, error: skipped[0].replace(/^\d{4}-\d{2}-\d{2}: /, ''), removed, skipped, days: detail }
  return { ok: true, message: removed ? `${removed} ride(s) removed` : 'no ride there', removed, skipped, days: detail }
}

/** Ops no-show = exactly what the driver's "no-show" close does (status
 *  cancelled, rides_deducted 1, a 'no_show_closed' incident). The wait-charges
 *  worker then bills it within 30 s — 1 token in total (minus a ½ already taken
 *  for waiting; nothing if the driver came 15+ min late), once, under its lock. */
export async function opsNoShow(ref: string, by: string): Promise<OpsResult> {
  const r = await opsRide(ref)
  if (!r) return { ok: false, error: 'ride not found' }
  if (![...OPEN, 'active'].includes(r.status)) return { ok: false, error: `ride is ${r.status}` }
  if (r.scheduled_for.getTime() > Date.now() + 15 * 60 * 1000) return { ok: false, error: 'pickup time not reached yet — check the ride ref' }
  const id = await insertAction({ subscriber_id: r.subscriber_id, kind: 'ops_no_show', group_ref: r.group_ref, booking_ids: [r.id], charge: 1, status: 'running', created_by: `ops:${by}` })
  // One transaction; the incident is written FIRST so the driver is never
  // pushed "cancelled by the customer" for it (push/events.ts reads it).
  let claimed: any[] = []
  try {
    claimed = await db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into incidents (booking_id, driver_id, subscriber_id, type, level, title, status, resolved_at, resolved_by)
        values (${r.id}::uuid, ${r.driver_id}::uuid, ${r.subscriber_id}::uuid, 'no_show_closed', 4,
                ${`NO-SHOW — closed by ops ${by} (${r.booking_ref ?? '?'})`}, 'resolved', now(), ${`ops:${by}`})`)
      const c = rowsOf(await tx.execute(sql`
        update bookings set status = 'cancelled', rides_deducted = '1.0'
        where id = ${r.id}::uuid and status = ${r.status}
        returning (arrived_at is not null and scheduled_for is not null and arrived_at > scheduled_for + interval '15 minutes') as late`))
      if (!c.length) throw new Error('ride changed meanwhile')
      return c
    })
  } catch (e: any) {
    await finishAction(id, 'failed', { reason: e?.message })
    return { ok: false, error: /changed meanwhile/.test(String(e?.message)) ? 'ride changed meanwhile' : 'no-show failed' }
  }
  try { await cancelRideCascade(r.id) } catch { /* non-fatal */ }
  const late = !!claimed[0]?.late
  await finishAction(id, 'done', { status_after: 'cancelled', no_show: true, late })
  log('ops_no_show', { action_id: id, ride: r.booking_ref, by, late })
  const customer = await notifyCustomer(r.subscriber_id, late
    ? `We missed you at ${timeLabel(r.scheduled_for)}. No charge.`
    : `We missed you at ${timeLabel(r.scheduled_for)}. 1 token used.`)
  return { ok: true, message: late ? 'no-show (driver was late: no charge)' : 'no-show (1 token, billed by the wait-charges worker)', action_id: id, customer }
}

async function groupOf(groupRef: string): Promise<{ group_ref: string; subscriber_id: string; status: string; group_type: string } | null> {
  const g = rowsOf(await db.execute(sql`select group_ref, subscriber_id, status, group_type from schedule_groups where group_ref = ${groupRef} limit 1`))[0]
  return g ? { group_ref: String(g.group_ref), subscriber_id: String(g.subscriber_id), status: String(g.status), group_type: String(g.group_type) } : null
}

/** Ops skip for the customer: free; the customer gets the same "Skipped ✅" message. */
export async function opsSkip(groupRef: string, from: string, to: string, part: Part, by: string, silent = false): Promise<OpsResult & { cancelled?: number }> {
  const g = await groupOf(groupRef)
  if (!g) return { ok: false, error: 'plan not found' }
  if (g.group_type !== 'routine') return { ok: false, error: 'only commute plans (RS) can be skipped here — cancel schedule rides one by one' }
  if (!isYmd(from) || !isYmd(to) || to < from) return { ok: false, error: 'from / to must be YYYY-MM-DD, from ≤ to' }
  if (daysBetween(from, to) > MAX_RANGE_DAYS) return { ok: false, error: `max ${MAX_RANGE_DAYS} days` }
  const rides = (await planRidesBetween(g.subscriber_id, from, to, part, true)).filter(r => r.group_ref === g.group_ref)
  const future = await futureRidesBetween(g.subscriber_id, from, to, part, g.group_ref)
  if (!rides.length && !future.length) return { ok: true, message: 'nothing to skip' }
  const id = await insertAction({ subscriber_id: g.subscriber_id, kind: silent ? 'ops_pause' : 'ops_skip', group_ref: g.group_ref,
    booking_ids: rides.map(r => r.id), future, status: 'running', created_by: `ops:${by}` })
  const a = toAction(rowsOf(await db.execute(sql`select * from plan_actions where id = ${id}::uuid`))[0])
  const res = await runSkip(a, { free: true })
  if (!res.ok) return { ok: false, error: res.problem ?? 'skip failed' }
  if (!silent) { const sub = await subscriberById(g.subscriber_id); if (sub) await reportSkip(sub, a, res, true) }
  return { ok: true, message: `${res.cancelled + res.futureSkipped} ride(s) skipped`, action_id: id, cancelled: res.cancelled + res.futureSkipped }
}

export async function opsPause(groupRef: string, from: string, to: string, by: string): Promise<OpsResult> {
  const g = await groupOf(groupRef)
  if (!g) return { ok: false, error: 'plan not found' }
  if (g.status !== 'active') return { ok: false, error: `plan is ${g.status}` }
  if (g.group_type !== 'routine') return { ok: false, error: 'only commute plans (RS) can be paused' }
  if (!isYmd(from) || !isYmd(to) || to < from) return { ok: false, error: 'from / to must be YYYY-MM-DD, from ≤ to' }
  const sk = await opsSkip(groupRef, from, to, 'both', by, true)
  if (!sk.ok) return sk
  await db.execute(sql`update schedule_groups set pause_from = ${from}::date, pause_until = ${to}::date where group_ref = ${groupRef}`)
  log('ops_pause', { group_ref: groupRef, by, from, to })
  const cont = await nextPlanRideAfter(g.subscriber_id, new Date(`${addDaysYmd(to, 1)}T00:00:00+04:00`))
  const customer = await notifyCustomer(g.subscriber_id,
    `Your plan ${groupRef} is paused until ${dayLabel(new Date(`${to}T08:00:00Z`))}.${cont ? ` It continues on ${dayLabel(cont)}.` : ''}`)
  return { ok: true, message: `paused ${from} → ${to}`, action_id: (sk as any).action_id, customer }
}

/** Resume: the pause ends now; days the pause skipped that are still ahead come back. */
export async function opsResume(groupRef: string, by: string): Promise<OpsResult> {
  const g = await groupOf(groupRef)
  if (!g) return { ok: false, error: 'plan not found' }
  if (g.status !== 'active') return { ok: false, error: `plan is ${g.status}` }
  const paused = rowsOf(await db.execute(sql`select pause_from from schedule_groups where group_ref = ${groupRef}`))[0]
  if (!paused?.pause_from) return { ok: false, error: 'plan is not paused' }
  await db.execute(sql`update schedule_groups set pause_from = null, pause_until = null where group_ref = ${groupRef}`)
  // Occurrences skipped BY A PAUSE (not by the customer's own skips), still
  // ahead → pending again, so the reconciler makes their rides again. A ride
  // the pause cancelled is unlinked first (it stays cancelled, as history).
  // B3: only a slot the plan still has that day (the plan may have changed its times meanwhile) and,
  // for a commute plan, only inside its confirmed weeks (rides_through).
  const back = rowsOf(await db.execute(sql`
    with o as (
      select o.id, o.booking_id from schedule_occurrences o join plan_actions a on o.last_error = 'skip:' || a.id::text
        join schedule_groups g on g.group_ref = o.group_ref
      where o.group_ref = ${groupRef} and o.status = 'skipped' and o.pickup_at > now() and a.kind = 'ops_pause'
        and (g.label is distinct from 'commute' or ((o.pickup_at at time zone 'Asia/Dubai')::date <= g.rides_through
             and not exists (select 1 from public_holidays h where h.day = (o.pickup_at at time zone 'Asia/Dubai')::date)))
        and exists (select 1 from recurring_bookings rb where rb.group_ref = o.group_ref and rb.status = 'active'
              and rb.day_of_week = extract(dow from (o.pickup_at at time zone 'Asia/Dubai'))
              and rb.pickup_time = (o.pickup_at at time zone 'Asia/Dubai')::time
              and (rb.valid_from is null or rb.valid_from <= (o.pickup_at at time zone 'Asia/Dubai')::date)
              and (rb.valid_to is null or rb.valid_to >= (o.pickup_at at time zone 'Asia/Dubai')::date))),
    unlink as (
      update bookings b set occurrence_id = null from o where b.id = o.booking_id and b.status = 'cancelled' returning b.id)
    update schedule_occurrences s set status = 'pending', booking_id = null, child_ref = null, last_error = null, attempts = 0, updated_at = now()
    from o where s.id = o.id
    returning s.id`))
  // the other pause marks (an old time, or a week not confirmed yet) are only placeholders: removed, so the
  // plan's own rides come at their time (generator / the week's green card). A ride the pause cancelled stays as history.
  await db.execute(sql`
    with o as (
      select o.id from schedule_occurrences o join plan_actions a on o.last_error = 'skip:' || a.id::text
      where o.group_ref = ${groupRef} and o.status = 'skipped' and o.pickup_at > now() and a.kind = 'ops_pause'),
    unlink as (
      update bookings b set occurrence_id = null from o where b.occurrence_id = o.id and b.status in ('cancelled','reset') returning b.id)
    delete from schedule_occurrences s using o where s.id = o.id
      and not exists (select 1 from bookings b where b.occurrence_id = s.id and b.status not in ('cancelled','reset'))`)
  const id = await insertAction({ subscriber_id: g.subscriber_id, kind: 'ops_resume', group_ref: groupRef, status: 'done', created_by: `ops:${by}` })
  log('ops_resume', { action_id: id, group_ref: groupRef, by, days_back: back.length })
  const customer = await notifyCustomer(g.subscriber_id, `Your plan ${groupRef} is back ✅`)
  return { ok: true, message: `resumed, ${back.length} ride slot(s) back`, action_id: id, customer }
}

export async function opsListRides(f: { date?: string; driver_id?: string; subscriber_id?: string }): Promise<any[]> {
  const date = isYmd(f.date) ? String(f.date) : dubaiYmd(new Date())
  return rowsOf(await db.execute(sql`
    select b.id, b.booking_ref, b.group_ref, b.status, b.scheduled_for, b.driver_id, b.subscriber_id, b.waypoints
    from bookings b
    where (b.scheduled_for at time zone ${DUBAI})::date = ${date}::date
      and (${f.driver_id ?? null}::uuid is null or b.driver_id = ${f.driver_id ?? null}::uuid)
      and (${f.subscriber_id ?? null}::uuid is null or b.subscriber_id = ${f.subscriber_id ?? null}::uuid)
    order by b.scheduled_for`))
}

export async function opsGetPlan(groupRef: string): Promise<any | null> {
  const g = rowsOf(await db.execute(sql`select * from schedule_groups where group_ref = ${groupRef} limit 1`))[0]
  if (!g) return null
  const rides = rowsOf(await db.execute(sql`
    select id, booking_ref, status, scheduled_for, driver_id from bookings
    where group_ref = ${groupRef} and scheduled_for > now() - interval '1 day' order by scheduled_for`))
  const actions = rowsOf(await db.execute(sql`
    select id, kind, status, created_by, charge, created_at, result from plan_actions
    where group_ref = ${groupRef} or ${groupRef} = any(string_to_array(group_ref, ',')) order by created_at desc limit 50`))
  return { plan: g, rides, actions }
}

// ─── for the AI guard (ai/claude.ts) ─────────────────────────

/** True when a ride or plan of this customer REALLY changed in the last few
 *  minutes (a done plan action, or a ride cancelled). A "skipped ✅" /
 *  "cancelled ✅" line from the AI is only allowed when this is true. */
export async function realChangeRecently(phone: string, minutes = 3): Promise<boolean> {
  try {
    const sub = await subscriberByPhone(phone)
    if (!sub) return false
    const r = rowsOf(await db.execute(sql`
      select
        exists(select 1 from plan_actions where subscriber_id = ${sub.id}::uuid
               and ((status = 'done' and done_at > now() - make_interval(mins => ${minutes}))
                 or (status = 'held' and created_at > now() - make_interval(mins => ${HOLD_MIN + 1})))) as a`))[0]
    return !!r?.a || cancelledRecently(phone)
  } catch { return true }   // cannot check → never replace a reply that may be true
}

// ─── nightly check: what the log says vs what the rides say ──

export async function runPlanActionsCheck(): Promise<{ checked: number; bad: number }> {
  const done = rowsOf(await db.execute(sql`
    select a.id, a.kind, a.group_ref, a.subscriber_id,
           (select count(*)::int from bookings b where b.id = any(a.booking_ids) and b.status in ${OPEN_SQL}) as still_open
    from plan_actions a
    where a.status = 'done' and a.kind in ('skip','ops_skip','ops_pause','ops_cancel_ride')
      and a.done_at > now() - interval '26 hours'`))
  const bad = done.filter((r: any) => Number(r.still_open) > 0)
  for (const b of bad) {
    await sendOpsAlert('Skipped ride still open', b.group_ref ?? '-', `plan_actions ${b.id} (${b.kind}): ${b.still_open} ride(s) still open`)
  }
  // A skipped slot that has an open ride again.
  const back = rowsOf(await db.execute(sql`
    select b.booking_ref from bookings b
    join schedule_occurrences o on o.group_ref = b.group_ref and o.pickup_at = b.scheduled_for and o.status = 'skipped'
    where b.status in ${OPEN_SQL} and b.scheduled_for > now() limit 20`))
  if (back.length) await sendOpsAlert('Skipped ride is open again', back.map((o: any) => o.booking_ref).join(', '), 'check and cancel')
  // Rides of a cancelled plan that are still open.
  const orphan = rowsOf(await db.execute(sql`
    select b.booking_ref from bookings b join schedule_groups g on g.group_ref = b.group_ref
    where g.status = 'cancelled' and b.status in ${OPEN_SQL} and b.scheduled_for > now() limit 20`))
  if (orphan.length) await sendOpsAlert('Cancelled plan has open rides', orphan.map((o: any) => o.booking_ref).join(', '), 'check and cancel')
  // Questions nobody answered → expired (keeps the table clean).
  await db.execute(sql`update plan_actions set status = 'expired', done_at = now()
    where status = 'quoted' and created_at < now() - make_interval(mins => ${QUOTE_TTL_MIN})`)
  // A run that died half-way.
  const stuck = rowsOf(await db.execute(sql`select id from plan_actions where status = 'running' and created_at < now() - interval '15 minutes'`))
  for (const s of stuck) await sendOpsAlert('Skip / cancel stuck', '-', `plan_actions ${s.id} still running`)
  log('nightly_check', { checked: done.length, bad: bad.length, back: back.length, orphan: orphan.length, stuck: stuck.length }, bad.length + back.length + orphan.length + stuck.length === 0)
  return { checked: done.length, bad: bad.length + back.length + orphan.length + stuck.length }
}

/** Runs the check once a day at 02:xx Dubai. */
export function registerPlanActionsCheck(): void {
  let lastDay = ''
  setInterval(() => {
    const now = new Date()
    if (dubaiHour(now) !== 2) return
    const day = dubaiYmd(now)
    if (day === lastDay) return
    lastDay = day
    void runPlanActionsCheck().catch((e: any) => console.error('[planActions] nightly check failed:', e?.message))
  }, 10 * 60 * 1000).unref?.()
}
