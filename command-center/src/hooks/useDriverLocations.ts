import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'

// One live position per driver, read from the driver_locations GPS table.
export interface DriverLocation {
  driver_id:  string
  lat:        number
  lng:        number
  speed_kmh:  number | null
  heading:    number | null
  received_at: string
  booking_id: string | null
}

export type DriverLocationMap = Record<string, DriverLocation>

// How often we re-poll as a fallback when Supabase Realtime isn't delivering
// (e.g. Realtime not enabled on the table). Realtime, when on, updates instantly.
const POLL_MS = 5_000

export function useDriverLocations() {
  const [locations, setLocations] = useState<DriverLocationMap>({})
  const latest = useRef<DriverLocationMap>({})

  const usable = (row: DriverLocation) =>
    !!row?.driver_id && row.lat != null && row.lng != null &&
    isFinite(Number(row.lat)) && isFinite(Number(row.lng))

  // Merge a single row in only if it's newer than what we already hold.
  function apply(row: DriverLocation) {
    if (!usable(row)) return
    const prev = latest.current[row.driver_id]
    if (prev && new Date(prev.received_at).getTime() >= new Date(row.received_at).getTime()) return
    latest.current = { ...latest.current, [row.driver_id]: row }
    setLocations(latest.current)
  }

  // Merge a batch newest-wins, so a slow poll can't revert a fresher realtime fix.
  function mergeRows(rows: DriverLocation[]) {
    const map: DriverLocationMap = { ...latest.current }
    for (const row of rows) {
      if (!usable(row)) continue
      const prev = map[row.driver_id]
      if (!prev || new Date(row.received_at).getTime() > new Date(prev.received_at).getTime()) map[row.driver_id] = row
    }
    latest.current = map
    setLocations(map)
  }

  async function loadLatest() {
    try {
      // Prefer the one-row-per-driver view (scales, always the true latest).
      // Falls back to a bounded table scan if that view isn't created yet.
      let res = await supabase
        .from('latest_driver_locations')
        .select('driver_id,lat,lng,speed_kmh,heading,received_at,booking_id')
      if (res.error) {
        res = await supabase
          .from('driver_locations')
          .select('driver_id,lat,lng,speed_kmh,heading,received_at,booking_id')
          .order('received_at', { ascending: false })
          .limit(1000)
      }
      if (res.error || !res.data) return
      mergeRows(res.data as DriverLocation[])
    } catch {
      /* keep whatever we have */
    }
  }

  useEffect(() => {
    loadLatest()
    const interval = setInterval(loadLatest, POLL_MS)

    // Instant updates when a new ping lands (requires Realtime enabled on the
    // driver_locations table; harmless no-op if it isn't — the poll covers it).
    const sub = supabase
      .channel('driver-locations-live')
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'driver_locations' },
        payload => apply(payload.new as DriverLocation))
      .subscribe()

    return () => {
      clearInterval(interval)
      supabase.removeChannel(sub)
    }
  }, [])

  return locations
}
