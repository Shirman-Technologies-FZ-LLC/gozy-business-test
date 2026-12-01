// ============================================================
// GOZY — Rides page: the rides of a period, the customers, the drivers
// File: gozy-ops/src/hooks/useRidesData.ts   (NEW, 21 Nov 2026 — task 9)
//
// Rides are read 1,000 at a time (Supabase gives at most 1,000 rows per call),
// so a whole year also comes in complete. Read only — this page changes nothing.
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { ChangeRow, Period, RawRide, Ride, periodRange, toRide } from '../lib/ridesView'
import type { StopRow } from '../lib/journey'

export interface RideCustomer { id: string; name: string; gozyId: string; phone: string; pkg: string }
export interface RideDriver { id: string; name: string; phone: string }
const PAGE = 1000
export const MAX_RIDES = 60000
const COLS = 'id,booking_ref,scheduled_for,status,subscriber_id,driver_id,waypoints,group_ref,rides_declared,rides_deducted,estimated_km,km_estimated,km_actual,arrived_at,customer_rating,en_route_at,journey_started_at,completed_at,customer_feedback,rated_at'

export function useRidesData(period: Period) {
  const [rides, setRides] = useState<Ride[]>([])
  const [customers, setCustomers] = useState<RideCustomer[]>([])
  const [drivers, setDrivers] = useState<RideDriver[]>([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(0)                  // rides read so far, while loading
  const [error, setError] = useState<string | null>(null)
  const run = useRef(0)

  // customers and drivers: once (names, Gozy ID, package)
  useEffect(() => {
    let alive = true
    Promise.all([
      supabase.from('subscribers').select('id,name,phone,member_ref,package_id').order('name', { ascending: true }),
      supabase.from('drivers').select('id,name,status,phone').order('name', { ascending: true }),
      supabase.from('packages').select('id,name,plan_key'),
    ]).then(([s, d, p]) => {
      if (!alive) return
      const pk = new Map<string, string>(((p.data ?? []) as { id: string; name: string; plan_key?: string | null }[])
        .map(x => [x.id, x.plan_key === 'commute_flex' ? 'Commute Flex' : x.plan_key === 'gozy_family' ? 'Gozy Family' : x.name]))
      setCustomers(((s.data ?? []) as { id: string; name: string; phone?: string | null; member_ref?: string | null; package_id?: string | null }[]).map(x => ({
        id: String(x.id), name: String(x.name ?? ''), gozyId: String(x.member_ref ?? ''), phone: String(x.phone ?? '').startsWith('pending:') ? '' : String(x.phone ?? ''), pkg: x.package_id ? pk.get(x.package_id) ?? '' : '' })))
      setDrivers(((d.data ?? []) as { id: string; name: string; status?: string | null; phone?: string | null }[]).map(x => ({ id: String(x.id), name: String(x.name ?? '') + (x.status === 'removed' ? ' (removed)' : ''), phone: String(x.phone ?? '').startsWith('removed:') ? '' : String(x.phone ?? '') })))
    })
    return () => { alive = false }
  }, [])

  const load = useCallback(async () => {
    const me = ++run.current
    setLoading(true); setLoaded(0); setError(null)
    const { fromISO, toISO } = periodRange(period)
    try {
      const raw: RawRide[] = []
      let cols = COLS
      // The database may give fewer rows per call than asked (its own limit): the total count from the first call
      // decides when everything is read — never "a short page means the end".
      const page = (from: number) => supabase.from('bookings').select(cols, from === 0 ? { count: 'exact' } : undefined).gte('scheduled_for', fromISO).lt('scheduled_for', toISO)
        .order('scheduled_for', { ascending: false }).order('id', { ascending: true }).range(from, from + PAGE - 1)
      let res = await page(0)
      if (res.error && cols !== '*') { cols = '*'; res = await page(0) }   // a column with another name on this database → read whole rows instead
      if (me !== run.current) return                                         // a newer period was chosen meanwhile
      if (res.error) throw new Error(res.error.message)
      const total = typeof res.count === 'number' ? res.count : null
      if (total != null && total > MAX_RIDES) throw new Error(`More than ${MAX_RIDES.toLocaleString('en-US')} rides in this period. Choose a shorter period.`)
      for (;;) {
        const part = (res.data ?? []) as unknown as RawRide[]
        raw.push(...part); setLoaded(raw.length)
        if (!part.length || (total != null ? raw.length >= total : part.length < PAGE)) break
        res = await page(raw.length)
        if (me !== run.current) return
        if (res.error) throw new Error(res.error.message)
      }
      if (total != null && raw.length < total) throw new Error(`Only ${raw.length} of ${total} rides could be read. Try again.`)
      // no-shows: stored as a cancelled ride + a 'no_show_closed' incident
      const noShow = new Set<string>()
      const dayBefore = new Date(Date.parse(fromISO) - 86400000).toISOString()   // ops can close a no-show a few minutes before the pickup time
      if (raw.some(r => ['cancelled', 'reset'].includes(String(r.status)))) {
        let got = 0, total: number | null = null
        for (let n = 0; n < 200; n++) {
          const inc = await supabase.from('incidents').select('booking_id', got === 0 ? { count: 'exact' } : undefined).eq('type', 'no_show_closed').gte('created_at', dayBefore)
            .order('created_at', { ascending: true }).order('id', { ascending: true }).range(got, got + PAGE - 1)
          if (me !== run.current) return
          if (inc.error) throw new Error(`No-shows could not be read: ${inc.error.message}`)
          if (got === 0 && typeof inc.count === 'number') total = inc.count
          const part = (inc.data ?? []) as { booking_id: string | null }[]
          for (const i of part) if (i.booking_id) noShow.add(String(i.booking_id))
          got += part.length
          if (!part.length || (total != null ? got >= total : part.length < PAGE)) break
        }
      }
      const now = Date.now()
      setRides(raw.map(b => toRide(b, noShow.has(String(b.id)), now)))
    } catch (e) {
      if (me !== run.current) return
      setRides([]); setError(e instanceof Error ? e.message : 'Could not load the rides')
    } finally {
      if (me === run.current) setLoading(false)
    }
  }, [period.from, period.to])   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void load() }, [load])

  const customerById = useMemo(() => new Map(customers.map(c => [c.id, c])), [customers])
  const driverById = useMemo(() => new Map(drivers.map(d => [d.id, d])), [drivers])
  return { rides, customers, drivers, customerById, driverById, loading, loaded, error, reload: load }
}

/**
 * The stops and the in-ride changes of some rides (the ride log and the full download).
 * Read 50 rides per call (well under the 1,000 rows a call gives). Read only.
 */
export async function loadRideDetails(ids: string[]): Promise<{ stops: Record<string, StopRow[]>; changes: Record<string, ChangeRow[]> }> {
  const stops: Record<string, StopRow[]> = {}, changes: Record<string, ChangeRow[]> = {}
  const parts: string[][] = []
  for (let i = 0; i < ids.length; i += 50) parts.push(ids.slice(i, i + 50))
  const one = async (part: string[]) => {
    const [s, c] = await Promise.all([
      supabase.from('stops').select('booking_id,sequence,address,lat,lng,proximity_detected_at,stop_confirmed_at,departure_at,wait_free_mins').in('booking_id', part).limit(5000),
      supabase.from('journey_changes').select('booking_id,kind,state,place,applied_at,created_at').in('booking_id', part).limit(5000),
    ])
    if (s.error) throw new Error(`Stops could not be read: ${s.error.message}`)
    for (const r of (s.data ?? []) as StopRow[]) (stops[r.booking_id] ??= []).push(r)
    if (!c.error) for (const r of (c.data ?? []) as ChangeRow[]) (changes[r.booking_id] ??= []).push(r)   // changes are extra: never block the log
  }
  for (let i = 0; i < parts.length; i += 4) await Promise.all(parts.slice(i, i + 4).map(one))   // 4 calls at a time — a year downloads fast, the database is not flooded
  return { stops, changes }
}
