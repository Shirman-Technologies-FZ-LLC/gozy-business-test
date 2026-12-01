import { useEffect, useState, useCallback } from 'react'
import { supabase } from '../lib/supabase'
import { DriverConflict, Driver, Booking } from '../types'

// Sort conflicts by true urgency (same-day first), then by when flagged.
// A DB `.order('urgency')` sorts the text alphabetically, which is wrong.
const URGENCY_RANK: Record<string, number> = { urgent_same_day: 0, urgent_tomorrow: 1, normal: 2 }
function sortConflicts(arr: DriverConflict[]): DriverConflict[] {
  return [...arr].sort((a, b) =>
    (URGENCY_RANK[a.urgency] ?? 3) - (URGENCY_RANK[b.urgency] ?? 3) ||
    new Date(a.flagged_at).getTime() - new Date(b.flagged_at).getTime())
}

export type DriverAvailability = 'free' | 'finishing' | 'busy'

export interface DriverWithStatus extends Driver {
  availability:    DriverAvailability
  currentRide?:    string  // subscriber name
  freeAt?:         string  // ISO string
  sameZone?:       boolean
}

function classifyDrivers(
  drivers:   Driver[],
  bookings:  Booking[],
  rideTime:  string,
  rideZone?: string | null,
): DriverWithStatus[] {
  const rideMs = new Date(rideTime).getTime()
  const windowMs = 2 * 60 * 60 * 1000 // 2 hours

  return drivers
    .filter(d => d.status === 'active')
    .map(d => {
      const overlap = bookings.find(b =>
        b.driver_id === d.id &&
        b.status !== 'completed' &&
        b.status !== 'reset' &&
        b.status !== 'cancelled' &&
        Math.abs(new Date(b.scheduled_for).getTime() - rideMs) < windowMs
      )

      const sameZone = rideZone ? d.zone_id === rideZone : false

      if (!overlap) {
        return { ...d, availability: 'free' as DriverAvailability, sameZone }
      }

      const overlapMs = new Date(overlap.scheduled_for).getTime()
      if (overlapMs < rideMs - 30 * 60000) {
        return {
          ...d,
          availability: 'finishing' as DriverAvailability,
          currentRide:  overlap.subscribers?.name,
          freeAt:       overlap.scheduled_for,
          sameZone,
        }
      }

      return { ...d, availability: 'busy' as DriverAvailability, currentRide: overlap.subscribers?.name, sameZone }
    })
    .sort((a, b) => {
      const score = (d: DriverWithStatus) =>
        (d.sameZone ? 0 : 10) +
        (d.availability === 'free' ? 0 : d.availability === 'finishing' ? 5 : 20)
      return score(a) - score(b)
    })
}

export function useDispatchData() {
  const [conflicts, setConflicts] = useState<DriverConflict[]>([])
  const [drivers,   setDrivers]   = useState<Driver[]>([])
  const [bookings,  setBookings]  = useState<Booking[]>([])
  const [loading,   setLoading]   = useState(true)
  const [error,     setError]     = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [cRes, dRes, bRes] = await Promise.all([
        supabase
          .from('driver_conflicts')
          .select('*, drivers(name,vehicle_plate,vehicle_model), bookings(scheduled_for,waypoints,subscribers(name))')
          .eq('status', 'pending')
          .order('urgency', { ascending: true }),

        supabase
          .from('drivers')
          .select('*')
          .eq('status', 'active')
          .order('name', { ascending: true }),

        supabase
          .from('bookings')
          .select('*, subscribers(name)')
          .neq('status', 'completed')
          .order('scheduled_for', { ascending: true }),
      ])

      if (cRes.error) throw new Error(cRes.error.message)
      if (dRes.error) throw new Error(dRes.error.message)
      const cData = cRes.data, dData = dRes.data, bData = bRes.data

      setError(null)
      setConflicts(sortConflicts((cData ?? []) as DriverConflict[]))
      setDrivers((dData ?? []) as Driver[])
      setBookings((bData ?? []) as Booking[])
    } catch (err) {
      // No demo queue. If the read failed, say so and show nothing.
      setError(err instanceof Error ? err.message : 'Could not load dispatch')
      setConflicts([]); setDrivers([]); setBookings([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const sub = supabase
      .channel('dispatch-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_conflicts' }, load)
      .subscribe()
    return () => { supabase.removeChannel(sub) }
  }, [load])

  /**
   * Returns null when it worked, the reason when it did not.
   * It used to swallow the error and report success, which left the trip with no
   * driver while the card disappeared from the queue.
   */
  async function assignDriver(conflictId: string, bookingId: string, driver: Driver): Promise<string | null> {
    try {
      const { error: e1 } = await supabase
        .from('bookings')
        .update({ driver_id: driver.id })
        .eq('id', bookingId)
      if (e1) throw new Error(e1.message)

      const { error: e2 } = await supabase
        .from('driver_conflicts')
        .update({ status: 'resolved', resolved_at: new Date().toISOString() })
        .eq('id', conflictId)
      if (e2) throw new Error(e2.message)

      setConflicts(prev => prev.filter(c => c.id !== conflictId))
      return null
    } catch (err) {
      // The trip keeps its place in the queue. Nothing is hidden.
      return err instanceof Error ? err.message : 'The assignment was refused'
    }
  }

  async function dismissConflict(conflictId: string): Promise<string | null> {
    const { error: e } = await supabase
      .from('driver_conflicts')
      .update({ status: 'dismissed' })
      .eq('id', conflictId)
    if (e) return e.message
    setConflicts(prev => prev.filter(c => c.id !== conflictId))
    return null
  }

  function getAvailableDrivers(rideTime: string, zoneId?: string | null): DriverWithStatus[] {
    return classifyDrivers(drivers, bookings, rideTime, zoneId)
  }

  return { conflicts, drivers, loading, error, assignDriver, dismissConflict, getAvailableDrivers, reload: load }
}
