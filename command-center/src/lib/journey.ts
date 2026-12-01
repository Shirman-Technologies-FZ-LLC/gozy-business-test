import { Booking } from '../types'

/**
 * The journey of one ride: pickup → stops → drop-off, with what really happened
 * at each point. Pure functions only (no React, no Supabase) so they can be
 * tested on their own.
 *
 * Sources (nothing new is collected):
 *   bookings.waypoints        the planned points, in order
 *   bookings.en_route_at      driver tapped "On the way"
 *   bookings.arrived_at       driver tapped "Arrived" at the pickup
 *   bookings.journey_started_at  driver tapped "Begin ride" (customer in the car)
 *   bookings.completed_at     driver tapped "Completed"
 *   stops.stop_confirmed_at / departure_at   per stop, written by the driver app
 *   driver_locations          the GPS trail tagged with the ride (km)
 */

// ── timestamps ────────────────────────────────────────────────────────────────
/**
 * Some columns are `timestamp` without a zone. PostgREST then sends
 * "2026-10-27T03:42:00" with no offset and the browser would read it as LOCAL
 * time — 4 h wrong in Dubai. Those columns are written with now() on the
 * server, which is UTC, so a naked timestamp is read as UTC.
 */
export function parseTs(s: string | null | undefined): number | null {
  if (!s) return null
  const str = String(s)
  const naked = !/[zZ]$|[+-]\d\d(:?\d\d)?$/.test(str)
  const t = new Date(naked ? str + 'Z' : str).getTime()
  return isFinite(t) ? t : null
}

export function hhmm(t: number | null | undefined): string {
  if (t == null) return '—'
  return new Date(t).toLocaleTimeString('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit' })
}

export function mins(ms: number): number { return Math.max(0, Math.round(ms / 60000)) }

// ── distance (same formula the backend bills with at completion) ──────────────
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

export type TrailPt = { lat: number; lng: number; t: number }

/** Sum of the trail; segments under 5 m are GPS noise and are ignored (backend rule). */
export function sumTrailKm(points: TrailPt[], fromT = -Infinity, toT = Infinity): number {
  let total = 0
  let prev: TrailPt | null = null
  for (const p of points) {
    if (p.t < fromT || p.t > toT) continue
    if (prev) {
      const seg = haversineKm(prev.lat, prev.lng, p.lat, p.lng)
      if (seg >= 0.005) total += seg
    }
    prev = p
  }
  return total
}

// Straight line × 1.3 is a fair Dubai road estimate; always shown with "~".
export const ROAD_FACTOR = 1.3
export const MIN_SPEED_KMH = 25

// ── the points ────────────────────────────────────────────────────────────────
export interface StopRow {
  booking_id:            string
  sequence:              number
  address:               string | null
  lat:                   number | string | null
  lng:                   number | string | null
  proximity_detected_at: string | null
  stop_confirmed_at:     string | null
  departure_at:          string | null
  wait_free_mins:        number | null
}

export type PointState = 'done' | 'here' | 'next' | 'planned'

export interface JourneyPoint {
  kind:      'pickup' | 'stop' | 'dropoff'
  n?:        number          // stop number, 1-based
  label:     string          // place name or short address — never the customer's private word
  address:   string
  lat:       number | null
  lng:       number | null
  plannedAt: number | null   // pickup only: scheduled_for
  arrivedAt: number | null
  leftAt:    number | null
  freeMins:  number          // minutes of waiting included before it turns amber
  state:     PointState
}

export interface Journey {
  points:    JourneyPoint[]
  live:      boolean         // driver is on this ride right now
  started:   boolean         // customer is in the car (journey_started_at)
  current:   number          // index of the point he is at or driving to; -1 before "On the way"
  reached:   number          // points done or being stood at
  total:     number
}

const LIVE_STATUS = ['on_the_way', 'arrived', 'waiting', 'journey_started', 'back_in_car', 'activated']

function wpList(b: Booking): Record<string, unknown>[] {
  try {
    const parsed = typeof b.waypoints === 'string' ? JSON.parse(b.waypoints || '[]') : (b.waypoints ?? [])
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

function num(v: unknown): number | null { const n = Number(v); return v != null && isFinite(n) ? n : null }

/** Place name if there is one, else the part of the address before the first comma. */
export function pointLabel(w: Record<string, unknown>): string {
  const name = String(w.place_name ?? '').trim()
  if (name) return name
  const addr = String(w.address ?? '').trim()
  return addr.split(',')[0].trim() || '—'
}

export function buildJourney(b: Booking, stops: StopRow[] | undefined): Journey {
  const wps = wpList(b)
  const sorted = [...(stops ?? [])].sort((a, b2) => Number(a.sequence) - Number(b2.sequence))
  // Rows match their waypoint by sequence; only if none matches at all do we fall back to order.
  const anyMatch = sorted.some(s => { const k = Number(s.sequence); return k >= 1 && k < wps.length - 1 })
  const enRoute = parseTs(b.en_route_at)
  const arrived = parseTs(b.arrived_at)
  const started = parseTs(b.journey_started_at)
  const done    = parseTs(b.completed_at)
  const live    = !done && LIVE_STATUS.includes(b.status)

  const pts: JourneyPoint[] = wps.map((w, i) => {
    const last = i === wps.length - 1
    const base = { label: pointLabel(w), address: String(w.address ?? ''), lat: num(w.lat), lng: num(w.lng), freeMins: 10 }
    if (i === 0) {
      return { ...base, kind: 'pickup' as const, plannedAt: parseTs(b.scheduled_for), arrivedAt: arrived, leftAt: started, freeMins: 5, state: 'planned' as const }
    }
    if (last && wps.length > 1) {
      return { ...base, kind: 'dropoff' as const, plannedAt: null, arrivedAt: done, leftAt: done, state: 'planned' as const }
    }
    // a stop: its row carries sequence = index in the waypoints array
    const row = sorted.find(s => Number(s.sequence) === i) ?? (anyMatch ? undefined : sorted[i - 1])
    const at  = parseTs(row?.stop_confirmed_at) ?? parseTs(row?.proximity_detected_at)
    return { ...base, kind: 'stop' as const, n: i, plannedAt: null, arrivedAt: at, leftAt: parseTs(row?.departure_at),
             freeMins: row?.wait_free_mins ?? 10, state: 'planned' as const }
  })

  // done = he left it · here = arrived, not left · next = the first planned one after that.
  // A missing "left" stamp cannot hold a point at "here" forever: once the ride is
  // completed, or a later point was reached, the earlier point is done.
  let reached = 0
  pts.forEach((p, i) => {
    const laterReached = pts.slice(i + 1).some(q => q.arrivedAt != null || q.leftAt != null)
    if (p.leftAt != null || (p.kind === 'dropoff' && p.arrivedAt != null) || (p.arrivedAt != null && (done != null || laterReached))) { p.state = 'done'; reached++ }
    else if (p.arrivedAt != null) { p.state = 'here'; reached++ }
  })
  let current = -1
  const cancelled = b.status === 'cancelled' || b.status === 'reset'
  if (!cancelled && (enRoute != null || live || done != null)) {
    const here = pts.findIndex(p => p.state === 'here')
    const firstPlanned = pts.findIndex(p => p.state === 'planned')
    if (here >= 0) current = here
    else if (firstPlanned >= 0) { pts[firstPlanned].state = 'next'; current = firstPlanned }
    else current = pts.length - 1
  }
  return { points: pts, live, started: started != null, current, reached, total: pts.length }
}

// ── one line for the ON THE ROAD group ───────────────────────────────────────
export interface LiveLine {
  text:  string                      // "at stop 2 of 2 · 8.4 km · drop ~07:50 · waiting 4 min"
  tone:  'green' | 'amber' | 'red'   // moving / standing too long / phone lost
  frac:  number                      // 0..1 for the progress bar
}

export function liveLine(
  j: Journey,
  opts: { driverPos: { lat: number; lng: number } | null; speedKmh: number | null; gpsLost: boolean; trailKm: number; estKm: number | null
          googleEta?: number | null },   // fresh Google ETA to the pickup (P2.6), replaces the straight-line guess
  now = Date.now(),
): LiveLine {
  const { points, current, total } = j
  const n = total
  const kmTxt = opts.estKm != null && opts.estKm > 0
    ? `${opts.trailKm.toFixed(1)} / ${opts.estKm.toFixed(1)} km`
    : `${opts.trailKm.toFixed(1)} km`

  const nameOf = (p: JourneyPoint) => p.kind === 'pickup' ? 'pickup' : p.kind === 'dropoff' ? 'drop-off' : `stop ${p.n} of ${n - 2}`

  let tone: LiveLine['tone'] = 'green'
  let frac = n > 1 ? Math.max(0, Math.min(1, (current < 0 ? 0 : current) / (n - 1))) : 0
  const parts: string[] = []

  const cur = current >= 0 ? points[current] : null
  // Road km still ahead from a position to the drop-off, through the remaining points.
  const aheadKm = (from: { lat: number; lng: number }, fromIdx: number): number | null => {
    let km = 0
    let prev = from
    for (let i = fromIdx; i < points.length; i++) {
      const p = points[i]
      if (p.lat == null || p.lng == null) return null
      km += haversineKm(prev.lat, prev.lng, p.lat, p.lng)
      prev = { lat: p.lat, lng: p.lng }
    }
    return km * ROAD_FACTOR
  }
  const dropEta = (km: number | null, v: number) => km == null ? null : `drop ~${hhmm(now + (km / v) * 3600_000)}`

  if (!cur) {
    parts.push('on the way')
  } else if (cur.state === 'here') {
    const wait = cur.arrivedAt != null ? mins(now - cur.arrivedAt) : 0
    parts.push(`at ${nameOf(cur)}`)
    parts.push(kmTxt)
    if (cur.kind !== 'dropoff' && cur.lat != null && cur.lng != null) {
      const eta = dropEta(aheadKm({ lat: cur.lat, lng: cur.lng }, current + 1), MIN_SPEED_KMH)
      if (eta) parts.push(eta)
    }
    const over = wait > cur.freeMins
    parts.push(`waiting ${wait} min`)
    if (over) tone = 'amber'
  } else {
    // driving to it
    let dist: number | null = null
    if (opts.driverPos && cur.lat != null && cur.lng != null) {
      dist = haversineKm(opts.driverPos.lat, opts.driverPos.lng, cur.lat, cur.lng) * ROAD_FACTOR
    }
    parts.push(`to ${nameOf(cur)}`)
    const google = cur.kind === 'pickup' && opts.googleEta != null ? opts.googleEta : null
    if (google != null) parts.push(`ETA ${hhmm(google)}`)
    else if (dist != null) parts.push(`${dist.toFixed(1)} km away`)
    if (current > 0) parts.push(kmTxt)
    if (dist != null) {
      const v = Math.max(MIN_SPEED_KMH, opts.speedKmh ?? 0)
      if (google == null) parts.push(`~${hhmm(now + (dist / v) * 3600_000)}`)
      if (cur.kind !== 'dropoff' && opts.driverPos) {
        const eta = dropEta(aheadKm(opts.driverPos, current), v)
        if (eta) parts.push(eta)
      }
      // partial leg: how far along the straight line he is
      const prev = current > 0 ? points[current - 1] : null
      if (prev && prev.lat != null && prev.lng != null && cur.lat != null && cur.lng != null) {
        const legLen = haversineKm(prev.lat, prev.lng, cur.lat, cur.lng) * ROAD_FACTOR
        const along = legLen > 0 ? Math.max(0, Math.min(1, 1 - dist / legLen)) : 0
        frac = Math.max(0, Math.min(1, ((current - 1) + along) / (n - 1)))
      }
    }
  }
  if (opts.gpsLost) tone = 'red'
  return { text: parts.join(' · '), tone, frac }
}

/** Km per leg from the trail: leg i runs from leaving point i to arriving at point i+1. */
export function legKms(j: Journey, trail: TrailPt[], now = Date.now()): (number | null)[] {
  const out: (number | null)[] = []
  for (let i = 0; i < j.points.length - 1; i++) {
    const a = j.points[i], b = j.points[i + 1]
    const from = a.leftAt ?? a.arrivedAt
    if (from == null) { out.push(null); continue }          // not left yet
    const to = b.arrivedAt ?? (i + 1 === j.current ? now : null)
    if (to == null) { out.push(null); continue }
    out.push(sumTrailKm(trail, from - 30_000, to + 30_000))
  }
  return out
}
