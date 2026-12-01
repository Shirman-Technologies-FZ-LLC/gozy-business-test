import { useEffect, useState, useCallback } from 'react'
import { supabase } from '../lib/supabase'
import { Booking, Driver, DriverConflict, Alert } from '../types'
import { dubaiDateStr } from '../lib/utils'
import { countByState } from '../lib/tripState'
import { deriveAlerts } from '../lib/alerts'
import { useStats } from './useStats'

const REFRESH_MS = 30_000

/**
 * The board's data.
 *
 * There is no demo data here any more. If a read fails the board says so and
 * shows nothing — a 24/7 screen that invents rides is worse than a blank one.
 */
export function useCommandData() {
  const { setStats, setHealth } = useStats()
  const [bookings,  setBookings]  = useState<Booking[]>([])               // TODAY only — map, alerts, stats
  const [scheduleBookings, setScheduleBookings] = useState<Booking[]>([]) // today + 31 days — schedule panel
  const [conflicts, setConflicts] = useState<DriverConflict[]>([])
  const [drivers,   setDrivers]   = useState<Driver[]>([])
  const [alerts,    setAlerts]    = useState<Alert[]>([])
  const [loading,   setLoading]   = useState(true)
  const [error,     setError]     = useState<string | null>(null)

  const ACTIVE_STATUSES = [
    'assigned','activated','on_the_way',
    'arrived','journey_started','waiting','back_in_car',
  ]

  const load = useCallback(async () => {
    try {
      const today    = dubaiDateStr()
      const dayStart = `${today}T00:00:00+04:00`
      // Load the whole upcoming month (today → +31 days) so the schedule panel's
      // Today / Tomorrow / This-month calendar has real data. The live map, alert
      // queue and header stats stay scoped to TODAY (filtered below).
      const weekEndDate = dubaiDateStr(new Date(Date.now() + 31 * 86400000))
      const weekEnd     = `${weekEndDate}T23:59:59+04:00`

      const [bRes, cRes, dRes, eRes] = await Promise.all([
        supabase
          .from('bookings')
          .select('*, drivers(name,vehicle_plate,vehicle_model), subscribers(name,phone,main_driver_id,backup_driver_2_id,backup_driver_3_id)')
          .gte('scheduled_for', dayStart)
          .lte('scheduled_for', weekEnd)
          .order('scheduled_for', { ascending: true }),

        supabase
          .from('driver_conflicts')
          .select('*, drivers(name,vehicle_plate,vehicle_model), bookings(scheduled_for,waypoints,subscribers(name))')
          .eq('status', 'pending')
          .order('urgency', { ascending: true }),

        supabase
          .from('drivers')
          .select('*')
          .order('name', { ascending: true }),

        // Shared trip state from the bookings_state view (one source of truth for
        // needs_driver / delayed / in_progress / upcoming / done / cancelled).
        supabase
          .from('bookings_state')
          .select('id,effective_status')
          .gte('scheduled_for', dayStart)
          .lte('scheduled_for', weekEnd),
      ])

      // The trips are the board. If that read fails, nothing below is worth showing.
      if (bRes.error) throw new Error(bRes.error.message)
      if (dRes.error) throw new Error(dRes.error.message)
      setError(null)

      // Attach each booking's shared effective_status (falls back to null → the UI
      // derives it client-side if the view is unavailable).
      const effMap = new Map(((eRes.data ?? []) as { id: string; effective_status: string }[]).map(r => [r.id, r.effective_status]))
      const finalWeek      = ((bRes.data ?? []) as Booking[]).map(b => ({ ...b, effective_status: effMap.get(b.id) ?? null })) as Booking[]
      const finalConflicts = (cRes.data ?? []) as DriverConflict[]
      const finalDrivers   = ((dRes.data ?? []) as Driver[]).filter(d => d.status !== 'removed')   // a removed driver is in no list

      // TODAY's rides only — used by the live map, alert queue and header stats.
      const finalBookings = finalWeek.filter(b =>
        new Date(b.scheduled_for).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' }) === today
      )

      setBookings(finalBookings)
      setScheduleBookings(finalWeek)
      setConflicts(finalConflicts)
      setDrivers(finalDrivers)

      const derivedAlerts = deriveAlerts(finalBookings, finalConflicts)
      setAlerts(derivedAlerts)

      // Update header stats (cancelled trips don't count as scheduled/unassigned)
      const liveToday  = finalBookings.filter(b => b.status !== 'cancelled')
      const active     = liveToday.filter(b => ACTIVE_STATUSES.includes(b.status))
      const unassigned = liveToday.filter(b => !b.driver_id && b.status !== 'completed' && b.status !== 'reset')
      const l1         = derivedAlerts.filter(a => a.level === 1)
      const l2         = derivedAlerts.filter(a => a.level === 2)

      setStats({
        activeRides:      active.length,
        scheduledToday:   liveToday.length,
        l1Alerts:         l1.length,
        l2Alerts:         l2.length,
        unassignedRides:  unassigned.length,
        pendingConflicts: finalConflicts.length,
        // status breakdown counts ALL of today's trips (incl. cancelled) via the
        // same dotState() the calendar dots use → top numbers match the dots.
        statusCounts:     countByState(finalBookings),
      })

      setHealth({
        api:      'healthy',
        whatsapp: 'healthy',
        bullmq:   'healthy',
        supabase: 'healthy',
        lastSync: new Date().toISOString(),
      })
    } catch (err) {
      // No invented rides. Say what went wrong and show nothing.
      const message = err instanceof Error ? err.message : 'Could not load the board'
      console.error('Command data fetch error:', message)
      setError(message)
      setBookings([])
      setScheduleBookings([])
      setConflicts([])
      setDrivers([])
      setAlerts([])
      setStats({
        activeRides: 0, scheduledToday: 0,
        l1Alerts: 0, l2Alerts: 0,
        unassignedRides: 0, pendingConflicts: 0,
        statusCounts: { needs_driver: 0, delayed: 0, ongoing: 0, upcoming: 0, done: 0, cancelled: 0 },
      })
      setHealth({
        api: 'healthy', whatsapp: 'healthy',
        bullmq: 'healthy', supabase: 'down',
        lastSync: new Date().toISOString(),
      })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const interval = setInterval(load, REFRESH_MS)

    // Realtime: bookings
    const bookingSub = supabase
      .channel('bookings-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'bookings' }, load)
      .subscribe()

    // Realtime: conflicts
    const conflictSub = supabase
      .channel('conflicts-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_conflicts' }, load)
      .subscribe()

    return () => {
      clearInterval(interval)
      supabase.removeChannel(bookingSub)
      supabase.removeChannel(conflictSub)
    }
  }, [load])

  return { bookings, scheduleBookings, conflicts, drivers, alerts, loading, error, reload: load }
}
