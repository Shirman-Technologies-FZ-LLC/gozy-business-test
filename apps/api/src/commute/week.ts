// ============================================================
// GOZY — COMMUTE WEEKLY CYCLE   (B3, 1 Nov 2026)
// File: apps/api/src/commute/week.ts   (NEW)
//
// Design: Gozy_B3_Weekly_Cycle_CONFIRMED_01Nov2026.md (+ mockups "Commute Weekly Cycle").
//   • Saturday 6 PM → the yellow COMMUTE card for NEXT week (week dates, "or" times)
//     + [✅ Confirm] [✏️ Edit] (the same edit lists as onboarding).
//   • ✅ Confirm → next week's rides are created NOW + green card.
//   • No reply by Sunday 6 PM → next week = the same plan; rides created; green card.
//   • A change written any day → the yellow card for NEXT week. Confirm replaces
//     next week's rides (if they exist). THIS week never changes.
//   • Rides exist only for weeks with a green card (schedule_groups.rides_through);
//     never before the plan's start, never after the package's last paid day.
//
// The plan of a week: commute_weeks (one row per customer per week).
// The base plan (what a new week starts from): the newest confirmed commute
// spec (pending_schedules) — times, stops, places, base days. "Remove days or
// rides" counts for that week only (meta.base keeps the base days).
// Weekly ride templates are versioned (recurring_bookings valid_from/valid_to),
// so a change from next week never touches this week's rides.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { isWindowOpen } from '../window'
import { trace } from '../trace'
import { sendOpsAlert } from '../opsAlert'
import { runGenerator } from '../dispatch/schedule-generator'
import { materializeDue } from '../dispatch/schedule-reconciler'
import { dubaiToUtc } from '../dispatch/schedule-time'
import { cancelRideCascade } from '../dispatch/reminder-queue'
import { legTokens, type ScheduleSpec, type SpecLeg } from '../routineCardModel'
import { openSlots, altsFor, BUSY_CHECK } from './slots'
import { confirmedSpec, sendYellow, sendGreen, planSummary, dubaiTodayYmd, addDaysYmd, rolesOf, legMeta, openFor, loadPlaces, type CommuteMeta } from './plan'
import { say, remember, sendText } from './send'
import { richTemplateUsable } from '../templates'          // 20 Nov: the cards as templates for a quiet customer
import * as T from './texts'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
const clone = <X>(x: X): X => JSON.parse(JSON.stringify(x))
const parse = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v)

// ── dates (Dubai) ────────────────────────────────────────────
const FULL_DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export const dowOf = (ymd: string): number => new Date(`${ymd}T12:00:00Z`).getUTCDay()
/** The Monday of the Mon–Fri block a day belongs to (Sat / Sun → the coming Monday). */
export function blockStart(ymd: string): string {
  const d = dowOf(ymd)
  return d === 6 ? addDaysYmd(ymd, 2) : d === 0 ? addDaysYmd(ymd, 1) : addDaysYmd(ymd, 1 - d)
}
export const blockEnd = (start: string): string => addDaysYmd(start, 4)
/** "Next week" for a change or the Saturday card: Sat / Sun → the coming Monday; Mon–Fri → next Monday. */
export function nextWeekStart(today: string): string {
  const d = dowOf(today)
  return d === 6 ? addDaysYmd(today, 2) : d === 0 ? addDaysYmd(today, 1) : addDaysYmd(today, 8 - d)
}
export const weekDates = (start: string): string[] => [0, 1, 2, 3, 4].map(i => addDaysYmd(start, i))
export function dubaiNow(now = Date.now()): { ymd: string; dow: number; hour: number } {
  const d = new Date(now + 4 * 3600_000)
  return { ymd: d.toISOString().slice(0, 10), dow: d.getUTCDay(), hour: d.getUTCHours() }
}

export async function holidaysBetween(from: string, to: string): Promise<Set<string>> {
  try {
    return new Set(rowsOf(await db.execute(sql`
      select to_char(day, 'YYYY-MM-DD') as d from public_holidays where day between ${from}::date and ${to}::date`)).map((r: any) => String(r.d)))
  } catch (e: any) { console.warn('[week] holidays not read:', e?.message); return new Set() }
}

// ── the plan (group) ─────────────────────────────────────────
export interface GroupInfo {
  groupRef: string; subscriberId: string; startDate: string | null; ridesThrough: string | null
  phone: string; name: string | null; title: string | null; subStatus: string; planKey: string | null
  packageExpiry: string | null; lastPaidDay: string | null
  mainDriver: string | null; backup1: string | null; backup2: string | null
  pauseFrom: string | null; pauseUntil: string | null
}

/** An ACTIVE commute plan (label 'commute') with its customer. */
export async function loadGroup(groupRef: string): Promise<GroupInfo | null> {
  const r = rowsOf(await db.execute(sql`
    select g.group_ref, g.subscriber_id, to_char(g.start_date, 'YYYY-MM-DD') as start_date, to_char(g.rides_through, 'YYYY-MM-DD') as rides_through,
           to_char(g.pause_from, 'YYYY-MM-DD') as pause_from, to_char(g.pause_until, 'YYYY-MM-DD') as pause_until,
           s.phone, s.name, s.title, s.status as sub_status, p.plan_key, to_char(s.package_expiry, 'YYYY-MM-DD') as package_expiry,
           s.main_driver_id, s.backup_driver_2_id, s.backup_driver_3_id
      from schedule_groups g join subscribers s on s.id = g.subscriber_id left join packages p on p.id = s.package_id
     where g.group_ref = ${groupRef} and g.group_type = 'routine' and g.status = 'active' and g.label = 'commute' limit 1`))[0]
  if (!r) return null
  // a paid package waiting to start (renewal) counts: the plan goes on
  let paid: string | null = null
  try {
    paid = rowsOf(await db.execute(sql`
      select to_char(max(valid_until), 'YYYY-MM-DD') as d from checkout_sessions
       where subscriber_id = ${r.subscriber_id}::uuid and status = 'verified'`))[0]?.d ?? null
  } catch { /* no table → expiry only */ }
  const exp = r.package_expiry ? String(r.package_expiry) : null
  const last = [exp, paid].filter(Boolean).sort().pop() ?? null
  return {
    groupRef: String(r.group_ref), subscriberId: String(r.subscriber_id), startDate: r.start_date ?? null, ridesThrough: r.rides_through ?? null,
    phone: String(r.phone ?? ''), name: r.name ?? null, title: r.title ?? null, subStatus: String(r.sub_status ?? ''), planKey: r.plan_key ?? null,
    packageExpiry: exp, lastPaidDay: last,
    mainDriver: r.main_driver_id ?? null, backup1: r.backup_driver_2_id ?? null, backup2: r.backup_driver_3_id ?? null,
    pauseFrom: r.pause_from ?? null, pauseUntil: r.pause_until ?? null,
  }
}
const paused = (g: GroupInfo, ymd: string) => !!(g.pauseFrom && g.pauseUntil && ymd >= g.pauseFrom && ymd <= g.pauseUntil)

export async function weekRow(subscriberId: string, weekStart: string): Promise<{ status: string; spec: ScheduleSpec | null; pendingId: string | null; cardSentAt: Date | null } | null> {
  const r = rowsOf(await db.execute(sql`
    select status, rows, pending_id, card_sent_at from commute_weeks where subscriber_id = ${subscriberId}::uuid and week_start = ${weekStart}::date limit 1`))[0]
  if (!r) return null
  const spec = parse(r.rows)
  return { status: String(r.status), spec: spec && !Array.isArray(spec) && spec.legs ? spec : null, pendingId: r.pending_id ?? null, cardSentAt: r.card_sent_at ? new Date(r.card_sent_at) : null }
}

// ── one week's card ──────────────────────────────────────────
type Role = string   // 'w' | 'h' | 'r3' … (T12: any number of rides)
export const roleOf = (l: SpecLeg, spec: ScheduleSpec): Role => (l.role ?? (l === spec.legs[0] ? 'w' : 'h')) as Role
export const legFor = (spec: ScheduleSpec, role: Role): SpecLeg | null => spec.legs.find(l => roleOf(l, spec) === role) ?? null
/** The plan's ride keys (meta roles + any leg role on the card). */
export function rolesIn(spec: ScheduleSpec): Role[] {
  const m = spec.commute as CommuteMeta
  const out = rolesOf(m)
  for (const l of spec.legs) { const r = roleOf(l, spec); if (!out.includes(r)) out.push(r) }
  return out
}

/** The base plan inside a confirmed spec: base days + each ride's waypoints (even a ride removed for one week). */
export function baseOf(spec: ScheduleSpec): { days: Record<Role, number[]>; legs: Record<Role, any[] | null> } {
  const m = spec.commute as CommuteMeta
  const days: Record<Role, number[]> = {}, legs: Record<Role, any[] | null> = {}
  for (const role of rolesIn(spec)) {
    days[role] = [...(m.base?.[role] ?? legMeta(m, role).days)]
    legs[role] = legFor(spec, role)?.waypoints ?? m.baseLegs?.[role] ?? null
  }
  return { days, legs }
}

/** Which ride of the day a time belongs to: the plan's ride with the nearest pickup time — among equals, the one that runs that weekday. */
function roleOfTime(t: string, m: CommuteMeta, dow?: number): Role {
  const x = toMinutes(t)
  let best: Role = 'w', bd = Infinity
  const runs = (role: Role) => dow == null || legMeta(m, role).days.includes(dow) || (m.base?.[role] ?? []).includes(dow)
  for (const role of rolesOf(m)) {
    const lm = legMeta(m, role)
    if (!lm.time) continue
    const d = Math.abs(x - toMinutes(lm.time))
    if (d < bd || (d === bd && runs(role) && !runs(best))) { bd = d; best = role }
  }
  return best
}
const toMinutes = (t: string) => { const [h, mi] = t.split(':').map(Number); return h * 60 + mi }
/** Days the customer already skipped in that week (P1) — shown as removed on the card, never brought back. */
async function customerSkips(groupRef: string, from: string, to: string): Promise<Array<{ ymd: string; time: string }>> {
  // a P1 skip ('skip:…'), or a ride whose booking was cancelled outside the weekly sync (ops, Command Center, a cancel card)
  return rowsOf(await db.execute(sql`
    select to_char(o.pickup_at at time zone 'Asia/Dubai', 'YYYY-MM-DD') as ymd, to_char(o.pickup_at at time zone 'Asia/Dubai', 'HH24:MI') as t
      from schedule_occurrences o
     where o.group_ref = ${groupRef}
       and (o.pickup_at at time zone 'Asia/Dubai')::date between ${from}::date and ${to}::date
       and ((o.status = 'skipped' and coalesce(o.last_error, '') like 'skip:%')
         or (o.status in ('booked','notified_1h','notified_15m')
             and exists (select 1 from bookings b where b.occurrence_id = o.id and b.status in ('cancelled','reset','no_show'))))`)).map((r: any) => ({ ymd: String(r.ymd), time: String(r.t) }))
}

/** Days of that week with no ride: holiday, before the plan starts, after the last paid day. */
async function offDays(g: GroupInfo, weekStart: string): Promise<Map<string, 'holiday' | 'before_start' | 'after_end' | 'paused'>> {
  const hol = await holidaysBetween(weekStart, blockEnd(weekStart))
  const out = new Map<string, 'holiday' | 'before_start' | 'after_end' | 'paused'>()
  for (const d of weekDates(weekStart)) {
    if (hol.has(d)) out.set(d, 'holiday')
    else if (paused(g, d)) out.set(d, 'paused')
    else if (g.startDate && d < g.startDate) out.set(d, 'before_start')
    else if (g.lastPaidDay && d > g.lastPaidDay) out.set(d, 'after_end')
  }
  return out
}

/**
 * The yellow card's plan for one week (Mon–Fri). The week was already confirmed → that week's plan
 * (its removed days stay); otherwise the base plan with every base day. Holidays and days outside the
 * package are off (grey). fresh = always the base plan (Sunday 6 PM "same plan").
 */
export async function buildWeekSpec(groupRef: string, weekStart: string, opts: { fresh?: boolean; light?: boolean } = {}): Promise<ScheduleSpec | null> {
  const g = await loadGroup(groupRef)
  if (!g) return null
  const baseSpec = await confirmedSpec(groupRef)
  if (!baseSpec?.commute) return null
  const b = baseOf(baseSpec)
  const weekEnd = blockEnd(weekStart)
  const row = opts.fresh ? null : await weekRow(g.subscriberId, weekStart)
  const from = row && ['confirmed', 'auto'].includes(row.status) && row.spec?.commute ? row.spec : null

  const meta: CommuteMeta = clone((from ?? baseSpec).commute)
  const roles = Array.from(new Set([...rolesIn(baseSpec), ...(from ? rolesIn(from) : [])]))
  meta.base = {}; meta.baseLegs = {}
  for (const role of roles) { meta.base[role] = [...(b.days[role] ?? [])]; meta.baseLegs[role] = b.legs[role] ?? null }
  if (!from) for (const role of roles) legMeta(meta, role).time = legMeta(baseSpec.commute as CommuteMeta, role).time
  const off = await offDays(g, weekStart)
  const offDows = [...off.keys()].map(dowOf)
  meta.off = offDows
  const skips = await customerSkips(groupRef, weekStart, weekEnd)
  const skipped = (d: number, role: Role) => skips.some(s => dowOf(s.ymd) === d && roleOfTime(s.time, meta, d) === role)
  for (const role of roles) {
    const startDays = from ? legMeta(from.commute as CommuteMeta, role).days : (b.days[role] ?? [])
    legMeta(meta, role).days = startDays.filter(d => !offDows.includes(d) && !skipped(d, role)).sort()
  }

  const legs: SpecLeg[] = []
  for (const role of roles) {
    const lm = legMeta(meta, role)
    const wp = (from ? legFor(from, role)?.waypoints : null) ?? b.legs[role]
    if (wp && lm.days.length && lm.time) legs.push({ role, timeHHMM: lm.time, daysOfWeek: lm.days, waypoints: wp })
  }
  legs.sort((a, b2) => toMinutes(a.timeHHMM) - toMinutes(b2.timeHHMM))
  const startYMD = g.startDate && g.startDate > weekStart ? g.startDate : weekStart
  const days = Array.from(new Set(legs.flatMap(l => l.daysOfWeek ?? []))).sort()

  // the "or" times: what is open that week (P2 planner simulation), else every slot
  // light (ONE FORM: the AI's CURRENT RIDES text on every message): no planner simulation, no "or" times
  if (opts.light) { meta.open = null; for (const role of roles) legMeta(meta, role).alts = []; return { kind: 'routine', daysOfWeek: days, startYMD, legs, commute: meta, week: { start: weekStart, end: weekEnd, groupRef } } }
  try {
    const places = await loadPlaces(g.subscriberId)
    const cOfId = (id: string) => places.find(r => String(r.id) === String(id))?.cluster_id ?? null
    const cOfWp = (wp: any) => { if (!wp) return null; const p = places.find(x => (wp.place_id && x.place_id === wp.place_id) || (Math.abs(Number(x.lat) - Number(wp.lat)) < 1e-4 && Math.abs(Number(x.lng) - Number(wp.lng)) < 1e-4)); return p?.cluster_id ?? null }
    const dates = weekDates(weekStart).filter(d => days.includes(dowOf(d)) && d >= startYMD)
    const legW = legFor({ ...baseSpec, legs }, 'w') ?? null, legH = legFor({ ...baseSpec, legs }, 'h') ?? null
    const open = BUSY_CHECK && dates.length ? await openSlots({   // D8 (AK 20 Nov): no busy check — every slot is open
      subscriberId: g.subscriberId, slots: meta.slots, dates, homeCluster: cOfId(meta.homeId), officeCluster: cOfId(meta.officeId),
      team: { main: g.mainDriver, backup1: g.backup1, backup2: g.backup2 },
      legs: roles.filter(r => r !== 'w' && r !== 'h').map(role => { const wp = legFor({ ...baseSpec, legs }, role)?.waypoints ?? b.legs[role]; return { key: role, fromCluster: cOfWp(wp?.[0]), toCluster: cOfWp(wp?.[wp.length - 1]) } }),
      endsW: meta.w.from && legW ? { fromCluster: cOfWp(legW.waypoints[0]), toCluster: cOfWp(legW.waypoints[legW.waypoints.length - 1]) } : undefined,
      endsH: meta.h.from && legH ? { fromCluster: cOfWp(legH.waypoints[0]), toCluster: cOfWp(legH.waypoints[legH.waypoints.length - 1]) } : undefined,
    }) : null
    meta.open = open
  } catch (e: any) { console.warn('[week] open slots not read (all slots offered):', e?.message); meta.open = null }
  const pin = { workStart: meta.workStart || '09:00', workFinish: meta.workFinish || '18:00', travelMin: meta.travelMin, earlyMin: meta.earlyMin }
  const live = roles.filter(r => legMeta(meta, r).days.length)
  for (const role of roles) {
    const lm = legMeta(meta, role)
    if (!lm.days.length) { lm.alts = []; continue }
    const taken = live.filter(r => r !== role && legMeta(meta, r).days.some(d => lm.days.includes(d))).map(r => legMeta(meta, r).time)
    const pool = openFor(meta, role).filter(x => !taken.includes(x))
    lm.alts = role === 'w' || role === 'h'
      ? altsFor(lm.time, pool, role, pin, role === 'w' ? (meta.h.days.length ? meta.h.time : '23:59') : (meta.w.days.length ? meta.w.time : '00:00'))
      : pool.filter(x => x !== lm.time).sort((a, c) => Math.abs(toMinutes(a) - toMinutes(lm.time)) - Math.abs(toMinutes(c) - toMinutes(lm.time))).slice(0, 2).sort((a, c) => toMinutes(a) - toMinutes(c))
  }

  return { kind: 'routine', daysOfWeek: days, startYMD, legs, commute: meta, week: { start: weekStart, end: weekEnd, groupRef } }
}

/** Tokens of a week's plan (1 per ride, 0.5 per stop). */
export function weekTokens(spec: ScheduleSpec): number {
  return spec.legs.reduce((a, l) => a + legTokens(l) * (l.daysOfWeek ?? spec.daysOfWeek ?? []).length, 0)
}

// ── one change at a time per plan ────────────────────────────
/** Lock a plan for a week change (Confirm tap vs the Sunday job). Waits up to ~20 s. */
export async function withGroupLock<X>(groupRef: string, fn: () => Promise<X>): Promise<X> {
  let mine: string | null = null
  for (let i = 0; i < 60 && !mine; i++) {
    const r = rowsOf(await db.execute(sql`
      update schedule_groups set week_lock_at = clock_timestamp()
       where group_ref = ${groupRef} and (week_lock_at is null or week_lock_at < now() - interval '5 minutes')
       returning week_lock_at::text as t`))[0]
    mine = r?.t ?? null
    if (!mine) await new Promise(res => setTimeout(res, 1000))
  }
  if (!mine) throw new Error(`plan ${groupRef} is busy`)
  try { return await fn() }
  finally {
    // release only our own lock (an expired one may have been taken by another run meanwhile)
    try { await db.execute(sql`update schedule_groups set week_lock_at = null where group_ref = ${groupRef} and week_lock_at::text = ${mine}`) } catch { /* expires by itself */ }
  }
}

// ── weekly ride templates (versions) ─────────────────────────
/** Stable JSON (sorted keys) — jsonb from the database never keeps key order. */
export function canon(v: any): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
  return JSON.stringify(v ?? null)
}
const RRULE_DOW = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

interface TemplateRow { dow: number; time: string; waypoints: any[] }

/** The base plan of a spec as weekly template rows. */
export function baseTemplates(spec: ScheduleSpec): TemplateRow[] {
  const m = spec.commute as CommuteMeta
  const b = baseOf(spec)
  const out: TemplateRow[] = []
  for (const role of rolesIn(spec)) {
    const wp = b.legs[role]
    const time = legMeta(m, role).time
    if (!wp || !time) continue
    for (const d of b.days[role] ?? []) out.push({ dow: d, time, waypoints: wp })
  }
  return out
}

/** From weekStart on, the plan's templates are these (this week's stay as they are). Returns true when changed. */
export async function versionTemplates(groupRef: string, subscriberId: string, weekStart: string, want: TemplateRow[]): Promise<boolean> {
  const have = rowsOf(await db.execute(sql`
    select day_of_week, to_char(pickup_time, 'HH24:MI') as t, waypoints, to_char(valid_from, 'YYYY-MM-DD') as vf
      from recurring_bookings
     where group_ref = ${groupRef} and status = 'active'
       and (valid_to is null or valid_to >= ${weekStart}::date)`))
  const key = (r: TemplateRow) => `${r.dow}|${r.time}|${canon(r.waypoints)}`
  const now = have.filter((r: any) => !r.vf || r.vf <= weekStart).map((r: any) => key({ dow: Number(r.day_of_week), time: String(r.t), waypoints: parse(r.waypoints) })).sort()
  const later = have.some((r: any) => r.vf && r.vf > weekStart)
  if (!later && now.join('\n') === want.map(key).sort().join('\n')) return false
  if (!want.length) throw new Error('versionTemplates: no ride left in the plan')
  const dayBefore = addDaysYmd(weekStart, -1)
  const version = Date.now().toString(36)            // slot_code is unique: one code per template version
  await db.transaction(async (tx: any) => {
    await tx.execute(sql`update recurring_bookings set status = 'replaced'
      where group_ref = ${groupRef} and status = 'active' and valid_from is not null and valid_from >= ${weekStart}::date`)
    await tx.execute(sql`update recurring_bookings set valid_to = ${dayBefore}::date
      where group_ref = ${groupRef} and status = 'active' and (valid_to is null or valid_to >= ${weekStart}::date)`)
    for (const r of want) {
      await tx.execute(sql`
        insert into recurring_bookings (subscriber_id, slot_code, recurrence_rule, day_of_week, pickup_time, waypoints, status, group_ref, valid_from)
        values (${subscriberId}::uuid, ${`${groupRef}-${r.dow}-${r.time}-${weekStart}-${version}-${want.indexOf(r)}`}, ${`FREQ=WEEKLY;BYDAY=${RRULE_DOW[r.dow]}`}, ${r.dow}, ${r.time},
                ${JSON.stringify(r.waypoints)}::jsonb, 'active', ${groupRef}, ${weekStart}::date)`)
    }
  })
  trace.event({ stage: 'net', name: 'commute_templates_versioned', payload: { group: groupRef, from: weekStart, rows: want.length } })
  return true
}

// ── the week's rides = the card (minimal change) ─────────────
const OPEN_OCC = ['pending', 'booked', 'notified_1h', 'notified_15m']
const OPEN_BOOKING = ['pending', 'scheduled', 'assigned', 'confirmed']
export interface SyncResult { created: number; kept: number; changed: number; cancelled: number; skipped: number; problems: string[] }

interface Target { at: string; wp: any[]; status: 'pending' | 'skipped'; reason: string | null; tid: string | null }

/** What the week's ledger must be, from the card. Past pickups are never touched. */
async function weekTarget(g: GroupInfo, spec: ScheduleSpec, now: number): Promise<Map<string, Target>> {
  const ws = spec.week!.start
  const m = spec.commute as CommuteMeta
  const b = baseOf(spec)
  const hol = await holidaysBetween(ws, blockEnd(ws))
  const templ = new Map<string, string>()
  for (const r of rowsOf(await db.execute(sql`
    select id, day_of_week, to_char(pickup_time, 'HH24:MI') as t from recurring_bookings
     where group_ref = ${g.groupRef} and status = 'active'
       and (valid_from is null or valid_from <= ${ws}::date) and (valid_to is null or valid_to >= ${ws}::date)`))) templ.set(`${r.day_of_week}|${r.t}`, String(r.id))
  // read NOW (not from the card): a ride the customer skipped after the card was sent stays skipped
  const skips = await customerSkips(g.groupRef, ws, blockEnd(ws))
  const target = new Map<string, Target>()
  for (const date of weekDates(ws)) {
    if (g.startDate && date < g.startDate) continue
    if (g.lastPaidDay && date > g.lastPaidDay) continue          // after the package: no ride (a renewal adds them through the generator)
    if (paused(g, date)) continue                                  // an ops pause: those days are left as they are
    const d = dowOf(date)
    for (const role of rolesIn(spec)) {
      const leg = legFor(spec, role)
      const lm = legMeta(m, role)
      if (!lm.time) continue
      const skippedByCustomer = skips.some(x => x.ymd === date && roleOfTime(x.time, m, d) === role)
      const inWeek = !!leg && lm.days.includes(d) && !hol.has(date) && !skippedByCustomer
      const inBase = (b.days[role] ?? []).includes(d)
      const wp = leg?.waypoints ?? b.legs[role]
      if (!wp || (!inWeek && !inBase)) continue
      const at = dubaiToUtc(date, lm.time)
      if (at.getTime() <= now + 60_000) continue
      target.set(at.toISOString(), {
        at: at.toISOString(), wp, status: inWeek ? 'pending' : 'skipped',
        reason: inWeek ? null : hol.has(date) ? 'holiday' : skippedByCustomer ? 'skip_kept' : 'week_removed', tid: templ.get(`${d}|${lm.time}`) ?? null,
      })
    }
  }
  return target
}

async function cancelOpenBookings(occId: string, problems: string[]): Promise<boolean> {
  const { cancelRideWithCharge } = await import('../tools')
  const open = rowsOf(await db.execute(sql`
    select id, scheduled_for from bookings where occurrence_id = ${occId}::uuid
       and status in (${sql.join(OPEN_BOOKING.map(s => sql`${s}`), sql`, `)})`))
  let ok = true
  for (const b of open) {
    const soon = new Date(b.scheduled_for).getTime() - Date.now() < 48 * 3600_000
    const r = await cancelRideWithCharge(String(b.id), { forceCharge: 0, notifyDriver: soon })
    if (!r.ok) { ok = false; problems.push(`${b.id}: ${r.reason}`) }
    else { try { await cancelRideCascade(String(b.id)) } catch { /* the reminder job checks the status too */ } }
  }
  // a booking still under way (driver started) can't be replaced
  const live = rowsOf(await db.execute(sql`
    select 1 from bookings where occurrence_id = ${occId}::uuid and status not in ('cancelled','completed','reset','no_show') limit 1`)).length > 0
  return ok && !live
}

/**
 * Make the week's ledger match the card, touching as little as possible: a ride that stays
 * (same time, same places) keeps its booking and driver; a changed ride is cancelled (free) and
 * created again; a removed ride is cancelled and marked skipped. Bookings follow via materializeDue.
 */
export async function syncWeek(g: GroupInfo, spec: ScheduleSpec, now = Date.now()): Promise<SyncResult> {
  const res: SyncResult = { created: 0, kept: 0, changed: 0, cancelled: 0, skipped: 0, problems: [] }
  const ws = spec.week!.start, we = spec.week!.end
  const target = await weekTarget(g, spec, now)
  // 1. what is missing
  for (const t of target.values()) {
    const ins = rowsOf(await db.execute(sql`
      insert into schedule_occurrences (group_ref, subscriber_id, template_id, pickup_at, waypoints, status, last_error)
      values (${g.groupRef}, ${g.subscriberId}::uuid, ${t.tid}::uuid, ${t.at}::timestamptz, ${JSON.stringify(t.wp)}::jsonb, ${t.status}, ${t.reason})
      on conflict (group_ref, pickup_at) do nothing returning id`))
    if (ins.length) { if (t.status === 'pending') res.created++; else res.skipped++; (t as any).inserted = true }
  }
  // 2. what is there
  const from = dubaiToUtc(ws, '00:00').toISOString(), to = dubaiToUtc(addDaysYmd(we, 1), '00:00').toISOString()
  const ids = rowsOf(await db.execute(sql`
    select id from schedule_occurrences where group_ref = ${g.groupRef}
       and pickup_at >= ${from}::timestamptz and pickup_at < ${to}::timestamptz and pickup_at > ${new Date(now + 60_000).toISOString()}::timestamptz`)).map((r: any) => String(r.id))
  const OURS = ['week_removed', 'holiday', 'plan_changed', 'skip_kept']   // marks this file wrote — the only ones it may undo
  for (const id of ids) {
    let settled = false
    for (let attempt = 0; attempt < 6; attempt++) {
      const o = rowsOf(await db.execute(sql`select id, pickup_at, status, waypoints, last_error from schedule_occurrences where id = ${id}::uuid`))[0]
      if (!o) { settled = true; break }
      if (paused(g, new Date(new Date(o.pickup_at).getTime() + 4 * 3600_000).toISOString().slice(0, 10))) { settled = true; break }
      if (o.status === 'materializing') { await new Promise(r => setTimeout(r, 2000)); continue }   // the reconciler is creating it — wait
      const t = target.get(new Date(o.pickup_at).toISOString())
      if ((t as any)?.inserted) { settled = true; break }
      const st = String(o.status)
      let done = true
      // skipped / cancelled by the customer, ops or a start move → never brought back here
      if ((st === 'skipped' || st === 'cancelled') && !OURS.includes(String(o.last_error ?? ''))) { settled = true; break }
      if (OPEN_OCC.includes(st) && st !== 'pending' && rowsOf(await db.execute(sql`
        select 1 from bookings where occurrence_id = ${id}::uuid and status in ('cancelled','reset','no_show') limit 1`)).length) { settled = true; break }
      if (!t || t.status === 'skipped') {
        if (OPEN_OCC.includes(st)) {
          if (!(await cancelOpenBookings(id, res.problems))) break
          const next = t ? 'skipped' : 'cancelled', why = t ? t.reason : 'plan_changed'
          done = rowsOf(await db.execute(sql`update schedule_occurrences set status = ${next}, last_error = ${why}, updated_at = now()
            where id = ${id}::uuid and status = ${st} returning id`)).length > 0
          if (done) { if (t) res.skipped++; else res.cancelled++ }
        }
      } else if (st === 'completed') {
        // nothing
      } else if (OPEN_OCC.includes(st) && canon(parse(o.waypoints)) === canon(t.wp)) {
        res.kept++
      } else {
        // a changed ride, or one skipped / cancelled before that the card has again → (re)created
        if (OPEN_OCC.includes(st) && !(await cancelOpenBookings(id, res.problems))) break
        await db.execute(sql`update bookings set occurrence_id = null where occurrence_id = ${id}::uuid and status in ('cancelled','reset')`)
        done = rowsOf(await db.execute(sql`
          update schedule_occurrences set status = 'pending', waypoints = ${JSON.stringify(t.wp)}::jsonb, template_id = ${t.tid}::uuid,
                 booking_id = null, child_ref = null, attempts = 0, last_error = null, updated_at = now()
           where id = ${id}::uuid and status = ${st} returning id`)).length > 0
        if (done) res.changed++
      }
      if (done) { settled = true; break }
    }
    if (!settled) res.problems.push(`occurrence ${id}: still being created or changing — not updated`)
  }
  // 3. never past the plan's rides line
  await db.execute(sql`update schedule_groups set rides_through = greatest(coalesce(rides_through, ${we}::date), ${we}::date) where group_ref = ${g.groupRef}`)
  // 4. a booking created at this very moment for a ride we removed → cancelled (now and once more in 30 s)
  await sweepWeek(g.groupRef, from, to)
  setTimeout(() => { void sweepWeek(g.groupRef, from, to).catch(() => {}) }, 30_000).unref?.()
  return res
}

async function sweepWeek(groupRef: string, from: string, to: string): Promise<void> {
  const late = rowsOf(await db.execute(sql`
    select b.id from bookings b join schedule_occurrences o on o.id = b.occurrence_id
     where b.group_ref = ${groupRef} and b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz and b.scheduled_for > now()
       and b.status in ('pending','scheduled','assigned','confirmed') and o.status in ('skipped','cancelled')`))
  if (!late.length) return
  const { cancelRideWithCharge } = await import('../tools')
  for (const b of late) { try { await cancelRideWithCharge(String(b.id), { forceCharge: 0, notifyDriver: true }) } catch { /* next sweep */ } }
}

/** A confirmed week: templates (from this week on), rides, the week row. Caller holds the lock. */
export async function applyWeek(g: GroupInfo, spec: ScheduleSpec, by: 'customer' | 'auto', pendingId: string | null): Promise<SyncResult> {
  const ws = spec.week!.start
  if (by === 'customer') await versionTemplates(g.groupRef, g.subscriberId, ws, baseTemplates(spec))
  const res = await syncWeek(g, spec)
  await db.execute(sql`
    insert into commute_weeks (subscriber_id, group_ref, week_start, status, rows, tokens_needed, confirmed_at, confirmed_by, pending_id, updated_at)
    values (${g.subscriberId}::uuid, ${g.groupRef}, ${ws}::date, ${by === 'customer' ? 'confirmed' : 'auto'}, ${JSON.stringify(spec)}::jsonb,
            ${weekTokens(spec)}, now(), ${by}, ${pendingId}::uuid, now())
    on conflict (subscriber_id, week_start) do update set group_ref = excluded.group_ref, status = excluded.status, rows = excluded.rows,
      tokens_needed = excluded.tokens_needed, confirmed_at = now(), confirmed_by = excluded.confirmed_by,
      pending_id = coalesce(excluded.pending_id, commute_weeks.pending_id), updated_at = now()`)
  trace.event({ stage: 'net', name: 'commute_week_applied', ok: res.problems.length === 0, payload: { group: g.groupRef, week: ws, by, ...res } })
  if (res.problems.length) {
    try { await sendOpsAlert('Commute week not fully applied', g.groupRef, `Week ${ws} (${by}): ${res.problems.slice(0, 3).join(' · ')}`) } catch { /* logged */ }
  }
  return res
}

/** The first ride day of the week, for "See you Monday 🚗" (only said on Saturday / Sunday). */
export function firstRideDay(spec: ScheduleSpec, now = Date.now()): string | null {
  const t = dubaiNow(now)
  if (t.dow !== 6 && t.dow !== 0) return null
  const days = (spec.daysOfWeek ?? []).filter(d => d >= 1 && d <= 5).sort()
  const first = weekDates(spec.week?.start ?? '').find(d => days.includes(dowOf(d)) && d >= (spec.startYMD ?? ''))
  return first ? FULL_DAY[dowOf(first)] : null
}

async function sendWeekGreen(g: GroupInfo, spec: ScheduleSpec): Promise<boolean> {
  if (!g.phone) return false
  const caption = T.WEEK_SET(firstRideDay(spec))
  if (!(await isWindowOpen(g.phone))) {
    // AK 20 Nov: quiet for 24 hours → the green card as the template `weekly_plan_set`.
    // Not approved yet / refused → nothing is sent, exactly as before.
    if (!richTemplateUsable('weekly_plan_set')) return false
    try { await sendGreen(g.phone, g.subscriberId, spec, g.groupRef, undefined, 'weekly_plan_set') }
    catch (e: any) {
      console.warn('[week] green card template not sent:', e?.message)
      trace.event({ stage: 'net', name: 'commute_week_green_template', ok: false, error: e?.message })
      return false
    }
    trace.event({ stage: 'net', name: 'commute_week_green_template', ok: true, payload: { groupRef: g.groupRef, week: spec.week?.start } })
  } else {
  try { await sendGreen(g.phone, g.subscriberId, spec, g.groupRef, caption) }
  catch (e: any) { console.warn('[week] green card failed, text instead:', e?.message); await sendText(g.phone, caption) }
  }
  await remember(g.phone, `[Commute plan for next week set ✅ ${g.groupRef}, ${spec.week?.start}] ${planSummary(spec)}`, true)
  await db.execute(sql`update commute_weeks set green_sent_at = now() where subscriber_id = ${g.subscriberId}::uuid and week_start = ${spec.week!.start}::date`)
  return true
}

// ── ✅ Confirm on a weekly card ──────────────────────────────
export async function confirmWeekCard(from: string, pend: { id: string; subscriber_id: string; spec: ScheduleSpec }): Promise<void> {
  const spec = pend.spec
  const ws = spec.week!.start
  if (ws <= dubaiTodayYmd()) {
    await db.execute(sql`update pending_schedules set status = 'expired' where id = ${pend.id}::uuid and status = 'awaiting_confirmation'`)
    await say(from, T.WEEK_STARTED)
    return
  }
  const g = await loadGroup(String(spec.week!.groupRef ?? ''))
  if (!g || g.subscriberId !== pend.subscriber_id) { await say(from, T.EXPIRED); return }
  // PLAN GATE — same as every card (before the claim, so the card stays alive for a retry)
  try {
    const { checkPlanAllows } = await import('../tools')
    const { sendTopUp } = await import('../tokens')
    const sub = rowsOf(await db.execute(sql`select * from subscribers where id = ${g.subscriberId}::uuid`))[0]
    const block = sub ? await checkPlanAllows(sub, 0) : null      // account / package only — tokens never stop a week (the reminder covers them)
    if (block) {
      try { if (block.button) await sendTopUp(from, block.message); else await sendText(from, block.message) } catch { /* ignore */ }
      return
    }
  } catch (e: any) { console.warn('[week] plan check failed (allowing):', e?.message) }

  let outcome: 'ok' | 'lost' | 'failed' = 'failed'
  try {
    outcome = await withGroupLock(g.groupRef, async () => {
      const claimed = rowsOf(await db.execute(sql`
        update pending_schedules set status = 'confirmed', group_ref = ${g.groupRef}
         where id = ${pend.id}::uuid and status = 'awaiting_confirmation' returning id`))
      if (!claimed.length) return 'lost' as const
      try {
        await applyWeek(g, spec, 'customer', pend.id)
      } catch (e) {
        await db.execute(sql`update pending_schedules set status = 'awaiting_confirmation' where id = ${pend.id}::uuid`)   // the customer can tap again
        throw e
      }
      return 'ok' as const
    })
  } catch (e: any) {
    console.error('[week] confirm failed:', e?.message)
    try { await sendOpsAlert('Commute week confirm failed', g.groupRef, `Week ${ws}: ${e?.message ?? ''}`) } catch { /* logged */ }
    await sendText(from, 'Something went wrong setting that up. Mind tapping Confirm once more? 🙏')
    return
  }
  if (outcome === 'lost') {
    const st = rowsOf(await db.execute(sql`select status from pending_schedules where id = ${pend.id}::uuid`))[0]?.status
    await say(from, st === 'superseded' ? 'That card was replaced by a newer one — please use the latest card 👇' : T.WEEK_ALREADY_SET)
    return
  }
  try { await materializeDue() } catch (e: any) { console.warn('[week] materialize after confirm (reconciler catches up):', e?.message) }
  const caption = T.WEEK_SET(firstRideDay(spec))
  try { await sendGreen(from, g.subscriberId, spec, g.groupRef, caption) }
  catch (e: any) { console.warn('[week] green card failed, text instead:', e?.message); try { await sendText(from, caption) } catch { /* ignore */ } }
  await db.execute(sql`update commute_weeks set green_sent_at = now() where subscriber_id = ${g.subscriberId}::uuid and week_start = ${ws}::date`)
  await remember(from, `[Commute plan for next week set ✅ ${g.groupRef}, week of ${ws}] ${planSummary(spec)} — nothing else is pending.`, true)
}

// ── Saturday 6 PM: the card for next week ────────────────────
const commuteGroupsSql = sql`
  from schedule_groups g join subscribers s on s.id = g.subscriber_id
  where g.group_type = 'routine' and g.status = 'active' and g.label = 'commute'
    and s.status = 'active' and coalesce(s.phone, '') not like 'pending:%'`

export async function runSaturdayCards(now = Date.now()): Promise<number> {
  const t = dubaiNow(now)
  // Saturday 6 PM … Sunday 4 PM (a card later than that would leave no time before the 6 PM deadline)
  if (!((t.dow === 6 && t.hour >= 18) || (t.dow === 0 && t.hour < 16))) return 0
  const ws = nextWeekStart(t.ymd)
  const satYmd = t.dow === 6 ? t.ymd : addDaysYmd(t.ymd, -1)
  const satEvening = new Date(`${satYmd}T18:00:00+04:00`).toISOString()
  const rows = rowsOf(await db.execute(sql`
    select g.group_ref, s.id as sid, s.phone ${commuteGroupsSql}
      and (g.start_date is null or g.start_date <= ${blockEnd(ws)}::date)
      and (s.last_inbound_at > now() - interval '24 hours' or ${richTemplateUsable('weekly_plan_ready')}::boolean)   -- quiet customers: only while the template can be sent
      and (s.package_expiry is null or s.package_expiry >= ${ws}::date or exists (select 1 from checkout_sessions cs where cs.subscriber_id = s.id and cs.status = 'verified' and cs.valid_until >= ${ws}::date))
      -- D10 (AK 20 Nov): the Saturday card ALWAYS goes — also when the customer already changed and confirmed next week
      -- (it then shows that changed plan). Only a week with no rides, or a card already sent this Saturday, is left out.
      and not exists (select 1 from commute_weeks w where w.subscriber_id = s.id and w.week_start = ${ws}::date
                       and (w.status in ('auto','none') or w.card_sent_at >= ${satEvening}::timestamptz))
     order by s.last_inbound_at desc nulls last limit 50`))
  let sent = 0
  for (const r of rows) {
    try {
      // AK 20 Nov: the window is closed (quiet for 24 hours) → the SAME card as the template `weekly_plan_ready`.
      // ONE try per customer: not approved yet / refused → no card (as before); Sunday 6 PM keeps the same plan.
      const quiet = !(await isWindowOpen(String(r.phone)))
      if (quiet && !richTemplateUsable('weekly_plan_ready')) continue
      const g = await loadGroup(String(r.group_ref))
      if (!g || (g.lastPaidDay && g.lastPaidDay < ws)) continue          // the package ends before that week (the 3-day reminder covers it)
      const claimed = rowsOf(await db.execute(sql`
        insert into commute_weeks (subscriber_id, group_ref, week_start, status, card_sent_at)
        values (${g.subscriberId}::uuid, ${g.groupRef}, ${ws}::date, 'proposed', ${new Date(now).toISOString()}::timestamptz)
        on conflict (subscriber_id, week_start) do update set card_sent_at = excluded.card_sent_at, group_ref = excluded.group_ref, updated_at = now()
          where commute_weeks.status in ('proposed','confirmed') and (commute_weeks.card_sent_at is null or commute_weeks.card_sent_at < ${satEvening}::timestamptz)
        returning id`))
      if (!claimed.length) continue
      // a change card for that week is waiting → it goes again with the Saturday text (read under the customer's card lock,
      // so a change card sent at this very moment is never replaced by the base plan)
      const readAt = new Date().toISOString()
      const wait = rowsOf(await db.execute(sql`
        select spec from pending_schedules where subscriber_id = ${g.subscriberId}::uuid and status = 'awaiting_confirmation'
           and spec ? 'commute' and spec->'week'->>'start' = ${ws} order by created_at desc limit 1`))[0]
      const spec: ScheduleSpec | null = wait ? parse(wait.spec) : await buildWeekSpec(g.groupRef, ws)
      if (!spec) { await db.execute(sql`update commute_weeks set card_sent_at = null where subscriber_id = ${g.subscriberId}::uuid and week_start = ${ws}::date`); continue }
      if (!spec.legs.length) { await db.execute(sql`update commute_weeks set status = 'none', rows = ${JSON.stringify(spec)}::jsonb where subscriber_id = ${g.subscriberId}::uuid and week_start = ${ws}::date and status = 'proposed'`); continue }   // a confirmed week keeps its status (D10)
      // a change card the customer got in the meantime wins (checked under the card lock inside sendYellow)
      const s = await sendYellow(g.phone, g.subscriberId, spec, T.WEEK_SAT_BODY, { skipIfNewerThan: readAt, ...(quiet ? { template: 'weekly_plan_ready' as const } : {}) })
      if (!s.ok && s.error === 'NEWER_CARD') { console.log(`[week] Saturday card skipped for ${g.subscriberId}: a change card was just sent`); continue }
      if (s.ok) {
        await db.execute(sql`update commute_weeks set pending_id = ${s.pendingId}::uuid, rows = ${JSON.stringify(spec)}::jsonb where subscriber_id = ${g.subscriberId}::uuid and week_start = ${ws}::date`)
        sent++
        if (quiet) trace.event({ stage: 'net', name: 'commute_saturday_template', ok: true, payload: { groupRef: g.groupRef, week: ws } })
      } else if (quiet) {
        // the template did not go → the claim is KEPT (no second try, no card every 10 minutes); Sunday 6 PM keeps the same plan
        trace.event({ stage: 'net', name: 'commute_saturday_template', ok: false, error: s.error, payload: { groupRef: g.groupRef, week: ws } })
      } else {
        await db.execute(sql`update commute_weeks set card_sent_at = null where subscriber_id = ${g.subscriberId}::uuid and week_start = ${ws}::date`)
      }
    } catch (e: any) {
      console.warn('[week] Saturday card failed:', e?.message)
      trace.event({ stage: 'net', name: 'commute_saturday_card', ok: false, error: e?.message })
    }
  }
  return sent
}

// ── Sunday 6 PM: no reply → the same plan ────────────────────
/** Next week = the same plan (base): rides created, green card. Skips a week already confirmed. */
export async function autoWeek(groupRef: string, ws: string): Promise<'done' | 'skip' | 'none'> {
  const g = await loadGroup(groupRef)
  if (!g) return 'skip'
  const mark = async (status: string, spec: any) => db.execute(sql`
    insert into commute_weeks (subscriber_id, group_ref, week_start, status, rows, confirmed_at, confirmed_by, updated_at)
    values (${g.subscriberId}::uuid, ${g.groupRef}, ${ws}::date, ${status}, ${JSON.stringify(spec ?? [])}::jsonb, now(), 'auto', now())
    on conflict (subscriber_id, week_start) do update set status = excluded.status, rows = excluded.rows, confirmed_at = now(), confirmed_by = 'auto', updated_at = now()
      where commute_weeks.status not in ('confirmed','auto','none')`)
  if (g.lastPaidDay && g.lastPaidDay < ws) return 'none'          // no row: a renewal later this week is picked up by the catch-up
  let spec: ScheduleSpec | null = null
  const r = await withGroupLock(g.groupRef, async () => {
    const row = await weekRow(g.subscriberId, ws)
    if (row && ['confirmed', 'auto', 'none'].includes(row.status)) return 'skip' as const
    // the waiting card for that week closes (a later tap → "already set")
    await db.execute(sql`update pending_schedules set status = 'expired'
      where subscriber_id = ${g.subscriberId}::uuid and status = 'awaiting_confirmation' and spec ? 'commute' and spec->'week'->>'start' = ${ws}`)
    spec = await buildWeekSpec(g.groupRef, ws, { fresh: true })
    if (!spec) {
      // no confirmed card on file (an older plan): the templates as they are
      await db.execute(sql`update schedule_groups set rides_through = greatest(coalesce(rides_through, ${blockEnd(ws)}::date), ${blockEnd(ws)}::date) where group_ref = ${g.groupRef}`)
      await runGenerator(Math.max(2, Math.ceil((new Date(`${blockEnd(ws)}T12:00:00Z`).getTime() - Date.now()) / 86400_000) + 2), g.groupRef)
      await mark('auto', null)
      return 'done' as const
    }
    if (!spec.legs.length) { await mark('none', spec); return 'none' as const }
    await applyWeek(g, spec, 'auto', null)
    return 'done' as const
  })
  if (r !== 'done') return r
  try { await materializeDue() } catch (e: any) { console.warn('[week] materialize after Sunday (reconciler catches up):', e?.message) }
  if (spec && (spec as ScheduleSpec).legs.length) {
    try { await sendWeekGreen(g, spec) } catch (e: any) { console.warn('[week] Sunday green card failed:', e?.message) }
  }
  return 'done'
}

export async function runSundayAuto(now = Date.now()): Promise<number> {
  const t = dubaiNow(now)
  if (!(t.dow === 0 && t.hour >= 18)) return 0
  const ws = addDaysYmd(t.ymd, 1)
  // D10: a week already confirmed also got the Saturday card. Sunday 6 PM closes that card too (the confirmed plan stays),
  // so no old card stays "waiting" into the new week.
  try {
    await db.execute(sql`
      update pending_schedules p set status = 'expired'
       where p.status = 'awaiting_confirmation' and p.spec ? 'commute' and p.spec->'week'->>'start' = ${ws}
         and exists (select 1 from commute_weeks w where w.subscriber_id = p.subscriber_id and w.week_start = ${ws}::date and w.status = 'confirmed')`)
  } catch (e: any) { console.warn('[week] Sunday: old cards of confirmed weeks not closed:', e?.message) }
  const rows = rowsOf(await db.execute(sql`
    select g.group_ref ${commuteGroupsSql}
      and (g.start_date is null or g.start_date <= ${blockEnd(ws)}::date)
      and (s.package_expiry is null or s.package_expiry >= ${ws}::date or exists (select 1 from checkout_sessions cs where cs.subscriber_id = s.id and cs.status = 'verified' and cs.valid_until >= ${ws}::date))
      and not exists (select 1 from commute_weeks w where w.subscriber_id = s.id and w.week_start = ${ws}::date and w.status in ('confirmed','auto','none'))
     order by g.group_ref limit 50`))
  let n = 0
  for (const r of rows) {
    try { if ((await autoWeek(String(r.group_ref), ws)) === 'done') n++ }
    catch (e: any) {
      console.warn('[week] Sunday auto failed:', e?.message)
      try { await sendOpsAlert('Commute week not created', String(r.group_ref), `Sunday 6 PM, week of ${ws}: ${e?.message ?? ''}`) } catch { /* logged */ }
    }
  }
  return n
}

/**
 * Safety net, Mon–Fri: a plan whose rides stop before this week's Friday and no week row (the
 * Sunday job did not run) → this week's rides from the templates as they are (add only).
 */
export async function runWeekCatchup(now = Date.now()): Promise<number> {
  const t = dubaiNow(now)
  if (t.dow === 0 || t.dow === 6) return 0
  const ws = blockStart(t.ymd), we = blockEnd(ws)
  const rows = rowsOf(await db.execute(sql`
    select g.group_ref, s.id as sid ${commuteGroupsSql}
      and (g.start_date is null or g.start_date <= ${we}::date)
      and (g.rides_through is null or g.rides_through < ${we}::date)
      and (s.package_expiry is null or s.package_expiry >= ${ws}::date or exists (select 1 from checkout_sessions cs where cs.subscriber_id = s.id and cs.status = 'verified' and cs.valid_until >= ${ws}::date))
      and not exists (select 1 from commute_weeks w where w.subscriber_id = s.id and w.week_start = ${ws}::date and w.status in ('confirmed','auto'))
     order by g.group_ref limit 50`))
  for (const r of rows) {
    try {
      await db.execute(sql`update schedule_groups set rides_through = ${we}::date where group_ref = ${r.group_ref} and (rides_through is null or rides_through < ${we}::date)`)
      const made = (await runGenerator(7, String(r.group_ref))).inserted
      await db.execute(sql`
        insert into commute_weeks (subscriber_id, group_ref, week_start, status, confirmed_at, confirmed_by)
        values (${r.sid}::uuid, ${r.group_ref}, ${ws}::date, 'auto', now(), 'catchup')
        on conflict (subscriber_id, week_start) do update set status = 'auto', confirmed_by = 'catchup', confirmed_at = now(), updated_at = now()
          where commute_weeks.status not in ('confirmed','auto')`)
      trace.event({ stage: 'net', name: 'commute_week_catchup', ok: made === 0, payload: { group: r.group_ref, week: ws, made } })
      if (made > 0) { try { await sendOpsAlert('Commute week caught up', String(r.group_ref), `Week of ${ws}: ${made} ride(s) created from the plan (no green card that week — Sunday job missed, a renewal or a resume). Please check.`) } catch { /* logged */ } }
    } catch (e: any) { console.warn('[week] catch-up failed:', e?.message) }
  }
  if (rows.length) { try { await materializeDue() } catch { /* reconciler */ } }
  return rows.length
}

/** The plan as it is this week (weekend: the coming week once set) — for the driver re-send and "my plan". */
export async function currentWeekSpec(groupRef: string, now = Date.now()): Promise<ScheduleSpec | null> {
  const ws = blockStart(dubaiNow(now).ymd)
  const r = rowsOf(await db.execute(sql`
    select rows, to_char(week_start, 'YYYY-MM-DD') as ws from commute_weeks
     where group_ref = ${groupRef} and status in ('confirmed','auto') and week_start <= ${ws}::date and jsonb_typeof(rows) = 'object'
     order by week_start desc limit 1`))[0]
  const spec = r ? parse(r.rows) : null
  if (!spec?.commute || !Array.isArray(spec.legs) || !spec.legs.length) return null
  if (!spec.week) spec.week = { start: String(r.ws), end: addDaysYmd(String(r.ws), 4), groupRef }
  return spec
}

/** First week of a new plan (onboarding green card): the week the start day falls in. */
export function firstWeekEnd(startYMD: string): string { return blockEnd(blockStart(startYMD)) }
