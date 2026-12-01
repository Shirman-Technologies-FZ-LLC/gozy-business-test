// ============================================================
// GOZY — COMMUTE PLAN: build, card, edit, start date   (B2, 31 Oct 2026)
// File: apps/api/src/commute/plan.ts   (NEW)
//
// Design: Gozy_Commute_B2_Onboarding_CONFIRMED_29Oct2026.md (+ mockups page
// "Commute Flex Onboarding"). The AI only UNDERSTANDS the customer (work times,
// "no Wednesdays", a stop) and calls plan_commute; CODE picks the slots, builds
// the plan from the saved Home + Office, stores it in pending_schedules
// (spec.commute) and sends the yellow card. Nothing is created before the
// customer taps ✅ Confirm (commute/buttons.ts).
//
// A commute plan is a normal weekly routine (RS####) — the engine, P1 skip /
// cancel and the P2 planner work on it unchanged. New here: per-ride days
// ("no Friday evening") and the commute card look.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { loadCatalog, matchPlace, chooseDoor, doorLabel, lastDoorFor } from '../accessPoints'
import { buildRoutineCardModel, type ScheduleSpec, type SpecLeg } from '../routineCardModel'
import { renderRoutineCardPng } from '../templates/routineCardRenderer'
import { uploadWhatsAppImage } from '../sendPreBookingCard'
import { loadMainDriverPanel } from '../mainDriverPanel'
import { gozyIdBySubscriber } from '../gozyId'
import { runGenerator } from '../dispatch/schedule-generator'
import { materializeDue } from '../dispatch/schedule-reconciler'
import { cancelRideCascade } from '../dispatch/reminder-queue'
import { sendOpsAlert } from '../opsAlert'
import { commuteSlots, openSlots, BUSY_CHECK, pickTimes, altsFor, nearestSlot, travelMinutes, firstWeekDates, haversineKm, toMin, ampm, type PickInput } from './slots'
import { sendImageButtons, sendImage, sendText, sendSectionList, remember, say } from './send'
import * as T from './texts'
import { buildWeekSpec, nextWeekStart, dowOf, weekDates, blockStart } from './week'
import { weekLabelOf } from '../routineCardModel'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

export const COMMUTE_PLAN_KEY = 'commute_flex'
export const WEEKDAYS = [1, 2, 3, 4, 5]                 // commute rides: Mon–Fri (the weekend is on-demand)

// ── dates (Dubai, UTC+4, no DST) ─────────────────────────────
export function dubaiTodayYmd(now = Date.now()): string { return new Date(now + 4 * 3600_000).toISOString().slice(0, 10) }
export function addDaysYmd(ymd: string, n: number): string { return new Date(new Date(`${ymd}T12:00:00Z`).getTime() + n * 86400_000).toISOString().slice(0, 10) }
const ymdOf = (v: any): string | null => v == null ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10))

// ── state ────────────────────────────────────────────────────
export interface PlaceRow {
  id: string; label: string; place_type: string | null; address_text: string; lat: number; lng: number
  place_name: string | null; place_id: string | null; pickup_ap_id: string | null; dropoff_ap_id: string | null; cluster_id: number | null
}
export interface CommuteState {
  sub: any
  isCommute: boolean            // the package is Commute Flex
  home: PlaceRow | null
  office: PlaceRow | null
  planRef: string | null        // an active weekly plan (RS) already exists
  pending: { id: string; spec: ScheduleSpec } | null   // a commute card waiting for Confirm
}

/** home: label home/house (or type home); office: label office/work (or type office). Exact label first, newest first. */
export function pickPlace(rows: PlaceRow[], kind: 'home' | 'office'): PlaceRow | null {
  const words = kind === 'home' ? ['home', 'house'] : ['office', 'work']
  const ok = rows.filter(r => r.lat != null && r.lng != null && String(r.address_text ?? '').trim())
  const lab = (r: PlaceRow) => String(r.label ?? '').trim().toLowerCase()
  return ok.find(r => lab(r) === kind) ?? ok.find(r => words.includes(lab(r))) ?? ok.find(r => String(r.place_type ?? '').toLowerCase() === kind) ?? null
}

export async function loadState(subscriberId: string): Promise<CommuteState | null> {
  const sub = rowsOf(await db.execute(sql`
    select s.*, p.plan_key, p.name as package_name, p.km_per_month as package_km, p.tokens as package_tokens
      from subscribers s left join packages p on p.id = s.package_id
     where s.id = ${subscriberId}::uuid limit 1`))[0]
  if (!sub) return null
  const places = rowsOf(await db.execute(sql`
    select id, label, place_type, address_text, lat, lng, place_name, place_id, pickup_ap_id, dropoff_ap_id, cluster_id
      from subscriber_places where subscriber_id = ${subscriberId}::uuid
     order by last_used_at desc nulls last, created_at desc`)).map((r: any) => ({ ...r, lat: Number(r.lat), lng: Number(r.lng) })) as PlaceRow[]
  // the COMMUTE plan: made by plan_commute (label 'commute') or an older home ↔ office weekly plan — never a gym routine
  const plan = rowsOf(await db.execute(sql`
    select g.group_ref from schedule_groups g
     where g.subscriber_id = ${subscriberId}::uuid and g.group_type = 'routine' and g.status = 'active'
       and (g.label = 'commute' or exists (select 1 from recurring_bookings rb where rb.group_ref = g.group_ref and rb.status = 'active'
            and lower(trim(rb.waypoints->0->>'tag')) in ('home','house','office','work') and lower(trim(rb.waypoints->-1->>'tag')) in ('home','house','office','work')))
     order by g.created_at desc limit 1`))[0]
  const pend = rowsOf(await db.execute(sql`
    select id, spec from pending_schedules
     where subscriber_id = ${subscriberId}::uuid and status = 'awaiting_confirmation' and spec ? 'commute'
     order by created_at desc limit 1`))[0]
  return {
    sub,
    isCommute: String(sub.plan_key ?? '') === COMMUTE_PLAN_KEY,
    home: pickPlace(places, 'home'),
    office: pickPlace(places, 'office'),
    planRef: plan?.group_ref ?? null,
    pending: pend ? { id: String(pend.id), spec: typeof pend.spec === 'string' ? JSON.parse(pend.spec) : pend.spec } : null,
  }
}

export function missingPlaces(st: CommuteState): Array<'home' | 'office'> {
  return [...(st.home ? [] : ['home' as const]), ...(st.office ? [] : ['office' as const])]
}

/** First day rides may run: the package start when it is still ahead, else today. */
export function planStart(sub: any, today = dubaiTodayYmd()): string {
  const start = ymdOf(sub?.package_start)
  return start && start > today ? start : today
}

// ── waypoints from saved places (same door rule as resolve_addresses) ──
async function placeWaypoint(p: PlaceRow, type: 'pickup' | 'stop' | 'destination', subscriberId: string): Promise<any> {
  const use = type === 'pickup' ? 'pickup' : 'dropoff'
  const wp: any = {
    type, address: p.address_text, lat: Number(p.lat), lng: Number(p.lng),
    place_name: p.place_name ?? undefined, tag: String(p.label ?? '').trim() || undefined, v: 6,
  }
  try {
    const cat = await loadCatalog()
    if (!cat.places.length) return wp
    const place = (p.place_id ? cat.places.find(x => x.id === p.place_id) : undefined)
      ?? matchPlace(cat, { place_name: p.place_name ?? undefined, resolved: p.address_text, strict: true })
    if (!place) return wp
    const savedApId = (use === 'pickup' ? p.pickup_ap_id : p.dropoff_ap_id) ?? null
    const lastApId = savedApId ? null : await lastDoorFor(subscriberId, place.id, use)
    const c = chooseDoor(cat, place, use, { savedApId, lastApId })
    wp.place_id = place.id
    if (!wp.place_name) wp.place_name = place.name
    if (c.ap) {
      wp.access_point_id = c.ap.id
      const label = doorLabel(c)
      if (label) wp.access_point_name = label
    }
  } catch (e: any) { console.warn('[commute] door step failed (non-fatal):', e?.message) }
  return wp
}

// ── the plan's meta (stored in pending_schedules.spec.commute) ──
export interface LegMeta {
  time: string; days: number[]; stops: any[]; alts: string[]
  // T12 (AK 8 Nov 2026): a ride between ANY saved places. from / to = the ride's end points (waypoints);
  // absent on rides 'w' / 'h' = home → office / office → home as before.
  from?: any; to?: any
}
export interface CommuteMeta {
  v: 1 | 2
  workStart: string; workFinish: string       // '' when the plan was written as rides (T12) — no work hours
  travelMin: number; earlyMin: number
  slots: string[]
  open: OpenSlots | null   // null = no signal → every slot offered
  w: LegMeta; h: LegMeta
  more?: Record<string, LegMeta>              // T12: rides 3, 4 … ('r3', 'r4' …); days [] = off
  homeId: string; officeId: string
  kmMonth: number
  // B3 weekly cards: the base plan's days (the days above = this week only), each ride's base
  // waypoints (a ride removed for one week keeps its places), the week's days off (holiday …)
  base?: Record<string, number[]>
  baseLegs?: Record<string, any[] | null>
  off?: number[]
}
export type OpenSlots = { w: string[]; h: string[]; emptyW?: Record<string, number>; emptyH?: Record<string, number>; more?: Record<string, { open: string[]; empty: Record<string, number> }> }

// ── T12: the plan as a list of rides, each known by its role key ('w', 'h', 'r3', …) ──
export function rolesOf(m: CommuteMeta | null | undefined): string[] {
  if (!m) return ['w', 'h']
  return ['w', 'h', ...Object.keys(m.more ?? {}).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))]
}
export function legMeta(m: CommuteMeta, role: string): LegMeta {
  if (role === 'w') return m.w
  if (role === 'h') return m.h
  if (!m.more) m.more = {}
  if (!m.more[role]) m.more[role] = { time: '', days: [], stops: [], alts: [] }
  return m.more[role]
}
/** The open slots for one ride (its own list, else every slot). */
export function openFor(m: CommuteMeta, role: string): string[] {
  const o = m.open
  const list = role === 'w' ? o?.w : role === 'h' ? o?.h : o?.more?.[role]?.open
  return list?.length ? list : m.slots
}
export function emptyFor(m: CommuteMeta, role: string): Record<string, number> | undefined {
  const o = m.open
  return role === 'w' ? o?.emptyW : role === 'h' ? o?.emptyH : o?.more?.[role]?.empty
}
/** Rides of the plan in card order (by time; off rides last). */
export function ridesInOrder(m: CommuteMeta): string[] {
  return rolesOf(m).filter(r => legMeta(m, r).days.length && legMeta(m, r).time).sort((a, b) => toMin(legMeta(m, a).time) - toMin(legMeta(m, b).time))
}

// ── T12 school rule (AK 8 Nov 2026): a school is never the START or END of a plan ride, only a stop (an adult stays in the car). Every package. ──
const SCHOOL_WORDS = /\b(school|academy|nursery|kindergarten|kg)\b/i
export function isSchoolPlace(x: { tag?: any; label?: any; place_type?: any; place_name?: any; address?: any; address_text?: any } | null | undefined): boolean {
  if (!x) return false
  const tag = String(x.tag ?? x.label ?? '').trim().toLowerCase()
  if (/^(school|kids[_ ]school|kid'?s school|nursery|kindergarten)$/.test(tag)) return true
  if (/school|nursery|kindergarten/.test(String(x.place_type ?? '').toLowerCase())) return true
  // a place the customer saved as home / office / work is theirs, whatever its name (a teacher's office "GEMS Academy")
  if (/^(home|house|office|work|workplace)$/.test(tag)) return false
  return SCHOOL_WORDS.test(String(x.place_name ?? '')) || SCHOOL_WORDS.test(String(x.address ?? x.address_text ?? '').split(',')[0] ?? '')
}
/** The first leg that starts or ends at a school (null = fine). */
export function schoolEndLeg(legs: Array<{ waypoints: any[] }>): { waypoints: any[] } | null {
  return legs.find(l => isSchoolPlace(l.waypoints?.[0]) || isSchoolPlace(l.waypoints?.[l.waypoints.length - 1])) ?? null
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
function dayName(d: number): string { return DAY_NAMES[d] ?? String(d) }
/** One ride of a plan in words: "7:45 AM home → school → office (Mon, Tue, Wed, Thu)". */
function rideText(m: CommuteMeta, role: string, wps: any[] | null): string {
  const lm = legMeta(m, role)
  const name = (x: any, fb: string) => String(x?.tag ?? x?.label ?? x?.place_name ?? fb)
  const route = wps?.length ? wps.map((x, i) => name(x, i === 0 ? 'home' : 'office')).join(' → ')
    : role === 'w' ? 'home → office' : role === 'h' ? 'office → home' : 'ride'
  const days = lm.days.length ? lm.days : (m.base?.[role] ?? [])
  return `${ampm(lm.time)} ${route} (${days.map(dayName).join(', ')})`
}

const cleanDays = (d: any): number[] =>
  Array.from(new Set((Array.isArray(d) ? d : []).map(Number).filter(x => WEEKDAYS.includes(x)))).sort()

/** The routine spec (what createRoutine needs) from the meta + the 4 end points. */
export function specFrom(meta: CommuteMeta, ends: { homeW: any; officeW: any; officeH: any; homeH: any }, startYMD: string): ScheduleSpec {
  const legs: SpecLeg[] = []
  const stopWp = (s: any) => ({ ...s, type: 'stop' })
  for (const role of ridesInOrder(meta)) {
    const lm = legMeta(meta, role)
    const from = lm.from ?? (role === 'w' ? ends.homeW : ends.officeH)
    const to = lm.to ?? (role === 'w' ? ends.officeW : ends.homeH)
    if (!from || !to) continue
    legs.push({ role, timeHHMM: lm.time, daysOfWeek: lm.days, waypoints: [{ ...from, type: 'pickup' }, ...lm.stops.map(stopWp), { ...to, type: 'destination' }] })
  }
  const days = Array.from(new Set(legs.flatMap(l => l.daysOfWeek ?? []))).sort()
  return { kind: 'routine', daysOfWeek: days, startYMD, legs, commute: meta }
}

/** km a month (straight line × 1.3 — on the low side, so the heads-up only shows when it is clear). */
export function monthKm(spec: ScheduleSpec): number {
  let week = 0
  for (const l of spec.legs) {
    let km = 0
    for (let i = 1; i < l.waypoints.length; i++) km += haversineKm(l.waypoints[i - 1], l.waypoints[i]) * 1.3
    week += km * (l.daysOfWeek ?? spec.daysOfWeek ?? []).length
  }
  return Math.round(week * 30 / 7)
}

// ── plan_commute (the AI tool) ───────────────────────────────
/** T12: one ride as the customer says it — saved place names (home, office, school, gym …), a slot time, its days. */
export interface RideIn { time: string; from: string; to: string; stops?: string[]; days?: number[] }
export interface PlanCommuteInput {
  subscriber_id: string
  work_start?: string; work_finish?: string
  days?: number[]                                                 // the days they work (default Mon–Fri)
  remove?: Array<{ day: number; ride?: 'both' | 'morning' | 'evening' | number }>   // ride: number = the ride's position on the card (1 = first)
  restore?: Array<{ day: number; ride?: 'both' | 'morning' | 'evening' | number }>
  morning_time?: string; evening_time?: string                    // a pickup time the customer asked for (snapped to a slot)
  morning_route?: any[] | null; evening_route?: any[] | null         // resolve_addresses entries of the ride WITH its stop(s) (tools.ts reads the cache)
  remove_stop?: 'morning' | 'evening' | 'both'
  // T12 (AK 8 Nov 2026): any rides between any saved places
  rides?: RideIn[]                                                // the WHOLE plan as rides (replaces the current rides)
  add_ride?: RideIn                                               // one more ride
  remove_ride?: number                                            // drop a ride (its position on the card, 1 = first)
  ride_time?: { ride: number; time: string }                      // a new pickup time for one ride
  // ONE FORM (AK 10 Nov 2026): the AI only ever sends "rides" (+ work hours for the first plan). The fields above
  // stay for code / tests. A ride or a day that disappears from the list needs the customer's words or this flag.
  confirm_removal?: boolean
  permanent?: boolean                                             // "these are my days from now on": a day that was only off next week leaves the plan too (a day taken off now always does — ONE PLAN, 20 Nov)
  _customer_words?: string
}

/** Words that mean a ride or a day may leave the plan (EN + the T1 AR/RU/ZH words). */
/** The customer's words allow a removal: this turn (any removal word), or an earlier turn that names a ride / day / place with it. */
export function removalAsked(words: string): boolean {
  const turns = String(words ?? '').split(' \n ')
  if (PLAN_REMOVE_RE.test(turns[0] ?? '')) return true
  return turns.slice(1).some(t => PLAN_REMOVE_RE.test(t) && /\b(ride|stop|school|gym|office|home|work|morning|evening|mon|tue|wed|thu|fri|monday|tuesday|wednesday|thursday|friday)s?\b/i.test(t))
}
export const PLAN_REMOVE_RE = new RegExp([
  String.raw`\b(remove|delete|cancel|skip|drop|without|except|no longer|not any ?more|don'?t need|dont need|do not need|no need|instead of|wfh|work(?:ing)? from home|holiday|vacation|on leave|out of town|days? off|forget|i(?:'m| am) off|off on|take [^\n]{0,12} off|won'?t (?:come|need|be)|not coming)\b`,
  String.raw`\b(?:no|not|never)\b[^\n]{0,20}\b(?:ride|stop|school|gym|monday|tuesday|wednesday|thursday|friday|mon|tue|wed|thu|fri)s?\b`,
  String.raw`\b(?:monday|tuesday|wednesday|thursday|friday|mon|tue|wed|thu|fri)s?\b[^\n]{0,16}\b(?:off|out|free|only|no rides?|not needed|no need)\b`,
  String.raw`\bonly\b[^\n]{0,12}\b(?:on |mon|tue|wed|thu|fri|monday|tuesday|wednesday|thursday|friday|one ride)`,
  String.raw`(?<!\p{L})(?:احذف|حذف|الغاء|إلغاء|بدون|فقط)(?!\p{L})`,
  String.raw`(?<!\p{L})(?:удали|убери|отмени|без|только)(?!\p{L})`,
  '删除|取消|不要|只要',
].join('|'), 'iu')

/** A saved place by the customer's word: label (home / office / school …), synonyms, or the place name. */
export function findSavedPlace(places: PlaceRow[], words: string): PlaceRow | null {
  const w = String(words ?? '').trim().toLowerCase().replace(/^(my|the|our)\s+/, '').replace(/\s+(address|place|location)$/, '')
  if (!w) return null
  const ok = places.filter(r => r.lat != null && r.lng != null)
  if (['home', 'house'].includes(w)) return pickPlace(ok, 'home')
  if (['office', 'work', 'workplace'].includes(w)) return pickPlace(ok, 'office')
  const lab = (r: PlaceRow) => String(r.label ?? '').trim().toLowerCase()
  return ok.find(r => lab(r) === w)
    ?? ok.find(r => lab(r).replace(/s$/, '') === w.replace(/s$/, ''))
    ?? ok.find(r => String(r.place_name ?? '').toLowerCase() === w)
    ?? ok.find(r => String(r.place_name ?? '').toLowerCase().startsWith(w) || w.startsWith(String(r.place_name ?? '').toLowerCase()) && String(r.place_name ?? '').length >= 4)
    ?? null
}

const hhmm = (v: any): string | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim())
  if (!m) return null
  const h = Number(m[1]), mi = Number(m[2])
  return h < 24 && mi < 60 ? `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}` : null
}

export function stopsFromRoute(cached: any[] | null): { stops?: any[]; error?: string } {
  if (!cached || cached.length < 3) return { error: 'STOP_NOT_FOUND — resolve_addresses for the ride WITH the stop (e.g. ["home", "<the stop>", "office"]), then pass its cache_id.' }
  const bad = cached.find((e: any) => e.unresolved || e.lat == null || e.lng == null)
  if (bad) return { error: `NOT_EXACT — "${bad.input}" has no exact map location yet. Ask the customer for the building name, a location pin (📍) or a Google Maps link.` }
  return {
    stops: cached.slice(1, -1).map((e: any) => ({
      type: 'stop', address: e.resolved, place_name: e.place_name, lat: e.lat, lng: e.lng, v: 6, tag: e.tag, place_id: e.place_id,
      access_point_id: e.access_point_id, access_point_name: e.access_point_name,
    })),
  }
}

export type PlanResult =
  | { ok: true; pendingId: string; spec: ScheduleSpec; meta: CommuteMeta }
  | { ok: false; error: string; sent?: boolean }

/** The spec a change applies to: next week's card of an active plan (or its first week), else the open card. */
export async function targetSpec(st: CommuteState, opts: { light?: boolean } = {}): Promise<{ weekSpec: ScheduleSpec | null; prev: CommuteMeta | null } | { error: string }> {
  let weekSpec: ScheduleSpec | null = null
  if (st.planRef) {
    const gr = rowsOf(await db.execute(sql`select label, to_char(start_date, 'YYYY-MM-DD') as sd from schedule_groups where group_ref = ${st.planRef}`))[0]
    const label = gr?.label
    if (label !== 'commute') return { error: `PLAN_EXISTS — this customer has an older weekly plan (${st.planRef}) that is changed by our team. Use plan_request (action "change_plan"). Do not send a new plan card.` }
    // next week — or, while the plan has not started yet, its first week (later of the two)
    const nw = nextWeekStart(dubaiTodayYmd())
    const first = gr?.sd ? blockStart(String(gr.sd)) : nw
    const ws = first > nw ? first : nw
    weekSpec = st.pending?.spec?.week?.start === ws && st.pending.spec.week.groupRef === st.planRef ? st.pending.spec : await buildWeekSpec(st.planRef, ws, { light: !!opts.light })
    if (!weekSpec) return { error: `PLAN_NOT_READ — the plan ${st.planRef} could not be read. Tell the customer our team will update it, and use plan_request (action "change_plan").` }
  }
  const prev: CommuteMeta | null = weekSpec ? weekSpec.commute : (st.pending?.spec?.week ? null : st.pending?.spec?.commute ?? null)
  return { weekSpec, prev }
}

/**
 * ONE FORM (AK 10 Nov 2026): the customer's current rides, for the AI's context — the list it must send back
 * (changed where needed). Days = the plan's days (base); the week's days off are named apart.
 * null = no plan and no open card yet.
 */
export async function currentRidesText(st: CommuteState): Promise<string | null> {
  const t = await targetSpec(st, { light: true })
  if ('error' in t) return null
  const spec = t.weekSpec ?? st.pending?.spec ?? null
  const m: CommuteMeta | null = t.prev
  if (!spec || !m) return null
  const name = (x: any, fb: string) => String(x?.tag ?? x?.place_name ?? fb).toLowerCase()
  const routeOf = (role: string, lm: LegMeta): string => {
    const leg = spec.legs.find(l => l.role === role)
    const wps: any[] = leg?.waypoints ?? m.baseLegs?.[role] ?? (lm.from && lm.to ? [lm.from, ...lm.stops, lm.to] : [])
    if (wps.length) return wps.map((x, i) => name(x, i === 0 ? (role === 'h' ? 'office' : 'home') : (role === 'h' ? 'home' : 'office'))).join(' → ')
    return role === 'h' ? ['office', ...lm.stops.map((x: any) => name(x, 'stop')), 'home'].join(' → ') : ['home', ...lm.stops.map((x: any) => name(x, 'stop')), 'office'].join(' → ')
  }
  const dayList = (d: number[]) => d.map(dayName).join(', ')
  const slotsAll = (m.slots?.length ? m.slots : await commuteSlots())
  const lines: string[] = []
  const offLines: string[] = []
  let n = 0
  const inOrder = ridesInOrder(m)
  for (const role of [...inOrder, ...rolesOf(m).filter(r => !inOrder.includes(r))]) {   // numbered as on the card; rides off that week last
    const lm = legMeta(m, role)
    const base = m.base?.[role] ?? lm.days
    if (!lm.time || (!lm.days.length && !base.length)) continue
    if (!lm.days.length) { offLines.push(`- OFF next week (not on the card): ${lm.time} ${routeOf(role, lm)} — plan days ${dayList(base)}. Leave it out of the list unless the customer wants it back.`); continue }
    // the days as on the card (this week); the plan's days when they differ — the list must carry the card's days
    const offWeek = base.filter(d => !lm.days.includes(d) && !(m.off ?? []).includes(d))
    const note = offWeek.length ? ` (plan days ${dayList(base)} — ${dayList(offWeek)} off next week only)` : ''
    const i = slotsAll.indexOf(lm.time)
    const nb = (t?: string) => t && Math.abs(toMin(t) - toMin(lm.time)) <= 120 ? t : 'none'   // never across the midday gap
    const step = i >= 0 ? ` · earlier = ${nb(slotsAll[i - 1])} · later = ${nb(slotsAll[i + 1])}` : ''
    lines.push(`- Ride ${++n}: ${lm.time} ${routeOf(role, lm)} · days ${dayList(lm.days)}${note}${step}`)
  }
  if (!lines.length && !offLines.length) return null
  const slots = slotsAll
  const off = (m.off ?? []).length ? `\n- Days off that week (holiday / outside the package): ${m.off!.map(dayName).join(', ')} — not in the days above; keep them out.` : ''
  return `${[...lines, ...offLines].join('\n')}\n- Pickup times: ${slots.join(', ')} (24-hour)${off}`
}

/** Build (or rebuild) the commute card and send it. Code sends every customer text here. */
export async function planCommute(input: PlanCommuteInput, phone: string): Promise<PlanResult> {
  const st = await loadState(input.subscriber_id)
  if (!st) return { ok: false, error: 'subscriber not found' }
  // B3: a plan exists → the change is for NEXT week (this week never changes): the weekly card
  const target = await targetSpec(st)
  if ('error' in target) return { ok: false, error: target.error }
  const weekSpec = target.weekSpec
  const prev = target.prev
  // T12: rides written by the customer (any saved places) — the whole plan, or one more ride
  const ridesIn: RideIn[] | null = Array.isArray(input.rides) && input.rides.length ? input.rides : null
  const addIn: RideIn | null = input.add_ride && typeof input.add_ride === 'object' ? input.add_ride : null
  const byRides = !!ridesIn || !!addIn || !!prev?.more || (!!prev && (prev.w.from || prev.h.from))
  const places = (await loadPlaces(st.sub.id))
  // home + office are needed only for the classic work-hours plan
  const missing = missingPlaces(st)
  if (missing.length && !ridesIn && !addIn && !byRides) {
    await say(phone, T.placesAsk(missing))
    return { ok: false, error: `PLACES_MISSING (${missing.join(', ')}) — code asked the customer for it (one place at a time). When they send it, save it with save_subscriber_place (label "${missing[0]}") as usual — then write NOTHING: code says it is saved and asks the next step (T9). Call plan_commute again only when the customer gives the work times (or their rides).`, sent: true }
  }
  // ONE FORM: on an existing plan / open card only the whole list (or new work times) changes anything — a call with
  // nothing to apply would re-send the same card and the AI would believe it changed something (live 10 Nov)
  const legacyAny = !!(input.remove?.length || input.restore?.length || input.days?.length || input.morning_time || input.evening_time || input.morning_route !== undefined || input.evening_route !== undefined || input.remove_stop || input.remove_ride != null || input.ride_time)
  const newHours = !!(hhmm(input.work_start) && hhmm(input.work_finish)) && !(prev && prev.workStart === hhmm(input.work_start) && prev.workFinish === hhmm(input.work_finish))
  if (prev && !ridesIn && !addIn && !legacyAny && !newHours) {
    return { ok: false, error: 'ONE_FORM — nothing to apply. Send "rides" = the WHOLE plan after the change (every ride: time, from, stops, to, days — the CURRENT RIDES are in your context), or the new work start / finish times.' }
  }
  const workStart = hhmm(input.work_start) ?? prev?.workStart ?? null
  const workFinish = hhmm(input.work_finish) ?? prev?.workFinish ?? null
  const hours = !!(workStart && workFinish)
  if (!hours && !ridesIn && !addIn && !byRides) {
    await say(phone, T.WORK_TIMES_ASK)
    return { ok: false, error: 'WORK_TIMES_MISSING — code asked the customer when they start and finish work (or to write their rides). Wait for the answer.', sent: true }
  }
  if (hours && toMin(workFinish!) <= toMin(workStart!)) return { ok: false, error: 'BAD_TIMES — the finish time must be after the start time. Ask the customer to check (e.g. "6 PM" = 18:00).' }

  const slots = await commuteSlots()
  const sid = st.sub.id
  const off = weekSpec ? (prev?.off ?? []) : []                          // B3: a holiday / day outside the package that week
  // ── the rides (meta) start from the previous card, or from the customer's list ──
  const meta: CommuteMeta = prev ? JSON.parse(JSON.stringify(prev)) : {
    v: 2, workStart: workStart ?? '', workFinish: workFinish ?? '', travelMin: 0, earlyMin: 10, slots, open: null,
    w: { time: '', days: [], stops: [], alts: [] }, h: { time: '', days: [], stops: [], alts: [] },
    homeId: st.home?.id ?? '', officeId: st.office?.id ?? '', kmMonth: 0,
  }
  meta.slots = slots
  meta.workStart = workStart ?? ''; meta.workFinish = workFinish ?? ''
  meta.homeId = st.home?.id ?? meta.homeId; meta.officeId = st.office?.id ?? meta.officeId
  if (!prev && hours && !ridesIn && !addIn) { meta.w.days = [...WEEKDAYS]; meta.h.days = [...WEEKDAYS] }
  let rebuilt = new Set<string>()                                       // rides whose places are (re)built from saved places this call
  const removedRides = new Set<string>()                                // rides that leave the plan this call (base days too)

  // T12: a ride from the customer's words → its meta (places must be saved)
  // the current plan's own waypoints: a stop that came from resolve_addresses (B2) is not a saved place, but it is on the card
  const planWps: any[] = []
  if (prev) for (const role of rolesOf(prev)) {
    const pl = legMeta(prev, role)
    for (const wp of [...(weekSpec?.legs.find(l => l.role === role)?.waypoints ?? prev.baseLegs?.[role] ?? st.pending?.spec?.legs?.find((l: any) => l.role === role)?.waypoints ?? []), ...pl.stops, pl.from, pl.to]) if (wp?.lat != null) planWps.push(wp)
  }
  const planWpByWords = (words: string): any | null => {
    const w = String(words ?? '').trim().toLowerCase().replace(/^(my|the|our)\s+/, '')
    if (!w) return null
    const norm = (x: any) => String(x ?? '').trim().toLowerCase()
    return planWps.find(x => norm(x.tag) === w) ?? planWps.find(x => norm(x.place_name) === w)
      ?? planWps.find(x => norm(x.place_name).startsWith(w) && w.length >= 4) ?? planWps.find(x => norm(String(x.address ?? '').split(',')[0]) === w) ?? null
  }
  const rideFrom = async (r: RideIn, role: string): Promise<{ ok: true; lm: LegMeta; daysGiven: boolean } | { ok: false; error: string }> => {
    const t = hhmm(String(r.time ?? '').padStart(5, '0'))
    if (!t) return { ok: false, error: `BAD_RIDE_TIME — "${r.time}" is not a time (HH:MM, 24-hour).` }
    const need = [r.from, ...(Array.isArray(r.stops) ? r.stops : []), r.to]
    const found = need.map(w => ({ w, p: findSavedPlace(places, String(w ?? '')), wp: null as any }))
    for (const x of found) if (!x.p) x.wp = planWpByWords(String(x.w ?? ''))
    const miss = found.find(x => !x.p && !x.wp)
    if (miss) return { ok: false, error: `PLACE_NOT_SAVED — "${miss.w}" is not one of the customer's saved places. Ask for it (a place name, an address or a location pin), save it with save_subscriber_place (label "${String(miss.w).toLowerCase()}"), then call plan_commute again with the same rides.` }
    const wpOf = async (x: { p: PlaceRow | null; wp: any }, type: 'pickup' | 'stop' | 'destination') => x.p ? placeWaypoint(x.p, type, sid) : { ...x.wp, type }
    const from = await wpOf(found[0], 'pickup')
    const to = await wpOf(found[found.length - 1], 'destination')
    const stops: any[] = []
    for (const x of found.slice(1, -1)) stops.push(await wpOf(x, 'stop'))
    if (Array.isArray(r.days) && !r.days.length) return { ok: false, error: `BAD_DAYS — "days" is empty. Give the ride's weekdays (1=Mon … 5=Fri).` }
    const daysGiven = Array.isArray(r.days) && r.days.length > 0
    const days = daysGiven ? cleanDays(r.days) : [...WEEKDAYS]
    if (!days.length) return { ok: false, error: `BAD_DAYS — plan rides run Monday to Friday (1=Mon … 5=Fri); "${JSON.stringify(r.days)}" has no weekday. Weekend rides are booked as on-demand rides.` }
    return { ok: true, lm: { time: nearestSlot(t, slots, 'w') ?? t, days, stops, alts: [], from, to }, daysGiven }
  }
  const matchedRides = new Set<string>()                               // ONE FORM: rides of the old plan found again in the list
  const timeChanged = new Set<string>()                                // rides whose pickup time is new this call (snapped to an OPEN slot below)
  const askedTime = new Map<string, string>()                          // the time the list asked for, before the snap
  const newRides: Array<{ role: string; time: string; days: number[] }> = []
  if (ridesIn) {
    // ONE FORM (AK 10 Nov 2026): the list IS the plan. Each ride of the list is matched to a ride of the
    // current plan by its places (same route; else same start + end with other stops). A matched ride keeps
    // its key, its places and — when nothing new was added — its base days (B3: fewer days = that week only,
    // more days = for good). A ride of the old plan that is not in the list leaves it; a new ride gets a free key.
    const sorted = [...ridesIn].sort((a, b) => toMin(hhmm(String(a.time ?? '').padStart(5, '0')) ?? '00:00') - toMin(hhmm(String(b.time ?? '').padStart(5, '0')) ?? '00:00'))
    if (sorted.length > slots.length) return { ok: false, error: `TOO_MANY_RIDES — at most ${slots.length} rides a day (one per pickup time).` }
    const built: Array<{ lm: LegMeta; wps: any[]; daysGiven: boolean }> = []
    for (const r of sorted) {
      const x = await rideFrom(r, '')
      if (!x.ok) return { ok: false, error: x.error }
      built.push({ lm: x.lm, wps: [x.lm.from, ...x.lm.stops, x.lm.to], daysGiven: x.daysGiven })
    }
    // T12 school rule first (clearer than any other refusal): a school is a stop, never the start or the end
    if (built.some(b => isSchoolPlace(b.wps[0]) || isSchoolPlace(b.wps[b.wps.length - 1]))) {
      await say(phone, T.SCHOOL_REFUSAL)
      return { ok: false, error: 'SCHOOL_END — a plan ride can’t start or end at a school (an adult must be in the car). Code told the customer. The school can be a stop on the way (e.g. home → school → office).', sent: true }
    }
    // the places a ride of the current plan runs between (this week's legs, else its base legs, else the open card, else the meta)
    const prevWps = (role: string): any[] | null => {
      const legs: any[] | null = weekSpec?.legs.find(l => l.role === role)?.waypoints ?? prev?.baseLegs?.[role] ?? st.pending?.spec?.legs?.find((l: any) => l.role === role)?.waypoints ?? null
      if (legs?.length) return legs
      if (!prev) return null
      const pl = legMeta(prev, role)
      if (pl.from && pl.to) return [pl.from, ...pl.stops, pl.to]
      if ((role === 'w' || role === 'h') && st.home && st.office) return role === 'w' ? [st.home, ...pl.stops, st.office] : [st.office, ...pl.stops, st.home]
      return null
    }
    const tagOf = (x: any) => String(x?.tag ?? x?.label ?? '').trim().toLowerCase()
    const samePt = (a: any, b: any) => !!a && !!b && ((Math.abs(Number(a.lat) - Number(b.lat)) < 1e-4 && Math.abs(Number(a.lng) - Number(b.lng)) < 1e-4) || (!!tagOf(a) && tagOf(a) === tagOf(b)))
    const sameRoute = (a: any[] | null, b: any[]) => !!a && a.length === b.length && a.every((x, i) => samePt(x, b[i]))
    const sameEnds = (a: any[] | null, b: any[]) => !!a && a.length >= 2 && samePt(a[0], b[0]) && samePt(a[a.length - 1], b[b.length - 1])
    const prevRoles = prev ? rolesOf(prev).filter(r => legMeta(prev, r).time && (legMeta(prev, r).days.length || (prev.base?.[r] ?? []).length)) : []
    const taken = new Set<string>()
    const assigned: Array<{ role: string; lm: LegMeta; matched: boolean; placesSame: boolean }> = []
    // the best current ride for a listed one: same route (else same ends), then the same time, then the most shared days
    const score = (r: string, b: { lm: LegMeta }) => (legMeta(prev!, r).time === b.lm.time ? 10 : 0) + legMeta(prev!, r).days.filter(d => b.lm.days.includes(d)).length
    for (const b of built) {
      const free = prevRoles.filter(r => !taken.has(r))
      const full = free.filter(r => sameRoute(prevWps(r), b.wps))
      const ends = full.length ? [] : free.filter(r => sameEnds(prevWps(r), b.wps))
      const cands = (full.length ? full : ends).sort((x, y) => score(y, b) - score(x, b))
      const pick = cands[0] ?? null
      if (pick) { taken.add(pick); if (!b.daysGiven) b.lm.days = [...legMeta(prev!, pick).days]; assigned.push({ role: pick, lm: b.lm, matched: true, placesSame: full.length > 0 }) }
      else assigned.push({ role: '', lm: b.lm, matched: false, placesSame: false })
    }
    // rides of the current plan the list leaves out — only rides ON the card (a ride already off that week stays as it is)
    const dropped = prevRoles.filter(r => !taken.has(r) && legMeta(prev!, r).days.length)
    for (const r of prevRoles) if (!dropped.includes(r)) taken.add(r)        // a ride off that week keeps its key (never overwritten by a new ride)
    const nums = Object.keys(prev?.more ?? {}).map(k => Number(k.slice(1))).filter(Number.isFinite)
    let nextN = Math.max(2, ...nums) + 1
    for (const a of assigned) if (!a.role) { a.role = !taken.has('w') ? 'w' : !taken.has('h') ? 'h' : `r${nextN++}`; taken.add(a.role) }
    const anyNew = assigned.some(a => !a.matched)
    // the guard: a ride or a day of the current plan that the list leaves out needs the customer's words
    if (prev && !input.confirm_removal && !removalAsked(String(input._customer_words ?? ''))) {
      const lost: string[] = []
      for (const r of dropped) lost.push(rideText(prev, r, prevWps(r)))
      for (const a of assigned) if (a.matched) {
        const covered = assigned.filter(x => !x.matched && x.lm.time === a.lm.time).flatMap(x => x.lm.days)   // Friday without the school: a new ride runs it
        const gone = legMeta(prev, a.role).days.filter(d => !a.lm.days.includes(d) && !covered.includes(d))
        if (gone.length) lost.push(`${gone.map(dayName).join(', ')} of ${rideText(prev, a.role, prevWps(a.role))}`)
      }
      if (lost.length) return { ok: false, error: `RIDE_DROPPED — the list leaves out: ${lost.join('; ')}. The customer did not ask to remove it. Send the FULL list again with it included — or, only if the customer clearly asked to remove it, call again with the same rides and confirm_removal: true.` }
    }
    // 11 Nov (live 13:50): "no Wednesday next week" → the AI took Wednesday off the morning ride only. A day off with no
    // ride named is for EVERY ride of the plan: a list that still runs that day on some ride is refused.
    if (prev) {
      const thisTurn = String(input._customer_words ?? '').split(' \n ')[0] ?? ''
      const names: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5 }
      const daysOff = new Set<number>()
      const DAY = String.raw`(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?)s?`
      for (const mm of thisTurn.matchAll(new RegExp(String.raw`\b(?:no|not|without|skip|off|remove|cancel|drop)\b[^\n,.;:!?]{0,20}?\b${DAY}\b`, 'gi'))) daysOff.add(names[mm[1].slice(0, 3).toLowerCase()])
      for (const mm of thisTurn.matchAll(new RegExp(String.raw`\b${DAY}\b[^\n,.;:!?]{0,16}?\b(?:off|out|free)\b`, 'gi'))) daysOff.add(names[mm[1].slice(0, 3).toLowerCase()])
      if (/\b\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)\b|\b\d{1,2}:\d{2}\b/i.test(thisTurn)) daysOff.clear()   // a clock time → a time change, not a day off
      // a ride named (its time of day, a stop, a place that is a ride's end) → that ride only; "not sure" is no change at all
      const oneRide = /\b(?:mornings?|evenings?|afternoons?|school|gym|stop|via|detour|ride \d|first ride|second ride|pickup|drop[- ]?off|return|back|not sure)\b/i.test(thisTurn)
      if (daysOff.size && !oneRide) {
        const still = assigned.filter(a => a.matched && [...daysOff].some(d => a.lm.days.includes(d) && legMeta(prev, a.role).days.includes(d)))
        if (still.length) return { ok: false, error: `DAY_OFF_ALL — the customer took ${[...daysOff].map(dayName).join(', ')} off without naming a ride: that day leaves EVERY ride of the plan. The list still runs it on: ${still.map(a => rideText(prev, a.role, prevWps(a.role))).join('; ')}. Send the full list again with that day removed from every ride.` }
      }
    }
    const gone = (r: string) => { const lm = legMeta(meta, r); lm.days = []; lm.time = ''; lm.alts = []; lm.stops = []; delete lm.from; delete lm.to; removedRides.add(r) }
    for (const r of dropped) gone(r)                                     // first: a new ride may take a dropped ride's key
    for (const a of assigned) {
      askedTime.set(a.role, a.lm.time)
      if (a.matched) {
        const pl = legMeta(meta, a.role)                 // meta = a copy of the current plan
        if (pl.time !== a.lm.time) timeChanged.add(a.role)
        pl.time = a.lm.time; pl.days = a.lm.days
        if (!a.placesSame) { pl.from = a.lm.from; pl.to = a.lm.to; pl.stops = a.lm.stops; rebuilt.add(a.role); meta.v = 2 }
        matchedRides.add(a.role)
      } else {
        if (a.role === 'w') meta.w = a.lm; else if (a.role === 'h') meta.h = a.lm; else { meta.more = meta.more ?? {}; meta.more[a.role] = a.lm }
        rebuilt.add(a.role); timeChanged.add(a.role); meta.v = 2
        newRides.push({ role: a.role, time: a.lm.time, days: a.lm.days })
      }
    }
    for (const r of ['w', 'h']) if (!taken.has(r) && !prevRoles.includes(r)) gone(r)   // an empty slot never comes back as a ride
    void anyNew
  }
  if (addIn) {
    const nums = Object.keys(meta.more ?? {}).map(k => Number(k.slice(1))).filter(Number.isFinite)
    const role = !meta.w.time ? 'w' : !meta.h.time ? 'h' : `r${Math.max(2, ...nums) + 1}`
    const r = await rideFrom(addIn, role)
    if (!r.ok) return { ok: false, error: r.error }
    if (role === 'w') meta.w = r.lm; else if (role === 'h') meta.h = r.lm; else { meta.more = meta.more ?? {}; meta.more[role] = r.lm }
    rebuilt.add(role); meta.v = 2
  }
  // the card's ride numbers (1 = first on the card) → role keys, as the card was when the customer looked at it
  const order = prev ? ridesInOrder(prev) : ridesInOrder(meta)
  const roleOfNumber = (n: unknown): string | null => { const i = Number(n); return Number.isInteger(i) && i >= 1 && i <= order.length ? order[i - 1] : null }
  if (input.remove_ride != null) {
    const role = roleOfNumber(input.remove_ride)
    if (!role) return { ok: false, error: `NO_SUCH_RIDE — the card has ${order.length} ride(s). Which one (1 = the first on the card)?` }
    legMeta(meta, role).days = []
    removedRides.add(role)
  }
  if (input.ride_time) {
    const role = roleOfNumber(input.ride_time.ride)
    if (!role) return { ok: false, error: `NO_SUCH_RIDE — the card has ${order.length} ride(s). Which one (1 = the first on the card)?` }
    const t = hhmm(String(input.ride_time.time ?? '').padStart(5, '0'))
    if (!t) return { ok: false, error: `BAD_RIDE_TIME — "${input.ride_time.time}" is not a time (HH:MM, 24-hour).` }
    legMeta(meta, role).time = nearestSlot(t, slots, 'w') ?? t
  }

  // ── days, per ride ──
  // rides 1 & 2 of the classic plan get their times from the work hours further down — they count as rides already
  const classicRide = (role: string) => (role === 'w' || role === 'h') && hours && !legMeta(meta, role).from && !!st.home && !!st.office
  const isRide = (role: string) => !!legMeta(meta, role).time || classicRide(role)
  const baseDays = input.days?.length ? cleanDays(input.days) : null
  if (baseDays) for (const role of rolesOf(meta)) if (isRide(role) && !removedRides.has(role)) legMeta(meta, role).days = [...baseDays]
  // B3: the base days (every week starts from them). "I work Mon–Thu" changes them; removing counts for that week only;
  // adding a day back that is not in the base adds it to the base too.
  const base: Record<string, number[]> | null = weekSpec ? Object.fromEntries(rolesOf(meta).map(role =>
    [role, (rebuilt.has(role) && !matchedRides.has(role)) || removedRides.has(role) || !isRide(role) ? [...legMeta(meta, role).days]   // T12: a new ride's base = its days; a removed / time-less ride leaves the plan
         : [...(baseDays ?? prev?.base?.[role] ?? (prev?.more?.[role] || role === 'w' || role === 'h' ? legMeta(prev!, role).days : []) ?? WEEKDAYS)]])) : null
  // ONE PLAN (AK 20 Nov): a change made here is a REAL change of the plan — for good, from next week.
  //   • a day added is for good (as before);
  //   • a day the customer takes off the ride NOW (it was on the card, it is not in the new list) leaves the plan for good;
  //   • a day that was only off THAT week — its rides were cancelled before (P1 cancel), or a holiday — was not taken off
  //     now: it stays in the plan, unless the customer said these are their days from now on (permanent).
  // Days off for some dates only ("no Wednesday next week") are no longer made here at all: they are cancelled rides (plan_request skip).
  if (base) for (const role of matchedRides) {
    const days = legMeta(meta, role).days
    const was = base[role] ?? []
    const lostSome = was.some(d => !days.includes(d))
    const onCard = prev ? legMeta(prev, role).days : was               // the ride's days on the card before this change
    const takenOffNow = onCard.filter(d => !days.includes(d))
    base[role] = input.permanent && lostSome
      ? cleanDays([...days, ...was.filter(d => off.includes(d))])      // "from now on": only a holiday weekday of that week stays in the plan
      : cleanDays([...days, ...was.filter(d => !takenOffNow.includes(d))])
  }
  for (const role of rolesOf(meta)) legMeta(meta, role).days = legMeta(meta, role).days.filter(d => !off.includes(d))
  let badRide: unknown = null
  const targets = (ride: unknown): string[] => {
    if (ride === 'morning') return ['w']
    if (ride === 'evening') return ['h']
    if (typeof ride === 'number' || /^\d+$/.test(String(ride ?? ''))) { const r = roleOfNumber(Number(ride)); if (!r) badRide = ride; return r ? [r] : [] }
    // "both" / no ride named = every ride of the plan ("no Wednesdays") — never one that left the plan
    return rolesOf(meta).filter(r => isRide(r) && !removedRides.has(r) && (legMeta(meta, r).days.length || !base || (base[r] ?? []).length))
  }
  const apply = (list: PlanCommuteInput['remove'], add: boolean) => {
    for (const r of list ?? []) {
      const d = Number(r?.day); if (!WEEKDAYS.includes(d)) continue
      if (add && off.includes(d)) continue
      for (const role of targets(r?.ride)) {
        const lm = legMeta(meta, role)
        if (!add && !lm.time) continue
        lm.days = add ? cleanDays([...lm.days, d]) : lm.days.filter(x => x !== d)
        if (add && base) base[role] = cleanDays([...(base[role] ?? []), d])
      }
    }
  }
  apply(input.remove, false); apply(input.restore, true)
  if (badRide != null) return { ok: false, error: `NO_SUCH_RIDE — ride "${badRide}" is not on the card (${order.length} ride(s), 1 = the first). Which one?` }
  let live = rolesOf(meta).filter(role => legMeta(meta, role).days.length && isRide(role))
  if (!live.length) return { ok: false, error: weekSpec
    ? 'NO_DAYS_LEFT — that removes every ride of next week. To skip the whole week use plan_request (action "skip") with the dates; to stop the plan, action "cancel_plan".'
    : 'NO_DAYS_LEFT — that removes every ride. Ask the customer which days they need.' }

  // ── stops on the two commute rides (classic path: from resolve_addresses) ──
  if (input.remove_stop === 'morning' || input.remove_stop === 'both') meta.w.stops = []
  if (input.remove_stop === 'evening' || input.remove_stop === 'both') meta.h.stops = []
  for (const [route, role] of [[input.morning_route, 'w'], [input.evening_route, 'h']] as const) {
    if (route === undefined) continue
    const r = stopsFromRoute(route)
    if (r.error) return { ok: false, error: r.error }
    legMeta(meta, role).stops = r.stops!
  }

  // ── slots: which are open (driver supply), travel time, the picks ──
  const startYMD = weekSpec ? weekSpec.startYMD! : planStart(st.sub)
  const classic = !!st.home && !!st.office && !meta.w.from && !meta.h.from       // rides 1 & 2 = home ↔ office
  const placesChanged = !!prev && classic && (prev.homeId !== st.home!.id || prev.officeId !== st.office!.id)
  const timesChanged = hours && (!prev || prev.workStart !== workStart || prev.workFinish !== workFinish)
  meta.travelMin = classic ? ((!prev || placesChanged || !prev.travelMin) ? await travelMinutes(st.home!, st.office!) : prev.travelMin) : (prev?.travelMin ?? 0)
  meta.earlyMin = Number(rowsOf(await db.execute(sql`select value from gozy_settings where key = 'commute_arrive_early_min'`))[0]?.value ?? 10) || 10
  const team = { main: st.sub.main_driver_id ?? null, backup1: st.sub.backup_driver_2_id ?? null, backup2: st.sub.backup_driver_3_id ?? null }
  const activeDays = Array.from(new Set(live.flatMap(role => legMeta(meta, role).days)))
  const clusterOf = (wp: any, fallback: PlaceRow | null): number | null => {
    if (wp?.place_id) { const p = places.find(x => x.place_id === wp.place_id); if (p?.cluster_id != null) return p.cluster_id }
    const p = places.find(x => wp && Math.abs(Number(x.lat) - Number(wp.lat)) < 1e-4 && Math.abs(Number(x.lng) - Number(wp.lng)) < 1e-4)
    return p?.cluster_id ?? fallback?.cluster_id ?? null
  }
  const open = !BUSY_CHECK ? null : await openSlots({   // D8 (AK 20 Nov): no busy check — every slot is open
    subscriberId: sid, slots,
    dates: weekSpec ? weekDates(weekSpec.week!.start).filter(d => activeDays.includes(dowOf(d)) && d >= startYMD) : firstWeekDates(startYMD, activeDays),
    homeCluster: st.home?.cluster_id ?? null, officeCluster: st.office?.cluster_id ?? null, team,
    legs: live.filter(r => r !== 'w' && r !== 'h').map(role => ({ key: role, fromCluster: clusterOf(legMeta(meta, role).from, null), toCluster: clusterOf(legMeta(meta, role).to, null) })),
    endsW: meta.w.from ? { fromCluster: clusterOf(meta.w.from, st.home), toCluster: clusterOf(meta.w.to, st.office) } : undefined,
    endsH: meta.h.from ? { fromCluster: clusterOf(meta.h.from, st.office), toCluster: clusterOf(meta.h.to, st.home) } : undefined,
  })
  meta.open = open
  if (classic && hours) {
    const pin: PickInput = { slots, openW: openFor(meta, 'w'), openH: openFor(meta, 'h'), workStart: workStart!, workFinish: workFinish!, travelMin: meta.travelMin, earlyMin: meta.earlyMin, emptyW: open?.emptyW, emptyH: open?.emptyH }
    let w = meta.w.time, h = meta.h.time
    if (timesChanged || placesChanged || !w || !h) { const p = pickTimes(pin); w = w && !timesChanged && !placesChanged ? w : p.w; h = h && !timesChanged && !placesChanged ? h : p.h }
    if (hhmm(input.morning_time)) w = nearestSlot(hhmm(input.morning_time)!, pin.openW.filter(s => toMin(s) < toMin(h)), 'w') ?? w
    if (hhmm(input.evening_time)) h = nearestSlot(hhmm(input.evening_time)!, pin.openH.filter(s => toMin(s) > toMin(w)), 'h') ?? h
    if (timeChanged.has('w') && meta.w.days.length) w = nearestSlot(w, pin.openW.filter(s => !meta.h.days.length || toMin(s) < toMin(h)), 'w') ?? w
    if (timeChanged.has('h') && meta.h.days.length) h = nearestSlot(h, pin.openH.filter(s => !meta.w.days.length || toMin(s) > toMin(w)), 'h') ?? h
    if (removedRides.has('w')) w = ''
    if (removedRides.has('h')) h = ''
    if (meta.w.days.length && meta.h.days.length && toMin(h) <= toMin(w)) return { ok: false, error: 'BAD_TIMES — the evening pickup must be after the morning pickup. Ask the customer which times they want.' }
    meta.w.time = w; meta.h.time = h
  } else {
    if (hhmm(input.morning_time) && meta.w.time) meta.w.time = nearestSlot(hhmm(input.morning_time)!, openFor(meta, 'w'), 'w') ?? meta.w.time
    if (hhmm(input.evening_time) && meta.h.time) meta.h.time = nearestSlot(hhmm(input.evening_time)!, openFor(meta, 'h'), 'h') ?? meta.h.time
  }
  // ONE FORM: a ride with a new time (or a new ride) goes to the nearest OPEN slot (a driver is free), like the old morning_time did
  for (const role of live) {
    const lm = legMeta(meta, role)
    if (!timeChanged.has(role) || !lm.time || (classic && hours && (role === 'w' || role === 'h'))) continue
    const takenTimes = live.filter(r => r !== role && !timeChanged.has(r) && legMeta(meta, r).days.some(d => lm.days.includes(d))).map(r => legMeta(meta, r).time)
    if (takenTimes.includes(lm.time)) continue                           // the customer named another ride's time → SAME_TIME asks them (never moved silently)
    const pool = openFor(meta, role).filter(x => !takenTimes.includes(x))
    lm.time = nearestSlot(lm.time, pool.length ? pool : openFor(meta, role), role === 'h' ? 'h' : 'w') ?? lm.time
  }
  // two rides at the same time (asked or after the snap): a day one of them runs on next week leaves the other one's plan
  // days — a new ride replaces it there, a day moved between two rides moves for good (never two rides at one time on a day)
  if (base) for (const a of rolesOf(meta)) {
    const la = legMeta(meta, a)
    if (!la.time || !(base[a] ?? []).length) continue
    for (const b of live) {
      if (a === b) continue
      const lb = legMeta(meta, b)
      const same = lb.time === la.time || (askedTime.get(b) && askedTime.get(b) === (askedTime.get(a) ?? la.time))
      if (!same) continue
      base[a] = base[a].filter(d => !lb.days.includes(d) || la.days.includes(d))
    }
  }
  live = live.filter(role => legMeta(meta, role).time)
  if (!live.length) return { ok: false, error: 'NO_RIDES — no ride has a pickup time. For the home ↔ office plan give the work times; for other rides pass them in "rides".' }
  // T12: no two rides at the same pickup time on the same day
  const allDaysOf = (role: string) => Array.from(new Set([...legMeta(meta, role).days, ...(base?.[role] ?? [])]))
  for (const a of live) for (const b of live) {
    if (a >= b) continue
    const la = legMeta(meta, a), lb = legMeta(meta, b)
    if (la.time === lb.time && allDaysOf(a).some(d => allDaysOf(b).includes(d))) return { ok: false, error: `SAME_TIME — two rides at ${ampm(la.time)} on the same day. Ask the customer which time each ride should have (pickup times: ${slots.map(ampm).join(', ')}).` }
  }
  // the "or" times of every ride: the nearest other open slots not taken by another ride on a shared day
  for (const role of live) {
    const lm = legMeta(meta, role)
    const taken = live.filter(r => r !== role && legMeta(meta, r).days.some(d => lm.days.includes(d))).map(r => legMeta(meta, r).time)
    const pool = openFor(meta, role).filter(s => !taken.includes(s))
    lm.alts = role === 'w' || role === 'h'
      ? altsFor(lm.time, pool, role, { workStart: meta.workStart || '09:00', workFinish: meta.workFinish || '18:00', travelMin: meta.travelMin, earlyMin: meta.earlyMin }, role === 'w' ? (meta.h.days.length ? meta.h.time : '23:59') : (meta.w.days.length ? meta.w.time : '00:00'))
      : pool.filter(s => s !== lm.time).sort((a, b) => Math.abs(toMin(a) - toMin(lm.time)) - Math.abs(toMin(b) - toMin(lm.time))).slice(0, 2).sort((a, b) => toMin(a) - toMin(b))
  }
  for (const role of rolesOf(meta)) if (!legMeta(meta, role).days.length) legMeta(meta, role).alts = []

  // T12: a ride written as rides follows its saved places — a place saved again (new address) is picked up by its tag
  for (const role of live) {
    const lm = legMeta(meta, role)
    if (!lm.from && !lm.to) continue
    const fresh = async (wp: any, type: 'pickup' | 'stop' | 'destination'): Promise<any> => {
      const tag = String(wp?.tag ?? '').trim()
      const p = tag ? findSavedPlace(places, tag) : null
      if (!p) return wp
      const moved = Math.abs(Number(p.lat) - Number(wp.lat)) > 1e-4 || Math.abs(Number(p.lng) - Number(wp.lng)) > 1e-4
      if (!moved) return wp
      rebuilt.add(role)
      return placeWaypoint(p, type, sid)
    }
    if (lm.from) lm.from = await fresh(lm.from, 'pickup')
    if (lm.to) lm.to = await fresh(lm.to, 'destination')
    lm.stops = await Promise.all(lm.stops.map((x: any) => fresh(x, 'stop')))
  }

  // ── the end points of rides 1 & 2 (home ↔ office), kept exactly as they are when nothing moved (B3) ──
  const keepW = weekSpec && !placesChanged && !rebuilt.has('w') ? (weekSpec.legs.find(l => l.role === 'w')?.waypoints ?? prev?.baseLegs?.w ?? null) : null
  const keepH = weekSpec && !placesChanged && !rebuilt.has('h') ? (weekSpec.legs.find(l => l.role === 'h')?.waypoints ?? prev?.baseLegs?.h ?? null) : null
  const ends = {
    homeW: keepW ? keepW[0] : (st.home ? await placeWaypoint(st.home, 'pickup', sid) : null),
    officeW: keepW ? keepW[keepW.length - 1] : (st.office ? await placeWaypoint(st.office, 'destination', sid) : null),
    officeH: keepH ? keepH[0] : (st.office ? await placeWaypoint(st.office, 'pickup', sid) : null),
    homeH: keepH ? keepH[keepH.length - 1] : (st.home ? await placeWaypoint(st.home, 'destination', sid) : null),
  }
  const spec = specFrom(meta, ends, startYMD)
  if (!spec.legs.length) return { ok: false, error: 'NO_RIDES — no ride could be built. For the home ↔ office plan the customer needs a saved home and office; for other rides, pass them in "rides" with saved place names.' }
  // T12 school rule — every package: a school is a stop, never the start or the end of a plan ride
  const bad = schoolEndLeg(spec.legs)
  if (bad) {
    await say(phone, T.SCHOOL_REFUSAL)
    return { ok: false, error: 'SCHOOL_END — a plan ride can’t start or end at a school (an adult must be in the car). Code told the customer. The school can be a stop on the way (e.g. home → school → office).', sent: true }
  }
  meta.kmMonth = monthKm(spec)
  if (weekSpec) {
    // B3: the weekly card — base days, each ride's base places (from its new waypoints, else the old ones)
    meta.base = base!
    meta.off = off
    const bl: Record<string, any[] | null> = { ...(prev?.baseLegs ?? {}) }
    for (const role of rolesOf(meta)) bl[role] = spec.legs.find(l => l.role === role)?.waypoints ?? bl[role] ?? null
    // a ride kept off for this week only, whose places changed (new home / office): its base places follow
    if (!spec.legs.find(l => l.role === 'w') && bl.w && placesChanged && ends.homeW && ends.officeW) bl.w = [ends.homeW, ...meta.w.stops.map((x: any) => ({ ...x, type: 'stop' })), ends.officeW]
    if (!spec.legs.find(l => l.role === 'h') && bl.h && placesChanged && ends.officeH && ends.homeH) bl.h = [ends.officeH, ...meta.h.stops.map((x: any) => ({ ...x, type: 'stop' })), ends.homeH]
    meta.baseLegs = bl
    spec.week = weekSpec.week
  }

  const sent = await sendYellow(phone, sid, spec)
  if (!sent.ok) return { ok: false, error: sent.error }
  if (weekSpec) {
    // the week row knows its newest card (the Saturday job does not send a second one)
    try {
      await db.execute(sql`
        insert into commute_weeks (subscriber_id, group_ref, week_start, status, card_sent_at, pending_id)
        values (${sid}::uuid, ${weekSpec.week!.groupRef ?? null}, ${weekSpec.week!.start}::date, 'proposed', now(), ${sent.pendingId}::uuid)
        on conflict (subscriber_id, week_start) do update set pending_id = excluded.pending_id, card_sent_at = now(), updated_at = now()`)
    } catch (e: any) { console.warn('[commute] week row not updated:', e?.message) }
    return { ok: true, pendingId: sent.pendingId, spec, meta }
  }

  const pkgKm = Number(st.sub.package_km ?? 0)
  if (pkgKm > 0 && meta.kmMonth > pkgKm) {
    try { await say(phone, T.KM_HEADS_UP(meta.kmMonth, pkgKm)) } catch (e: any) { console.warn('[commute] km heads-up failed:', e?.message) }
  }
  return { ok: true, pendingId: sent.pendingId, spec, meta }
}

/** All saved places of a customer (with lat/lng). */
export async function loadPlaces(subscriberId: string): Promise<PlaceRow[]> {
  return rowsOf(await db.execute(sql`
    select id, label, place_type, address_text, lat, lng, place_name, place_id, pickup_ap_id, dropoff_ap_id, cluster_id
      from subscriber_places where subscriber_id = ${subscriberId}::uuid
     order by last_used_at desc nulls last, created_at desc`)).map((r: any) => ({ ...r, lat: Number(r.lat), lng: Number(r.lng) })) as PlaceRow[]
}

/** One line for the AI's memory: what the card says. */
export function planSummary(spec: ScheduleSpec): string {
  const m: CommuteMeta = spec.commute
  const d = (x: number[]) => x.map(n => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][n]).join(', ')
  const tag = (wp: any, fb: string) => String(wp?.tag ?? wp?.place_name ?? fb)
  const parts = ridesInOrder(m).map(role => {
    const l = legMeta(m, role)
    const leg = spec.legs.find(x => x.role === role)
    const from = tag(leg?.waypoints?.[0], role === 'w' ? 'home' : 'office'), to = tag(leg?.waypoints?.[leg.waypoints.length - 1], role === 'w' ? 'office' : 'home')
    return `${ampm(l.time)} ${from} → ${to} (${d(l.days)})${l.stops.length ? ` with ${l.stops.length} stop(s)` : ''}`
  })
  const offRides = rolesOf(m).filter(r => !legMeta(m, r).days.length && (r === 'w' || r === 'h') && legMeta(m, r).time).map(r => r === 'w' ? 'no rides to work' : 'no rides to home')
  return `${m.workStart ? `work ${m.workStart}–${m.workFinish} · ` : ''}${[...parts, ...offRides].join(' · ')}`
}

// ── the yellow card ──────────────────────────────────────────
/** Store a NEW pending row (older open cards are retired) and send the yellow card with [✅ Confirm] [✏️ Edit]. */
export async function sendYellow(phone: string, subscriberId: string, spec: ScheduleSpec, body = spec.week ? T.WEEK_BODY : T.YELLOW_BODY, opts: { skipIfNewerThan?: string; template?: 'weekly_plan_ready' } = {}): Promise<{ ok: true; pendingId: string } | { ok: false; error: string }> {
  // one waiting commute card per customer: retire the old one and store the new one together, under a lock
  let oldIds: string[] = []
  let pendingId = ''
  try {
    pendingId = await db.transaction(async (tx: any) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'commute-card:' + subscriberId}))`)
    if (opts.skipIfNewerThan) {   // the Saturday job: a change card stored since it looked is the customer's card — never replaced
      const newer = rowsOf(await tx.execute(sql`select 1 from pending_schedules where subscriber_id = ${subscriberId}::uuid and status = 'awaiting_confirmation' and spec ? 'commute' and created_at > ${opts.skipIfNewerThan}::timestamptz limit 1`))
      if (newer.length) throw new Error('NEWER_CARD')
    }
    const old = rowsOf(await tx.execute(sql`update pending_schedules set status = 'superseded'
      where subscriber_id = ${subscriberId}::uuid and status = 'awaiting_confirmation' and spec ? 'commute' returning id`))
    oldIds = old.map((r: any) => String(r.id))
    const row = rowsOf(await tx.execute(sql`
      insert into pending_schedules (subscriber_id, kind, spec) values (${subscriberId}::uuid, 'routine', ${JSON.stringify(spec)}::jsonb) returning id`))[0]
    return String(row.id)
    })
  } catch (e: any) {
    if (e?.message === 'NEWER_CARD') return { ok: false, error: 'NEWER_CARD' }
    throw e
  }
  try {
    const model = buildRoutineCardModel(spec, { confirmed: false })
    const png = renderRoutineCardPng({ ...model, gozyId: await gozyIdBySubscriber(subscriberId) })
    const mediaId = await uploadWhatsAppImage(png)
    if (opts.template) {
      // the customer was quiet for 24 hours → the SAME card as the approved template (its buttons carry the same ids; no emoji allowed on them)
      const { sendRichTemplate } = await import('../templates')
      await sendRichTemplate(phone, opts.template, { mediaId, payloads: [`cm_ok:${pendingId}`, `cm_edit:${pendingId}`, `cm_lt:${pendingId}`] })
    } else await sendImageButtons(phone, mediaId, body, [
      { id: `cm_ok:${pendingId}`, title: '✅ Confirm' },
      { id: `cm_edit:${pendingId}`, title: '✏️ Edit' },
      { id: `cm_lt:${pendingId}`, title: T.CARD_LATER_TITLE },   // AK 19 Nov: [🕒 Later] on every yellow card (nothing changes)
    ])
  } catch (e: any) {
    console.error('[commute] yellow card failed:', e?.message)
    await db.execute(sql`update pending_schedules set status = 'cancelled' where id = ${pendingId}::uuid`)
    // the customer's previous card stays usable (nothing newer reached them)
    for (const id of oldIds) {
      try {
        await db.execute(sql`update pending_schedules p set status = 'awaiting_confirmation' where p.id = ${id}::uuid and p.status = 'superseded'
          and not exists (select 1 from pending_schedules q where q.subscriber_id = p.subscriber_id and q.status = 'awaiting_confirmation' and q.spec ? 'commute')`)
      } catch { /* ignore */ }
    }
    return { ok: false, error: `could not send the card: ${e?.message}` }
  }
  await remember(phone, `[Commute card sent${spec.week ? ` for NEXT week (${weekLabelOf(spec.week.start, spec.week.end)})` : ''} — waiting for ✅ Confirm or ✏️ Edit] ${planSummary(spec)}`, true)
  return { ok: true, pendingId }
}

/** The customer's own open commute card (the tap must come from its owner). */
export async function loadOwnPending(phone: string, pendingId: string): Promise<{ id: string; subscriber_id: string; status: string; spec: ScheduleSpec } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(pendingId)) return null
  const p = String(phone).replace(/\D/g, '')
  const r = rowsOf(await db.execute(sql`
    select ps.id, ps.subscriber_id, ps.status, ps.spec from pending_schedules ps join subscribers s on s.id = ps.subscriber_id
     where ps.id = ${pendingId}::uuid and (s.phone = ${p} or s.phone = ${'+' + p}) and ps.spec ? 'commute' limit 1`))[0]
  if (!r) return null
  return { id: String(r.id), subscriber_id: String(r.subscriber_id), status: String(r.status), spec: typeof r.spec === 'string' ? JSON.parse(r.spec) : r.spec }
}

/** A copy of the spec with new times for rides 1 & 2 (legs keep their places). Old time-list taps only. */
export function withTimes(spec: ScheduleSpec, w: string, h: string): ScheduleSpec {
  const meta: CommuteMeta = JSON.parse(JSON.stringify(spec.commute))
  meta.w.time = w; meta.h.time = h
  const pin = { workStart: meta.workStart || '09:00', workFinish: meta.workFinish || '18:00', travelMin: meta.travelMin, earlyMin: meta.earlyMin }
  meta.w.alts = altsFor(w, openFor(meta, 'w'), 'w', pin, h)
  meta.h.alts = altsFor(h, openFor(meta, 'h'), 'h', pin, w)
  return { ...spec, commute: meta, legs: spec.legs.map(l => (l.role ?? 'w') === 'w' ? { ...l, timeHHMM: w } : l.role === 'h' ? { ...l, timeHHMM: h } : l) }
}

// ── edit list + pickup times list ────────────────────────────
export async function sendEditList(phone: string, pendingId: string, spec: ScheduleSpec): Promise<void> {
  const m: CommuteMeta = spec.commute
  const now = [m.w.days.length ? ampm(m.w.time) : null, m.h.days.length ? ampm(m.h.time) : null].filter(Boolean).join(' and ')
  await sendSectionList(phone, T.EDIT_ASK, 'Choose', [{ title: 'What to change', rows: [
    { id: `cm_et:${pendingId}`, title: '🕒 Pickup times', description: `Now ${now}` },
    { id: `cm_ed:${pendingId}`, title: '📅 Remove days or rides', description: 'e.g. no Wednesdays, no Friday evening' },
    { id: `cm_es:${pendingId}`, title: '➕ Add a stop', description: 'e.g. school on the way' },
    { id: `cm_ep:${pendingId}`, title: '📍 Home or office', description: 'Change an address' },
  ] }])
  await remember(phone, `${T.EDIT_ASK} (list: Pickup times · Remove days or rides · Add a stop · Home or office)`, true)
}

export async function sendTimesList(phone: string, pendingId: string, spec: ScheduleSpec, rows: Array<{ leg: 'w' | 'h'; time: string; now: boolean; note: string }>): Promise<void> {
  const r = (leg: 'w' | 'h') => rows.filter(x => x.leg === leg).map(x => ({
    id: `cm_t:${pendingId}:${leg}:${x.time.replace(':', '')}`,
    title: `${ampm(x.time)}${x.now ? ' · now' : ''}`,
    description: x.note,
  }))
  await sendSectionList(phone, T.TIMES_ASK, 'Choose', [
    { title: '🌅 Morning · to work', rows: r('w') },
    { title: '🌆 Evening · to home', rows: r('h') },
  ])
  await remember(phone, T.TIMES_ASK, true)
}

// ── green card ───────────────────────────────────────────────
/** Green COMMUTE PLAN card (driver box automatic). caption undefined = image only (driver re-send). */
export async function sendGreen(phone: string, subscriberId: string, spec: ScheduleSpec, groupRef: string, caption?: string, template?: 'weekly_plan_set'): Promise<{ driverId: string | null }> {
  const dp = await loadMainDriverPanel(subscriberId)
  const driverId = rowsOf(await db.execute(sql`select main_driver_id from subscribers where id = ${subscriberId}::uuid`))[0]?.main_driver_id ?? null
  const model = buildRoutineCardModel(spec, { confirmed: true, bookingRef: groupRef, driver: dp?.driver, faceDataUri: dp?.faceDataUri, carDataUri: dp?.carDataUri })
  const png = renderRoutineCardPng({ ...model, gozyId: await gozyIdBySubscriber(subscriberId) })
  const mediaId = await uploadWhatsAppImage(png)
  if (template) {
    // quiet for 24 hours → the same green card as the approved template `weekly_plan_set` (its text = GREEN_BODY)
    const { sendRichTemplate } = await import('../templates')
    await sendRichTemplate(phone, template, { mediaId })
  } else await sendImage(phone, mediaId, caption)
  return { driverId: dp ? (driverId ? String(driverId) : null) : null }
}

/** The plan as it was confirmed (for the green card re-send). */
export async function confirmedSpec(groupRef: string): Promise<ScheduleSpec | null> {
  const r = rowsOf(await db.execute(sql`
    select spec from pending_schedules where group_ref = ${groupRef} and status = 'confirmed' and spec ? 'commute' order by created_at desc limit 1`))[0]
  return r ? (typeof r.spec === 'string' ? JSON.parse(r.spec) : r.spec) : null
}

// ── change start date (A5) ───────────────────────────────────
/**
 * Only before the package starts. Start + last day move together (30 days incl. the first day).
 * A commute plan already set moves with it: its rides before the new start are cancelled (free),
 * and an earlier start is filled by the engine.
 */
export async function changeStartDate(subscriberId: string, phone: string, newYmd: string): Promise<{ ok: boolean; note: string; sent: boolean }> {
  const st = await loadState(subscriberId)
  if (!st) return { ok: false, note: 'subscriber not found', sent: false }
  const today = dubaiTodayYmd()
  const start = ymdOf(st.sub.package_start)
  // B4: the package ended and the next one is paid and waiting to start (a renewal booked for a future day):
  // that waiting package is the one to move — its tokens come on the new start day (web plan job).
  const expiry = ymdOf(st.sub.package_expiry)
  const [waitRow] = rowsOf(await db.execute(sql`
    select id, to_char(valid_from, 'YYYY-MM-DD') as vf from checkout_sessions
     where subscriber_id = ${subscriberId}::uuid and status = 'verified' and applied_at is null
     order by valid_from limit 1`))
  if (waitRow && (!expiry || expiry < today)) {
    const latest = addDaysYmd(today, 30)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newYmd) || newYmd < today) { await say(phone, T.START_BAD_DATE); return { ok: false, note: 'bad date', sent: true } }
    if (newYmd > latest) { await say(phone, T.START_TOO_LATE(latest)); return { ok: false, note: `latest start is ${latest}`, sent: true } }
    const last = addDaysYmd(newYmd, 29)
    const moved = rowsOf(await db.execute(sql`
      update checkout_sessions set valid_from = ${newYmd}::date, valid_until = ${last}::date
       where id = ${waitRow.id}::uuid and status = 'verified' and applied_at is null returning id`))
    if (!moved.length) return { ok: false, note: 'the package started meanwhile — ask the customer to try once more', sent: false }
    await say(phone, T.START_MOVED(newYmd, last))
    return { ok: true, note: `waiting package now starts ${newYmd}, last day ${last}`, sent: true }
  }
  if (!start) return { ok: false, note: 'no package start date on file — tell the customer our team will check', sent: false }
  // "before the package starts" = a start still ahead, or today's start (activation day) with no ride used yet
  // "Before the package starts" = no ride used or booked since this package was activated
  // (a ride done, or any non-commute ride booked; the commute plan's own rides move with it).
  // activation = when this package was bought, or its start when it was queued after an older one
  const bought = st.sub.consent_at ?? st.sub.created_at ?? null
  const startAt = new Date(`${start}T00:00:00+04:00`)
  const activated = bought && new Date(bought).getTime() > startAt.getTime() ? bought : startAt
  const used = rowsOf(await db.execute(sql`
    select 1 from bookings where subscriber_id = ${subscriberId}::uuid and status not in ('cancelled','reset')
       and created_at >= ${activated ? new Date(activated).toISOString() : '1970-01-01T00:00:00Z'}::timestamptz
       and (status in ('active','completed') or coalesce(group_ref, '') not like 'RS%')
     limit 1`)).length > 0
  if (start < today || used) {
    await say(phone, T.START_ALREADY(start))
    return { ok: false, note: 'package already started', sent: true }
  }
  // B4: a next package already paid and waiting (a renewal) is booked for the day after this one ends —
  // moving this start would leave the two overlapping. Ops moves both by hand.
  if (waitRow) {
    await say(phone, "Your next package is already booked right after this one, so I can't move the start date here 🙏 Our team will move both for you — they'll message you shortly.")
    try { await sendOpsAlert('Start date change with a renewal waiting', st.sub.member_ref ?? subscriberId, `Asked to move the start to ${newYmd}; a paid next package is waiting. Move both dates by hand.`) } catch { /* ignore */ }
    return { ok: false, note: 'a renewal is waiting — ops will move the dates', sent: true }
  }
  // never later than 30 days after the activation day (no endless pushing back)
  const latest = addDaysYmd(activated ? new Date(new Date(activated).getTime() + 4 * 3600_000).toISOString().slice(0, 10) : today, 30)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(newYmd) || newYmd < today) {
    await say(phone, T.START_BAD_DATE)
    return { ok: false, note: 'bad date', sent: true }
  }
  if (newYmd > latest) {
    await say(phone, T.START_TOO_LATE(latest))
    return { ok: false, note: `latest start is ${latest}`, sent: true }
  }
  const days = 30
  const last = addDaysYmd(newYmd, days - 1)
  const updated = rowsOf(await db.execute(sql`
    update subscribers set package_start = ${newYmd}::date, package_expiry = ${last}::date
     where id = ${subscriberId}::uuid and package_start = ${start}::date and package_start >= ${today}::date
     returning id`))
  if (!updated.length) return { ok: false, note: 'the start date changed meanwhile — ask the customer to try once more', sent: false }
  try {
    await db.execute(sql`update checkout_sessions set valid_from = ${newYmd}::date, valid_until = ${last}::date
      where id = ${st.sub.checkout_session_id ?? null}::uuid`)
  } catch (e: any) { console.warn('[commute] checkout session dates not moved:', e?.message) }
  if (st.planRef) {
    try { await movePlanStart(st.planRef, newYmd) }
    catch (e: any) {
      console.error('[commute] plan start not moved:', e?.message)
      try { await sendOpsAlert('Commute plan start not moved', st.planRef, `Package start moved to ${newYmd} but the plan's rides were not moved: ${e?.message ?? ''}. Please check rides before ${newYmd}.`) } catch { /* ignore */ }
    }
  }
  await say(phone, T.START_MOVED(newYmd, last))
  return { ok: true, note: `start ${newYmd}, last day ${last}`, sent: true }
}

/** The plan starts on the new day: rides before it are cancelled free; the engine fills from the new day. */
export async function movePlanStart(groupRef: string, newYmd: string): Promise<void> {
  // B3: the first week moves with the start (its rides are created now, like at Confirm)
  const { firstWeekEnd, blockStart } = await import('./week')
  const fwEnd = firstWeekEnd(newYmd)
  // rides only up to the new first week (an earlier start never fills the weeks in between without a green card;
  // rides that already exist further on stay)
  await db.execute(sql`update schedule_groups set start_date = ${newYmd}::date, rides_through = ${fwEnd}::date where group_ref = ${groupRef}`)
  // the old first week (later than the new one) is no longer a confirmed week: its Saturday card / Sunday job run as usual
  await db.execute(sql`delete from commute_weeks where group_ref = ${groupRef} and week_start > ${blockStart(newYmd)}::date`)
  try {
    await db.execute(sql`
      insert into commute_weeks (subscriber_id, group_ref, week_start, status, rows, confirmed_at, confirmed_by)
      select g.subscriber_id, g.group_ref, ${blockStart(newYmd)}::date, 'confirmed',
             coalesce((select w.rows from commute_weeks w where w.group_ref = g.group_ref order by w.week_start limit 1), '[]'::jsonb), now(), 'customer'
        from schedule_groups g where g.group_ref = ${groupRef} and g.label = 'commute'
      on conflict (subscriber_id, week_start) do nothing`)
  } catch (e: any) { console.warn('[commute] first week row not moved:', e?.message) }
  const from = `${newYmd}T00:00:00+04:00`
  // earlier start: the rides WE cancelled for an earlier move come back (never a ride the customer skipped)
  const back = rowsOf(await db.execute(sql`
    select id from schedule_occurrences
     where group_ref = ${groupRef} and status = 'cancelled' and last_error = 'start_moved'
       and pickup_at >= ${from}::timestamptz and pickup_at > now()`)).map((r: any) => String(r.id))
  if (back.length) {
    const list = sql.join(back.map(id => sql`${id}::uuid`), sql`, `)
    await db.execute(sql`update bookings set occurrence_id = null where occurrence_id in (${list}) and status = 'cancelled'`)
    await db.execute(sql`update schedule_occurrences set status = 'pending', booking_id = null, child_ref = null, attempts = 0, last_error = null, updated_at = now() where id in (${list})`)
  }
  // later start: the rides before it are cancelled, marked as ours
  await db.execute(sql`update schedule_occurrences set status = 'cancelled', last_error = 'start_moved', updated_at = now()
    where group_ref = ${groupRef} and status not in ('completed','cancelled','skipped','failed') and pickup_at < ${from}::timestamptz`)   // a customer's skip stays a skip
  const cancelled = rowsOf(await db.execute(sql`
    update bookings set status = 'cancelled', rides_deducted = '0.0'
     where group_ref = ${groupRef} and scheduled_for < ${from}::timestamptz and scheduled_for > now()
       and status in ('pending','scheduled','assigned','confirmed')
     returning id`))
  for (const b of cancelled) { try { await cancelRideCascade(String(b.id)) } catch { /* non-fatal */ } }
  try { await runGenerator(14) } catch (e: any) { console.warn('[commute] generator after start move:', e?.message) }
  void materializeDue().catch((e: any) => console.warn('[commute] materialize after start move:', e?.message))
  // a ride that was being created at this very moment (just after Confirm) lands a few seconds later → sweep once more
  setTimeout(() => { void sweepBefore(groupRef, from).catch((e: any) => console.warn('[commute] late sweep failed:', e?.message)) }, 30_000).unref?.()
}

async function sweepBefore(groupRef: string, from: string): Promise<void> {
  const late = rowsOf(await db.execute(sql`
    update bookings set status = 'cancelled', rides_deducted = '0.0'
     where group_ref = ${groupRef} and scheduled_for < ${from}::timestamptz and scheduled_for > now()
       and status in ('pending','scheduled','assigned','confirmed')
       and exists (select 1 from schedule_groups g where g.group_ref = ${groupRef} and g.start_date >= ${from.slice(0, 10)}::date)
     returning id, occurrence_id`))
  for (const b of late) {
    if (b.occurrence_id) { try { await db.execute(sql`update schedule_occurrences set status = 'cancelled', last_error = 'start_moved', updated_at = now() where id = ${b.occurrence_id}::uuid`) } catch { /* ignore */ } }
    try { await cancelRideCascade(String(b.id)) } catch { /* non-fatal */ }
  }
}

export { sendText }
