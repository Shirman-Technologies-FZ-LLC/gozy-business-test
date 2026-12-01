import { useEffect, useState, useCallback, useMemo } from 'react'
import { supabase } from '../lib/supabase'

/**
 * Where every active driver is RIGHT NOW.
 *
 * Reads drivers.last_lat / last_lng / last_seen_at — the row the driver app
 * refreshes every second while the driver is logged in, ride or no ride.
 *
 * This is deliberately NOT driver_locations: that table is the ride trail and is
 * only written around a ride, which is why an idle driver used to read
 * "180 min ago" or disappear from the map completely.
 *
 * last_seen_at is timestamptz, so the timestamp arrives with its +00 offset and
 * new Date() parses it exactly. The only clock that can lie is the browser's own,
 * so we anchor on the freshest driver (see `skew` below).
 */

const POLL_MS = 5_000

// Signal thresholds — the same numbers as the driver app and the tracking link.
export const GPS_LIVE_MS = 120_000   // under 2 min            → green ring
export const GPS_LOST_MS = 600_000   // over 10 min            → red ring
export const GPS_RIDE_MS = 60_000    // on a live ride, 60 s of silence is already lost

export type GpsState = 'live' | 'stale' | 'lost'

export interface DriverLive {
  id:           string
  name:         string
  status:       string
  lat:          number
  lng:          number
  speed_kmh:    number | null
  last_seen_at: string | null
  age_ms:       number | null   // null = never heard from this phone
  hasPosition:  boolean
  // ── can he actually work right now? (refreshed every 30 s) ──
  phones:       number | null   // phones registered for push; 0 = he cannot be offered a trip
  appBuild:     'current' | 'old' | null   // null = no app diary yet
  wakes24h:     number | null   // times the server had to wake his GPS today
  queued:       number | null   // GPS points stuck on his phone
}

export type DriverLiveMap = Record<string, DriverLive>

/** The ring colour rule. On a live ride we lose patience after 60 seconds. */
export function gpsState(age_ms: number | null, onRide: boolean): GpsState {
  if (age_ms === null) return 'lost'
  if (onRide) return age_ms > GPS_RIDE_MS ? 'lost' : 'live'
  if (age_ms < GPS_LIVE_MS) return 'live'
  if (age_ms < GPS_LOST_MS) return 'stale'
  return 'lost'
}

/** The words on the chip next to the car. */
export function ageLabel(age_ms: number | null, state: GpsState): string {
  if (age_ms === null) return 'never seen'
  const s = Math.round(age_ms / 1000)
  let t: string
  if (s < 60)        t = `${s}s`
  else if (s < 5400) t = `${Math.round(s / 60)} min`
  else               t = `${Math.round(s / 3600)} h`
  if (state === 'lost') return `no signal ${t}`
  if (s < 30) return `live ${t}`
  return t
}

/** The slower half: can this driver be reached and is his app healthy. */
interface Health { phones: number; appBuild: 'current' | 'old' | null; wakes24h: number; queued: number | null }

const HEALTH_MS = 30_000

export function useDriverLive() {
  const [drivers, setDrivers] = useState<DriverLiveMap>({})
  const [health,  setHealth]  = useState<Record<string, Health>>({})
  const [error,   setError]   = useState<string | null>(null)

  const load = useCallback(async () => {
    const { data, error: err } = await supabase
      .from('drivers')
      .select('id,name,status,last_lat,last_lng,last_speed_kmh,last_seen_at')
      .eq('status', 'active')

    if (err) { setError(err.message); return }
    setError(null)

    const now = Date.now()
    const rows = (data ?? []) as Record<string, unknown>[]

    // If this laptop's clock runs ahead of the server, every age would come out
    // negative and everyone would look permanently live. Anchor on the freshest
    // driver instead of trusting the local clock blindly.
    let minRaw = Number.POSITIVE_INFINITY
    for (const r of rows) {
      if (!r.last_seen_at) continue
      const raw = now - new Date(String(r.last_seen_at)).getTime()
      if (raw < minRaw) minRaw = raw
    }
    const skew = isFinite(minRaw) && minRaw < 0 ? -minRaw : 0

    const out: DriverLiveMap = {}
    for (const r of rows) {
      const id   = String(r.id)
      const lat  = Number(r.last_lat)
      const lng  = Number(r.last_lng)
      const seen = r.last_seen_at ? new Date(String(r.last_seen_at)).getTime() : null

      // Evidence, not opinion: every position the server gives us, as received.
      // If a car is ever drawn somewhere wrong, this line settles who put it there.
      console.debug('[gps]', new Date().toISOString().slice(11, 19), String(r.name), lat, lng,
        'speed', r.last_speed_kmh, 'seen', r.last_seen_at)

      out[id] = {
        id,
        name:         String(r.name ?? 'Driver'),
        status:       String(r.status ?? ''),
        lat, lng,
        speed_kmh:    r.last_speed_kmh == null ? null : Number(r.last_speed_kmh),
        last_seen_at: r.last_seen_at ? String(r.last_seen_at) : null,
        age_ms:       seen === null ? null : Math.max(0, now - seen + skew),
        hasPosition:  isFinite(lat) && isFinite(lng) && !(lat === 0 && lng === 0),
        phones:       null, appBuild: null, wakes24h: null, queued: null,
      }
    }
    setDrivers(out)
  }, [])

  /**
   * Three small reads, every 30 s. All real tables:
   *   driver_devices    — has he a phone registered for push at all
   *   driver_app_events — his app diary; a 'stats' event carrying the 'alive' key
   *                       means Build 37, the key is missing on older builds
   *   gozy_push_log     — how often the server had to wake his GPS today
   */
  const loadHealth = useCallback(async () => {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString()
    const [devRes, statsRes, wakeRes] = await Promise.all([
      supabase.from('driver_devices').select('driver_id'),
      supabase.from('driver_app_events').select('driver_id,at,detail')
        .eq('kind', 'stats').order('at', { ascending: false }).limit(200),
      supabase.from('gozy_push_log').select('driver_id')
        .like('kind', 'gps_wake%').gte('sent_at', since).limit(2000),
    ])

    const out: Record<string, Health> = {}
    const touch = (id: string) => (out[id] ??= { phones: 0, appBuild: null, wakes24h: 0, queued: null })

    for (const r of (devRes.data ?? []) as { driver_id: string }[]) touch(r.driver_id).phones++
    for (const r of (wakeRes.data ?? []) as { driver_id: string }[]) touch(r.driver_id).wakes24h++

    // newest first, so the first row we meet for a driver is his latest stats
    for (const r of (statsRes.data ?? []) as { driver_id: string; detail: Record<string, unknown> | null }[]) {
      const h = touch(r.driver_id)
      if (h.appBuild !== null) continue
      const d = r.detail ?? {}
      h.appBuild = Object.prototype.hasOwnProperty.call(d, 'alive') ? 'current' : 'old'
      const q = Number((d as { queued?: unknown }).queued)
      h.queued = isFinite(q) ? q : null
    }

    setHealth(out)
  }, [])

  useEffect(() => {
    load()
    const t = setInterval(load, POLL_MS)
    return () => clearInterval(t)
  }, [load])

  useEffect(() => {
    loadHealth()
    const t = setInterval(loadHealth, HEALTH_MS)
    return () => clearInterval(t)
  }, [loadHealth])

  // One object per driver, position and health together. Memoised: a new object
  // on every render made everything downstream redraw on every render.
  const merged = useMemo(() => {
    const out: DriverLiveMap = {}
    for (const [id, d] of Object.entries(drivers)) {
      const h = health[id]
      out[id] = h ? { ...d, phones: h.phones, appBuild: h.appBuild, wakes24h: h.wakes24h, queued: h.queued } : d
    }
    return out
  }, [drivers, health])

  return { driverLive: merged, error, reload: load }
}
