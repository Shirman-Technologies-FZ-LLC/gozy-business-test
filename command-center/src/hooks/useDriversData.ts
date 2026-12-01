// ============================================================
// GOZY — Drivers page data: every driver, where he is now, his shifts today,
// his app, his documents (22 Nov 2026, AK). Read only.
//
// Shifts: the same rule as DCM — each driver's latest defined week on or before
// this Monday; no week defined = no shifts entered (the planner may use him any time).
// Refreshed every 30 s.
// ============================================================

import { useEffect, useState, useCallback, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { Driver } from '../types'
import { dubaiParts } from '../lib/dcmRules'
import { mondayOf, addDays, isOff, shiftsOn, weekendRangeOn, dayLabel, DAY_SHORT, type ShiftRow, type DayOffRow, type WeekShiftRow } from './useDcmData'
import { DRide, Doc, DriverNow, ShiftDay, docsOf, driverNow, nextRide, ridesToday, worstDoc } from '../lib/driverRegister'

export interface DriverRow extends Driver { auth_user_id?: string | null; last_seen_at?: string | null }
export interface DriverView {
  d: DriverRow
  now: DriverNow
  day: ShiftDay
  rides: DRide[]                 // his rides from 12 h ago to the end of tomorrow
  today: number                  // rides today (not cancelled)
  next: DRide | null
  seenAgoMs: number | null       // app last reported (null = never)
  silent: boolean                // working now (on shift / on a ride) but the app has not reported for 10 min
  phones: number | null          // phones registered for push (null = could not be read)
  docs: Doc[]
  worst: Doc | null
}
/** Kept for the old name used elsewhere. */
export type DriverWithRideStatus = DriverRow

export const SILENT_MS = 10 * 60_000      // the Command map's "no signal" (GPS_LOST_MS)
const POLL_MS = 30_000
const RIDE_COLS = 'id,driver_id,status,scheduled_for,en_route_at,arrived_at,journey_started_at,completed_at,group_ref,booking_ref,subscribers(name)'

export function useDriversData() {
  const [views, setViews] = useState<DriverView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [warn, setWarn] = useState<string | null>(null)      // something secondary could not be read
  const seq = useRef(0)

  const load = useCallback(async () => {
    const me = ++seq.current
    const now = Date.now()
    const p = dubaiParts(now)
    const monday = mondayOf(p.ymd)
    const from = new Date(now - 12 * 3600_000).toISOString()
    const to = `${addDays(p.ymd, 2)}T00:00:00+04:00`
    try {
      const rideQ = (cols: string) => supabase.from('bookings').select(cols).not('driver_id', 'is', null).gte('scheduled_for', from).lt('scheduled_for', to).limit(5000)
      const [dRes, bRes0, wkRes, shRes, offRes, devRes] = await Promise.all([
        supabase.from('drivers').select('*').order('name'),
        rideQ(RIDE_COLS),
        supabase.from('driver_week').select('driver_id,week_start'),
        supabase.from('driver_shifts').select('*'),
        supabase.from('driver_days_off').select('id,driver_id,date_from,date_to,weekday,note'),
        supabase.from('driver_devices').select('driver_id'),
      ])
      if (me !== seq.current) return
      if (dRes.error) throw new Error(dRes.error.message)
      let bRes = bRes0
      if (bRes.error) bRes = await rideQ('*, subscribers(name)')                      // a column with another name → whole rows
      if (me !== seq.current) return
      const problems: string[] = []
      if (bRes.error) problems.push(`rides: ${bRes.error.message}`)
      if (wkRes.error || shRes.error || offRes.error) problems.push('DCM shifts could not be read — shifts and day off are not shown')
      const shiftsOk = !wkRes.error && !shRes.error && !offRes.error

      // shifts that count this week (as DCM)
      const weekOf = new Map<string, string>()
      for (const w of (wkRes.data ?? []) as { driver_id: string; week_start: string }[]) if (w.week_start <= monday && (weekOf.get(w.driver_id) ?? '') < w.week_start) weekOf.set(w.driver_id, w.week_start)
      const shifts: ShiftRow[] = ((shRes.data ?? []) as WeekShiftRow[]).filter(s => weekOf.get(s.driver_id) === s.week_start)
        .map(s => ({ driver_id: s.driver_id, weekday: s.weekday, shift: s.shift, from_min: s.from_min ?? null, to_min: s.to_min ?? null }))
      const daysOff = (offRes.data ?? []) as DayOffRow[]
      const phones = new Map<string, number>()
      for (const r of (devRes.data ?? []) as { driver_id: string }[]) phones.set(r.driver_id, (phones.get(r.driver_id) ?? 0) + 1)
      const rides = ((bRes.data ?? []) as any[]).map(r => ({ ...r, customer: r.subscribers?.name ?? null })) as DRide[]
      const weekendDay = p.dow === 0 || p.dow === 6

      const out: DriverView[] = ((dRes.data ?? []) as DriverRow[]).map(d => {
        const day: ShiftDay = shiftsOk
          ? { rostered: weekOf.has(d.id), shifts: shiftsOn(shifts, d.id, p.dow), weekend: weekendRangeOn(shifts, d.id, p.dow), off: isOff(daysOff, d.id, p.ymd), weekendDay }
          : { rostered: false, shifts: [], weekend: null, off: false, weekendDay }
        let backOn: string | null = null
        if (day.off) {
          const o = daysOff.find(x => x.driver_id === d.id && (x.weekday != null ? x.weekday === p.dow : !!x.date_from && !!x.date_to && p.ymd >= x.date_from && p.ymd <= x.date_to))
          backOn = o?.weekday != null ? `(every ${DAY_SHORT[o.weekday]})` : o?.date_to ? dayLabel(addDays(o.date_to, 1)) : null
        }
        const mine = rides.filter(r => r.driver_id === d.id)
        const nowInfo = driverNow(d.status, mine, day, now, backOn)
        const seen = d.last_seen_at ? Date.parse(String(d.last_seen_at)) : NaN
        const seenAgoMs = isNaN(seen) ? null : Math.max(0, now - seen)
        const working = nowInfo.key === 'on_ride' || nowInfo.key === 'on_shift'
        const docs = docsOf(d.register, p.ymd)
        return {
          d, now: nowInfo, day, rides: mine, today: ridesToday(mine, now), next: nextRide(mine, now),
          seenAgoMs, silent: working && (seenAgoMs == null || seenAgoMs > SILENT_MS),
          phones: devRes.error ? null : phones.get(d.id) ?? 0, docs, worst: worstDoc(docs),
        }
      })
      setViews(out); setError(null); setWarn(problems.length ? problems.join(' · ') : null)
    } catch (err) {
      if (me !== seq.current) return
      setViews([])                                                   // no invented drivers
      setError(err instanceof Error ? err.message : 'Could not load drivers')
    } finally {
      if (me === seq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const t = setInterval(() => { void load() }, POLL_MS)
    return () => clearInterval(t)
  }, [load])

  return { views, loading, error, warn, reload: load }
}

/** His coming rides (for the Pause / Left Gozy check) and any ride he is on now. Read only. */
export async function loadComingRides(driverId: string): Promise<DRide[]> {
  const from = new Date(Date.now() - 12 * 3600_000).toISOString()
  const q = (cols: string) => supabase.from('bookings').select(cols).eq('driver_id', driverId).gte('scheduled_for', from).limit(2000)
  let res = await q(RIDE_COLS)
  if (res.error) res = await q('*, subscribers(name)')
  if (res.error) throw new Error(res.error.message)
  return ((res.data ?? []) as any[]).map(r => ({ ...r, customer: r.subscribers?.name ?? null })) as DRide[]
}
