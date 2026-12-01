// ============================================================
// GOZY — Rides page: states, filters, totals, summaries, download (pure, no database)
// File: gozy-ops/src/lib/ridesView.ts   (NEW, 21 Nov 2026 — task 9, approved by AK)
//
// Every ride is in exactly ONE state, so the totals always add up:
//   Completed · Coming · On the road · Cancelled · No-show · Not closed
// A no-show is stored by the system as a CANCELLED ride plus a 'no_show_closed'
// incident (planActions.ts opsNoShow / the driver's no-show close) — the page
// reads that incident, the status alone would call it "Cancelled".
// All days and times are Dubai time.
// ============================================================

import { dubaiParts, dubaiTime, hhmm } from './dcmRules'
import { buildJourney, hhmm as clock, StopRow } from './journey'
import type { Booking } from '../types'

export type RideState = 'completed' | 'coming' | 'on_road' | 'cancelled' | 'no_show' | 'not_closed'
export const STATES: { key: RideState; label: string; color: string; bg: string; bd: string }[] = [
  { key: 'completed',  label: 'Completed',   color: '#15803d', bg: '#f0fdf4', bd: '#bbf7d0' },
  { key: 'coming',     label: 'Coming',      color: '#1d4ed8', bg: '#eff6ff', bd: '#bfdbfe' },
  { key: 'on_road',    label: 'On the road', color: '#0f766e', bg: '#f0fdfa', bd: '#99f6e4' },
  { key: 'cancelled',  label: 'Cancelled',   color: '#b91c1c', bg: '#fef2f2', bd: '#fecaca' },
  { key: 'no_show',    label: 'No-show',     color: '#b45309', bg: '#fffbeb', bd: '#fde68a' },
  { key: 'not_closed', label: 'Not closed',  color: '#64748b', bg: '#f8fafc', bd: '#cbd5e1' },
]
export const STATE = Object.fromEntries(STATES.map(s => [s.key, s])) as Record<RideState, typeof STATES[number]>

const ON_ROAD = ['in_progress', 'active', 'activated', 'on_the_way', 'arrived', 'journey_started', 'waiting', 'back_in_car']
const DEAD = ['cancelled', 'reset', 'expired', 'failed']
const GRACE_MS = 3 * 3600_000        // an open ride is "Coming" until 3 hours after its time, then "Not closed"

export interface RawRide {
  id: string; booking_ref?: string | null; scheduled_for: string; status?: string | null
  subscriber_id?: string | null; driver_id?: string | null; waypoints?: unknown; group_ref?: string | null
  rides_declared?: number | string | null; rides_deducted?: number | string | null
  estimated_km?: number | string | null; km_estimated?: number | string | null; km_actual?: number | string | null
  arrived_at?: string | null; customer_rating?: number | string | null
  en_route_at?: string | null; journey_started_at?: string | null; completed_at?: string | null
  customer_feedback?: string | null; rated_at?: string | null
}
export interface Ride {
  id: string; ref: string; at: number; day: string; time: string; minutes: number
  customerId: string | null; driverId: string | null
  from: string; to: string; stops: number
  commute: boolean; state: RideState
  tokens: number | null        // charged (a finished / cancelled ride) or planned (a coming ride)
  charged: number              // tokens really taken — what "Tokens used" adds up
  km: number | null            // driven (completed) or planned (coming)
  driven: number               // km really driven — what "Km driven" adds up
  arrived: number | null       // when the driver pressed "I have arrived" (Performance: on time)
  rating: number | null        // the stars the customer gave (1–5)
  feedback: string | null      // what the customer wrote after a low rating
  raw: RawRide                 // the booking row — for the ride log and the full download
}
/** 1–3 stars = a low rating: marked red, to check. */
export const LOW_RATING_MAX = 3
export const isLow = (r: Ride): boolean => r.rating != null && r.rating <= LOW_RATING_MAX

/** A database time → ms. A time written without a zone (timestamp without time zone) is UTC in this database — never the browser's local time. */
export function utcTime(v: string | null | undefined): number | null {
  if (!v) return null
  const s = String(v).trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')     // "+00" → "+00:00"
  const t = Date.parse(/(Z|[+-]\d{2}(:?\d{2})?)$/i.test(s) ? s : `${s}Z`)
  return isNaN(t) ? null : t
}
const num = (v: unknown): number | null => { if (v == null || v === '') return null; const n = Number(v); return isFinite(n) ? n : null }

function places(wp: unknown): { label: string }[] {
  let list: unknown = wp
  if (typeof wp === 'string') { try { list = JSON.parse(wp) } catch { list = [] } }
  if (!Array.isArray(list)) return []
  return list.map((w: any) => ({ label: String(w?.place_name || w?.area_name || String(w?.address ?? w?.address_text ?? '').split(',')[0] || '').trim() }))
}

export function rideState(status: string | null | undefined, at: number, noShow: boolean, now: number): RideState {
  const s = String(status ?? '').toLowerCase()
  if (s === 'no_show') return 'no_show'
  if (DEAD.includes(s)) return noShow ? 'no_show' : 'cancelled'
  if (s === 'completed') return 'completed'
  if (ON_ROAD.includes(s)) return 'on_road'
  return at + GRACE_MS < now ? 'not_closed' : 'coming'
}

/** A booking row → a ride of the page. noShow: its id has a 'no_show_closed' incident. */
export function toRide(b: RawRide, noShow: boolean, now: number): Ride {
  const at = new Date(b.scheduled_for).getTime()
  const p = dubaiParts(at)
  const pl = places(b.waypoints)
  const state = rideState(b.status, at, noShow, now)
  const finished = state === 'completed' || state === 'cancelled' || state === 'no_show'
  const charged = finished ? num(b.rides_deducted) ?? 0 : 0
  const driven = state === 'completed' ? num(b.km_actual) ?? 0 : 0
  const planned = num(b.estimated_km) ?? num(b.km_estimated)
  return {
    id: String(b.id), ref: String(b.booking_ref ?? ''), at, day: p.ymd, time: hhmm(at), minutes: p.minutes,
    customerId: b.subscriber_id ? String(b.subscriber_id) : null, driverId: b.driver_id ? String(b.driver_id) : null,
    from: pl[0]?.label || '—', to: pl.length > 1 ? pl[pl.length - 1].label || '—' : '—', stops: Math.max(0, pl.length - 2),
    commute: String(b.group_ref ?? '').toUpperCase().startsWith('RS'), state,
    tokens: finished ? charged : num(b.rides_declared),
    charged,
    km: state === 'completed' ? (num(b.km_actual) != null ? driven : planned) : finished ? null : planned,
    driven,
    arrived: utcTime(b.arrived_at),
    rating: (() => { const n = num(b.customer_rating); return n != null && n >= 1 && n <= 5 ? n : null })(),
    feedback: String(b.customer_feedback ?? '').trim() || null,
    raw: b,
  }
}

// ─── the period ──────────────────────────────────────────────
const pad = (n: number) => String(n).padStart(2, '0')
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const addDays = (d: string, n: number): string => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)).toISOString().slice(0, 10)
const lastOfMonth = (y: number, m: number): string => `${y}-${pad(m)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`
export const validDay = (d: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(`${d}T00:00:00Z`).getTime()) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d)
export const dayCount = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1
export const showDay = (d: string): string => `${d.slice(8, 10)} ${MON[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`
export const showMonth = (ym: string): string => `${MON[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`

export type Preset = 'today' | 'week' | 'month' | 'last_month' | 'year'
export const PRESETS: { key: Preset; label: string }[] = [
  { key: 'today', label: 'Today' }, { key: 'week', label: 'This week' }, { key: 'month', label: 'This month' }, { key: 'last_month', label: 'Last month' }, { key: 'year', label: 'This year' },
]
export interface Period { from: string; to: string }          // both days included, Dubai
export function presetPeriod(k: Preset, now: number = Date.now()): Period {
  const p = dubaiParts(now), y = +p.ymd.slice(0, 4), m = +p.ymd.slice(5, 7)
  if (k === 'today') return { from: p.ymd, to: p.ymd }
  if (k === 'week') { const mon = addDays(p.ymd, -((p.dow + 6) % 7)); return { from: mon, to: addDays(mon, 6) } }
  if (k === 'month') return { from: `${y}-${pad(m)}-01`, to: lastOfMonth(y, m) }
  if (k === 'last_month') { const ly = m === 1 ? y - 1 : y, lm = m === 1 ? 12 : m - 1; return { from: `${ly}-${pad(lm)}-01`, to: lastOfMonth(ly, lm) } }
  return { from: `${y}-01-01`, to: `${y}-12-31` }
}
/** A year, or one month of it (month 1–12; 0 = the whole year). */
export const yearMonthPeriod = (y: number, m: number): Period => (m ? { from: `${y}-${pad(m)}-01`, to: lastOfMonth(y, m) } : { from: `${y}-01-01`, to: `${y}-12-31` })
/** Which year / month the period is exactly, for the two pickers ('' = neither). */
export function periodYearMonth(p: Period): { year: string; month: string } {
  const y = +p.from.slice(0, 4)
  if (p.from === `${y}-01-01` && p.to === `${y}-12-31`) return { year: String(y), month: '0' }
  const m = +p.from.slice(5, 7)
  if (p.from === `${y}-${pad(m)}-01` && p.to === lastOfMonth(y, m)) return { year: String(y), month: String(m) }
  return { year: p.from.slice(0, 4) === p.to.slice(0, 4) ? String(y) : '', month: '' }
}
/** The instants a period covers: [fromISO, toISO) */
export const periodRange = (p: Period): { fromISO: string; toISO: string } => ({
  fromISO: new Date(dubaiTime(p.from, '00:00')).toISOString(), toISO: new Date(dubaiTime(addDays(p.to, 1), '00:00')).toISOString(),
})

// ─── the other choices ───────────────────────────────────────
export type TimeOfDay = 'all' | 'morning' | 'afternoon' | 'evening'
export const TIMES: { key: TimeOfDay; label: string }[] = [{ key: 'all', label: 'All day' }, { key: 'morning', label: 'Morning' }, { key: 'afternoon', label: 'Afternoon' }, { key: 'evening', label: 'Evening' }]
/** By the clock, weekends too: Morning before 11:30 · Afternoon 11:30–16:45 · Evening from 16:45 (the DCM blocks). */
export const timeOf = (minutes: number): Exclude<TimeOfDay, 'all'> => (minutes < 11 * 60 + 30 ? 'morning' : minutes < 16 * 60 + 45 ? 'afternoon' : 'evening')
export type RideType = 'all' | 'commute' | 'on_demand'
export interface Filters { customerId: string | null; driverId: string | null; time: TimeOfDay; type: RideType; state: 'all' | RideState | 'low_rating' }
export const NO_FILTERS: Filters = { customerId: null, driverId: null, time: 'all', type: 'all', state: 'all' }
export const NO_DRIVER = 'none'       // driver filter value: rides that have no driver

export function applyFilters(rides: Ride[], f: Filters): Ride[] {
  return rides.filter(r =>
    (!f.customerId || r.customerId === f.customerId) &&
    (!f.driverId || (f.driverId === NO_DRIVER ? !r.driverId : r.driverId === f.driverId)) &&
    (f.time === 'all' || timeOf(r.minutes) === f.time) &&
    (f.type === 'all' || (f.type === 'commute') === r.commute) &&
    (f.state === 'all' || (f.state === 'low_rating' ? isLow(r) : r.state === f.state)))
}

// ─── totals and summaries ────────────────────────────────────
export interface Totals { rides: number; tokens: number; km: number; by: Record<RideState, number>; rating: number | null; ratings: number; low: number }
const round1 = (n: number) => Math.round(n * 10) / 10
export function totalsOf(rides: Ride[]): Totals {
  const by = { completed: 0, coming: 0, on_road: 0, cancelled: 0, no_show: 0, not_closed: 0 } as Record<RideState, number>
  let tokens = 0, km = 0, stars = 0, ratings = 0, low = 0
  for (const r of rides) {
    by[r.state]++; tokens += r.charged; km += r.driven
    if (r.rating != null) { stars += r.rating; ratings++; if (isLow(r)) low++ }
  }
  return { rides: rides.length, tokens: round1(tokens), km: Math.round(km), by, rating: ratings ? Math.round((stars / ratings) * 10) / 10 : null, ratings, low }
}

export type GroupBy = 'rides' | 'customer' | 'driver' | 'day' | 'month'
export const GROUPS: { key: GroupBy; label: string }[] = [{ key: 'rides', label: 'Rides' }, { key: 'customer', label: 'By customer' }, { key: 'driver', label: 'By driver' }, { key: 'day', label: 'By day' }, { key: 'month', label: 'By month' }]
export interface SummaryLine { key: string; totals: Totals }
/** The rides added up per customer / driver / day / month. Days and months newest first; people by number of rides. */
export function summarize(rides: Ride[], by: Exclude<GroupBy, 'rides'>): SummaryLine[] {
  const m = new Map<string, Ride[]>()
  for (const r of rides) {
    const k = by === 'customer' ? r.customerId ?? '' : by === 'driver' ? r.driverId ?? NO_DRIVER : by === 'day' ? r.day : r.day.slice(0, 7)
    const a = m.get(k); if (a) a.push(r); else m.set(k, [r])
  }
  const lines = [...m.entries()].map(([key, list]) => ({ key, totals: totalsOf(list) }))
  return by === 'day' || by === 'month' ? lines.sort((a, b) => b.key.localeCompare(a.key)) : lines.sort((a, b) => b.totals.rides - a.totals.rides || a.key.localeCompare(b.key))
}

// ─── the download (opens in Excel) ───────────────────────────
const cell = (v: unknown): string => {
  let s = v == null ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`          // never a formula when the file is opened in Excel
  return `"${s.replace(/"/g, '""')}"`
}
export const toCsv = (header: string[], rows: unknown[][]): string => '\ufeff' + [header, ...rows].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n'

export interface Names { customer: (id: string | null) => { name: string; gozyId: string; pkg: string; phone?: string }; driver: (id: string | null) => string; driverPhone?: (id: string | null) => string }
export function ridesCsv(rides: Ride[], n: Names): string {
  return toCsv(['Date', 'Time', 'Ref No.', 'Customer', 'Gozy ID', 'Driver', 'From', 'To', 'Stops', 'Type', 'Tokens', 'Km', 'Status'],
    rides.map(r => { const c = n.customer(r.customerId); return [r.day, r.time, r.ref, c.name, c.gozyId, n.driver(r.driverId), r.from, r.to, r.stops, r.commute ? 'Commute' : 'On demand', r.tokens ?? '', r.km ?? '', STATE[r.state].label] }))
}
export function summaryCsv(lines: SummaryLine[], by: Exclude<GroupBy, 'rides'>, total: Totals, n: Names): string {
  const nums = (t: Totals) => [t.rides, t.by.completed, t.by.coming, t.by.on_road, t.by.cancelled, t.by.no_show, t.by.not_closed, t.tokens, t.km]
  const head = by === 'customer' ? ['Customer', 'Gozy ID', 'Package'] : by === 'driver' ? ['Driver'] : by === 'day' ? ['Date'] : ['Month']
  const first = (k: string): unknown[] => { if (by === 'customer') { const c = n.customer(k || null); return [c.name, c.gozyId, c.pkg] } return [by === 'driver' ? n.driver(k === NO_DRIVER ? null : k) : k] }
  return toCsv([...head, 'Rides', 'Completed', 'Coming', 'On the road', 'Cancelled', 'No-show', 'Not closed', 'Tokens used', 'Km driven'],
    [...lines.map(l => [...first(l.key), ...nums(l.totals)]), [...head.map((_h, i) => (i === 0 ? 'TOTAL' : '')), ...nums(total)]])
}
export function fileName(p: Period, by: GroupBy, customer?: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')
  return `Gozy_rides_${p.from}_to_${p.to}${by === 'rides' ? '' : `_by_${by}`}${customer ? `_${safe(customer)}` : ''}.csv`
}

// ─── Performance page (task 10.3, approved by AK 21 Nov 2026) ─
export type PerfPreset = 'week' | 'month' | 'last_month' | 'year'
export const PERF_PRESETS: { key: PerfPreset; label: string }[] = [
  { key: 'week', label: 'This week' }, { key: 'month', label: 'This month' }, { key: 'last_month', label: 'Last month' }, { key: 'year', label: 'This year' },
]
/**
 * The period and the one it is compared with — always the same number of days, so the
 * change is fair: this month 1–21 Nov vs 1–21 Oct, this week Mon–today vs last Mon–same day.
 */
export function perfPeriods(k: PerfPreset, now: number = Date.now()): { cur: Period; prev: Period; vs: string } {
  const p = dubaiParts(now), today = p.ymd, y = +today.slice(0, 4), m = +today.slice(5, 7), d = +today.slice(8, 10)
  const clampDay = (yy: number, mm: number, dd: number) => `${yy}-${pad(mm)}-${pad(Math.min(dd, +lastOfMonth(yy, mm).slice(8, 10)))}`
  if (k === 'week') {
    const mon = addDays(today, -((p.dow + 6) % 7))
    return { cur: { from: mon, to: today }, prev: { from: addDays(mon, -7), to: addDays(today, -7) }, vs: 'vs the same days last week' }
  }
  if (k === 'month') {
    const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1
    return { cur: { from: `${y}-${pad(m)}-01`, to: today }, prev: { from: `${py}-${pad(pm)}-01`, to: clampDay(py, pm, d) }, vs: 'vs the same days last month' }
  }
  if (k === 'last_month') {
    const cur = presetPeriod('last_month', now), ly = +cur.from.slice(0, 4), lm = +cur.from.slice(5, 7)
    const py = lm === 1 ? ly - 1 : ly, pm = lm === 1 ? 12 : lm - 1
    return { cur, prev: { from: `${py}-${pad(pm)}-01`, to: lastOfMonth(py, pm) }, vs: 'vs the month before' }
  }
  return { cur: { from: `${y}-01-01`, to: today }, prev: { from: `${y - 1}-01-01`, to: clampDay(y - 1, m, d) }, vs: 'vs the same days last year' }
}

export interface PerfStats {
  done: number                 // rides completed
  judged: number; onTime: number; onTimePct: number | null   // on time = "I have arrived" pressed at or before the pickup time
  cancelled: number; noShow: number; lost: number; lostPct: number | null   // lost = cancelled + no-show, % of (done + lost)
  tokens: number               // tokens customers were charged
  rating: number | null; ratings: number
  riders: number               // customers with at least one completed ride
}
export function perfStats(rides: Ride[]): PerfStats {
  let done = 0, judged = 0, onTime = 0, cancelled = 0, noShow = 0, tokens = 0, stars = 0, ratings = 0
  const riders = new Set<string>()
  for (const r of rides) {
    tokens += r.charged
    if (r.state === 'cancelled') cancelled++
    if (r.state === 'no_show') noShow++
    if (r.state !== 'completed') continue
    done++
    if (r.customerId) riders.add(r.customerId)
    if (r.arrived != null) { judged++; if (r.arrived <= r.at) onTime++ }
    if (r.rating != null) { stars += r.rating; ratings++ }
  }
  const lost = cancelled + noShow
  return {
    done, judged, onTime, onTimePct: judged ? Math.round((onTime / judged) * 100) : null,
    cancelled, noShow, lost, lostPct: done + lost ? Math.round((lost / (done + lost)) * 100) : null,
    tokens: round1(tokens), rating: ratings ? Math.round((stars / ratings) * 10) / 10 : null, ratings, riders: riders.size,
  }
}
/** The change vs the period before: a % for counts, points for a %, plain for the rating. null = nothing to compare. */
export function change(cur: number | null, prev: number | null, kind: 'pct' | 'points' | 'plain'): number | null {
  if (cur == null || prev == null) return null
  if (kind === 'pct') return prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null
  return Math.round((cur - prev) * 10) / 10
}

export interface DriverPerf { id: string; done: number; judged: number; onTimePct: number | null; noShows: number; rating: number | null; ratings: number }
/** One line per driver who had a completed or no-show ride in the period; most rides first. */
export function driverPerf(rides: Ride[]): DriverPerf[] {
  const m = new Map<string, Ride[]>()
  for (const r of rides) if (r.driverId && (r.state === 'completed' || r.state === 'no_show')) { const a = m.get(r.driverId); if (a) a.push(r); else m.set(r.driverId, [r]) }
  return [...m.entries()].map(([id, list]) => {
    const s = perfStats(list)
    return { id, done: s.done, judged: s.judged, onTimePct: s.onTimePct, noShows: s.noShow, rating: s.rating, ratings: s.ratings }
  }).sort((a, b) => b.done - a.done || a.id.localeCompare(b.id))
}

// ─── the ride log: every point with its times (click a ride · the full download) ─
export interface ChangeRow { booking_id: string; kind: string | null; state: string | null; place?: Record<string, unknown> | null; applied_at: string | null; created_at: string | null }
const CHANGE_WORD: Record<string, string> = { stop: 'added a stop', remove: 'removed a stop', address: 'changed an address' }
export interface LogPoint { kind: 'pickup' | 'stop' | 'dropoff'; n?: number; place: string; address: string; planned: number | null; arrived: number | null; left: number | null }
export interface RideLog {
  points: LogPoint[]
  onTheWay: number | null       // driver pressed "On the way"
  lateMin: number | null        // minutes after the pickup time he arrived (0 = at or before it = on time); null = no arrival
  waitedMin: number | null      // pickup: arrived → customer in the car
  inCar: { from: number; to: number; min: number } | null
  changes: { at: number | null; text: string; failed: boolean }[]
}
const msTs = (v: string | null | undefined) => utcTime(v)
/** The ride log from the booking row, its stops rows and its in-ride changes. */
export function rideLog(r: Ride, stops: StopRow[] = [], changes: ChangeRow[] = []): RideLog {
  const b = r.raw
  const j = buildJourney({ ...b, status: String(b.status ?? '') } as unknown as Booking, stops)
  let wps: any[] = []
  try { const w = typeof b.waypoints === 'string' ? JSON.parse(b.waypoints) : b.waypoints; wps = Array.isArray(w) ? w : [] } catch { wps = [] }
  const points: LogPoint[] = j.points.map((p, i) => {
    const w = wps[i] ?? {}
    const full = String(w.address ?? w.address_text ?? p.address ?? '').trim()
    return { kind: p.kind, n: p.n, place: p.label, address: full && full !== p.label ? full : '', planned: p.plannedAt, arrived: p.arrivedAt, left: p.kind === 'dropoff' ? null : p.leftAt }
  })
  const arrived = msTs(b.arrived_at), started = msTs(b.journey_started_at), ended = msTs(b.completed_at)
  return {
    points,
    onTheWay: msTs(b.en_route_at),
    lateMin: arrived == null ? null : arrived > r.at ? Math.max(1, Math.ceil((arrived - r.at) / 60000)) : 0,   // after the pickup time = late (AK's rule), even by seconds
    waitedMin: arrived != null && started != null && started >= arrived ? Math.round((started - arrived) / 60000) : null,
    inCar: started != null && ended != null && ended >= started ? { from: started, to: ended, min: Math.round((ended - started) / 60000) } : null,
    changes: changes.filter(c => ['applied', 'failed', 'applying'].includes(String(c.state)))
      .sort((a, c) => String(a.applied_at ?? a.created_at).localeCompare(String(c.applied_at ?? c.created_at)))
      .map(c => ({ at: msTs(c.applied_at) ?? msTs(c.created_at), text: CHANGE_WORD[String(c.kind)] ?? 'changed the route', failed: c.state === 'failed' })),
  }
}
const t = (ms: number | null | undefined): string => (ms == null ? '' : clock(ms))
const dayTime = (ms: number | null): string => { if (ms == null) return ''; const p = dubaiParts(ms); return `${p.ymd} ${clock(ms)}` }

/** The full download: one line per ride with every address and time. Stop columns repeat for the most stops in the list. */
export function ridesFullCsv(rides: Ride[], n: Names, stopsBy: Record<string, StopRow[]>, changesBy: Record<string, ChangeRow[]>): string {
  const logs = rides.map(r => rideLog(r, stopsBy[r.id] ?? [], changesBy[r.id] ?? []))
  const maxStops = Math.max(0, ...logs.map(l => l.points.filter(p => p.kind === 'stop').length))
  const stopHead: string[] = []
  for (let i = 1; i <= maxStops; i++) stopHead.push(`Stop ${i}`, `Stop ${i} address`, `Stop ${i} arrived`, `Stop ${i} left`)
  const head = ['Date', 'Pickup time', 'Ref No.', 'Customer', 'Gozy ID', 'Customer phone', 'Driver', 'Driver phone', 'Type', 'Status',
    'Pickup', 'Pickup address', 'Driver on the way', 'Driver arrived', 'Minutes late', 'Customer in car', 'Waited (min)',
    ...stopHead, 'Drop-off', 'Drop-off address', 'Ride ended', 'Minutes in car', 'Km', 'Tokens', 'Rating', 'Customer comment', 'Rated at', 'Changes during the ride']
  const rows = rides.map((r, i) => {
    const l = logs[i], c = n.customer(r.customerId)
    const pick = l.points.find(p => p.kind === 'pickup'), drop = l.points.find(p => p.kind === 'dropoff')
    const stops = l.points.filter(p => p.kind === 'stop')
    const sc: unknown[] = []
    for (let k = 0; k < maxStops; k++) { const s = stops[k]; sc.push(s?.place ?? '', s?.address ?? '', t(s?.arrived), t(s?.left)) }
    return [r.day, r.time, r.ref, c.name, c.gozyId, c.phone ?? '', n.driver(r.driverId), n.driverPhone?.(r.driverId) ?? '', r.commute ? 'Commute' : 'On demand', STATE[r.state].label,
      pick?.place ?? '', pick?.address ?? '', t(l.onTheWay), t(pick?.arrived), l.lateMin ?? '', t(pick?.left), l.waitedMin ?? '',
      ...sc, drop?.place ?? '', drop?.address ?? '', t(drop?.arrived), l.inCar?.min ?? '', r.km ?? '', r.tokens ?? '',
      r.rating ?? '', r.feedback ?? '', dayTime(utcTime(r.raw.rated_at)), l.changes.map(x => `${t(x.at)} ${x.text}${x.failed ? ' (failed)' : ''}`).join('; ')]
  })
  return toCsv(head, rows)
}
