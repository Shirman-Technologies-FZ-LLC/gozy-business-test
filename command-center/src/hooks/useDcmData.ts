// ============================================================
// GOZY — DCM data: one load for the four DCM pages   (NEW, 12 Nov 2026)
// File: gozy-ops/src/hooks/useDcmData.ts
//
// Reads Supabase only (ops login). Everything the pages show is worked out
// from these rows with lib/dcmRules.ts — the same rules the planner uses.
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { pointLabel } from '../lib/journey'
import {
  dubaiParts, dubaiTime, rulesFromSettings, shiftOf, MIN,
  type Drive, type Rules, type Shift,
} from '../lib/dcmRules'
import { moneyFromSettings, type Money } from '../lib/dcmMoney'

export const OPEN_STATUS = ['pending', 'scheduled', 'assigned', 'confirmed']
const DEAD_STATUS = ['cancelled', 'reset', 'no_show']

export interface DcmDriver {
  id: string; name: string; phone: string | null; plate: string | null
  active: boolean; baseCluster: number | null; swapsWeekly: boolean
}
export interface ShiftRow { driver_id: string; weekday: number; shift: Shift; from_min?: number | null; to_min?: number | null }   // from / to: Sat-Sun time range (17_dcm_weekend.sql)
export interface WeekShiftRow extends ShiftRow { week_start: string }
export interface DayOffRow { id: string; driver_id: string; date_from: string | null; date_to: string | null; weekday: number | null; note: string | null }
export interface DcmRide {
  id: string; ref: string; groupRef: string | null; commute: boolean
  subscriberId: string; customer: string; phone: string | null; mainDriverId: string | null
  driverId: string | null; status: string
  at: number; bookedAt: number | null; ymd: string; shift: Shift
  from: number | null; to: number | null; stops: number
  fromName: string; toName: string; points: string[]
  pinned: boolean; hold: boolean; ghost: boolean; planReason: string | null
  open: boolean; movable: boolean; done: boolean
  tokens: number | null; km: number | null
}
export interface MonthRide { driverId: string | null; at: number; shift: Shift; status: string; km: number | null }

export interface DcmData {
  loading: boolean; error: string | null; sqlMissing: boolean; weeksMissing: boolean; version: number
  /** 17_dcm_weekend.sql has run (driver_shifts has the weekend time columns). */
  weekendRanges: boolean
  settings: Record<string, string>; rules: Rules; money: Money
  drivers: DcmDriver[]; daysOff: DayOffRow[]
  /** The shifts that count in the week being looked at (each driver's latest defined week on or before it). */
  shifts: ShiftRow[]
  /** Drivers who have a week defined (the others work in every shift). */
  rostered: Set<string>
  /** driver → the Monday of the week his shifts come from. */
  shiftWeek: Map<string, string>
  allShifts: WeekShiftRow[]; weeks: Array<{ driver_id: string; week_start: string }>
  rides: DcmRide[]; monthRides: MonthRide[]; missed: Record<string, number>
  clusters: Map<number, string>; drive: Drive<number>
  customers: number
  weekStart: string; days: string[]; month: string
  setWeekStart: (ymd: string) => void
  reload: () => Promise<void>
}

// ── dates (Dubai) ────────────────────────────────────────────
export const todayYmd = (): string => dubaiParts(Date.now()).ymd
export function addDays(ymd: string, n: number): string { return dubaiParts(dubaiTime(ymd, '12:00') + n * 86400_000).ymd }
/** The Monday of the week this day is in. */
export function mondayOf(ymd: string): string { const dow = dubaiParts(dubaiTime(ymd, '12:00')).dow; return addDays(ymd, -((dow + 6) % 7)) }
export const dowOf = (ymd: string): number => dubaiParts(dubaiTime(ymd, '12:00')).dow
export const DAY_NAME = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function dayLabel(ymd: string): string { const [, m, d] = ymd.split('-').map(Number); return `${DAY_SHORT[dowOf(ymd)]} ${d} ${MONTH_SHORT[m - 1]}` }
/** Is this driver off on this date? (same rule as gozy_driver_is_off) */
export function isOff(daysOff: DayOffRow[], driverId: string, ymd: string): boolean {
  const dow = dowOf(ymd)
  return daysOff.some(o => o.driver_id === driverId && (o.weekday != null ? o.weekday === dow : (!!o.date_from && !!o.date_to && ymd >= o.date_from && ymd <= o.date_to)))
}

// every row, not only the first 1000
async function all<T = any>(make: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<{ rows: T[]; error: string | null }> {
  const rows: T[] = []
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await make(from, from + 999)
    if (error) return { rows, error: error.message }
    rows.push(...(data ?? []))
    if ((data ?? []).length < 1000) break
  }
  return { rows, error: null }
}
const num = (v: unknown): number | null => { const n = Number(v); return v != null && v !== '' && isFinite(n) ? n : null }

function toRide(b: any, booked: Map<string, number>): DcmRide {
  let wps: Record<string, unknown>[] = []
  try { const p = typeof b.waypoints === 'string' ? JSON.parse(b.waypoints || '[]') : (b.waypoints ?? []); if (Array.isArray(p)) wps = p } catch { /* no route */ }
  const at = new Date(b.scheduled_for).getTime()
  const status = String(b.status ?? '')
  const open = OPEN_STATUS.includes(status)
  const groupRef = b.group_ref ? String(b.group_ref) : null
  return {
    id: String(b.id), ref: String(b.booking_ref ?? ''), groupRef, commute: !!groupRef && groupRef.toUpperCase().startsWith('RS'),
    subscriberId: String(b.subscriber_id ?? ''), customer: String(b.subscribers?.name ?? 'Customer'), phone: b.subscribers?.phone ?? null,
    mainDriverId: b.subscribers?.main_driver_id ?? null,
    driverId: b.driver_id ?? null, status,
    at, bookedAt: b.occurrence_id && booked.has(String(b.occurrence_id)) ? booked.get(String(b.occurrence_id))! : null,
    ymd: dubaiParts(at).ymd, shift: shiftOf(at),
    from: num(b.pickup_cluster_id), to: num(b.dropoff_cluster_id), stops: Math.max(0, wps.length - 2),
    fromName: wps.length ? pointLabel(wps[0]) : '—', toName: wps.length ? pointLabel(wps[wps.length - 1]) : '—',
    points: wps.map(w => String(w.address ?? w.place_name ?? '').trim()).filter(Boolean),
    pinned: b.plan_reason === 'ops' && !!b.driver_id, hold: b.plan_reason === 'hold' && !b.driver_id, ghost: b.plan_reason === 'none' && !!b.driver_id && open, planReason: b.plan_reason ?? null,
    open, movable: open && at > Date.now() + MIN, done: status === 'completed',
    tokens: num(b.rides_declared), km: num(b.estimated_km),
  }
}

export function useDcmData(): DcmData {
  const [weekStart, setWeekStart] = useState<string>(() => mondayOf(todayYmd()))
  const [state, setState] = useState<Omit<DcmData, 'setWeekStart' | 'reload' | 'weekStart' | 'days' | 'rules' | 'money' | 'drive' | 'month' | 'shifts' | 'rostered' | 'shiftWeek'>>({
    loading: true, error: null, sqlMissing: false, weeksMissing: false, weekendRanges: false, version: 0, settings: {}, drivers: [], allShifts: [], weeks: [], daysOff: [], rides: [], monthRides: [], missed: {},
    clusters: new Map(), customers: 0,
  })
  const dist = useRef<Map<string, number>>(new Map())
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart])
  const month = `${todayYmd().slice(0, 7)}-01`
  const seq = useRef(0)

  const reload = useCallback(async () => {
    const mine = ++seq.current
    const from = `${weekStart}T00:00:00+04:00`
    const to = `${addDays(weekStart, 7)}T00:00:00+04:00`
    const mFrom = `${month}T00:00:00+04:00`
    const [y, m] = month.split('-').map(Number)
    const mTo = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01T00:00:00+04:00`
    try {
      const [sRes, dRes, shRes, offRes, bRes, cRes, xRes, subRes, mRes, pmRes, ddRes, wkRes, wrRes] = await Promise.all([
        supabase.from('gozy_settings').select('key,value'),
        supabase.from('drivers').select('*').order('name'),
        supabase.from('driver_shifts').select('*'),
        supabase.from('driver_days_off').select('id,driver_id,date_from,date_to,weekday,note'),
        all((a, b) => supabase.from('bookings').select('*, subscribers(name,phone,main_driver_id)').gte('scheduled_for', from).lt('scheduled_for', to).order('scheduled_for').range(a, b)),
        supabase.from('gozy_clusters').select('cluster_id,cluster_name'),
        dist.current.size ? Promise.resolve({ rows: [] as any[], error: null }) : all((a, b) => supabase.from('gozy_cluster_distances').select('from_cluster_id,to_cluster_id,mins_normal,mins_evening_peak').range(a, b)),
        supabase.from('subscribers').select('id', { count: 'exact', head: true }).eq('status', 'active'),
        all((a, b) => supabase.from('bookings').select('driver_id,scheduled_for,status,km_actual').gte('scheduled_for', mFrom).lt('scheduled_for', mTo).order('scheduled_for').range(a, b)),
        supabase.from('pilot_month').select('driver_id,missed').eq('month', month),
        supabase.from('driver_dcm').select('driver_id,swaps_weekly'),
        supabase.from('driver_week').select('driver_id,week_start'),
        supabase.from('driver_shifts').select('from_min').limit(1),          // 17_dcm_weekend.sql run? (column there)
      ])
      if (mine !== seq.current) return
      if (dRes.error) throw new Error(dRes.error.message)
      if (bRes.error) throw new Error(bRes.error)
      const sqlMissing = !!shRes.error                                    // 15_dcm.sql not run yet
      const weeksMissing = !sqlMissing && !!wkRes.error                   // 16_dcm_weeks.sql not run yet
      for (const r of xRes.rows) { const mm = r.mins_evening_peak ?? r.mins_normal; if (mm != null) dist.current.set(`${r.from_cluster_id}-${r.to_cluster_id}`, Number(mm)) }

      // the slot each ride was booked for (the ride itself may have been moved)
      const live = bRes.rows.filter((b: any) => !DEAD_STATUS.includes(String(b.status)))
      const occIds = [...new Set(live.map((b: any) => b.occurrence_id).filter(Boolean).map(String))]
      const booked = new Map<string, number>()
      for (let i = 0; i < occIds.length; i += 150) {
        const { data } = await supabase.from('schedule_occurrences').select('id,pickup_at').in('id', occIds.slice(i, i + 150))
        for (const o of data ?? []) if (o.pickup_at) booked.set(String(o.id), new Date(o.pickup_at).getTime())
      }
      if (mine !== seq.current) return

      const swaps = new Map<string, boolean>((ddRes.data ?? []).map((r: any) => [String(r.driver_id), !!r.swaps_weekly]))
      const settings: Record<string, string> = {}
      for (const r of sRes.data ?? []) settings[String(r.key)] = String(r.value ?? '')
      const missed: Record<string, number> = {}
      for (const r of pmRes.data ?? []) missed[String(r.driver_id)] = Number(r.missed) || 0

      setState(prev => ({
        loading: false, error: sRes.error ? `Settings not readable: ${sRes.error.message}` : null, sqlMissing, weeksMissing, weekendRanges: !wrRes.error, version: prev.version + 1,
        settings,
        drivers: (dRes.data ?? []).map((d: any): DcmDriver => ({
          id: String(d.id), name: String(d.name ?? 'Driver') + (d.status === 'removed' ? ' (removed)' : ''), phone: d.status === 'removed' ? null : d.phone ?? null, plate: d.vehicle_plate ?? null,
          active: d.status === 'active', baseCluster: num(d.base_cluster_id), swapsWeekly: swaps.get(String(d.id)) ?? false,
        })),
        allShifts: weeksMissing ? [] : (shRes.data ?? []).map((r: any) => ({ driver_id: String(r.driver_id), week_start: String(r.week_start ?? '').slice(0, 10), weekday: Number(r.weekday), shift: r.shift as Shift, from_min: r.from_min ?? null, to_min: r.to_min ?? null })),
        weeks: (wkRes.data ?? []).map((r: any) => ({ driver_id: String(r.driver_id), week_start: String(r.week_start).slice(0, 10) })),
        daysOff: (offRes.data ?? []) as DayOffRow[],
        rides: live.map((b: any) => toRide(b, booked)),
        monthRides: mRes.rows.map((b: any): MonthRide => { const at = new Date(b.scheduled_for).getTime(); return { driverId: b.driver_id ?? null, at, shift: shiftOf(at), status: String(b.status), km: num(b.km_actual) } }),
        missed,
        clusters: new Map((cRes.data ?? []).map((c: any) => [Number(c.cluster_id), String(c.cluster_name ?? '')])),
        customers: subRes.count ?? 0,
      }))
    } catch (e: any) {
      if (mine !== seq.current) return
      setState(prev => ({ ...prev, loading: false, error: String(e?.message ?? 'could not load') }))
    }
  }, [weekStart, month])

  useEffect(() => { void reload() }, [reload])
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState === 'visible') void reload() }, 60_000); return () => clearInterval(t) }, [reload])

  const rules = useMemo(() => rulesFromSettings(state.settings), [state.settings])
  const money = useMemo(() => moneyFromSettings(state.settings), [state.settings])
  // drive time between two areas — unknown = 0, exactly as the planner (never moved on guesswork)
  const drive = useCallback<Drive<number>>((a, b) => (a == null || b == null) ? 0 : (dist.current.get(`${a}-${b}`) ?? 0), [state.version])   // eslint-disable-line react-hooks/exhaustive-deps

  // the shifts that count in the week on screen: each driver's latest defined week on or before it
  const { shifts, rostered, shiftWeek } = useMemo(() => {
    const shiftWeek = new Map<string, string>()
    for (const w of state.weeks) if (w.week_start <= weekStart && (shiftWeek.get(w.driver_id) ?? '') < w.week_start) shiftWeek.set(w.driver_id, w.week_start)
    const shifts: ShiftRow[] = state.allShifts.filter(s => shiftWeek.get(s.driver_id) === s.week_start).map(s => ({ driver_id: s.driver_id, weekday: s.weekday, shift: s.shift, from_min: s.from_min ?? null, to_min: s.to_min ?? null }))
    return { shifts, rostered: new Set(shiftWeek.keys()), shiftWeek }
  }, [state.weeks, state.allShifts, weekStart])

  return { ...state, shifts, rostered, shiftWeek, rules, money, drive, weekStart, days, month, setWeekStart, reload }
}

// ── shared sums the pages need ───────────────────────────────
/** Blocks a driver accepted on one weekday (0 = Sunday). */
export function shiftsOn(shifts: ShiftRow[], driverId: string, weekday: number): Shift[] {
  return shifts.filter(s => s.driver_id === driverId && s.weekday === weekday).map(s => s.shift)
}
/** His Sat / Sun time range that day ([from, to) minutes); null = no range (whole day) or not on. */
export function weekendRangeOn(shifts: ShiftRow[], driverId: string, weekday: number): [number, number] | null {
  const w = shifts.find(s => s.driver_id === driverId && s.weekday === weekday && s.shift === 'W')
  return w && w.from_min != null && w.to_min != null ? [Number(w.from_min), Number(w.to_min)] : null
}
/** Different drivers each customer has in this week. */
export function facesOf(rides: DcmRide[]): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>()
  for (const r of rides) if (r.driverId && r.commute) { const s = m.get(r.subscriberId) ?? new Set<string>(); s.add(r.driverId); m.set(r.subscriberId, s) }
  return m
}
