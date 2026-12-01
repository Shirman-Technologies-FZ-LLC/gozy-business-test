// ============================================================
// GOZY — BUILD 24b — changes during the ride (locked by AK, 11 Oct 2026)
// File: apps/api/src/tripChat/journey.ts
//
//   ✏️ Change address   the drop-off, or a stop not reached yet
//   ➕ Add stop          before the drop-off; asks before/after when a stop is ahead
//
// Only after Start journey, before Complete. Pickup and time never change.
// Charges: 1st address change free, then ½ ride each; every added stop ½ ride.
// Stops are billed by ride-complete.ts from the route (1.0 + 0.5 per stop);
// address-change charges are read from journey_changes at Complete.
//
// FIXED CODE, NO AI. Safety net (same pattern as the booking card):
//   1. every change is a row in journey_changes BEFORE anything happens;
//   2. the customer sees the full address and confirms;
//   3. Confirm claims the row atomically (double tap = applied once), then the
//      booking route + stop rows change in ONE transaction, after re-checking
//      the ride (finished? stop reached? route changed meanwhile?);
//   4. the driver is told by a chat line + push, retried until sent;
//   5. any failure → the customer is told plainly, ops is alerted, nothing half-done.
// Kill switch: JOURNEY_CHANGES=off → the buttons answer "coming soon".
//
// 24b fix 3 (AK, 11 Oct): ➖ Remove stop — free; only offered while a stop is
// still ahead (booked or added); same safety net; stop row removed + renumbered.
// 24b fix 2 (AK, 11 Oct): many stops — ✏️ Change address / ➕ Add stop come
// back under every Done / No change; typing "add one more stop" / "change my
// drop off" during a started ride starts the same steps; entrances are chosen
// exactly like the booking card (accessPoints.ts) and stored in the same
// waypoint fields; every card line uses the booking card's rowContent().
//
// 17 Oct 2026 (AK): "Route updated" push. When the change is the place the driver
// is driving to RIGHT NOW (new next stop / next place's address or gate changed /
// next stop removed), the driver gets ONE banner over Google Maps with the Gozy
// route voice, and a tap opens Maps there (driver app Build 36+), INSTEAD of the
// chat push. Not while he stands at a stop, not after a newer change, not after
// the ride ended. Every other change: the chat push exactly as before. The chat
// line is written in both cases. See notifyDriver / routePushTarget.
// ============================================================

import crypto from 'node:crypto'
import { sql } from 'drizzle-orm'
import { q, txn } from './db'
import { trace } from '../trace'
import { sendWhatsAppMessage } from '../whatsapp'
import { sendOpsAlert } from '../opsAlert'
import { pushChatMessage, pushRouteChanged } from '../push/messages'
import { enrichPlaceAddress, lookupPlaceNameAt, cleanAddressText, resolvePlaceForRide, genericAskText, nearestBranches, pickBranchByWords } from '../tools'
import { dubaiCheck, phoneKey, OUTSIDE_DUBAI_TEXT, type Branch, type OfferedBranch, type PlaceIssue } from '../addressCheck'   // address fix (13 Oct) · fix 2: no list
import { sendReplyButtons, sendList, SendError, type ReplyButton, type ListRow } from './send'
import { normPhone, isUuid, firstName, customerFirst } from './session'
import {
  JBTN, askNewPlace, askStopPlace, WHICH_ONE, NOT_FOUND, CHANGE_FREE, CHANGE_HALF, STOP_HALF,
  addressDone, stopDone, keptCurrent, rideAreaText, rideRoadText, rideBranchesText, rideStreetText, noStopAdded, RIDE_FINISHED_NO_CHANGE, NOT_STARTED_NO_CHANGE,
  STOP_REACHED, ROUTE_MOVED, CHANGE_FAILED, positionQuestion, positionListQuestion,
  STOP_REACHED_ADD, RIDE_FINISHED_NO_STOP, CARD_NOT_ACTIVE, TAP_CONFIRM, TAP_BELOW, JOURNEY_CHANGE_SOON, RIDE_IN_PROGRESS,
} from './texts'
import { remember } from '../preBookingButtons'
import { BTN, otherEntranceHint, WHICH_STOP_REMOVE, removeCard, stopRemoved, STOPS_KEPT, NO_STOP_TO_REMOVE, STOP_REACHED_REMOVE } from './texts'
import { loadCatalog, matchPlace, chooseDoor, doorLabel, doorsFor, matchDoorByPhrase, lastDoorFor, logDoorChoice, type Use } from '../accessPoints'
import { rowContent } from '../templates/gozyCardKit'
import { removeStopAvailable } from './removeOk'
import { isGoogleMapsLink, placeFromMapsText } from '../mapsLink'
import { readPlaceFromMedia, type PlaceMedia } from '../ai/readPlace'
import { wantsOtherEntrance, asksToChangeEntrance, matchAnswer, matchAnswerNamed, questionText, type Opt } from '../entranceChoice'   // 15 Oct: "another entrance" during the ride → OUR list

export const JOURNEY_CHANGES_ENABLED = process.env.JOURNEY_CHANGES !== 'off'

// AK, 1 Nov 2026: a COMMUTE ride (plan label 'commute') keeps its route — no change during the ride.
// Weekend on-demand rides change as before.
async function isCommuteRide(bookingId: string): Promise<boolean> {
  const r = await q<{ c: boolean }>('journey commute?', sql`
    select exists (select 1 from bookings b join schedule_groups g on g.group_ref = b.group_ref
                    where b.id = ${bookingId}::uuid and g.label = 'commute') as c`)
  return !!(r && r[0] && r[0].c === true)
}
// AK 20 Nov (review 3.7): during a started commute ride NOTHING here answers from word patterns any more
// (patterns answered the wrong messages before). Typed / spoken words go to gozy (the AI): it is told on every
// message that a commute ride is under way, and when the customer asks to change or cancel THAT ride it calls the
// tool `ride_in_progress` → refuseRunningCommuteRide() below re-checks the ride and sends the ONE fixed answer.
// Only an old button TAP (Change address / Add stop) on a commute ride is still answered here, with the same line.
async function refuseCommuteChange(from: string, bookingId: string, how: 'tap' | 'ai' = 'tap', asked = ''): Promise<void> {
  await sendWhatsAppMessage(from, RIDE_IN_PROGRESS)
  await remember(from, RIDE_IN_PROGRESS)
  trace.event({ stage: 'net', name: 'journey_commute_refused', payload: { booking_id: bookingId, how, ...(asked ? { asked: asked.slice(0, 200) } : {}) } })
}

/** The commute ride this customer is in right now (driver tapped Start, not finished), or null. For the AI's context. */
export async function runningCommuteRide(from: string): Promise<{ id: string; ref: string; started: string; route: string } | null> {
  const bid = await startedRideFor(from)
  if (!bid || !(await isCommuteRide(bid))) return null
  const rows = await q<{ booking_ref: string | null; started: string | null; waypoints: any }>('journey running commute', sql`
    select booking_ref, to_char(journey_started_at at time zone 'Asia/Dubai', 'HH12:MI AM') as started, waypoints
      from bookings where id = ${bid}::uuid limit 1`)
  const r = rows?.[0]
  if (!r) return null
  const w: any[] = Array.isArray(r.waypoints) ? r.waypoints : []
  const nm = (x: any) => { const t = String(x?.tag ?? '').trim() || String(x?.place_name ?? '').trim() || String(x?.address ?? '').split(',')[0].trim(); return t ? t.charAt(0).toUpperCase() + t.slice(1) : '' }
  const route = w.length >= 2 ? [nm(w[0]), nm(w[w.length - 1])].filter(Boolean).join(' → ') : ''
  return { id: bid, ref: String(r.booking_ref ?? '').trim(), started: String(r.started ?? '').trim(), route }
}

const lastRefusal = new Map<string, number>()   // one answer per message, even if the tool is called twice
/**
 * The AI decided the customer asks to change or cancel the commute ride that is under way (tool `ride_in_progress`).
 * Code checks again that a commute ride of THIS customer is really running, then sends the fixed line. Nothing is changed.
 */
export async function refuseRunningCommuteRide(from: string, asked = ''): Promise<{ sent: boolean; bookingId?: string }> {
  const phone = normPhone(from)
  const bid = await startedRideFor(from)
  if (!bid || !(await isCommuteRide(bid))) {
    trace.event({ stage: 'net', name: 'journey_commute_refusal_skipped', payload: { reason: bid ? 'not_commute' : 'no_started_ride', asked: asked.slice(0, 200) } })
    return { sent: false }
  }
  const t = lastRefusal.get(phone)
  if (t && Date.now() - t < 20_000) return { sent: true, bookingId: bid }
  lastRefusal.set(phone, Date.now())
  if (lastRefusal.size > 2000) { const k = lastRefusal.keys().next().value; if (k) lastRefusal.delete(k) }
  try { await refuseCommuteChange(from, bid, 'ai', asked) }
  catch (e: any) { lastRefusal.delete(phone); throw e }
  return { sent: true, bookingId: bid }
}

const OPEN_STATES = ['pick_target', 'await_place', 'await_position', 'await_confirm']
const OPEN_SQL = sql.raw(`('pick_target','await_place','await_position','await_confirm')`)
const DEAD = ['cancelled', 'completed', 'reset']
const STALE_MIN = 15
const CANCEL_WORDS = /^(cancel|keep( current)?|no|nope|never ?mind|stop it|leave it|forget it|لا|الغاء|إلغاء)[.!]*$/i

type Wp = { type: string; address: string; lat?: number | string | null; lng?: number | string | null
            place_name?: string | null; tag?: string | null; v?: number; [k: string]: any }

interface Ride {
  id: string; booking_ref: string | null; subscriber_id: string | null; driver_id: string | null
  status: string | null; journey_started_at: string | null; completed_at: string | null
  waypoints: Wp[]; phone: string; customer_name: string; driver_name: string; reached: Set<number>
}
type Kind = 'address' | 'stop' | 'remove'
interface Change {
  id: string; booking_id: string; phone: string; kind: Kind; state: string
  target_index: number | null; insert_index: number | null; place: Wp | null
  route_fingerprint: string | null; charge: string | number
}

// ─── small helpers ─────────────────────────────────────────────

function cap(s: string): string { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s }
function firstSeg(a: string): string { return String(a || '').split(',')[0].trim() }
const PRIVATE_WORDS = new Set(['home', 'office', 'work', 'school', 'gym', 'mall'])

/** What the CUSTOMER sees: their tag first (Home), else the place name, else the first part of the address. */
export function customerLabel(w: Wp | null | undefined): string {
  if (!w) return ''
  const tag = String(w.tag ?? '').trim()
  if (tag) return cap(tag)
  const pn = String(w.place_name ?? '').trim()
  return pn || firstSeg(w.address) || 'the address'
}
/** What the DRIVER sees: never the customer's private word. */
export function driverLabel(w: Wp | null | undefined): string {
  if (!w) return ''
  const pn = String(w.place_name ?? '').trim()
  const tag = String(w.tag ?? '').trim().toLowerCase()
  if (pn && pn.toLowerCase() !== tag && !PRIVATE_WORDS.has(pn.toLowerCase())) return pn
  return firstSeg(w.address) || 'the new address'
}
function short(s: string, n: number): string { return s.length <= n ? s : s.slice(0, n - 1) + '…' }

/** The booking card's two lines for a waypoint (same function the card uses). */
function cardRow(w: Wp | null | undefined): { name: string; address: string } {
  if (!w) return { name: '', address: '' }
  try {
    const tag = String(w.tag ?? '').trim()
    const r = rowContent(tag ? cap(tag) : null, w.place_name, w.address, w.access_point_name)
    return { name: cap(r.name) || customerLabel(w), address: r.address || String(w.address ?? '') }
  } catch { return { name: customerLabel(w), address: String(w.address ?? '') } }
}
const cardName = (w: Wp | null | undefined): string => cardRow(w).name

/** Helper keys used only while a change is open; never written into the booking route. */
const HELPER_KEYS = ['access_point_use', 'access_point_how', 'door_count', 'door_example', 'gate_only']
// 15 Oct (AK): a gate change (same place, another entrance) is ALWAYS free and does not count as
// "the first change" — the next real address change is still the free one.
const GATE_FREE = 'Entrance change is free ✅'
function routeWaypoint(p: Wp, type: string): Wp {
  const out: Wp = { ...p, type }
  for (const k of HELPER_KEYS) delete out[k]
  return out
}

/** Which door list a waypoint uses (same rule as booking): drop-off → dropoff, stop → pickup. */
function useFor(kind: Kind, targetIndex: number | null, last: number): Use {
  return kind === 'address' && (targetIndex ?? last) === last ? 'dropoff' : 'pickup'
}

interface SavedRef { place_id?: string | null; pickup_ap_id?: string | null; dropoff_ap_id?: string | null }

/**
 * Picks the entrance exactly like resolve_addresses does for a booking:
 * saved door → a door the customer named → last time → the place's default.
 * Never blocks: any failure leaves the waypoint without a door.
 */
async function withDoor(wp: Wp, use: Use, raw: string | null, subscriberId: string | null, saved: SavedRef | null): Promise<Wp> {
  const base: Wp = { ...wp }
  delete base.access_point_id; delete base.access_point_name; delete base.place_id
  for (const k of HELPER_KEYS) delete base[k]
  try {
    const cat = await loadCatalog()
    if (!cat.places.length) return base
    const place = (saved?.place_id ? cat.places.find(pl => pl.id === saved.place_id) : undefined)
               ?? matchPlace(cat, { raw: saved ? undefined : (raw ?? undefined), place_name: base.place_name ?? undefined, resolved: base.address, strict: !!saved })
    if (!place) return base
    const savedApId = saved ? ((use === 'pickup' ? saved.pickup_ap_id : saved.dropoff_ap_id) ?? null) : null
    const lastApId = savedApId || !subscriberId ? null : await lastDoorFor(subscriberId, place.id, use)
    const c = chooseDoor(cat, place, use, { raw: raw ?? undefined, savedApId, lastApId })
    const out: Wp = { ...base, place_id: place.id, place_name: base.place_name || place.name,
                      access_point_use: use, door_count: c.options.length }
    if (c.ap) {
      out.access_point_id = c.ap.id
      const label = doorLabel(c)                       // undefined for a single-door place (as on the card)
      if (label) out.access_point_name = label
      out.access_point_how = c.how
      const other = c.options.find(a => a.id !== c.ap!.id)
      if (other && c.options.length > 1) out.door_example = other.name
    }
    return out
  } catch (e: any) {
    console.warn('[journey] door step failed (non-fatal):', e?.message)
    return base
  }
}

/** The customer typed an entrance while the confirm card is open → that door, or null. */
async function switchDoor(p: Wp | null, text: string): Promise<Wp | null> {
  if (!p?.place_id || !text) return null
  try {
    const cat = await loadCatalog()
    const place = cat.places.find(pl => pl.id === p.place_id)
    if (!place) return null
    const use: Use = p.access_point_use === 'dropoff' ? 'dropoff' : 'pickup'
    const doors = doorsFor(cat, place, use)
    if (doors.length <= 1) return null
    const ap = matchDoorByPhrase(doors, text, place.name)
    if (!ap) return null
    const other = doors.find(a => a.id !== ap.id)
    return { ...p, access_point_id: ap.id, access_point_name: ap.name, access_point_how: 'change',
             door_count: doors.length, door_example: other ? other.name : undefined }
  } catch { return null }
}

/** Text + ✏️ Change address / ➕ Add stop (AK, 11 Oct: after every change, so many stops are easy). */
async function sendWithChangeButtons(from: string, bookingId: string, text: string): Promise<void> {
  // ➖ Remove stop only while a stop is still ahead (AK, 11 Oct).
  let stopAhead = false
  try { const r = await loadRide(bookingId); stopAhead = !!(r && r !== 'db' && stopsAhead(r).length > 0) && await removeStopAvailable() } catch { /* 2 buttons */ }
  try {
    await sendReplyButtons(from, text.slice(0, 1000), [
      { id: `change_address:${bookingId}`, title: BTN.changeAddress },
      { id: `add_stop:${bookingId}`,       title: BTN.addStop },
      ...(stopAhead ? [{ id: `remove_stop:${bookingId}`, title: BTN.removeStop }] : []),
    ])
  } catch (e: any) {
    // Refused by WhatsApp → the same line as plain text. A timeout may still have
    // been delivered, so no second copy then (same rule as the 24a cards).
    if (e instanceof SendError) {
      console.warn('[journey] buttons refused, plain text:', e.message)
      await sendWhatsAppMessage(from, text)
    } else console.warn('[journey] buttons send failed (not retried):', e?.message)
  }
}

/** WhatsApp lists hold 10 rows: the last `keep` rows (drop-off / Cancel / Keep current) always stay. */
function fit10(rows: ListRow[], keep = 1): ListRow[] {
  return rows.length <= 10 ? rows : [...rows.slice(0, 10 - keep), ...rows.slice(rows.length - keep)]
}

// Typed requests during a started ride (fixed patterns, no AI).
const STOP_INTENT = /\b(add|another|extra|more)\b[\w\s]{0,12}?\bstops?\b/i
const ADDR_INTENT = /\b(change|update|switch|edit)\b[\w\s]{0,12}?\b(address|drop[\s-]?off|dropoff|destination)\b|\b(new|different|another)\s+(address|drop[\s-]?off|dropoff|destination)\b/i
// Never: "no more stops", "change the pickup", "how much is a stop?", "add a stop tomorrow".
const NOT_INTENT = /\b(no|not|don['’]?t|dont|won['’]?t|can['’]t|didn['’]?t|doesn['’]?t|wasn['’]?t|isn['’]?t|never|without|cancel|remove|delete|skip|missed|wrong|undo|driver|went|pick[\s-]?up|how much|cost|price|charge|tomorrow|tonight|today|next|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|evening|routine|schedule|booking)\b|\b\d{1,2}(:\d{2})?\s*(am|pm)\b|\bat\s+\d{1,2}(:\d{2})?\b/i
// "remove the stop", "cancel my stop", "skip the 2nd stop", "no need for the stop".
const REMOVE_INTENT = /\b(remove|cancel|delete|skip)\b[\w\s]{0,14}?\bstops?\b|\bno need (for |of )?(the |my |a |this |that )?stop\b/i
const NOT_REMOVE = /\b(don['’]?t|dont|not|never|didn['’]?t|doesn['’]?t|wasn['’]?t|isn['’]?t|driver|missed|wrong|went|pick[\s-]?up|how much|cost|price|charge|tomorrow|tonight|today|next|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|evening|routine|schedule|booking|ride|trip|car)\b|\b\d{1,2}(:\d{2})?\s*(am|pm)\b/i
export function typedIntent(text: string): Kind | null {
  const t = String(text ?? '').trim()
  if (!t || t.split(/\s+/).length > 10) return null
  if (/[?؟]\s*$/.test(t) && !/^(can|could|may)\s+(i|we|you)\b/i.test(t)) return null
  if (REMOVE_INTENT.test(t)) return NOT_REMOVE.test(t) ? null : 'remove'
  if (NOT_INTENT.test(t)) return null
  if (STOP_INTENT.test(t)) return 'stop'
  if (ADDR_INTENT.test(t)) return 'address'
  return null
}

export function fingerprint(wps: Wp[]): string {
  const core = wps.map(w => [String(w?.type ?? ''), String(w?.address ?? ''), String(w?.lat ?? ''), String(w?.lng ?? '')])
  return crypto.createHash('sha1').update(JSON.stringify(core)).digest('hex')
}
function okCoord(lat: unknown, lng: unknown): boolean {
  const a = Number(lat), b = Number(lng)
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && !(a === 0 && b === 0)
}
/** Indices of stops still ahead (not reached), in route order. */
function stopsAhead(r: Ride): number[] {
  const out: number[] = []
  for (let i = 1; i < r.waypoints.length - 1; i++) {
    if (String(r.waypoints[i]?.type ?? '').toLowerCase() === 'stop' && !r.reached.has(i)) out.push(i)
  }
  return out
}
function routeLine(wps: Wp[], from: number[]): string {
  return from.map(i => `*${cardName(wps[i])}*`).join(' → ')
}

async function loadRide(bookingId: string): Promise<Ride | null | 'db'> {
  if (!isUuid(bookingId)) return null
  const rows = await q<any>('journey ride', sql`
    select b.id, b.booking_ref, b.subscriber_id, b.driver_id, b.status, b.journey_started_at, b.completed_at,
           b.waypoints,
           regexp_replace(coalesce(s.phone, ''), '[^0-9]', '', 'g') as phone,
           coalesce(s.name, '') as customer_name, coalesce(d.name, '') as driver_name,
           coalesce((select array_agg(st.sequence) from stops st
                      where st.booking_id = b.id and st.sequence >= 0
                        and (st.stop_confirmed_at is not null or st.departure_at is not null)), '{}') as reached
      from bookings b
      left join subscribers s on s.id = b.subscriber_id
      left join drivers d on d.id = b.driver_id
     where b.id = ${bookingId}::uuid limit 1`)
  if (rows === null) return 'db'
  const r = rows[0]
  if (!r) return null
  const wps: Wp[] = Array.isArray(r.waypoints) ? r.waypoints : []
  return {
    id: r.id, booking_ref: r.booking_ref, subscriber_id: r.subscriber_id, driver_id: r.driver_id,
    status: r.status, journey_started_at: r.journey_started_at, completed_at: r.completed_at,
    waypoints: wps, phone: r.phone, customer_name: r.customer_name, driver_name: r.driver_name,
    reached: new Set<number>((Array.isArray(r.reached) ? r.reached : []).map((x: any) => Number(x))),
  }
}

/** Why the ride cannot be changed now (null = it can). */
function blockReason(r: Ride | null, phone: string): string | null {
  if (!r || r.phone !== normPhone(phone)) return 'not_yours'
  if (DEAD.includes(String(r.status ?? '').toLowerCase()) || r.completed_at) return 'finished'
  if (!r.journey_started_at) return 'not_started'
  if (!r.driver_id || r.waypoints.length < 2) return 'finished'
  return null
}
function blockText(reason: string, kind: Kind = 'address'): string {
  if (reason === 'not_started') return NOT_STARTED_NO_CHANGE
  if (reason === 'reached') return kind === 'stop' ? STOP_REACHED_ADD : kind === 'remove' ? STOP_REACHED_REMOVE : STOP_REACHED
  if (reason === 'finished' && kind === 'stop') return RIDE_FINISHED_NO_STOP
  if (reason === 'moved') return ROUTE_MOVED
  if (reason === 'db') return CHANGE_FAILED
  if (reason === 'not_yours') return 'That ride isn’t on this number. Anything I can help with?'
  return RIDE_FINISHED_NO_CHANGE
}

async function loadChange(id: string, phone: string): Promise<Change | null | 'db'> {
  if (!isUuid(id)) return null
  const rows = await q<Change>('journey change', sql`
    select id, booking_id, phone, kind, state, target_index, insert_index, place, route_fingerprint, charge
      from journey_changes where id = ${id}::uuid and phone = ${normPhone(phone)} limit 1`)
  if (rows === null) return 'db'
  return rows[0] ?? null
}
/** Changes the row only while it is still in one of `from` (never overwrites applying/applied). */
async function setChange(id: string, from: string[], f: SQLFields): Promise<boolean> {
  const has = (k: keyof SQLFields) => Object.prototype.hasOwnProperty.call(f, k)
  const placeJson = f.place == null ? null : JSON.stringify(f.place)
  const rows = await q('journey set', sql`
    update journey_changes set
      state             = coalesce(${f.state ?? null}::text, state),
      target_index      = case when ${has('target_index')}::boolean then ${f.target_index ?? null}::int else target_index end,
      insert_index      = case when ${has('insert_index')}::boolean then ${f.insert_index ?? null}::int else insert_index end,
      place             = case when ${has('place')}::boolean then ${placeJson}::jsonb else place end,
      route_fingerprint = case when ${has('route_fingerprint')}::boolean then ${f.route_fingerprint ?? null}::text else route_fingerprint end,
      charge            = case when ${has('charge')}::boolean then ${f.charge ?? 0}::numeric else charge end,
      error             = case when ${has('error')}::boolean then ${f.error ?? null}::text else error end,
      updated_at        = now()
     where id = ${id}::uuid and state in ${from}
     returning id`)
  return !!(rows && rows.length)
}
interface SQLFields {
  state?: string; target_index?: number | null; insert_index?: number | null; place?: Wp | null
  route_fingerprint?: string | null; charge?: number; error?: string | null
}

const id = {
  target:  (c: string, i: number) => `jc_t:${c}:${i}`,
  pos:     (c: string, i: number) => `jc_pos:${c}:${i}`,
  ok:      (c: string) => `jc_ok:${c}`,
  retry:   (c: string) => `jc_retry:${c}`,
  no:      (c: string) => `jc_no:${c}`,
}

/** An old card / a lost race: say so instead of staying silent (never after applied). */
async function staleCard(from: string, bookingId?: string): Promise<void> {
  if (bookingId && isUuid(bookingId)) {
    const ride = await loadRide(bookingId)
    if (ride && ride !== 'db' && !blockReason(ride, from)) { await sendWithChangeButtons(from, bookingId, CARD_NOT_ACTIVE); return }
  }
  await sendWhatsAppMessage(from, CARD_NOT_ACTIVE)
}

// ─── buttons ───────────────────────────────────────────────────

export type JourneyAction = 'jc_t' | 'jc_pos' | 'jc_ok' | 'jc_retry' | 'jc_no'
const J_ACTIONS: JourneyAction[] = ['jc_t', 'jc_pos', 'jc_ok', 'jc_retry', 'jc_no']

/** Our 24b button / list ids: jc_x:<change uuid>[:<index>]. */
export function extractJourneyButton(message: any): { action: JourneyAction; changeId: string; arg: number | null } | null {
  let raw: string | null = null
  if (message?.type === 'interactive') {
    const k = message.interactive?.type
    raw = k === 'button_reply' ? (message.interactive.button_reply?.id ?? null)
        : k === 'list_reply'   ? (message.interactive.list_reply?.id ?? null) : null
  }
  if (!raw) return null
  const parts = String(raw).split(':')
  const action = parts[0] as JourneyAction
  if (!J_ACTIONS.includes(action) || !isUuid(parts[1])) return null
  let arg: number | null = null
  if (action === 'jc_t' || action === 'jc_pos') {
    if (!/^\d{1,2}$/.test(parts[2] ?? '')) return null
    arg = Number(parts[2])
  } else if (parts.length !== 2) return null
  return { action, changeId: parts[1], arg }
}

// ─── 1. the customer taps ✏️ Change address / ➕ Add stop ──────

export async function startJourneyChange(from: string, kind: Kind, bookingId: string): Promise<void> {
  const phone = normPhone(from)
  rideAsks.delete(phone)   // 15 Oct: a new Change replaces an open gate question
  const ride = await loadRide(bookingId)
  if (ride === 'db') { await sendWhatsAppMessage(from, CHANGE_FAILED); return }
  const why = blockReason(ride, phone)
  // AK, 1 Nov 2026: the customer's commute ride (not finished) → never changed during the ride (an old button tap too)
  if (ride && why !== 'not_yours' && why !== 'finished' && await isCommuteRide(ride.id)) { await refuseCommuteChange(from, ride.id); return }
  if (why || !ride) { await sendWhatsAppMessage(from, blockText(why ?? 'finished', kind)); return }

  if (kind === 'remove' && !(await removeStopAvailable())) { await sendWhatsAppMessage(from, JOURNEY_CHANGE_SOON); return }
  // A new tap replaces any open change of this customer / this ride.
  await q('journey close open', sql`
    update journey_changes set state = 'cancelled', error = 'replaced', updated_at = now()
     where (phone = ${phone} or booking_id = ${ride.id}::uuid) and state in ${OPEN_SQL}`)

  const wps = ride.waypoints
  const last = wps.length - 1
  const ahead = stopsAhead(ride)
  if (kind === 'remove' && ahead.length === 0) { await sendWithChangeButtons(from, ride.id, NO_STOP_TO_REMOVE); return }
  const targets = kind === 'address' ? [...ahead, last] : kind === 'remove' ? ahead : []
  // Remove with ONE stop ahead → straight to the confirm card (the removed stop is kept on the row for the card + driver line).
  const removeOne = kind === 'remove' && targets.length === 1
  const firstState = removeOne ? 'await_confirm'
                   : (kind === 'address' || kind === 'remove') && targets.length > 1 ? 'pick_target' : 'await_place'
  const firstTarget = kind === 'address' && targets.length === 1 ? last : removeOne ? targets[0] : null
  const ins = await q<{ id: string }>('journey insert', sql`
    insert into journey_changes (booking_id, phone, kind, state, target_index, place, route_fingerprint, charge)
    values (${ride.id}::uuid, ${phone}, ${kind}, ${firstState}, ${firstTarget}::int,
            ${removeOne ? JSON.stringify(wps[targets[0]]) : null}::jsonb, ${fingerprint(wps)}, 0)
    on conflict do nothing
    returning id`)
  if (!ins || !ins.length) {
    // SQL not run yet? Then the feature is simply not there: the honest "coming soon" line.
    const t = await q<{ ok: boolean }>('journey table', sql`select to_regclass('public.journey_changes') is not null as ok`)
    await sendWhatsAppMessage(from, t && t[0] && t[0].ok === false ? JOURNEY_CHANGE_SOON : CHANGE_FAILED)
    return
  }
  const cid = ins[0].id
  trace.event({ stage: 'net', name: 'journey_start', payload: { change_id: cid, booking_id: ride.id, kind, targets: targets.length, stops_ahead: ahead.length } })
  try {
    if (removeOne) await sendConfirmCard(from, { id: cid, booking_id: ride.id, phone, kind, state: 'await_confirm', target_index: targets[0],
                                                  insert_index: null, place: wps[targets[0]], route_fingerprint: fingerprint(wps), charge: 0 }, ride)
    else await askFirstQuestion(from, cid, kind, wps, ahead, targets)
  } catch (e: any) {
    console.warn('[journey] first question failed:', e?.message)
    // Refused by WhatsApp → close the change and say so. A timeout may have been
    // delivered: leave it open (it expires by itself in 15 min).
    if (e instanceof SendError) {
      await setChange(cid, OPEN_STATES, { state: 'cancelled', error: 'send_failed' })
      await sendWhatsAppMessage(from, CHANGE_FAILED)
    }
  }
}

async function askFirstQuestion(from: string, cid: string, kind: Kind, wps: Wp[], ahead: number[], targets: number[]): Promise<void> {
  const last = wps.length - 1
  if (kind === 'remove') {
    // Which stop? (only stops still ahead)
    const lines = targets.map((t, n) => `${n + 1}️⃣ *${cardName(wps[t])}*`)
    const body = `${WHICH_STOP_REMOVE}\n\n${lines.join('\n')}`.slice(0, 1000)
    if (targets.length <= 2) {
      await sendReplyButtons(from, body, [
        ...targets.map((t, n) => ({ id: id.target(cid, t), title: short(`${n + 1}️⃣ ${customerLabel(wps[t])}`, 20) })),
        { id: id.no(cid), title: JBTN.keepIt },
      ])
    } else {
      const rows: ListRow[] = targets.map((t, n) => ({ id: id.target(cid, t), title: short(`${n + 1}. ${customerLabel(wps[t])}`, 24), description: short(cardRow(wps[t]).address, 72) }))
      rows.push({ id: id.no(cid), title: JBTN.keepIt })
      await sendList(from, body, JBTN.choose, fit10(rows, 1))
    }
    return
  }
  if (kind === 'stop') {
    const line = ahead.length ? routeLine(wps, [...ahead, last]) : `*${cardName(wps[last])}*`
    await sendReplyButtons(from, askStopPlace(line, ahead.length > 0).slice(0, 1000), [{ id: id.no(cid), title: JBTN.cancel }])
    return
  }
  if (targets.length === 1) {
    await sendReplyButtons(from, askNewPlace(cardName(wps[last])).slice(0, 1000), [{ id: id.no(cid), title: JBTN.keepCurrent }])
    return
  }
  // Which one? (drop-off + stops still ahead)
  const lines = targets.map((t, n) => `${n + 1}️⃣ ${t === last ? 'Drop-off' : 'Stop'}: *${cardName(wps[t])}*`)
  const body = `${WHICH_ONE}\n\n${lines.join('\n')}`.slice(0, 1000)
  if (targets.length <= 2) {
    await sendReplyButtons(from, body, [
      ...targets.map((t, n) => ({ id: id.target(cid, t), title: `${n + 1}️⃣ ${t === last ? 'Drop-off' : 'Stop'}` })),
      { id: id.no(cid), title: JBTN.keepCurrent },
    ])
  } else {
    const rows: ListRow[] = targets.map((t, n) => ({
      id: id.target(cid, t),
      title: short(`${n + 1}. ${t === last ? 'Drop-off' : 'Stop'}`, 24),
      description: short(cardName(wps[t]), 72),
    }))
    rows.push({ id: id.no(cid), title: JBTN.keepCurrent })
    await sendList(from, body, JBTN.choose, fit10(rows, 2))     // the drop-off + Keep current always stay
  }
}

// ─── 2. buttons inside the flow ────────────────────────────────

export async function handleJourneyButton(from: string, action: JourneyAction, changeId: string, arg: number | null): Promise<void> {
  const ch = await loadChange(changeId, from)
  if (ch === 'db') { await sendWhatsAppMessage(from, CHANGE_FAILED); return }
  if (!ch) return                                            // not this customer's / unknown: ignore
  rideAsks.delete(normPhone(from))                           // 15 Oct: a tap on the Change closes an open gate question (a later "2" is not a pick)
  trace.event({ stage: 'net', name: 'journey_button', payload: { change_id: ch.id, action, arg, state: ch.state } })
  // AK, 1 Nov 2026: a change on a commute ride (opened before this rule) is never applied
  if (action !== 'jc_no' && await isCommuteRide(ch.booking_id)) {
    if (OPEN_STATES.includes(ch.state)) await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'commute_no_change' })
    await refuseCommuteChange(from, ch.booking_id)
    return
  }

  if (action === 'jc_no') {
    if (!OPEN_STATES.includes(ch.state)) return              // already finished: an old card
    if (!(await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'customer_kept' }))) return   // Confirm won the race
    const ride = await loadRide(ch.booking_id)
    const dest = ride && ride !== 'db' ? cardName(ride.waypoints[ride.waypoints.length - 1]) : 'your drop-off'
    const line = ch.kind === 'stop' ? noStopAdded(dest) : ch.kind === 'remove' ? STOPS_KEPT : keptCurrent(dest)
    // Ride still going → the 2 buttons again, so the customer can change / add later.
    if (ride && ride !== 'db' && !blockReason(ride, from)) await sendWithChangeButtons(from, ch.booking_id, line)
    else await sendWhatsAppMessage(from, line)
    return
  }
  if (action === 'jc_ok') { await applyChange(from, ch); return }

  const ride = await loadRide(ch.booking_id)
  if (ride === 'db') { await sendWhatsAppMessage(from, CHANGE_FAILED); return }
  const why = blockReason(ride, from)
  if (why || !ride) {
    if (OPEN_STATES.includes(ch.state)) await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: why ?? 'blocked' })
    await sendWhatsAppMessage(from, blockText(why ?? 'finished', ch.kind))
    return
  }
  const wps = ride.waypoints, last = wps.length - 1

  if (action === 'jc_t' && ch.kind === 'remove') {
    if (ch.state !== 'pick_target' || arg === null) return
    if (fingerprint(wps) !== ch.route_fingerprint) { await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'moved' }); await sendWithChangeButtons(from, ch.booking_id, ROUTE_MOVED); return }
    if (!stopsAhead(ride).includes(arg)) { await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'reached' }); await sendWithChangeButtons(from, ch.booking_id, STOP_REACHED_REMOVE); return }
    if (!(await setChange(ch.id, ['pick_target'], { state: 'await_confirm', target_index: arg, place: wps[arg], charge: 0 }))) { await staleCard(from, ch.booking_id); return }
    await sendConfirmCard(from, { ...ch, state: 'await_confirm', target_index: arg, place: wps[arg], charge: 0 }, ride)
    return
  }
  if (action === 'jc_t') {
    if (ch.state !== 'pick_target' || arg === null) return
    const valid = [...stopsAhead(ride), last]
    if (!valid.includes(arg)) { await sendWhatsAppMessage(from, STOP_REACHED); return }
    if (!(await setChange(ch.id, ['pick_target'], { state: 'await_place', target_index: arg, route_fingerprint: fingerprint(wps) }))) { await staleCard(from, ch.booking_id); return }
    await sendReplyButtons(from, askNewPlace(cardName(wps[arg])), [{ id: id.no(ch.id), title: JBTN.keepCurrent }])
    return
  }
  if (action === 'jc_retry') {
    if (ch.state !== 'await_confirm' || ch.kind === 'remove') return
    if (!(await setChange(ch.id, ['await_confirm'], { state: 'await_place', place: null, insert_index: null }))) { await staleCard(from, ch.booking_id); return }
    if (fingerprint(wps) !== ch.route_fingerprint) { await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'moved' }); await sendWhatsAppMessage(from, ROUTE_MOVED); return }
    if (ch.kind === 'stop') {
      const ahead = stopsAhead(ride)
      const line = ahead.length ? routeLine(wps, [...ahead, last]) : `*${cardName(wps[last])}*`
      await sendReplyButtons(from, askStopPlace(line, ahead.length > 0).slice(0, 1000), [{ id: id.no(ch.id), title: JBTN.cancel }])
    } else {
      const t = ch.target_index ?? last
      await sendReplyButtons(from, askNewPlace(cardName(wps[t] ?? wps[last])), [{ id: id.no(ch.id), title: JBTN.keepCurrent }])
    }
    return
  }
  if (action === 'jc_pos') {
    if (ch.state !== 'await_position' || arg === null || !ch.place) return
    const ahead = stopsAhead(ride)
    const allowed = ahead.length ? [ahead[0], ...ahead.map(i => i + 1)] : [last]
    if (!allowed.includes(arg) || arg < 1 || arg > last) { await sendWhatsAppMessage(from, ROUTE_MOVED); return }
    if (fingerprint(wps) !== ch.route_fingerprint) { await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'moved' }); await sendWhatsAppMessage(from, ROUTE_MOVED); return }
    if (!(await setChange(ch.id, ['await_position'], { state: 'await_confirm', insert_index: arg, charge: 0.5 }))) { await staleCard(from, ch.booking_id); return }
    await sendConfirmCard(from, { ...ch, insert_index: arg, charge: 0.5 }, ride)
    return
  }
}

// ─── 3. the customer types a place / sends a pin ───────────────

/**
 * Called from index.ts for text, location, voice (transcribed) and — through
 * handleJourneyMedia — photo / PDF messages, AFTER the driver-chat hook.
 * Returns true when the message belonged to an open journey change.
 * src 'voice' = a transcribed voice note (same as typing);
 * src 'media' = the place read out of a photo / PDF (always a place answer).
 */
export async function handleJourneyInbound(from: string, message: any, src: 'typed' | 'voice' | 'media' = 'typed'): Promise<boolean> {
  if (!JOURNEY_CHANGES_ENABLED) return false
  const type = message?.type
  if (type !== 'text' && type !== 'location') return false
  let text = type === 'text' ? String(message.text?.body ?? '').trim() : ''
  // A voice transcript comes with capitals and punctuation ("Okay, thank you.", "Home.") →
  // the same plain words a customer would type.
  if (src === 'voice') text = text.replace(/[,;]+/g, ' ').replace(/[.!…]+$/u, '').replace(/\s+/g, ' ').trim()
  const linkText = type === 'text' && isGoogleMapsLink(text)
  const rows = await q<Change>('journey open', sql`
    select id, booking_id, phone, kind, state, target_index, insert_index, place, route_fingerprint, charge
      from journey_changes
     where phone = ${normPhone(from)} and state in ${OPEN_SQL}
       and updated_at > now() - interval '15 minutes'
     order by updated_at desc limit 1`)
  if (rows === null) return false                             // DB blip → today's path (the AI), never stuck
  const open: Change | undefined = rows[0]
  // A pin / Google link / photo is a place answer, not a gate pick → an open gate question is closed
  // (a later "2" must not turn the place the customer just sent into a gate card).
  if (type === 'location' || linkText || src === 'media') rideAsks.delete(normPhone(from))

  // AK 20 Nov (review 3.7): no word patterns for a started COMMUTE ride any more — its typed / spoken messages
  // go to gozy (the AI), which calls `ride_in_progress` when the customer asks to change or cancel that ride.
  // a change opened on a commute ride before this rule existed → closed, never applied
  if (open && await isCommuteRide(open.booking_id)) {
    await setChange(open.id, OPEN_STATES, { state: 'cancelled', error: 'commute_no_change' })
    await refuseCommuteChange(from, open.booking_id)
    return true
  }

  // 15 Oct (AK): "another entrance" during the ride → OUR gate list, then the SAME confirm card as a
  // Change address (same place, the chosen entrance). Nothing else in the ride flow changes.
  if (type === 'text' && src !== 'media') {
    try {
      const r = await rideEntranceTurn(from, text, open)
      if (r) return true
    } catch (e: any) { console.warn('[journey] entrance list skipped:', e?.message) }
  }

  // Typed "add one more stop" / "change my drop off" during a STARTED ride →
  // exactly the same steps as the buttons (a ride not started yet → the AI, as today).
  // Only when nothing is open — an answer to "where should we stop?" is a place, never a restart.
  if (type === 'text' && !open && src !== 'media') {
    const kind = typedIntent(text)
    if (kind && (kind !== 'remove' || await removeStopAvailable())) {
      const bid = await startedRideFor(from)
      if (bid && await isCommuteRide(bid)) return false   // a commute ride: no change steps — gozy (the AI) answers (20 Nov)
      if (bid) {
        trace.event({ stage: 'net', name: 'journey_typed', payload: { kind, booking_id: bid } })
        await startJourneyChange(from, kind, bid)
        return true
      }
    }
  }
  if (!open) return false
  let ch = open

  if (type === 'text' && src !== 'media' && CANCEL_WORDS.test(text)) {
    await handleJourneyButton(from, 'jc_no', ch.id, null)
    return true
  }
  // A NEW place (pin, Google link, photo / PDF) while the confirm card is open →
  // it replaces the place, exactly like tapping Try again and sending it.
  if (ch.state === 'await_confirm' && ch.kind !== 'remove' && (type === 'location' || linkText || src === 'media')) {
    if (!(await setChange(ch.id, ['await_confirm'], { state: 'await_place', place: null, insert_index: null }))) { await staleCard(from, ch.booking_id); return true }
    ch = { ...ch, state: 'await_place', place: null, insert_index: null }
  }
  if (ch.state !== 'await_place') {
    // Waiting for a tap. A plain "yes" at the card → point at the button; anything else goes to Gozy.
    if (type === 'text' && /^(yes|yeah|yep|ok(ay)?|confirm(ed)?|done|sure|👍)[.!]*$/i.test(text)) {
      await sendWhatsAppMessage(from, ch.state === 'await_confirm' ? TAP_CONFIRM : TAP_BELOW)
      return true
    }
    // Another entrance typed at the confirm card ("Grand Parking") → same card with that door.
    if (ch.state === 'await_confirm' && type === 'text' && ch.kind !== 'remove') {
      const sw = await switchDoor(ch.place, text)
      if (sw) { await applyDoorSwitch(from, ch, sw); return true }
    }
    return false
  }
  // Clearly not a place → the change is left open (buttons still work) and Gozy answers.
  if (type === 'text' && src !== 'media' && !linkText && (/[?؟]\s*$/.test(text) || text.split(/\s+/).length > 12
      || /^(ok(ay)?|thanks?|thank you|thx|shukran|yes|yeah|sure|hi|hello|salam)[.!]*$|^(👍|🙏)+$/iu.test(text)
      || isCourtesyOnly(text))) {
    return false
  }

  const ride = await loadRide(ch.booking_id)
  if (ride === 'db') { await sendWhatsAppMessage(from, CHANGE_FAILED); return true }
  const why = blockReason(ride, from)
  if (why || !ride) {
    await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: why ?? 'blocked' })
    await sendWhatsAppMessage(from, blockText(why ?? 'finished', ch.kind))
    return true
  }
  if (type === 'text' && !text) return true
  // The route moved since the customer chose (ops / another change): start again.
  if (fingerprint(ride.waypoints) !== ch.route_fingerprint) {
    await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'moved' })
    await sendWhatsAppMessage(from, ROUTE_MOVED)
    return true
  }

  let found: PlaceFound = null
  const isLink = linkText
  if (type === 'location') {
    found = await placeFromPin(message.location)
  } else if (isLink) {
    // A Google Maps link (AK, 11 Oct): read with the same code as booking → treated like a pin.
    try {
      const m = await placeFromMapsText(text)
      if (m && m.lat != null && m.lng != null) {
        // A coordinate string is not a name → let placeFromPin look the real name up.
        const nm = m.name && !/\d+°|^-?\d+\.\d+\s*,/.test(m.name) ? m.name : undefined
        found = await placeFromPin({ latitude: m.lat, longitude: m.lng, name: nm, _chosen: !!nm })
      } else if (m?.name) {
        found = await placeFromText(m.name, ride.subscriber_id, from)
      }
    } catch (e: any) { console.warn('[journey] maps link failed:', e?.message) }
  } else {
    // #7 (fix 2): the customer answers our branch question with its number ("1").
    const n = pickNumber(text)
    const offeredNow = rideOfferedEntry(from, ch.id)
    let b = n && offeredNow ? offeredNow.branches[n - 1] : undefined
    // Fix 3 C1b: a NAME answering our branch question ("the one at mall of emirates") →
    // code joins it with the place and checks Google (same chain + his words in the answer).
    if (!b && !n && offeredNow && text.trim().length <= 80) {
      try {
        b = (await Promise.race([pickBranchByWords(from, offeredNow.words, text), new Promise<null>(r => setTimeout(() => r(null), 4000))])) ?? undefined
      } catch (_) { b = undefined }
    }
    found = b
      ? await placeFromPin({ latitude: b.lat, longitude: b.lng, name: b.name, _chosen: true })
      : await placeFromText(text, ride.subscriber_id, from)
    if (b && found && !('issue' in found)) _rideOffered.delete(phoneKey(from))   // used once (kept if the lookup failed, so "1" can be retried)
  }
  // Address fix (AK, 13 Oct 2026) — the same rules as booking: not exact → ask, the change stays open.
  if (found && 'issue' in found) {
    trace.event({ stage: 'net', name: 'journey_place_not_exact', payload: { change_id: ch.id, issue: found.issue, words: found.words.slice(0, 80) } })
    const keepBtn = [{ id: id.no(ch.id), title: ch.kind === 'stop' ? JBTN.cancel : JBTN.keepCurrent }]
    if (found.issue === 'branches' && found.branches?.length) {
      // #7 (fix 2, AK 13 Oct): no list — the real Google branches nearest the ride
      // (the place being changed, or the drop-off for a stop), asked in text.
      const wps0 = ride.waypoints, last0 = wps0.length - 1
      const refWp: any = ch.kind === 'address' ? wps0[ch.target_index ?? last0] : wps0[last0]
      const ref = refWp && okCoord(refWp.lat, refWp.lng) ? { lat: Number(refWp.lat), lng: Number(refWp.lng) } : null
      let offered: OfferedBranch[] = []
      try { offered = await nearestBranches(found.words, found.branches, ref, process.env.GOOGLE_MAPS_API_KEY ?? '', from) } catch (_) { offered = [] }
      if (offered.length) rememberRideOffered(from, ch.id, offered, found.words)
      await sendReplyButtons(from, rideBranchesText(found.words, offered), keepBtn)
      return true
    }
    const msg = found.issue === 'generic' ? genericAskText(found.words)
      : found.issue === 'outside_dubai' ? OUTSIDE_DUBAI_TEXT
      : found.issue === 'street' ? rideStreetText()
      : found.issue === 'road' ? rideRoadText(found.found || found.words)
      : found.issue === 'not_customer_point' ? NOT_FOUND
      : rideAreaText(found.words)
    await sendReplyButtons(from, msg, keepBtn)
    return true
  }
  if (!found) {
    trace.event({ stage: 'net', name: 'journey_place_not_found', payload: { change_id: ch.id, query: text.slice(0, 80) } })
    await sendReplyButtons(from, NOT_FOUND, [{ id: id.no(ch.id), title: ch.kind === 'stop' ? JBTN.cancel : JBTN.keepCurrent }])
    return true
  }

  const wps = ride.waypoints, last = wps.length - 1
  // The entrance, exactly like the booking card (drop-off list for the drop-off, pickup list for a stop).
  const place = await withDoor(found.wp, useFor(ch.kind, ch.target_index, last), type === 'text' && !isLink ? text : null, ride.subscriber_id, found.saved)
  if (ch.kind === 'address') {
    const t = ch.target_index ?? last
    // AK (15 Oct): the SAME place typed again (only the entrance may differ) is a gate change → always free, not counted.
    const gateOnly = !!place.place_id && String(wps[t]?.place_id ?? '') === String(place.place_id)
    let charge = 0
    if (!gateOnly) {
      const nApplied = await q<{ n: number }>('journey count', sql`
        select count(*)::int as n from journey_changes
         where booking_id = ${ride.id}::uuid and kind = 'address' and state = 'applied'
           and coalesce(place->>'gate_only', '') <> 'true'`)   // gate changes are free, never "the first change"
      if (nApplied === null) { await sendWhatsAppMessage(from, CHANGE_FAILED); return true }
      charge = Number(nApplied[0]?.n ?? 0) > 0 ? 0.5 : 0
    }
    const placeWp: Wp = { ...place, type: String(wps[t]?.type ?? (t === last ? 'destination' : 'stop')), ...(gateOnly ? { gate_only: true } : {}) }
    if (!(await setChange(ch.id, ['await_place'], { state: 'await_confirm', place: placeWp, charge, target_index: t }))) { await staleCard(from, ch.booking_id); return true }
    await sendConfirmCard(from, { ...ch, place: placeWp, charge, target_index: t }, ride)
    return true
  }

  // Add stop: where does it go?
  const placeWp: Wp = { ...place, type: 'stop' }
  const ahead = stopsAhead(ride)
  if (ahead.length === 0) {
    if (!(await setChange(ch.id, ['await_place'], { state: 'await_confirm', place: placeWp, insert_index: last, charge: 0.5 }))) { await staleCard(from, ch.booking_id); return true }
    await sendConfirmCard(from, { ...ch, place: placeWp, insert_index: last, charge: 0.5 }, ride)
    return true
  }
  if (!(await setChange(ch.id, ['await_place'], { state: 'await_position', place: placeWp }))) { await staleCard(from, ch.booking_id); return true }
  const newName = cardName(placeWp)
  if (ahead.length === 1) {
    const s = ahead[0], sName = customerLabel(wps[s])
    await sendReplyButtons(from, positionQuestion(newName, cardName(wps[s])), [
      { id: id.pos(ch.id, s),     title: short(`Before ${sName}`, 20) },
      { id: id.pos(ch.id, s + 1), title: short(`After ${sName}`, 20) },
      { id: id.no(ch.id),         title: JBTN.cancel },
    ])
  } else {
    const rows: ListRow[] = [{ id: id.pos(ch.id, ahead[0]), title: short(`Before ${customerLabel(wps[ahead[0]])}`, 24) }]
    ahead.forEach((s, n) => rows.push({
      id: id.pos(ch.id, s + 1),
      title: short(`After ${customerLabel(wps[s])}`, 24),
      description: n === ahead.length - 1 ? `Just before ${short(customerLabel(wps[last]), 50)}` : undefined,
    }))
    rows.push({ id: id.no(ch.id), title: JBTN.cancel })
    await sendList(from, positionListQuestion(newName).slice(0, 1000), JBTN.choose, fit10(rows, 2))   // "just before drop-off" + Cancel stay
  }
  return true
}

/**
 * A photo / PDF from the customer (index.ts, before the AI). Only when a change
 * is waiting for a place (or its confirm card is open): the place is read out
 * of it, then handled exactly like a typed name. Nothing open → false (the AI
 * reads it, as today) — and no extra AI call is made.
 */
/** The confirm card with another door (the place unchanged) — the steps the typed-entrance path always took. */
async function applyDoorSwitch(from: string, ch: Change, sw: Wp): Promise<void> {
  const ride = await loadRide(ch.booking_id)
  if (ride === 'db') { await sendWhatsAppMessage(from, CHANGE_FAILED); return }
  const why = blockReason(ride, from)
  if (why || !ride) {
    await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: why ?? 'blocked' })
    await sendWhatsAppMessage(from, blockText(why ?? 'finished', ch.kind))
    return
  }
  if (fingerprint(ride.waypoints) !== ch.route_fingerprint) {
    await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'moved' })
    await sendWithChangeButtons(from, ch.booking_id, ROUTE_MOVED)
    return
  }
  if (!(await setChange(ch.id, ['await_confirm'], { place: sw }))) { await staleCard(from, ch.booking_id); return }
  trace.event({ stage: 'net', name: 'journey_door_changed', payload: { change_id: ch.id, door: sw.access_point_name ?? null } })
  await sendConfirmCard(from, { ...ch, place: sw }, ride)
}

// ─── 15 Oct (AK): "another entrance" DURING THE RIDE — our gate list, then the usual confirm card ───
// 1. A confirm card is open (Change address / Add stop): the list is that place's gates; the pick
//    updates the same card (exactly what typing the gate's name already did).
// 2. No change open, ride started: the list is the gates of the drop-off and the stops still ahead;
//    the pick makes a normal "New drop-off / New stop" confirm card for the SAME place with that gate.
//    Confirm → applied and the driver told. AK (15 Oct evening): a gate change is ALWAYS free and
//    does not count as "the first change" — the next real address change is still the free one.
// 3. (15 Oct, evening — AK's test) A Change is open but NOT at the confirm card yet ("Which one do
//    you want to change?" / "Where should we go instead?" — not "Where in the route?"): the request is
//    read exactly as case 2 for that ride — narrowed to the chosen target when the customer already
//    tapped one — and the pick replaces the open Change with the usual confirm card. Before this,
//    screen 1 sent the words to the AI (it invented a list) and screen 2 geocoded "Another entrance".
// The AI never names a gate; if the answer is not understood, the normal flow goes on.
const rideAsks = new Map<string, { at: number; bookingId: string; changeId?: string; options: Opt[] }>()
const RIDE_ASK_TTL_MS = 15 * 60_000

function doorWp(base: Wp, ap: { id: string; name: string }, doors: Array<{ id: string; name: string }>): Wp {
  const other = doors.find(d => d.id !== ap.id)
  return { ...base, access_point_id: ap.id, access_point_name: ap.name, access_point_how: 'change', door_count: doors.length, door_example: other ? other.name : undefined }
}

async function rideEntranceTurn(from: string, text: string, open: Change | undefined): Promise<boolean> {
  const key = normPhone(from)
  const raw = String(text ?? '').trim()
  if (!key || !raw || raw.length > 120) return false
  const ask = rideAsks.get(key)
  if (ask && Date.now() - ask.at >= RIDE_ASK_TTL_MS) rideAsks.delete(key)

  // ── the answer to our list ──
  if (ask && rideAsks.has(key) && !wantsOtherEntrance(raw)) {
    rideAsks.delete(key)                                     // one answer only
    const pick = matchAnswer(ask.options, raw)
    if (!pick) return false                                  // not a pick → the normal flow (cancel words, a new place, the AI)
    return await rideDoorPicked(from, ask, pick)
  }

  if (!wantsOtherEntrance(raw)) return false
  const cat = await loadCatalog()
  const options: Opt[] = []
  // ── 1. a confirm card is open → that place's gates ──
  if (open && open.state === 'await_confirm') {
    if (open.kind === 'remove' || !open.place?.place_id) return false
    const place = cat.places.find(pl => pl.id === open.place!.place_id)
    if (!place) return false
    const use: Use = open.place.access_point_use === 'dropoff' ? 'dropoff' : 'pickup'
    const doors = doorsFor(cat, place, use)
    if (doors.length < 2) return false
    if (matchDoorByPhrase(doors, raw, place.name)) return false   // a gate named → the typed-entrance path below handles it
    for (const ap of doors.slice(0, 12)) options.push({ n: options.length + 1, index: open.target_index ?? -1, placeName: String(open.place.place_name || place.name), ap, others: doors, current: open.place.access_point_id === ap.id })
    const yes = await asksToChangeEntrance(raw, [String(open.place.place_name || place.name)])
    if (yes !== true) return false
    trace.event({ stage: 'net', name: 'journey_entrance_question', payload: { change_id: open.id, count: options.length } })
    await sendWhatsAppMessage(from, questionText(options))
    rideAsks.set(key, { at: Date.now(), bookingId: open.booking_id, changeId: open.id, options })   // only once the question was really sent
    if (rideAsks.size > 2000) { const k = rideAsks.keys().next().value; if (k) rideAsks.delete(k) }
    return true
  }
  // ── 2. no change open, or (3.) a Change still before its confirm card → the drop-off and the stops still ahead ──
  // Add stop at "Where in the route?" (the new stop is already typed) is left as today: the words there
  // are about the NEW stop, not the ride's places. Only "Which one?" and "Where to?" are screens 1–2.
  if (open && open.state === 'await_position') return false
  const bid = open ? open.booking_id : await startedRideFor(from)
  if (!bid) return false
  if (await isCommuteRide(bid)) return false     // a commute ride never changes during the ride → gozy (the AI) answers (20 Nov)
  if (!open) {
    // A schedule card sent in the last 30 min is what the customer is looking at → its list (claude.ts), not the ride's.
    const sched = await q<{ n: number }>('journey sched open', sql`
      select count(*)::int as n from pending_schedules p join bookings b on b.subscriber_id = p.subscriber_id
       where b.id = ${bid}::uuid and p.status in ('awaiting_confirmation', 'superseded') and p.created_at > now() - interval '30 minutes'`)
    if (sched && Number(sched[0]?.n ?? 0) > 0) return false
  }
  const ride = await loadRide(bid)
  if (!ride || ride === 'db' || blockReason(ride, from)) return false
  const wps = ride.waypoints, last = wps.length - 1
  let targets = [...stopsAhead(ride), last]
  // Case 3: the customer already tapped the stop / drop-off to change → only that place's gates.
  const chosen = open && open.kind === 'address' && open.target_index != null ? Number(open.target_index) : null
  if (chosen != null && targets.includes(chosen)) targets = [chosen]
  for (const t of targets) {
    const w = wps[t]
    const place = w?.place_id ? cat.places.find(pl => pl.id === w.place_id) : undefined
    if (!place) continue
    const doors = doorsFor(cat, place, useFor('address', t, last))
    if (doors.length < 2) continue
    for (const ap of doors.slice(0, 12)) {
      if (options.length >= 24) break
      options.push({ n: options.length + 1, index: t, placeName: `${t === last ? 'Drop-off' : 'Stop'}: ${customerLabel(w)}`, ap, others: doors, current: w.access_point_id === ap.id })
    }
  }
  if (!options.length) return false                          // no gates in our system for this ride → the AI, as today
  const yes = await asksToChangeEntrance(raw, targets.map(t => customerLabel(wps[t])))
  if (yes !== true) return false
  const direct = matchAnswerNamed(options, raw)
  if (direct && !direct.current) return await rideDoorPicked(from, { bookingId: bid, options }, direct)
  trace.event({ stage: 'net', name: 'journey_entrance_question', payload: { booking_id: bid, open_change_id: open?.id ?? null, open_state: open?.state ?? null, count: options.length } })
  await sendWhatsAppMessage(from, questionText(options))
  rideAsks.set(key, { at: Date.now(), bookingId: bid, options })   // only once the question was really sent
  if (rideAsks.size > 2000) { const k = rideAsks.keys().next().value; if (k) rideAsks.delete(k) }
  return true
}

/** The pick → the confirm card (an open change updated, or a new "same place, this gate" change — always free, marked gate_only). */
async function rideDoorPicked(from: string, ask: { bookingId: string; changeId?: string; options: Opt[] }, pick: Opt): Promise<boolean> {
  const phone = normPhone(from)
  if (ask.changeId) {
    const ch = await loadChange(ask.changeId, from)
    if (!ch || ch === 'db' || ch.state !== 'await_confirm' || !ch.place) return false
    await applyDoorSwitch(from, ch, doorWp(ch.place as Wp, pick.ap, pick.others))
    return true
  }
  const ride = await loadRide(ask.bookingId)
  if (ride === 'db') { await sendWhatsAppMessage(from, CHANGE_FAILED); return true }
  const why = blockReason(ride, from)
  if (!ride || why === 'finished') return false                 // the ride is over → the normal flow reads the message (feedback, a new ride…)
  if (why) { await sendWhatsAppMessage(from, blockText(why, 'address')); return true }
  const wps = ride.waypoints, last = wps.length - 1
  const t = pick.index
  if (!wps[t] || (t !== last && !stopsAhead(ride).includes(t))) { await sendWithChangeButtons(from, ride.id, ROUTE_MOVED); return true }
  if (wps[t]?.access_point_id === pick.ap.id) { await sendWhatsAppMessage(from, `${pick.ap.name} is already the entrance for this ride 👍`); return true }
  const place: Wp = { ...doorWp({ ...wps[t], access_point_use: useFor('address', t, last) } as Wp, pick.ap, pick.others), gate_only: true }
  // AK (15 Oct, evening): a gate change is always free and is not counted as "the first change".
  const charge = 0
  // A new change replaces any open change of this customer / this ride (as a Change tap does).
  await q('journey close open', sql`
    update journey_changes set state = 'cancelled', error = 'replaced', updated_at = now()
     where (phone = ${phone} or booking_id = ${ride.id}::uuid) and state in ${OPEN_SQL}`)
  const ins = await q<{ id: string }>('journey insert door', sql`
    insert into journey_changes (booking_id, phone, kind, state, target_index, place, route_fingerprint, charge)
    values (${ride.id}::uuid, ${phone}, 'address', 'await_confirm', ${t}::int, ${JSON.stringify(place)}::jsonb, ${fingerprint(wps)}, ${charge})
    on conflict do nothing
    returning id`)
  if (!ins || !ins.length) { await sendWhatsAppMessage(from, CHANGE_FAILED); return true }
  const ch: Change = { id: ins[0].id, booking_id: ride.id, phone, kind: 'address', state: 'await_confirm', target_index: t, insert_index: null, place, route_fingerprint: fingerprint(wps), charge }
  trace.event({ stage: 'net', name: 'journey_entrance_card', payload: { change_id: ch.id, booking_id: ride.id, target: t, door: pick.ap.name } })
  try { await sendConfirmCard(from, ch, ride) }
  catch (e: any) {
    console.warn('[journey] entrance confirm card failed:', e?.message)
    if (e instanceof SendError) { await setChange(ch.id, OPEN_STATES, { state: 'cancelled', error: 'send_failed' }); await sendWhatsAppMessage(from, CHANGE_FAILED) }
  }
  return true
}

export async function handleJourneyMedia(from: string, media: PlaceMedia): Promise<boolean> {
  if (!JOURNEY_CHANGES_ENABLED) return false
  // Same "newest open change" as handleJourneyInbound; only a place answer is read from media.
  const rows = await q<Change>('journey open (media)', sql`
    select id, booking_id, kind, state from journey_changes
     where phone = ${normPhone(from)} and state in ${OPEN_SQL}
       and updated_at > now() - interval '15 minutes'
     order by updated_at desc limit 1`)
  if (!rows || !rows.length) return false
  const ch = rows[0]
  if (ch.kind === 'remove' || (ch.state !== 'await_place' && ch.state !== 'await_confirm')) return false
  rideAsks.delete(normPhone(from))                           // a photo / PDF is a place answer → the gate question (if any) is closed
  const place = await readPlaceFromMedia(media)
  if (!place) {
    trace.event({ stage: 'net', name: 'journey_media_no_place', payload: { change_id: ch.id, kind: media.kind } })
    await sendReplyButtons(from, NOT_FOUND, [{ id: id.no(ch.id), title: ch.kind === 'stop' ? JBTN.cancel : JBTN.keepCurrent }])
    return true
  }
  return handleJourneyInbound(from, { type: 'text', text: { body: place } }, 'media')
}

// #7 (fix 2): the branches just offered during a ride, so "1" / "2" / "3" picks one (15 min).
const _rideOffered = new Map<string, { at: number; changeId: string; branches: OfferedBranch[]; words: string }>()
function rememberRideOffered(phone: string, changeId: string, branches: OfferedBranch[], words: string): void {
  _rideOffered.set(phoneKey(phone), { at: Date.now(), changeId, branches: branches.slice(0, 3), words })
  if (_rideOffered.size > 2000) { const k = _rideOffered.keys().next().value; if (k) _rideOffered.delete(k) }
}
/** Only for the SAME open change, within 15 minutes. */
function rideOfferedEntry(phone: string, changeId: string): { branches: OfferedBranch[]; words: string } | null {
  const v = _rideOffered.get(phoneKey(phone))
  return v && v.changeId === changeId && Date.now() - v.at < 15 * 60_000 ? { branches: v.branches, words: v.words } : null
}
/** "1" / "١" / "the first one" / "option 2" / "2nd" → 1..3; anything else → null. */
function pickNumber(text: string): number | null {
  const t = String(text ?? '').trim().toLowerCase().replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
  const m = /^(?:(?:option|number|no\.?)\s*)?(?:the\s+)?([1-3]|first|second|third|1st|2nd|3rd|nearest|closest)(?:\s+(?:one|branch|option))?\s*[.!)]?\s*(?:please|pls)?\s*$/.exec(t)
  if (!m) return null
  const w = m[1]
  return /^(1|first|1st|nearest|closest)$/.test(w) ? 1 : /^(2|second|2nd)$/.test(w) ? 2 : 3
}

type PlaceOk = { wp: Wp; saved: SavedRef | null }
type PlaceNotExact = { issue: PlaceIssue | 'generic'; words: string; found?: string; branches?: Branch[] }
type PlaceFound = PlaceOk | PlaceNotExact | null

async function placeFromText(text: string, subscriberId: string | null, phone: string): Promise<PlaceFound> {
  const t = text.trim().slice(0, 200)
  if (!t) return null
  // 1. A saved place word ("home", "office") — the customer's own tag (+ their saved doors).
  if (subscriberId) {
    let saved = await q<any>('journey saved place', sql`
      select label, address_text, lat, lng, place_name, place_id, pickup_ap_id, dropoff_ap_id from subscriber_places
       where subscriber_id = ${subscriberId}::uuid and lower(trim(label)) = lower(${t})
       order by last_used_at desc nulls last limit 1`)
    if (saved === null) {
      // Older table without the Build 6 door columns → the same lookup without them.
      saved = await q<any>('journey saved place (no doors)', sql`
        select label, address_text, lat, lng, place_name from subscriber_places
         where subscriber_id = ${subscriberId}::uuid and lower(trim(label)) = lower(${t})
         order by last_used_at desc nulls last limit 1`)
    }
    const sp = saved?.[0]
    if (sp && okCoord(sp.lat, sp.lng) && sp.address_text) {
      if (await dubaiCheck(Number(sp.lat), Number(sp.lng), String(sp.address_text)) === 'out') return { issue: 'outside_dubai', words: t }
      return {
        wp: { type: 'stop', address: String(sp.address_text), lat: Number(sp.lat), lng: Number(sp.lng),
              place_name: sp.place_name ? String(sp.place_name) : null, tag: String(sp.label), v: 6 },
        saved: { place_id: sp.place_id ?? null, pickup_ap_id: sp.pickup_ap_id ?? null, dropoff_ap_id: sp.dropoff_ap_id ?? null },
      }
    }
  }
  // 2. Exactly the booking rules (AK, 13 Oct): "my home" / "house", "which school?",
  //    an area or a road → ask, branches → list, Dubai only.
  try {
    const r = await resolvePlaceForRide(t, subscriberId, phone)
    if (r.generic) return { issue: 'generic', words: r.generic }
    if (r.issue) return { issue: r.issue, words: t, found: r.issue_found, branches: r.branches }
    if (okCoord(r.lat, r.lng) && r.resolved) {
      return { wp: { type: 'stop', address: String(r.resolved), lat: Number(r.lat), lng: Number(r.lng),
                     place_name: r.place_name ? String(r.place_name) : null, ...(r.tag ? { tag: String(r.tag) } : {}), v: 6 }, saved: null }
    }
  } catch (e: any) { console.warn('[journey] place search failed:', e?.message) }
  return null
}

/** "Okay thank you", "yes please", "no thanks", "ok cool" — only polite words, never a place. */
const COURTESY = new Set(['ok', 'okay', 'k', 'thanks', 'thank', 'you', 'thx', 'shukran', 'yes', 'yeah', 'yep', 'sure', 'please', 'pls',
  'no', 'nope', 'cool', 'great', 'fine', 'alright', 'perfect', 'good', 'nice', 'hi', 'hello', 'hey', 'salam', 'habibi', 'so', 'much', 'very'])
function isCourtesyOnly(t: string): boolean {
  const words = t.toLowerCase().replace(/[^\p{L}\s]/gu, ' ').split(/\s+/).filter(Boolean)
  return words.length > 0 && words.every(w => COURTESY.has(w))
}

/** The customer's ride that is under way right now (started, not finished). */
async function startedRideFor(from: string): Promise<string | null> {
  const rows = await q<{ id: string }>('journey started ride', sql`
    select b.id from bookings b
      join subscribers s on s.id = b.subscriber_id
     where regexp_replace(coalesce(s.phone, ''), '[^0-9]', '', 'g') = ${normPhone(from)}
       and b.journey_started_at is not null
       and b.journey_started_at > now() - interval '8 hours'
       and b.completed_at is null
       and lower(coalesce(b.status, '')) not in ('cancelled', 'completed', 'reset')
       -- A booking card waiting for Confirm → the words are about that card (the AI handles it).
       and not exists (select 1 from pending_bookings pb
                         where pb.subscriber_id = b.subscriber_id and pb.status = 'awaiting_confirmation'
                           and pb.expires_at > now())
     order by b.journey_started_at desc limit 1`)
  return rows && rows[0] ? String(rows[0].id) : null
}

async function placeFromPin(loc: any): Promise<PlaceFound> {
  const lat = Number(loc?.latitude), lng = Number(loc?.longitude)
  if (!okCoord(lat, lng)) return null
  const key = process.env.GOOGLE_MAPS_API_KEY ?? ''
  // A15 (AK, 13 Oct) — like booking: the address is what Google says is AT the pin,
  // never WhatsApp's label ("迪拜, 迪拜"). A name is kept only when it is a real
  // place name we have (a list choice, a Google Maps link's place).
  const nm = loc?.name ? String(loc.name).trim() : ''
  // WhatsApp's own label is kept as the place NAME only when it is a real name
  // ("Burj Al Arab"), never a bare city label like "迪拜" / "Dubai".
  const realName = !!nm && /\p{Script=Latin}/u.test(nm) && !/^(dubai|uae|united arab emirates|dubai,? ?uae)$/i.test(nm)
  const given: string | null = (loc?._chosen || realName) && nm ? nm : null
  const waText = [loc?.name, loc?.address].filter((x: any) => x && String(x).trim()).join(', ')
  let address = ''
  try { address = cleanAddressText(await enrichPlaceAddress('', lat, lng, key)) || '' } catch { /* below */ }
  if (await dubaiCheck(lat, lng, address || null, key) === 'out') return { issue: 'outside_dubai', words: given || address || 'that place' }
  if (!address) address = given || waText || `${lat.toFixed(5)}, ${lng.toFixed(5)}`
  let name: string | null = given
  if (!name) { try { name = await lookupPlaceNameAt(lat, lng, address, key) } catch { name = null } }
  return { wp: { type: 'stop', address, lat, lng, place_name: name, v: 6 }, saved: null }
}

// ─── the confirm card ──────────────────────────────────────────

async function sendConfirmCard(from: string, ch: Change, ride: Ride): Promise<void> {
  const wps = ride.waypoints, last = wps.length - 1
  const p = ch.place as Wp
  const charge = Number(ch.charge) || 0
  const row = cardRow(p)                                     // the booking card's 2 lines
  const hint = Number(p?.door_count ?? 0) > 1 ? `\n${otherEntranceHint(String(p.door_example ?? ''))}` : ''
  if (ch.kind === 'remove') {
    const t = ch.target_index ?? -1
    const after = [...stopsAhead(ride).filter(i => i !== t), last]
    await sendReplyButtons(from, removeCard(row.name, row.address, routeLine(wps, after)).slice(0, 1000), [
      { id: id.ok(ch.id), title: JBTN.confirm }, { id: id.no(ch.id), title: JBTN.keepIt },
    ])
    return
  }
  if (ch.kind === 'address') {
    const t = ch.target_index ?? last
    const title = t === last ? 'New drop-off' : 'New stop'
    const body = `${title}: *${row.name}*\n${row.address}\n\n${p?.gate_only ? GATE_FREE : charge > 0 ? CHANGE_HALF : CHANGE_FREE}${hint}`
    await sendReplyButtons(from, body.slice(0, 1000), [
      { id: id.ok(ch.id), title: JBTN.confirm }, { id: id.retry(ch.id), title: JBTN.tryAgain }, { id: id.no(ch.id), title: JBTN.keepCurrent },
    ])
    return
  }
  const k = ch.insert_index ?? last
  const ahead = stopsAhead(ride)
  const newRoute = [...wps.slice(0, k), p, ...wps.slice(k)]
  const shownFrom = ahead.length
    ? [...ahead.filter(i => i < k), k, ...ahead.filter(i => i >= k).map(i => i + 1), newRoute.length - 1]
    : []
  const routeTxt = ahead.length ? `Route: ${routeLine(newRoute, shownFrom)}` : `Then on to: *${cardName(wps[last])}*`
  const body = `Add stop: *${row.name}*\n${row.address}\n${routeTxt}\n\n${STOP_HALF}${hint}`
  await sendReplyButtons(from, body.slice(0, 1000), [
    { id: id.ok(ch.id), title: JBTN.confirm }, { id: id.retry(ch.id), title: JBTN.tryAgain }, { id: id.no(ch.id), title: JBTN.cancel },
  ])
}

// ─── 4. Confirm → apply (one transaction) ──────────────────────

class Blocked extends Error { constructor(public reason: string) { super(reason) } }

async function applyChange(from: string, ch0: Change): Promise<void> {
  // Atomic claim: only one tap / one task gets past this line.
  const claimed = await q<Change>('journey claim', sql`
    update journey_changes set state = 'applying', updated_at = now()
     where id = ${ch0.id}::uuid and phone = ${normPhone(from)} and state = 'await_confirm'
     returning id, booking_id, phone, kind, state, target_index, insert_index, place, route_fingerprint, charge`)
  if (claimed === null) { await sendWhatsAppMessage(from, CHANGE_FAILED); return }
  if (!claimed.length) {
    // Double tap (already applying / applied) → quiet. An expired / replaced card → say so.
    const now = await loadChange(ch0.id, from)
    if (now && now !== 'db' && !['applying', 'applied'].includes(now.state)) await staleCard(from, ch0.booking_id)
    return
  }
  const ch = claimed[0]
  const p = ch.place as Wp

  let applied: { wps: Wp[]; driverFirst: string } | null = null
  try {
    applied = await txn(async (exec) => {
      const b = (await exec(sql`
        select waypoints, status, journey_started_at, completed_at, driver_id,
               regexp_replace(coalesce((select phone from subscribers s where s.id = bookings.subscriber_id), ''), '[^0-9]', '', 'g') as phone,
               coalesce((select name from drivers d where d.id = bookings.driver_id), '') as driver_name
          from bookings where id = ${ch.booking_id}::uuid for update`))[0]
      if (!b || b.phone !== normPhone(from)) throw new Blocked('not_yours')
      if (DEAD.includes(String(b.status ?? '').toLowerCase()) || b.completed_at || !b.driver_id) throw new Blocked('finished')
      if (!b.journey_started_at) throw new Blocked('not_started')
      const wps: Wp[] = Array.isArray(b.waypoints) ? b.waypoints : []
      if (wps.length < 2 || !p || (ch.kind !== 'remove' && !okCoord(p.lat, p.lng))) throw new Blocked('moved')
      if (fingerprint(wps) !== ch.route_fingerprint) throw new Blocked('moved')
      // Lock the stop rows too, so an Arrived tap cannot slip in between this check and the commit.
      const stopRows = await exec(sql`
        select sequence, stop_confirmed_at, departure_at from stops
         where booking_id = ${ch.booking_id}::uuid and sequence >= 0 for update`)
      const reached = new Set<number>(stopRows
        .filter((r: any) => r.stop_confirmed_at != null || r.departure_at != null)
        .map((r: any) => Number(r.sequence)))
      const last = wps.length - 1
      let next: Wp[]

      if (ch.kind === 'remove') {
        const t = ch.target_index ?? -1
        if (t < 1 || t >= last || String(wps[t]?.type ?? '').toLowerCase() !== 'stop') throw new Blocked('moved')
        if (reached.has(t)) throw new Blocked('reached')
        next = [...wps.slice(0, t), ...wps.slice(t + 1)]
        // The stop row goes; the rows after it move up one place (two steps: unique (booking_id, sequence)).
        await exec(sql`delete from stops where booking_id = ${ch.booking_id}::uuid and sequence = ${t}
                        and stop_confirmed_at is null and departure_at is null`)
        await exec(sql`update stops set sequence = sequence + 10000
                        where booking_id = ${ch.booking_id}::uuid and sequence > ${t} and sequence < 10000`)
        await exec(sql`update stops set sequence = sequence - 10001
                        where booking_id = ${ch.booking_id}::uuid and sequence >= 10000`)
        await exec(sql`update bookings set waypoints = ${JSON.stringify(next)}::jsonb,
                               rides_declared = greatest(1.0, coalesce(rides_declared, 1.0) - 0.5), updated_at = now()
                        where id = ${ch.booking_id}::uuid`)
        const leftover = await exec(sql`select 1 from stops where booking_id = ${ch.booking_id}::uuid and sequence >= 10000`)
        if (leftover.length) throw new Error('stop rows not renumbered')
      } else if (ch.kind === 'address') {
        const t = ch.target_index ?? last
        if (t < 1 || t > last) throw new Blocked('moved')
        const isStop = String(wps[t]?.type ?? '').toLowerCase() === 'stop'
        if (t !== last && !isStop) throw new Blocked('moved')
        if (isStop && reached.has(t)) throw new Blocked('reached')
        next = wps.slice()
        next[t] = routeWaypoint(p, String(wps[t].type))
        await exec(sql`update bookings set waypoints = ${JSON.stringify(next)}::jsonb, updated_at = now()
                        where id = ${ch.booking_id}::uuid`)
        if (isStop) {
          await exec(sql`update stops set address = ${p.address}, lat = ${Number(p.lat)}, lng = ${Number(p.lng)}
                          where booking_id = ${ch.booking_id}::uuid and sequence = ${t}
                            and stop_confirmed_at is null and departure_at is null`)
        }
      } else {
        const k = ch.insert_index ?? last
        if (k < 1 || k > last) throw new Blocked('moved')
        for (const r of reached) if (r >= k) throw new Blocked('reached')
        next = [...wps.slice(0, k), routeWaypoint(p, 'stop'), ...wps.slice(k)]
        // Stop rows follow their waypoint position: shift every row at/after k by one
        // (two steps so the unique (booking_id, sequence) never collides), then add k.
        await exec(sql`update stops set sequence = sequence + 10000
                        where booking_id = ${ch.booking_id}::uuid and sequence >= ${k} and sequence < 10000`)
        await exec(sql`update stops set sequence = sequence - 9999
                        where booking_id = ${ch.booking_id}::uuid and sequence >= 10000`)
        await exec(sql`update bookings set waypoints = ${JSON.stringify(next)}::jsonb,
                               rides_declared = coalesce(rides_declared, 1.0) + 0.5, updated_at = now()
                        where id = ${ch.booking_id}::uuid`)
        // The new stop row, made exactly like begin_ride makes them (sequence = its place in the route).
        await exec(sql`select gozy_materialize_stops(${ch.booking_id}::uuid)`)
        const made = await exec(sql`select 1 from stops where booking_id = ${ch.booking_id}::uuid and sequence = ${k}`)
        if (!made.length) throw new Error('stop row not created')
      }
      const done = await exec(sql`update journey_changes set state = 'applied', applied_at = now(), updated_at = now()
                      where id = ${ch.id}::uuid and state = 'applying' returning id`)
      if (!done.length) throw new Blocked('moved')            // row changed under us → roll the route back
      return { wps: next, driverFirst: firstName(b.driver_name) }
    })
  } catch (e: any) {
    const reason = e instanceof Blocked ? e.reason : 'db'
    await q('journey fail', sql`update journey_changes set state = ${reason === 'db' ? 'failed' : 'cancelled'},
                                   error = ${String(e?.message ?? reason).slice(0, 300)}, updated_at = now()
                                 where id = ${ch.id}::uuid and state = 'applying'`)
    trace.event({ stage: 'net', name: 'journey_apply_failed', ok: reason !== 'db', error: String(e?.message ?? reason), payload: { change_id: ch.id, reason } })
    if (reason === 'moved' || reason === 'reached') await sendWithChangeButtons(from, ch.booking_id, blockText(reason, ch.kind))
    else await sendWhatsAppMessage(from, blockText(reason, ch.kind))
    if (reason === 'db') {
      try { await sendOpsAlert('Journey change could not be saved', ch.booking_id.slice(0, 8), `${ch.kind} — ${String(e?.message ?? '').slice(0, 120)}`) } catch { /* best effort */ }
    }
    return
  }

  trace.event({ stage: 'net', name: 'journey_applied', payload: { change_id: ch.id, booking_id: ch.booking_id, kind: ch.kind, charge: Number(ch.charge) } })
  const wps = applied.wps, last = wps.length - 1
  const driverFirst = applied.driverFirst || 'Your driver'
  // Done + the 2 buttons again (AK, 11 Oct): adding the next stop is one tap away.
  if (ch.kind === 'remove') {
    const ride = await loadRide(ch.booking_id)
    const ahead = ride && ride !== 'db' ? [...stopsAhead(ride), last] : [last]
    await sendWithChangeButtons(from, ch.booking_id, stopRemoved(routeLine(wps, ahead)))
  } else if (ch.kind === 'address') {
    await sendWithChangeButtons(from, ch.booking_id, addressDone(driverFirst, cardName(wps[last]), cardRow(wps[last]).address))
  } else {
    const k = ch.insert_index ?? last - 1
    const ride = await loadRide(ch.booking_id)
    const ahead = ride && ride !== 'db' ? [...stopsAhead(ride), last] : [k, last]
    const isNext = ahead[0] === k
    const added = wps[k] ?? p
    await sendWithChangeButtons(from, ch.booking_id, stopDone(driverFirst, cardName(added), routeLine(wps, ahead), isNext, cardRow(added).address))
  }
  // Remember the door for "last time" at this place (best-effort, like booking).
  try {
    const sub = await q<{ subscriber_id: string | null }>('journey sub', sql`select subscriber_id from bookings where id = ${ch.booking_id}::uuid`)
    const subId = sub?.[0]?.subscriber_id
    if (subId && p?.place_id && ch.kind !== 'remove') {
      await logDoorChoice({ bookingId: ch.booking_id, subscriberId: subId, placeId: String(p.place_id),
        accessPointId: p.access_point_id ? String(p.access_point_id) : null,
        use: p.access_point_use === 'dropoff' ? 'dropoff' : 'pickup', how: String(p.access_point_how ?? 'default'), customerText: null })
    }
  } catch { /* best effort */ }
  try {
    await remember(from, `[System: during ride ${ch.booking_id.slice(0, 8)} the customer ${ch.kind === 'stop' ? `added a stop at ${customerLabel(p)}` : ch.kind === 'remove' ? `removed the stop at ${customerLabel(p)} (free)` : `changed an address to ${customerLabel(p)}`}. Route now: ${wps.slice(1).map(w => customerLabel(w)).join(' → ')}. Done, nothing pending.]`)
  } catch { /* memory line is best-effort */ }
  await notifyDriver(ch.id)
}

// ─── 5. tell the driver (retried by the tick) ──────────────────

async function notifyDriver(changeId: string): Promise<void> {
  const rows = await q<any>('journey notify claim', sql`
    update journey_changes set notify_attempts = notify_attempts + 1, notify_claimed_at = now(), updated_at = now()
     where id = ${changeId}::uuid and state = 'applied' and driver_notified_at is null and notify_attempts < 5
       and (notify_claimed_at is null or notify_claimed_at < now() - interval '60 seconds')
     returning id, booking_id, kind, target_index, insert_index, place, notify_attempts`)
  if (!rows || !rows.length) return
  const ch = rows[0]
  const info = await q<any>('journey notify ride', sql`
    select b.driver_id, b.booking_ref, b.waypoints, coalesce(s.name, '') as customer_name
      from bookings b left join subscribers s on s.id = b.subscriber_id
     where b.id = ${ch.booking_id}::uuid limit 1`)
  const r = info?.[0]
  if (!r?.driver_id) return
  const p = ch.place as Wp
  const wps: Wp[] = Array.isArray(r.waypoints) ? r.waypoints : []
  const isDropoff = ch.kind === 'address' && wps.length > 0 && Number(ch.target_index) === wps.length - 1
  const head = ch.kind === 'remove' ? '➖ Stop removed' : ch.kind === 'stop' ? '➕ Stop added\nNew stop' : isDropoff ? '🔄 Route changed\nNew drop-off' : '🔄 Route changed\nStop changed to'
  const door = String(p?.access_point_name ?? '').trim()
  const body = `${head}: ${door ? `${door}, ` : ''}${driverLabel(p)}\n${p?.address ?? ''}`.slice(0, 900)
  // The chat line and "driver told" are written in ONE statement: a retry can never add a second line.
  const ins = await q<{ id: string }>('journey notify line', sql`
    with line as (
      insert into trip_messages (booking_id, sender, body) values (${ch.booking_id}::uuid, 'customer', ${body}) returning id
    )
    update journey_changes set driver_notified_at = now()
     where id = ${changeId}::uuid and exists (select 1 from line)
     returning id`)
  if (!ins || !ins.length) return                            // retried by the tick
  // 17 Oct (AK): the place he is driving to NOW changed → the "Route updated" banner
  // INSTEAD of the chat push (one sound only). Anything else, or the banner could not
  // be sent → the chat push exactly as before. Runs once: the line above was claimed.
  let routeSent = false
  try {
    const t = await routePushTarget(ch, String(r.driver_id))
    if (t) {
      const res = await pushRouteChanged({ driverId: r.driver_id, bookingId: ch.booking_id, bookingRef: r.booking_ref ?? '',
                                           lat: t.lat, lng: t.lng, head: t.head, place: t.place })
      routeSent = res.sent > 0
      trace.event({ stage: 'net', name: 'journey_route_push', ok: routeSent, error: routeSent ? null : (res.reason ?? 'not sent'),
                    payload: { change_id: changeId, booking_id: ch.booking_id, index: t.index, sent: res.sent, failed: res.failed } })
    }
  } catch (e: any) { console.warn('[journey] route push failed:', e?.message) }
  if (!routeSent) {
    try {
      await pushChatMessage({ driverId: r.driver_id, bookingId: ch.booking_id, bookingRef: r.booking_ref ?? '',
                              customerFirst: customerFirst(r.customer_name), body })
    } catch (e: any) { console.warn('[journey] driver push failed:', e?.message) }
  }
  trace.event({ stage: 'net', name: 'journey_driver_told', payload: { change_id: changeId, booking_id: ch.booking_id, route_push: routeSent } })
}

/**
 * 17 Oct (AK): the waypoint the driver is driving to RIGHT NOW, when THIS change is
 * what made it so — else null (→ chat push as before). Read fresh: the route, which
 * stops are reached, whether he stands at a stop, whether a newer change was applied.
 *   stop added    → the new stop is the next place
 *   address       → the changed place (stop or drop-off, address or gate) is the next place
 *   stop removed  → the removed stop was the next place (the following one is next now)
 */
async function routePushTarget(ch: any, driverId: string): Promise<{ index: number; lat: number; lng: number; head: string; place: string } | null> {
  const rows = await q<any>('journey route target', sql`
    select b.status, b.journey_started_at, b.completed_at, b.driver_id, b.waypoints,
           coalesce((select array_agg(st.sequence) from stops st
                      where st.booking_id = b.id and st.sequence >= 0
                        and (st.stop_confirmed_at is not null or st.departure_at is not null)), '{}') as reached,
           exists (select 1 from stops st
                    where st.booking_id = b.id and st.sequence >= 0
                      and st.stop_confirmed_at is not null and st.departure_at is null) as at_stop,
           exists (select 1 from journey_changes j join journey_changes me on me.id = ${String(ch.id)}::uuid
                    where j.booking_id = b.id and j.id <> me.id and j.state = 'applied'
                      and j.applied_at > me.applied_at) as newer
      from bookings b
     where b.id = ${String(ch.booking_id)}::uuid limit 1`)
  const r = rows?.[0]
  if (!r || !driverId || String(r.driver_id ?? '') !== driverId) return null
  if (DEAD.includes(String(r.status ?? '').toLowerCase()) || r.completed_at || !r.journey_started_at) return null
  if (r.at_stop === true || r.newer === true) return null      // at a stop: Continue in the app opens Maps to the new next place
  const wps: Wp[] = Array.isArray(r.waypoints) ? r.waypoints : []
  const last = wps.length - 1
  if (last < 1) return null
  const reached = new Set<number>((Array.isArray(r.reached) ? r.reached : []).map((x: any) => Number(x)))
  let next = last
  for (let i = 1; i < last; i++) {
    if (String(wps[i]?.type ?? '').toLowerCase() === 'stop' && !reached.has(i)) { next = i; break }
  }
  // The index this change wrote (same defaults as applyChange).
  const idx = ch.kind === 'stop'    ? (ch.insert_index != null ? Number(ch.insert_index) : last - 1)
            : ch.kind === 'address' ? (ch.target_index != null ? Number(ch.target_index) : last)
            : ch.kind === 'remove'  ? (ch.target_index != null ? Number(ch.target_index) : -1)
            : -1
  if (idx !== next) return null
  const w = wps[next]
  if (!w || !okCoord(w.lat, w.lng)) return null
  const head = ch.kind === 'stop' ? 'New stop' : ch.kind === 'remove' ? 'Stop removed. Next' : next === last ? 'New drop-off' : 'Stop changed'
  const door = String(w.access_point_name ?? '').trim()
  return { index: next, lat: Number(w.lat), lng: Number(w.lng), head, place: `${door ? `${door}, ` : ''}${driverLabel(w)}` }
}

// ─── housekeeping (every 10 s, registered in index.ts) ─────────

let tickBusy = false
let tablePausedUntil = 0
export async function journeyTick(): Promise<void> {
  if (!JOURNEY_CHANGES_ENABLED || tickBusy || Date.now() < tablePausedUntil) return
  tickBusy = true
  try {
    const t = await q<{ ok: boolean }>('journey table', sql`select to_regclass('public.journey_changes') is not null as ok`)
    if (!t || !t[0]?.ok) { tablePausedUntil = Date.now() + 5 * 60 * 1000; return }   // SQL not run yet / DB down
    // Driver not told yet (push/DB hiccup right after Confirm) → try again.
    const due = await q<{ id: string }>('journey due', sql`
      select id from journey_changes
       where state = 'applied' and driver_notified_at is null and notify_attempts < 5
         and applied_at < now() - interval '20 seconds' limit 10`)
    for (const r of due ?? []) { try { await notifyDriver(r.id) } catch (e: any) { console.warn('[journey] notify retry:', e?.message) } }
    // 5 failed tries → ops, once.
    const gaveUp = await q<{ id: string; booking_id: string }>('journey gave up', sql`
      update journey_changes set notify_attempts = 99
       where state = 'applied' and driver_notified_at is null and notify_attempts = 5
       returning id, booking_id`)
    for (const g of gaveUp ?? []) {
      try { await sendOpsAlert('Driver not told about a route change', g.booking_id.slice(0, 8), 'Call the driver — see journey_changes') } catch { /* best effort */ }
    }
    // Old open flows close themselves; a stuck 'applying' (task died mid-way) is marked failed + ops.
    await q('journey expire', sql`
      update journey_changes set state = 'expired', updated_at = now()
       where state in ${OPEN_SQL} and updated_at < now() - interval '15 minutes'`)
    const stuck = await q<{ id: string; booking_id: string }>('journey stuck', sql`
      update journey_changes set state = 'failed', error = 'stuck_applying', updated_at = now()
       where state = 'applying' and updated_at < now() - interval '2 minutes'
       returning id, booking_id`)
    for (const s of stuck ?? []) {
      try { await sendOpsAlert('Journey change stuck', s.booking_id.slice(0, 8), 'Check the ride route — see journey_changes') } catch { /* best effort */ }
    }
  } catch (e: any) {
    console.warn('[journey] tick failed:', e?.message)
  } finally { tickBusy = false }
}
