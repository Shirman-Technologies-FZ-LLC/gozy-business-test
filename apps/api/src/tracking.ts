import { db } from '@gozy/db'
import { bookings, driver_locations, stops as stopsTable } from '@gozy/db/schema'
import { eq, desc, sql } from 'drizzle-orm'
import { pageStatusOf, finishedAtOf, DRIVER_FIX_MAX_AGE_S, routeVersion } from './trackingLive'   // 15 Oct (step 4): status and expiry from bookings only

// ── Live-tracking tuning ─────────────────────────────────────
// Below this speed the car is treated as standing still: its reported heading
// is noise at that point, so we keep the last real direction instead.
const STOPPED_KMH = 3
// A fix older than this means the driver's phone has gone quiet. The app is
// meant to send one every second; in practice, until the app is fixed, gaps of
// a minute are normal, so this is set loosely for now. Drop it to 30 once the
// app really delivers one fix a second.
const STALE_AFTER_S = 30           // 15 Oct (step 4): the app sends one fix a second (Build 32)
const GOOGLE_TIMEOUT_MS = 3000     // 15 Oct (step 4): Google must never hold the answer
const GEOCODE_RETRY_MS = 60_000    // a failed pickup geocode is retried after a minute, not never
// Booking statuses that mean the car is waiting at a stop.
const AT_STOP_STATUSES = ['at_stop_free', 'at_stop_charged', 'at_stop_warning']

// ── Pickup geocode cache ─────────────────────────────────────
// Bookings store the pickup as address text, not coordinates. To place
// the pickup pin and compute an ETA, we geocode the pickup address once
// and cache it in memory (keyed by booking id) so the 15-second polling
// loop never re-geocodes the same booking.
const pickupCache = new Map<string, { coords: { lat: number; lng: number } | null; at: number }>()

// ── Route cache ──────────────────────────────────────────────
// Road routes from Google Directions API. Cached to keep costs tiny:
//  - to_pickup (driver → pickup): refreshed at most every 45s
//  - in_ride (pickup → stops → destination): fetched once per booking
// 15 Oct (step 5): the minutes of EVERY leg are kept, so the page can say "~12 min to stop 1"
// and "~31 min to the drop-off"; the cache key carries the points, so a changed route is fetched at once.
type RouteHit = { polyline: string; etaMinutes: number | null; legMinutes: number[]; fetchedAt: number }
const routeCache = new Map<string, RouteHit>()
const ptKey = (p: { lat: number; lng: number }) => `${Number(p.lat).toFixed(4)},${Number(p.lng).toFixed(4)}`

export async function fetchRoute(
  cacheKey: string,
  ttlMs: number,
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
  waypoints: Array<{ lat: number; lng: number }>,
): Promise<{ polyline: string; etaMinutes: number | null; legMinutes: number[] } | null> {
  cacheKey = `${cacheKey}|${[...waypoints, destination].map(ptKey).join('|')}`   // the route's points are part of the key
  const cached = routeCache.get(cacheKey)
  const fromCache = (c: RouteHit) => ({ polyline: c.polyline, etaMinutes: c.etaMinutes, legMinutes: c.legMinutes })
  if (cached && Date.now() - cached.fetchedAt < ttlMs) return fromCache(cached)
  const key = process.env.GOOGLE_MAPS_API_KEY
  if (!key) return cached ? fromCache(cached) : null
  try {
    const wp = waypoints.length
      ? `&waypoints=${waypoints.map(w => `${w.lat},${w.lng}`).join('|')}`
      : ''
    const url =
      `https://maps.googleapis.com/maps/api/directions/json` +
      `?origin=${origin.lat},${origin.lng}` +
      `&destination=${destination.lat},${destination.lng}` +
      wp +
      `&departure_time=now&key=${key}`
    const res = await fetch(url, { signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) })
    const data = await res.json() as {
      routes?: Array<{
        overview_polyline?: { points?: string }
        legs?: Array<{ duration?: { value?: number }; duration_in_traffic?: { value?: number } }>
      }>
    }
    const route = data.routes?.[0]
    const polyline = route?.overview_polyline?.points
    if (!polyline) return cached ? fromCache(cached) : null
    let secs = 0
    const legMinutes: number[] = []
    for (const leg of route?.legs ?? []) {
      const v = leg.duration_in_traffic?.value ?? leg.duration?.value ?? 0
      secs += v
      legMinutes.push(v > 0 ? Math.max(1, Math.round(v / 60)) : 0)
    }
    const etaMinutes = secs > 0 ? Math.max(1, Math.round(secs / 60)) : null
    routeCache.set(cacheKey, { polyline, etaMinutes, legMinutes, fetchedAt: Date.now() })
    if (routeCache.size > 5000) { const k = routeCache.keys().next().value; if (k) routeCache.delete(k) }
    return { polyline, etaMinutes, legMinutes }
  } catch {
    return cached ? fromCache(cached) : null
  }
}

async function geocodePickup(bookingId: string, address: string): Promise<{ lat: number; lng: number } | null> {
  const hit = pickupCache.get(bookingId)
  if (hit && (hit.coords || Date.now() - hit.at < GEOCODE_RETRY_MS)) return hit.coords
  const key = process.env.GOOGLE_MAPS_API_KEY
  if (!key || !address) { pickupCache.set(bookingId, { coords: null, at: Date.now() }); return null }
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${key}`
    const res = await fetch(url, { signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) })
    const data = await res.json() as { results?: Array<{ geometry?: { location?: { lat: number; lng: number } } }> }
    const loc = data.results?.[0]?.geometry?.location
    const coords = loc ? { lat: loc.lat, lng: loc.lng } : null
    pickupCache.set(bookingId, { coords, at: Date.now() })
    if (pickupCache.size > 5000) { const k = pickupCache.keys().next().value; if (k) pickupCache.delete(k) }
    return coords
  } catch {
    pickupCache.set(bookingId, { coords: null, at: Date.now() })
    return null
  }
}

const iso = (x: any): string | null => { try { return x ? new Date(x).toISOString() : null } catch { return null } }

// ── Position API ─────────────────────────────────────────────
// Called every 15 seconds by the tracking page
// Returns driver GPS, status, driver info

export async function getTrackingPosition(token: string) {
  // 1. The booking, its driver and the driver's live row — ONE query (15 Oct, step 4).
  //    booking_ref, arrived_at, en_route_at, updated_at and drivers.last_* are not
  //    in the Drizzle schema, so this is raw SQL.
  const rr: any = await db.execute(sql`
    select b.*, (b.completed_at at time zone 'utc') as _completed_utc, b.booking_ref as _ref,
           d.name as _d_name, d.vehicle_model as _d_model, d.vehicle_plate as _d_plate,
           d.last_lat as _d_lat, d.last_lng as _d_lng, d.last_seen_at as _d_at, d.last_heading as _d_heading, d.last_speed_kmh as _d_speed
      from bookings b
      left join drivers d on d.id = b.driver_id
     where b.tracking_token = ${token}
     limit 1`)
  const booking: any = rr?.rows?.[0] ?? (Array.isArray(rr) ? rr[0] : undefined)
  if (!booking) return { error: 'not_found' }
  if (booking._completed_utc != null) booking.completed_at = booking._completed_utc   // completed_at is stored without a zone (UTC); read it as UTC whatever the process TZ
  const bookingRef: string | undefined = booking._ref ? String(booking._ref) : undefined

  // 2. Closed 30 minutes after the ride finished (completed, cancelled, no-show, reset).
  const finishedAt = finishedAtOf(booking)
  if (finishedAt && Date.now() > finishedAt.getTime() + 30 * 60 * 1000) return { expired: true, status: pageStatusOf(booking) }

  // 3. Driver card.
  const driverName   = booking._d_name ? String(booking._d_name) : 'Your driver'
  const vehicleModel = booking._d_model ? String(booking._d_model) : 'Comfort vehicle'
  const vehiclePlate = booking._d_plate ? String(booking._d_plate) : ''

  // 4. Driver GPS — the driver's live row first (written every second whatever
  //    the ride gate says), the ride row as the fallback. Shown from the Start
  //    tap or 30 minutes before the booked time (AK, 15 Oct), never after the end.
  const num = (x: any) => (x == null || x === '' ? null : Number(x))
  const started = !!(booking.en_route_at || booking.journey_started_at)
  const due = booking.scheduled_for ? new Date(booking.scheduled_for).getTime() : null
  const showCar = !!booking.driver_id && !finishedAt && (started || (due != null && due <= Date.now() + 30 * 60_000))
  const dAt = booking._d_at ? new Date(booking._d_at).getTime() : 0
  const bAt = booking.driver_updated_at ? new Date(booking.driver_updated_at).getTime() : 0
  let liveLat: number | null = null
  let liveLng: number | null = null
  let positionAgeS: number | null = null
  let heading: number | null = null
  let speedKmh: number | null = null
  const driverFixFresh = dAt > 0 && (started || Date.now() - dAt <= DRIVER_FIX_MAX_AGE_S * 1000)
  if (showCar) {
    if (num(booking._d_lat) != null && num(booking._d_lng) != null && dAt >= bAt && driverFixFresh) {
      liveLat = num(booking._d_lat); liveLng = num(booking._d_lng)
      positionAgeS = Math.max(0, Math.round((Date.now() - dAt) / 1000))
      speedKmh = num(booking._d_speed)
      const h = num(booking._d_heading)
      if (h != null && isFinite(h) && (speedKmh == null || speedKmh > STOPPED_KMH)) heading = ((h % 360) + 360) % 360
    } else if (num(booking.driver_lat) != null && num(booking.driver_lng) != null) {
      liveLat = num(booking.driver_lat); liveLng = num(booking.driver_lng)
      positionAgeS = bAt ? Math.max(0, Math.round((Date.now() - bAt) / 1000)) : null
    }
  }
  const stale = positionAgeS != null && positionAgeS > STALE_AFTER_S

  // Heading fallback for a driver row that has no heading yet (older DB function):
  // the last two trail points of this ride.
  if (showCar && heading == null && liveLat != null) {
    try {
      const recent = await db
        .select({ lat: driver_locations.lat, lng: driver_locations.lng, heading: driver_locations.heading, speed_kmh: driver_locations.speed_kmh })
        .from(driver_locations)
        .where(eq(driver_locations.booking_id, booking.id))
        .orderBy(desc(driver_locations.recorded_at))
        .limit(2)
      const cur = recent[0]
      if (cur) {
        const s = cur.speed_kmh == null ? null : Number(cur.speed_kmh)
        if (speedKmh == null && s != null && isFinite(s)) speedKmh = s
        const h = cur.heading == null ? null : Number(cur.heading)
        if (h != null && isFinite(h) && (speedKmh == null || speedKmh > STOPPED_KMH)) heading = ((h % 360) + 360) % 360
      }
      if (heading == null && recent.length >= 2) {
        const [a, b] = recent
        const dLng = (Number(a.lng) - Number(b.lng)) * Math.cos(Number(a.lat) * Math.PI / 180)
        const dLat = (Number(a.lat) - Number(b.lat))
        if (dLng !== 0 || dLat !== 0) heading = (Math.atan2(dLng, dLat) * 180 / Math.PI + 360) % 360
      }
    } catch { /* heading is optional */ }
  }

  // 5. Waypoints — pickup, stops, destination with stored coords (geocode
  //    fallback for pickup on older bookings).
  let pickupLat: number | null = null
  let pickupLng: number | null = null
  let destLat: number | null = null
  let destLng: number | null = null
  const stops: Array<{ lat: number; lng: number; address?: string; seq: number }> = []
  let pickupAddress = ''
  let destAddress = ''
  try {
    const wpsRaw = typeof booking.waypoints === 'string' ? JSON.parse(booking.waypoints) : booking.waypoints
    const wps = wpsRaw as Array<{ type?: string; address?: string; place_name?: string; tag?: string; access_point_name?: string; lat?: number; lng?: number }> | null
    // Build 6: same words as the card's bold line — "door, tag-or-Google-name"
    // ("Grand Parking P2, The Dubai Mall"; "Home"). Address only as a fallback.
    const label = (w?: { address?: string; place_name?: string; tag?: string; access_point_name?: string } | null) => {
      const name = String(w?.tag || w?.place_name || w?.address || '').trim()
      const door = String(w?.access_point_name || '').trim()
      return door && name ? `${door}, ${name}` : (name || door)
    }
    const pickup = wps?.find(w => w.type === 'pickup' || w.type === 'origin') ?? wps?.[0]
    pickupAddress = label(pickup)
    if (pickup?.lat && pickup?.lng) {
      pickupLat = pickup.lat
      pickupLng = pickup.lng
    } else if (pickup?.address) {
      const coords = await geocodePickup(booking.id, pickup.address)
      if (coords) { pickupLat = coords.lat; pickupLng = coords.lng }
    }
    const dest = wps?.find(w => w.type === 'destination') ?? (wps && wps.length > 1 ? wps[wps.length - 1] : null)
    destAddress = label(dest)
    if (dest?.lat && dest?.lng) { destLat = dest.lat; destLng = dest.lng }
    let seq = 0
    for (const w of wps ?? []) {
      if (w.type !== 'stop') continue
      seq++                                   // stops.sequence counts every stop waypoint, with or without coordinates
      if (w.lat && w.lng) stops.push({ lat: w.lat, lng: w.lng, address: label(w) || undefined, seq })
    }
  } catch { /* markers are optional; ignore failures */ }

  // 5b. Which leg of the journey the car is on.
  //     The driver app records every stop event exactly: stops.stop_confirmed_at
  //     when he taps "I'm at the stop", stops.departure_at when he taps Continue,
  //     and the booking sits in an at_stop_* status in between. So this is a
  //     plain read of the stops table, matched to the waypoint stops by order.
  //     A stop is DONE once departed (or once a later stop has been reached —
  //     the backend closes a forgotten stop automatically). The current leg is
  //     the first stop not yet done.
  // 15 Oct (step 5): in the ride = the driver tapped Start (same rule as the page status), not the
  // raw booking status, which is not always 'active' during the ride (AK's rides showed "final destination").
  const inRide = pageStatusOf(booking) === 'active'
  let currentStopIndex: number | null = null   // 0-based; null = heading to the final destination
  let waitingAtStop = false
  let stopWaitingSince: string | null = null   // the current stop's "I'm at the stop" time
  const stopsDone: boolean[] = stops.map(() => false)
  const stopsDoneAt: Array<string | null> = stops.map(() => null)
  try {
    if (inRide && stops.length > 0) {
      const rows = await db
        .select({ sequence: stopsTable.sequence, confirmed: stopsTable.stop_confirmed_at, departed: stopsTable.departure_at })
        .from(stopsTable)
        .where(eq(stopsTable.booking_id, booking.id))
        .orderBy(stopsTable.sequence)
      const bySeq = new Map(rows.map(r => [Number(r.sequence), r]))
      // Highest stop sequence the driver has reached so far; everything before it is done.
      let highestReached = -1
      rows.forEach(r => { if (r.confirmed) highestReached = Math.max(highestReached, Number(r.sequence)) })
      for (let i = 0; i < stops.length; i++) {
        const r = bySeq.get(stops[i].seq)
        if (!r) continue
        if (r.departed || stops[i].seq < highestReached) { stopsDone[i] = true; stopsDoneAt[i] = iso(r.departed) }
      }
      const next = stopsDone.findIndex(done => !done)
      if (next !== -1) {
        currentStopIndex = next
        const r = bySeq.get(stops[next].seq)
        waitingAtStop = AT_STOP_STATUSES.includes(booking.status ?? '') ||
                        (!!r?.confirmed && !r?.departed)
        if (waitingAtStop && r?.confirmed) stopWaitingSince = iso(r.confirmed)
      }
    }
  } catch { /* leg progress is optional — the page falls back to the plain status */ }

  // 6. Road route + Google ETA (Directions API, cached).
  //    Before the ride: driver → pickup, refreshed ≤ every 45s.
  //    During the ride: car → remaining stops → destination, refreshed ≤ every
  //    2 minutes (kept coarse to hold Directions cost down on a long ride).
  let routePolyline: string | null = null
  let googleEta: number | null = null          // minutes to the NEXT point (step 5) — was the whole remaining route
  let legsEta: number[] = []                   // cumulative minutes to each remaining point, in order
  const takeLegs = (r: { etaMinutes: number | null; legMinutes: number[] }) => {
    let acc = 0
    legsEta = r.legMinutes.map(m => (acc += m))
    googleEta = legsEta.length ? legsEta[0] : r.etaMinutes
  }
  try {
    if (inRide && liveLat && liveLng && destLat && destLng) {
      // From where the car IS to where it is going — not from the pickup, which is
      // already behind them. Any stop the car has finished with is dropped from the
      // route, so the line on the map is the road still to be driven.
      const remaining = stops.filter((_, i) => !stopsDone[i]).map(s => ({ lat: s.lat, lng: s.lng }))
      const r = await fetchRoute(
        `ride:${booking.id}`, 60 * 1000,                 // step 5: the ETA is to the NEXT point now → refreshed every minute
        { lat: Number(liveLat), lng: Number(liveLng) },
        { lat: destLat, lng: destLng },
        remaining,
      )
      if (r) { routePolyline = r.polyline; takeLegs(r) }
    } else if (inRide && pickupLat && pickupLng && destLat && destLng) {
      // No live fix yet — fall back to the whole planned route so the map is not blank.
      const r = await fetchRoute(
        `ride-plan:${booking.id}`, 24 * 60 * 60 * 1000,
        { lat: pickupLat, lng: pickupLng },
        { lat: destLat, lng: destLng },
        stops.filter((_, i) => !stopsDone[i]).map(s => ({ lat: s.lat, lng: s.lng })),   // remaining stops only, like the live route
      )
      if (r) { routePolyline = r.polyline; takeLegs(r) }
    } else if (!inRide && liveLat && liveLng && pickupLat && pickupLng) {
      const r = await fetchRoute(
        `pickup:${booking.id}`, 45 * 1000,
        { lat: Number(liveLat), lng: Number(liveLng) },
        { lat: pickupLat, lng: pickupLng },
        [],
      )
      if (r) { routePolyline = r.polyline; takeLegs(r) }
    }
  } catch { /* route is optional */ }

  // Page status from the booking row only (15 Oct, step 4): the driver app writes
  // bookings.en_route_at / arrived_at / journey_started_at; dispatches is not read.
  const pageStatus = pageStatusOf(booking)

  return {
    lat:          liveLat,
    lng:          liveLng,
    heading:      heading,
    pickup_lat:   pickupLat,
    pickup_lng:   pickupLng,
    dest_lat:     destLat,
    dest_lng:     destLng,
    stops:        stops,
    route:        routePolyline,
    eta_minutes:  googleEta,
    driver_name:  driverName,
    vehicle_model: vehicleModel,
    vehicle_plate: vehiclePlate,
    booking_ref:  bookingRef,
    status:       pageStatus,
    speed_kmh:      speedKmh,
    position_age_s: positionAgeS,
    stale:          stale,
    pickup_address: pickupAddress,
    dest_address:   destAddress,
    stops_done:     stopsDone,
    current_stop:   currentStopIndex,
    waiting_at_stop: waitingAtStop,
    show_car:     showCar,
    expired:      false,
    // 15 Oct (step 5)
    legs_eta:       legsEta,                                   // minutes to each remaining point (stops…, drop-off); before the ride: [pickup]
    route_v:        routeVersion(booking.waypoints),           // changes when the route changes → the page rebuilds its list and line
    scheduled_for:  iso(booking.scheduled_for),
    arrived_at:     iso(booking.arrived_at),
    started_at:     iso(booking.journey_started_at),
    completed_at:   iso(booking.completed_at),
    stop_waiting_since: stopWaitingSince,
    stops_done_at:  stopsDoneAt,
  }
}

// ── Tracking Page HTML ────────────────────────────────────────
// 15 Oct (step 5): the page moved to trackingPage.ts (fonts, icons, the new leg-by-leg status).
export { getTrackingHTML } from './trackingPage'
