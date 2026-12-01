import { useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { supabase } from '../lib/supabase'
import { Booking } from '../types'
import { StopRow, TrailPt, parseTs } from '../lib/journey'

/**
 * The journey data behind the ON THE ROAD group and the Ride detail journey.
 *
 * Every 10 s, for every live ride plus the one that is open:
 *   stops             arrived / left per stop
 *   driver_locations  the ride's GPS trail — read incrementally (only points newer
 *                     than the last one we have), so a long ride is not re-read
 * For the open ride only:
 *   journey_changes   what the customer changed during the ride, and when the driver was told
 *   trip_messages     the chat between customer and driver
 */

const POLL_MS = 10_000
const LIVE_STATUS = ['on_the_way', 'arrived', 'waiting', 'journey_started', 'back_in_car', 'activated']

export interface JourneyChange {
  id:                 string
  kind:               string          // 'stop' | 'remove' | 'address'
  state:              string
  place:              Record<string, unknown> | null
  target_index:       number | null
  insert_index:       number | null
  applied_at:         string | null
  driver_notified_at: string | null
  created_at:         string | null
}

export interface TripMessage {
  id:         string
  sender:     string                  // 'driver' | 'customer'
  body:       string | null
  photo_path: string | null
  created_at: string
}

export interface JourneyData {
  stops:    Record<string, StopRow[]>
  trail:    Record<string, TrailPt[]>
  changes:  JourneyChange[]           // for the open ride
  messages: TripMessage[]             // for the open ride
  error:    string | null
}

export function useJourney(bookings: Booking[], selectedId: string | null): JourneyData {
  const [stops,    setStops]    = useState<Record<string, StopRow[]>>({})
  const [trailVer, setTrailVer] = useState(0)
  const [changes,  setChanges]  = useState<JourneyChange[]>([])
  const [messages, setMessages] = useState<TripMessage[]>([])
  const [error,    setError]    = useState<string | null>(null)
  const trailRef    = useRef<Record<string, TrailPt[]>>({})
  const stopsSigRef = useRef<string>('')
  const aliveRef    = useRef<Set<string>>(new Set())   // the genKey a running load() is still allowed to write for

  const liveIds = useMemo(
    () => bookings.filter(b => LIVE_STATUS.includes(b.status)).map(b => b.id),
    [bookings],
  )
  const idsKey = [...new Set([...liveIds, ...(selectedId ? [selectedId] : [])])].sort().join(',')
  // A read may only write its result while the SAME rides and the SAME open ride are current.
  const genKey = `${idsKey}|${selectedId ?? ''}`

  const load = useCallback(async () => {
    const ids = idsKey ? idsKey.split(',') : []
    const gen = genKey
    if (!ids.length) {
      stopsSigRef.current = ''
      setStops(prev => Object.keys(prev).length ? {} : prev)
      setChanges([]); setMessages([]); return
    }

    const stopsQ = supabase.from('stops')
      .select('booking_id,sequence,address,lat,lng,proximity_detected_at,stop_confirmed_at,departure_at,wait_free_mins')
      .in('booking_id', ids)

    // Trail, incrementally per ride.
    const trailQs = ids.map(id => {
      const have = trailRef.current[id] ?? []
      const last = have.length ? have[have.length - 1].t : null
      let q = supabase.from('driver_locations')
        .select('lat,lng,recorded_at')
        .eq('booking_id', id)
        .order('recorded_at', { ascending: true })
        .limit(5000)
      // Re-read the last minute too: a phone that uploads buffered fixes late, or two
      // fixes in the same millisecond, must not be lost. Duplicates are dropped below.
      if (last != null) q = q.gte('recorded_at', new Date(last - 60_000).toISOString())
      return q
    })

    const selQs = selectedId ? [
      supabase.from('journey_changes')
        .select('id,kind,state,place,target_index,insert_index,applied_at,driver_notified_at,created_at')
        .eq('booking_id', selectedId).order('created_at', { ascending: true }).limit(50),
      supabase.from('trip_messages')
        .select('id,sender,body,photo_path,created_at')
        .eq('booking_id', selectedId).order('created_at', { ascending: true }).limit(300),
    ] : []

    const [stopsRes, ...rest] = await Promise.all([stopsQ, ...trailQs, ...selQs])
    const trailRes = rest.slice(0, ids.length)
    const selRes   = rest.slice(ids.length)

    if (!aliveRef.current.has(gen)) return   // a newer set of rides, or another open ride, superseded this read

    const errs: string[] = []
    if (stopsRes.error) errs.push(`stops: ${stopsRes.error.message}`)
    else {
      const byId: Record<string, StopRow[]> = {}
      for (const r of (stopsRes.data ?? []) as StopRow[]) (byId[r.booking_id] ??= []).push(r)
      // Same rows as last time → keep the old object so the map does not rebuild for nothing.
      const sig = JSON.stringify(byId)
      if (sig !== stopsSigRef.current) { stopsSigRef.current = sig; setStops(byId) }
    }

    let grew = false
    trailRes.forEach((r, i) => {
      if (r.error) { errs.push(`trail: ${r.error.message}`); return }
      const rows = (r.data ?? []) as { lat: unknown; lng: unknown; recorded_at: string }[]
      if (!rows.length) return
      const id = ids[i]
      const have = trailRef.current[id] ?? []
      const lastT = have.length ? have[have.length - 1].t : -Infinity
      const known = new Set<string>()
      for (let k = have.length - 1; k >= 0 && have[k].t >= lastT - 60_000; k--) known.add(`${have[k].t}:${have[k].lat}:${have[k].lng}`)
      const add: TrailPt[] = []
      for (const p of rows) {
        const lat = Number(p.lat), lng = Number(p.lng), t = parseTs(p.recorded_at)
        if (!isFinite(lat) || !isFinite(lng) || t == null) continue
        const key = `${t}:${lat}:${lng}`
        if (known.has(key)) continue
        known.add(key)
        add.push({ lat, lng, t })
      }
      if (add.length) {
        trailRef.current[id] = have.concat(add).sort((a, b) => a.t - b.t)
        grew = true
      }
    })
    if (grew) setTrailVer(v => v + 1)

    if (selectedId) {
      const [cRes, mRes] = selRes
      if (cRes?.error) errs.push(`changes: ${cRes.error.message}`); else setChanges((cRes?.data ?? []) as JourneyChange[])
      if (mRes?.error) errs.push(`chat: ${mRes.error.message}`);    else setMessages((mRes?.data ?? []) as TripMessage[])
    } else { setChanges([]); setMessages([]) }

    setError(errs.length ? errs.join(' · ') : null)
  }, [idsKey, selectedId, genKey])

  useEffect(() => {
    aliveRef.current.add(genKey)
    load()
    const t = setInterval(load, POLL_MS)
    return () => { clearInterval(t); aliveRef.current.delete(genKey) }
  }, [load, genKey])

  // The open ride changed: never show the previous customer's chat under the new name.
  useEffect(() => { setChanges([]); setMessages([]) }, [selectedId])

  // Forget trails of rides that are no longer live or open (memory only).
  useEffect(() => {
    const keep = new Set(idsKey ? idsKey.split(',') : [])
    for (const id of Object.keys(trailRef.current)) if (!keep.has(id)) delete trailRef.current[id]
  }, [idsKey])

  // A new object only when the trail actually grew, so memoised consumers stay quiet.
  const trail = useMemo(() => ({ ...trailRef.current }), [trailVer, idsKey])  // eslint-disable-line react-hooks/exhaustive-deps

  return { stops, trail, changes, messages, error }
}
