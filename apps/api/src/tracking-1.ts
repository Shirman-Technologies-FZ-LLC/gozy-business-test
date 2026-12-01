import { db } from '@gozy/db'
import { bookings, drivers, driver_locations, dispatches, stops as stopsTable } from '@gozy/db/schema'
import { eq, desc, sql } from 'drizzle-orm'

// ── Live-tracking tuning ─────────────────────────────────────
// Below this speed the car is treated as standing still: its reported heading
// is noise at that point, so we keep the last real direction instead.
const STOPPED_KMH = 3
// A fix older than this means the driver's phone has gone quiet. The app is
// meant to send one every second; in practice, until the app is fixed, gaps of
// a minute are normal, so this is set loosely for now. Drop it to 30 once the
// app really delivers one fix a second.
const STALE_AFTER_S = 90
// Booking statuses that mean the passenger is in the car.
const IN_RIDE_STATUSES = ['active', 'at_stop_free', 'at_stop_charged', 'at_stop_warning']
const AT_STOP_STATUSES = ['at_stop_free', 'at_stop_charged', 'at_stop_warning']

// ── Pickup geocode cache ─────────────────────────────────────
// Bookings store the pickup as address text, not coordinates. To place
// the pickup pin and compute an ETA, we geocode the pickup address once
// and cache it in memory (keyed by booking id) so the 15-second polling
// loop never re-geocodes the same booking.
const pickupCache = new Map<string, { lat: number; lng: number } | null>()

// ── Route cache ──────────────────────────────────────────────
// Road routes from Google Directions API. Cached to keep costs tiny:
//  - to_pickup (driver → pickup): refreshed at most every 45s
//  - in_ride (pickup → stops → destination): fetched once per booking
const routeCache = new Map<string, { polyline: string; etaMinutes: number | null; fetchedAt: number }>()

async function fetchRoute(
  cacheKey: string,
  ttlMs: number,
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
  waypoints: Array<{ lat: number; lng: number }>,
): Promise<{ polyline: string; etaMinutes: number | null } | null> {
  const cached = routeCache.get(cacheKey)
  if (cached && Date.now() - cached.fetchedAt < ttlMs) {
    return { polyline: cached.polyline, etaMinutes: cached.etaMinutes }
  }
  const key = process.env.GOOGLE_MAPS_API_KEY
  if (!key) return cached ? { polyline: cached.polyline, etaMinutes: cached.etaMinutes } : null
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
    const res = await fetch(url)
    const data = await res.json() as {
      routes?: Array<{
        overview_polyline?: { points?: string }
        legs?: Array<{ duration?: { value?: number }; duration_in_traffic?: { value?: number } }>
      }>
    }
    const route = data.routes?.[0]
    const polyline = route?.overview_polyline?.points
    if (!polyline) return cached ? { polyline: cached.polyline, etaMinutes: cached.etaMinutes } : null
    let secs = 0
    for (const leg of route?.legs ?? []) {
      secs += leg.duration_in_traffic?.value ?? leg.duration?.value ?? 0
    }
    const etaMinutes = secs > 0 ? Math.max(1, Math.round(secs / 60)) : null
    routeCache.set(cacheKey, { polyline, etaMinutes, fetchedAt: Date.now() })
    return { polyline, etaMinutes }
  } catch {
    return cached ? { polyline: cached.polyline, etaMinutes: cached.etaMinutes } : null
  }
}

async function geocodePickup(bookingId: string, address: string): Promise<{ lat: number; lng: number } | null> {
  if (pickupCache.has(bookingId)) return pickupCache.get(bookingId)!
  const key = process.env.GOOGLE_MAPS_API_KEY
  if (!key || !address) { pickupCache.set(bookingId, null); return null }
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${key}`
    const res = await fetch(url)
    const data = await res.json() as { results?: Array<{ geometry?: { location?: { lat: number; lng: number } } }> }
    const loc = data.results?.[0]?.geometry?.location
    const coords = loc ? { lat: loc.lat, lng: loc.lng } : null
    pickupCache.set(bookingId, coords)
    return coords
  } catch {
    pickupCache.set(bookingId, null)
    return null
  }
}

// ── Position API ─────────────────────────────────────────────
// Called every 15 seconds by the tracking page
// Returns driver GPS, status, driver info

export async function getTrackingPosition(token: string) {
  // 1. Find booking by tracking token
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.tracking_token, token))
    .limit(1)

  if (!booking) return { error: 'not_found' }

  // Booking reference (DB-generated; not in the Drizzle schema, so read raw).
  let bookingRef: string | undefined
  try {
    const rr: any = await db.execute(sql`select booking_ref from bookings where tracking_token = ${token} limit 1`)
    const row = rr?.rows?.[0] ?? (Array.isArray(rr) ? rr[0] : undefined)
    bookingRef = row?.booking_ref ? String(row.booking_ref) : undefined
  } catch { /* ignore — page still works without the ref */ }

  // 2. Check if expired (completed_at + 30 minutes)
  if (booking.completed_at) {
    const expiry = new Date(booking.completed_at.getTime() + 30 * 60 * 1000)
    if (new Date() > expiry) return { expired: true }
  }

  // 3. Get driver info.
  //    bookings.driver_id is the driver of record — reassignment, hand-back and
  //    cancellation all write it. The newest dispatch row is only a fallback for
  //    the moment before driver_id is set.
  let driverName = 'Your driver'
  let vehicleModel = 'Comfort vehicle'
  let vehiclePlate = ''
  let driverPhone = ''

  let driverId: string | null = booking.driver_id ?? null
  if (!driverId) {
    try {
      const [d] = await db
        .select({ driver_id: dispatches.driver_id })
        .from(dispatches)
        .where(eq(dispatches.booking_id, booking.id))
        .orderBy(desc(dispatches.assigned_at))
        .limit(1)
      if (d?.driver_id) driverId = d.driver_id
    } catch { /* no driver yet */ }
  }

  if (driverId) {
    const [driver] = await db
      .select()
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1)

    if (driver) {
      driverName   = driver.name
      vehicleModel = driver.vehicle_model ?? 'Comfort vehicle'
      vehiclePlate = driver.vehicle_plate ?? ''
      driverPhone  = driver.phone ?? ''
    }
  }

  // 4. Driver GPS — read the FRESH position the driver app writes every ~10s
  //    to bookings.driver_lat / driver_lng / driver_updated_at.
  //    (The driver_locations table lags, so we don't use it for the live dot.)
  const liveLat = booking.driver_lat ?? null
  const liveLng = booking.driver_lng ?? null

  // How old that fix is, in seconds. The page shows "Updated just now" while this
  // is small and warns the customer once the phone has gone quiet.
  let positionAgeS: number | null = null
  if (booking.driver_updated_at) {
    positionAgeS = Math.max(0, Math.round((Date.now() - new Date(booking.driver_updated_at).getTime()) / 1000))
  }
  const stale = positionAgeS != null && positionAgeS > STALE_AFTER_S

  // Heading and speed. The driver app already sends both, and driver_locations
  // stores them — use the real values when the car is actually moving. A parked
  // car reports a meaningless heading, so below walking pace we keep the last
  // direction rather than spinning the icon. Two-point bearing is the fallback
  // for older rows where heading was never written.
  let heading: number | null = null
  let speedKmh: number | null = null
  try {
    const recent = await db
      .select({
        lat: driver_locations.lat,
        lng: driver_locations.lng,
        heading: driver_locations.heading,
        speed_kmh: driver_locations.speed_kmh,
      })
      .from(driver_locations)
      .where(eq(driver_locations.booking_id, booking.id))
      .orderBy(desc(driver_locations.recorded_at))
      .limit(2)

    const cur = recent[0]
    if (cur) {
      const s = cur.speed_kmh == null ? null : Number(cur.speed_kmh)
      if (s != null && isFinite(s)) speedKmh = s
      const h = cur.heading == null ? null : Number(cur.heading)
      if (h != null && isFinite(h) && (speedKmh == null || speedKmh > STOPPED_KMH)) {
        heading = ((h % 360) + 360) % 360
      }
    }
    if (heading == null && recent.length >= 2) {
      const [a, b] = recent
      const dLng = (Number(a.lng) - Number(b.lng))
      const dLat = (Number(a.lat) - Number(b.lat))
      if (dLng !== 0 || dLat !== 0) {
        // bearing in degrees, 0 = north/up
        heading = (Math.atan2(dLng, dLat) * 180 / Math.PI + 360) % 360
      }
    }
  } catch { /* heading and speed are optional */ }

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
    const wps = booking.waypoints as Array<{ type?: string; address?: string; place_name?: string; lat?: number; lng?: number }> | null
    const label = (w?: { address?: string; place_name?: string } | null) =>
      String(w?.place_name || w?.address || '').trim()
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
  const inRide = IN_RIDE_STATUSES.includes(booking.status ?? '')
  let currentStopIndex: number | null = null   // 0-based; null = heading to the final destination
  let waitingAtStop = false
  const stopsDone: boolean[] = stops.map(() => false)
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
        if (r.departed || stops[i].seq < highestReached) stopsDone[i] = true
      }
      const next = stopsDone.findIndex(done => !done)
      if (next !== -1) {
        currentStopIndex = next
        const r = bySeq.get(stops[next].seq)
        waitingAtStop = AT_STOP_STATUSES.includes(booking.status ?? '') ||
                        (!!r?.confirmed && !r?.departed)
      }
    }
  } catch { /* leg progress is optional — the page falls back to the plain status */ }

  // 6. Road route + Google ETA (Directions API, cached).
  //    Before the ride: driver → pickup, refreshed ≤ every 45s.
  //    During the ride: car → remaining stops → destination, refreshed ≤ every
  //    2 minutes (kept coarse to hold Directions cost down on a long ride).
  let routePolyline: string | null = null
  let googleEta: number | null = null
  try {
    if (inRide && liveLat && liveLng && destLat && destLng) {
      // From where the car IS to where it is going — not from the pickup, which is
      // already behind them. Any stop the car has finished with is dropped from the
      // route, so the line on the map is the road still to be driven.
      const remaining = stops.filter((_, i) => !stopsDone[i]).map(s => ({ lat: s.lat, lng: s.lng }))
      const r = await fetchRoute(
        `ride:${booking.id}`, 120 * 1000,
        { lat: Number(liveLat), lng: Number(liveLng) },
        { lat: destLat, lng: destLng },
        remaining,
      )
      if (r) { routePolyline = r.polyline; googleEta = r.etaMinutes }
    } else if (inRide && pickupLat && pickupLng && destLat && destLng) {
      // No live fix yet — fall back to the whole planned route so the map is not blank.
      const r = await fetchRoute(
        `ride-plan:${booking.id}`, 24 * 60 * 60 * 1000,
        { lat: pickupLat, lng: pickupLng },
        { lat: destLat, lng: destLng },
        stops.map(s => ({ lat: s.lat, lng: s.lng })),
      )
      if (r) { routePolyline = r.polyline; googleEta = r.etaMinutes }
    } else if (!inRide && liveLat && liveLng && pickupLat && pickupLng) {
      const r = await fetchRoute(
        `pickup:${booking.id}`, 45 * 1000,
        { lat: Number(liveLat), lng: Number(liveLng) },
        { lat: pickupLat, lng: pickupLng },
        [],
      )
      if (r) { routePolyline = r.polyline; googleEta = r.etaMinutes }
    }
  } catch { /* route is optional */ }

  // Driver arrival — the driver app sets dispatches.status = 'arrived'
  // (and arrived_at) when the driver taps Arrive. Surface it so the OPEN
  // tracking page flips to "Your driver has arrived" — no new message.
  // 'active' (ride started) / 'completed' / 'cancelled' take priority.
  let pageStatus = booking.status ?? 'scheduled'
  if (inRide) pageStatus = 'active'   // at_stop_* is still "in the ride" as far as the page is concerned
  if (pageStatus !== 'active' && pageStatus !== 'completed' && pageStatus !== 'cancelled') {
    try {
      const [dispatch] = await db
        .select({ status: dispatches.status, arrived_at: dispatches.arrived_at })
        .from(dispatches)
        .where(eq(dispatches.booking_id, booking.id))
        .orderBy(desc(dispatches.assigned_at))
        .limit(1)
      const hasArrived = !!dispatch && (
        dispatch.arrived_at != null ||
        ['arrived', 'in_progress', 'completed'].includes(dispatch.status)
      )
      if (hasArrived) pageStatus = 'arrived'
    } catch { /* arrival is optional — fall back to booking.status */ }
  }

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
    driver_phone: driverPhone,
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
    expired:      false,
  }
}

// ── Tracking Page HTML ────────────────────────────────────────
// Self-contained single-file React-like page
// Served at GET /track/:token
// Polls /api/track/:token/position every second (POLL_MS)

export function getTrackingHTML(token: string, mapsKey: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no">
  <title>Gozy — Track your ride</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, sans-serif; background: #fff; overflow: hidden; }
    #map { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; }

    /* Status bar — top */
    #status-bar {
      position: fixed; top: 0; left: 0; right: 0; z-index: 200;
      background: #fff;
      padding: 10px 20px 10px;
      box-shadow: 0 1px 12px rgba(0,0,0,0.08);
      display: flex; align-items: center; gap: 14px;
    }
    #gozy-logo { height: 26px; width: auto; flex-shrink: 0; }
    #status-content { flex: 1; }

    #status-text {
      font-size: 16px; font-weight: 600; color: #1a1a1a; line-height: 1.2;
    }
    #eta-text {
      font-size: 12px; color: #888; margin-top: 2px;
    }

    /* Driver card — bottom */
    #driver-card {
      position: fixed; bottom: 0; left: 0; right: 0; z-index: 200;
      background: #fff;
      padding: 20px 20px 32px;
      border-radius: 20px 20px 0 0;
      box-shadow: 0 -2px 20px rgba(0,0,0,0.08);
    }
    #driver-row {
      display: flex; align-items: center; gap: 14px;
    }
    #driver-avatar {
      width: 48px; height: 48px; border-radius: 50%;
      background: #E1F5EE;
      display: flex; align-items: center; justify-content: center;
      font-size: 20px; font-weight: 700; color: #0F6E56;
      flex-shrink: 0;
    }
    #driver-info { flex: 1; }
    #driver-name { font-size: 16px; font-weight: 600; color: #1a1a1a; }
    #vehicle-info { font-size: 13px; color: #888; margin-top: 2px; }
    /* Call button — Option A: round icon on the driver row (AK, 14 Sep 2026) */
    #call-driver {
      width: 44px; height: 44px; border-radius: 50%;
      background: #0F6E56; color: #fff;
      display: none; align-items: center; justify-content: center;
      flex-shrink: 0; text-decoration: none;
    }
    #call-driver.show { display: flex; }
    #call-driver svg { width: 20px; height: 20px; fill: #fff; }

    /* Addresses — closed by default, one summary row; tap to open the full list */
    #addr { margin-top: 18px; padding-top: 18px; border-top: 1px solid #EFEFEF; display: none; }
    #addr.show { display: block; }
    #addr-summary { display: flex; align-items: center; gap: 12px; cursor: pointer; }
    #addr-summary .legdot { margin-top: 0; }
    .sumtext { flex: 1; min-width: 0; }
    .sumaddr { font-size: 14px; color: #1a1a1a; line-height: 1.4; margin-top: 1px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .chev { width: 28px; height: 28px; border-radius: 50%; background: #F3F6F4; flex-shrink: 0;
      display: flex; align-items: center; justify-content: center; }
    .chev svg { width: 14px; height: 14px; fill: #6B7A76; transition: transform .2s; }
    #addr.open .chev svg { transform: rotate(180deg); }
    #addr.open .sumaddr { display: none; }
    #addr.open #addr-summary .legdot { display: none; }
    #addr-legs { display: none; margin-top: 16px; flex-direction: column; gap: 14px; }
    #addr.open #addr-legs { display: flex; }
    .leg { display: flex; gap: 12px; align-items: flex-start; }
    .legdot { width: 10px; height: 10px; border-radius: 50%; margin-top: 5px; flex-shrink: 0; }
    .legdot.from { background: #fff; border: 2px solid #0F6E56; }
    .legdot.to { background: #0F6E56; }
    .legdot.stop { background: #0F6E56; border-radius: 2px; transform: rotate(45deg); }
    .leglabel { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: #A8B2AE; }
    .legaddr { font-size: 14px; color: #1a1a1a; line-height: 1.4; margin-top: 1px; }
    .leg.done .legaddr { color: #A8B2AE; text-decoration: line-through; }
    .leg.done .legdot { background: #C9D3D0; border-color: #C9D3D0; }
    .leg.current .leglabel { color: #0F6E56; font-weight: 700; }

    /* Freshness line — how recent the driver's position is */
    #freshness { margin-top: 16px; font-size: 12px; color: #A8B2AE; display: none; align-items: center; gap: 7px; }
    #freshness.show { display: flex; }
    #freshness .pulse-dot { width: 6px; height: 6px; margin: 0; }
    #freshness.stale { color: #C98A16; }
    .pulse-dot.stale { background: #E0A72F; animation: none; }
    body.stale #status-text { color: #8A6118; }

    /* Pulse dot */
    .pulse-dot {
      display: inline-block; width: 8px; height: 8px;
      background: #0F6E56; border-radius: 50%;
      margin-right: 8px; vertical-align: middle;
      animation: pulse 1.8s ease-in-out infinite;
    }
    @keyframes pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:0.4;transform:scale(0.8)} }

    /* Complete state */
    .complete #status-label { color: #888; }
    .complete .pulse-dot { background: #888; animation: none; }

    /* Loading state */
    #loading {
      position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%);
      z-index: 300; text-align: center;
    }
    #loading p { font-size: 14px; color: #888; margin-top: 8px; }
    .spinner {
      width: 32px; height: 32px; border: 3px solid #E1F5EE;
      border-top-color: #0F6E56; border-radius: 50%;
      animation: spin 0.8s linear infinite; margin: 0 auto;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>

  <div id="loading">
    <div class="spinner"></div>
    <p>Getting your driver's location...</p>
  </div>

  <!-- Status bar -->
  <div id="status-bar">
    <img id="gozy-logo" src="https://d2h53npklbwikx.cloudfront.net/logo.png" alt="Gozy" />
    <div id="status-content">
      <div id="status-text"><span class="pulse-dot"></span>Your driver is on the way</div>
      <div id="eta-text">Locating driver...</div>
    </div>
    <div id="booking-ref" style="margin-left:auto;font-family:'JetBrains Mono',ui-monospace,Menlo,monospace;font-size:12px;font-weight:600;letter-spacing:1.5px;color:#8FA8A8;white-space:nowrap;align-self:flex-start"></div>
  </div>

  <!-- Map -->
  <div id="map"></div>

  <!-- Driver card -->
  <div id="driver-card">
    <div id="driver-row">
      <div id="driver-avatar">G</div>
      <div id="driver-info">
        <div id="driver-name">Loading...</div>
        <div id="vehicle-info">Locating...</div>
      </div>
      <a id="call-driver" href="#" aria-label="Call your driver"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.2.4 2.4.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.4 0 .8-.2 1l-2.3 2.2z"/></svg></a>
    </div>

    <!-- Addresses: closed by default (one line), tap to open pickup → stops → drop-off -->
    <div id="addr">
      <div id="addr-summary" onclick="toggleAddr()">
        <div class="legdot to"></div>
        <div class="sumtext">
          <div class="leglabel" id="addr-sumlabel">Drop-off</div>
          <div class="sumaddr" id="addr-sumaddr"></div>
        </div>
        <div class="chev"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.4 8.6 12 13.2l4.6-4.6L18 10l-6 6-6-6z"/></svg></div>
      </div>
      <div id="addr-legs"></div>
    </div>

    <div id="freshness"><span class="pulse-dot"></span><span id="freshness-text">Updated just now</span></div>
  </div>

  <script>
    var TOKEN = ${JSON.stringify(token).replace(/</g, '\\u003c')};
    var map, driverMarker, pickupMarker = null, destMarker = null, stopMarkers = [], routeLine = null, lastRoute = null;
    var mapReady = false, firstLoad = true, fittedBounds = false;
    // Animation state — the car glides from prev to next position
    var animFrom = null, animTo = null, animStart = 0, animHeadingFrom = 0, animHeadingTo = 0;
    var POLL_MS = 1000; // ask the server once a second — the driver app sends once a second
    var ANIM_MS = 1000; // glide duration = poll interval so motion is continuous
    var glideMs = ANIM_MS; // stretched (up to 4s) when the phone is sending fixes less often
    // Dead reckoning: once the glide has finished and no new fix has arrived, keep
    // the car rolling at its last known speed and heading (up to PREDICT_MAX_MS)
    // so it never freezes between updates. A real fix always takes over.
    var predSpeedMs = 0, predHeading = 0, predFrom = null, predStart = 0;
    var PREDICT_MAX_MS = 4000;
    var lastFix = null, returnedToFix = false, lastFixAt = 0;
    var pollTimer = null, inFlight = false, reqSeq = 0, appliedSeq = 0;
    var addrBuilt = false;
    var GOZY_LOGO_B64 = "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";

    // Straight-line (Haversine) distance ÷ ~28 km/h city speed → minutes.
    // Simple, free estimate. Swap this one function for a Google Directions
    // call later if you want traffic-accurate, road-following ETAs.
    // Driver marker = Gozy car (SVG) with the real logo on the roof.
    // The car rotates to the heading; the logo counter-rotates to stay upright.
    function gozyCarIcon(heading) {
      var h = heading || 0;
      var svg =
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="72" height="72" viewBox="-15 -15 30 30">' +
          '<g transform="rotate(' + h + ')">' +
            '<g stroke="#ffffff" stroke-width="0.6" stroke-linejoin="round">' +
              '<rect x="-6" y="-13.5" width="12" height="27" rx="4.5" fill="#0F6E56"/>' +
              '<path d="M-3.8,-8.5 C-1.3,-9.7 1.3,-9.7 3.8,-8.5 L3.3,-6 L-3.3,-6 Z" fill="#dcefe9"/>' +
              '<path d="M-6,-5 L-7.3,-4.4 L-7.1,-3.1 L-5.8,-3.4 Z" fill="#0F6E56"/>' +
              '<path d="M6,-5 L7.3,-4.4 L7.1,-3.1 L5.8,-3.4 Z" fill="#0F6E56"/>' +
            '</g>' +
            '<g transform="rotate(' + (-h) + ')">' +
              '<image x="-5.25" y="-3.75" width="10.5" height="10.5" xlink:href="data:image/png;base64,' + GOZY_LOGO_B64 + '"/>' +
            '</g>' +
          '</g>' +
        '</svg>';
      return {
        url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg),
        scaledSize: new google.maps.Size(72, 72),
        anchor: new google.maps.Point(36, 36),
      };
    }

    // Glide animation — moves the car smoothly between GPS points.
    // Position updates every frame (cheap); the rotated icon only rebuilds
    // when heading changes >3° (rebuilding the SVG is the expensive part).
    var lastIconHeading = null;
    function animateCar(now) {
      if (driverMarker && animFrom && animTo && animStart) {
        var t = Math.min(1, (now - animStart) / glideMs);
        // ease-out for natural motion
        var e = 1 - Math.pow(1 - t, 2);
        var lat = animFrom.lat + (animTo.lat - animFrom.lat) * e;
        var lng = animFrom.lng + (animTo.lng - animFrom.lng) * e;
        driverMarker.setPosition(new google.maps.LatLng(lat, lng));
        var dh = ((animHeadingTo - animHeadingFrom + 540) % 360) - 180;
        var h = (animHeadingFrom + dh * e + 360) % 360;
        if (lastIconHeading === null || Math.abs(h - lastIconHeading) > 3) {
          driverMarker.setIcon(gozyCarIcon(h));
          lastIconHeading = h;
        }
        // Glide finished and the car was moving: roll forward on its last speed and heading.
        if (t >= 1 && predSpeedMs > 1.4 && predFrom) {
          var ahead = Math.min(Math.max(0, now - predStart), PREDICT_MAX_MS) / 1000;
          var metres = predSpeedMs * ahead;
          var rad = predHeading * Math.PI / 180;
          var dLat = (metres * Math.cos(rad)) / 111320;
          var dLng = (metres * Math.sin(rad)) / (111320 * Math.cos(predFrom.lat * Math.PI / 180) || 1);
          driverMarker.setPosition(new google.maps.LatLng(predFrom.lat + dLat, predFrom.lng + dLng));
        }
      }
      requestAnimationFrame(animateCar);
    }

    var addrClosedLabel = 'Drop-off', addrOpenLabel = 'Your route';
    function toggleAddr() {
      var a = document.getElementById('addr');
      if (!a) return;
      a.classList.toggle('open');
      var lbl = document.getElementById('addr-sumlabel');
      if (lbl) lbl.textContent = a.classList.contains('open') ? addrOpenLabel : addrClosedLabel;
    }

    function escapeHtml(s) {
      return String(s || '').replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }

    function ordinal(n) {
      return n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : n + 'th';
    }

    // The top line follows the journey: heading to / waiting at each stop, then the destination.
    function statusLine(data) {
      if (data.status === 'active') {
        if (data.stops && data.stops.length && data.current_stop !== null && data.current_stop !== undefined) {
          var n = ordinal(data.current_stop + 1);
          return data.waiting_at_stop ? 'Waiting at ' + n + ' stop' : 'Heading to ' + n + ' stop';
        }
        return 'Heading to final destination';
      }
      return STATUS_MESSAGES[data.status] || 'Your driver is on the way';
    }

    // Address block: built once from the waypoints, then only the done/current marks change.
    function renderAddresses(data) {
      var block = document.getElementById('addr');
      if (!block) return;
      var hasAny = (data.pickup_address || data.dest_address);
      if (!hasAny) return;
      block.classList.add('show');

      var stops = data.stops || [];
      var stopsDone = data.stops_done || [];
      var current = data.current_stop;
      var inRide = data.status === 'active';

      if (!addrBuilt) {
        var stopsNote = stops.length === 0 ? '' :
          ' · ' + stops.length + (stops.length === 1 ? ' stop' : ' stops') + ' on the way';
        addrClosedLabel = 'Drop-off' + stopsNote;
        addrOpenLabel = 'Your route' + stopsNote;
        document.getElementById('addr-sumlabel').textContent = addrClosedLabel;
        document.getElementById('addr-sumaddr').textContent = data.dest_address || '';

        var html = '';
        html += '<div class="leg" id="leg-pickup"><div class="legdot from"></div>' +
                '<div><div class="leglabel">Pickup</div><div class="legaddr">' + escapeHtml(data.pickup_address) + '</div></div></div>';
        for (var i = 0; i < stops.length; i++) {
          html += '<div class="leg" id="leg-stop-' + i + '"><div class="legdot stop"></div>' +
                  '<div><div class="leglabel">Stop ' + (i + 1) + '</div><div class="legaddr">' +
                  escapeHtml(stops[i].address || ('Stop ' + (i + 1))) + '</div></div></div>';
        }
        html += '<div class="leg" id="leg-dest"><div class="legdot to"></div>' +
                '<div><div class="leglabel">Drop-off</div><div class="legaddr">' + escapeHtml(data.dest_address) + '</div></div></div>';
        document.getElementById('addr-legs').innerHTML = html;
        addrBuilt = true;
      }

      // Progress marks — pickup is done once the ride is active; stops as the server reports.
      var lp = document.getElementById('leg-pickup');
      if (lp) lp.classList.toggle('done', inRide);
      for (var j = 0; j < stops.length; j++) {
        var el = document.getElementById('leg-stop-' + j);
        if (!el) continue;
        el.classList.toggle('done', !!stopsDone[j]);
        el.classList.toggle('current', inRide && current === j);
      }
      var ld = document.getElementById('leg-dest');
      if (ld) ld.classList.toggle('current', inRide && (current === null || current === undefined));
    }

    function renderFreshness(data) {
      var f = document.getElementById('freshness');
      var t = document.getElementById('freshness-text');
      if (!f || !t) return;
      if (data.position_age_s === null || data.position_age_s === undefined) { f.classList.remove('show'); return; }
      f.classList.add('show');
      var age = data.position_age_s;
      var stale = !!data.stale;
      f.classList.toggle('stale', stale);
      document.body.classList.toggle('stale', stale);
      var dots = document.querySelectorAll('.pulse-dot');
      for (var k = 0; k < dots.length; k++) dots[k].classList.toggle('stale', stale);
      if (!stale) {
        t.textContent = age <= 3 ? 'Updated just now' : 'Updated ' + age + 's ago';
      } else if (age < 120) {
        t.textContent = 'Driver’s signal dropped — last seen ' + age + 's ago';
      } else {
        t.textContent = 'Driver’s signal dropped — last seen ' + Math.round(age / 60) + ' min ago';
      }
    }

    function estimateEtaMinutes(lat1, lng1, lat2, lng2) {
      var R = 6371; // km
      var dLat = (lat2 - lat1) * Math.PI / 180;
      var dLng = (lng2 - lng1) * Math.PI / 180;
      var a = Math.sin(dLat/2) * Math.sin(dLat/2) +
              Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180) *
              Math.sin(dLng/2) * Math.sin(dLng/2);
      var km = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      var avgSpeedKmh = 28;
      var mins = Math.round((km / avgSpeedKmh) * 60);
      return Math.max(1, mins);
    }

    var STATUS_MESSAGES = {
      scheduled:  'Your driver is on the way',
      confirmed:  'Your driver is on the way',
      arrived:    'Your driver has arrived',
      active:     'Journey in progress',
      completed:  'Journey complete',
      cancelled:  'Ride cancelled',
    };

    function stopPolling() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }

    function setComplete(msg) {
      stopPolling();
      var f = document.getElementById('freshness');
      if (f) f.classList.remove('show');
      document.body.classList.remove('stale');
      document.getElementById('status-text').innerHTML = msg;
      document.getElementById('eta-text').textContent = 'Thank you for choosing Gozy. Go easy, habibi!';
      
      document.body.classList.add('complete');
      var dot = document.querySelector('.pulse-dot');
      if (dot) dot.remove();
    }

    async function fetchPosition() {
      if (inFlight) return;            // the previous ask has not come back yet
      if (!pollTimer && appliedSeq > 0) return;   // the ride is over — nothing more to ask
      inFlight = true;
      var mySeq = ++reqSeq;
      try {
        var res = await fetch('/api/track/' + TOKEN + '/position', { cache: 'no-store' });
        var data = await res.json();
        if (mySeq < appliedSeq) return;  // an older reply arriving late — ignore it
        if (!res.ok || data.error === 'server_error') return;   // a hiccup — keep what is on screen, try again next tick
        appliedSeq = mySeq;

        // Hide loading spinner
        var loading = document.getElementById('loading');
        if (loading) loading.style.display = 'none';

        if (data.error === 'not_found') {
          setComplete('Tracking link not found.');
          return;
        }

        if (data.expired) {
          setComplete('Journey complete. Thank you for choosing Gozy. Go easy, habibi!');
          return;
        }

        // Booking reference in the header
        if (data.booking_ref) {
          document.getElementById('booking-ref').textContent = 'REF ' + data.booking_ref;
        }

        // Update driver card
        var initials = (data.driver_name || 'G')[0].toUpperCase();
        document.getElementById('driver-avatar').textContent = initials;
        document.getElementById('driver-name').textContent = data.driver_name || 'Your driver';
        document.getElementById('vehicle-info').textContent =
          (data.vehicle_model || 'Comfort vehicle') +
          (data.vehicle_plate ? ' \u00b7 ' + data.vehicle_plate : '');

        // Call button — real driver number (AK, 14 Sep 2026: not masked)
        var callBtn = document.getElementById('call-driver');
        if (callBtn) {
          var phone = String(data.driver_phone || '').replace(/[^+0-9]/g, '');
          if (phone && data.status !== 'completed' && data.status !== 'cancelled') {
            callBtn.href = 'tel:' + phone;
            callBtn.classList.add('show');
          } else {
            callBtn.classList.remove('show');
          }
        }

        // Update status — follows the journey leg by leg
        var statusMsg = statusLine(data);
        document.getElementById('status-text').innerHTML =
          '<span class="pulse-dot"></span>' + statusMsg;

        renderAddresses(data);

        if (data.status === 'completed') {
          setComplete('Journey complete. Thank you for choosing Gozy. Go easy, habibi!');
          return;
        }
        if (data.status === 'cancelled') {
          setComplete('Ride cancelled');
          document.getElementById('eta-text').textContent = '';
          return;
        }

        renderFreshness(data);

        // Place / update the PICKUP pin (customer location) — classic teardrop
        if (data.pickup_lat && data.pickup_lng && mapReady && !pickupMarker) {
          var pickupPos = { lat: parseFloat(data.pickup_lat), lng: parseFloat(data.pickup_lng) };
          var pinSvg =
            '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="52" viewBox="0 0 40 52">' +
              '<path d="M20,2 C29.4,2 37,9.5 37,19 C37,32 20,50 20,50 C20,50 3,32 3,19 C3,9.5 10.6,2 20,2 Z" ' +
                'fill="#0F6E56" stroke="#ffffff" stroke-width="2.5"/>' +
              '<circle cx="20" cy="19" r="6" fill="#ffffff"/>' +
            '</svg>';
          pickupMarker = new google.maps.Marker({
            position: pickupPos,
            map: map,
            title: 'Pickup',
            icon: {
              url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(pinSvg),
              scaledSize: new google.maps.Size(40, 52),
              anchor: new google.maps.Point(20, 50),
            },
            zIndex: 1,
          });
        }

        // Destination marker (finish pin, darker) — once
        if (data.dest_lat && data.dest_lng && mapReady && !destMarker) {
          var destSvg =
            '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="52" viewBox="0 0 40 52">' +
              '<path d="M20,2 C29.4,2 37,9.5 37,19 C37,32 20,50 20,50 C20,50 3,32 3,19 C3,9.5 10.6,2 20,2 Z" ' +
                'fill="#1c2b27" stroke="#ffffff" stroke-width="2.5"/>' +
              '<rect x="14" y="13" width="12" height="12" fill="#ffffff"/>' +
              '<rect x="14" y="13" width="6" height="6" fill="#1c2b27"/>' +
              '<rect x="20" y="19" width="6" height="6" fill="#1c2b27"/>' +
            '</svg>';
          destMarker = new google.maps.Marker({
            position: { lat: parseFloat(data.dest_lat), lng: parseFloat(data.dest_lng) },
            map: map,
            title: 'Destination',
            icon: {
              url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(destSvg),
              scaledSize: new google.maps.Size(40, 52),
              anchor: new google.maps.Point(20, 50),
            },
            zIndex: 1,
          });
        }

        // Stop markers (small numbered dots) — once
        if (data.stops && data.stops.length && mapReady && stopMarkers.length === 0) {
          for (var si = 0; si < data.stops.length; si++) {
            var s = data.stops[si];
            var stopSvg =
              '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">' +
                '<circle cx="14" cy="14" r="12" fill="#0F6E56" stroke="#ffffff" stroke-width="2.5"/>' +
                '<text x="14" y="19" font-family="sans-serif" font-size="13" font-weight="bold" fill="#ffffff" text-anchor="middle">' + (si + 1) + '</text>' +
              '</svg>';
            stopMarkers.push(new google.maps.Marker({
              position: { lat: parseFloat(s.lat), lng: parseFloat(s.lng) },
              map: map,
              title: 'Stop ' + (si + 1),
              icon: {
                url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(stopSvg),
                scaledSize: new google.maps.Size(28, 28),
                anchor: new google.maps.Point(14, 14),
              },
              zIndex: 1,
            }));
          }
        }

        // Road route line (from Directions API polyline, decoded client-side)
        if (data.route && mapReady && data.route !== lastRoute && google.maps.geometry) {
          lastRoute = data.route;
          var path = google.maps.geometry.encoding.decodePath(data.route);
          if (routeLine) routeLine.setMap(null);
          routeLine = new google.maps.Polyline({
            path: path,
            map: map,
            strokeColor: '#0F6E56',
            strokeOpacity: 0.85,
            strokeWeight: 5,
          });
        }

        // Update driver position — smooth glide instead of teleport
        if (data.lat && data.lng && mapReady) {
          var pos = {
            lat: parseFloat(data.lat),
            lng: parseFloat(data.lng)
          };

          if (firstLoad) {
            map.setCenter(pos);
            map.setZoom(16);
            firstLoad = false;
          }

          var newHeading = (data.heading !== null && data.heading !== undefined) ? Number(data.heading) : animHeadingTo;

          // Same fix as last time (the phone has not sent a new one yet)? Leave the
          // car where it is — restarting the glide would drag it back to the old
          // point every second and it would rock back and forth.
          var sameFix = lastFix && lastFix.lat === pos.lat && lastFix.lng === pos.lng;
          if (!sameFix) {
            returnedToFix = false;
            // Glide over roughly the gap between fixes, so a phone that only
            // reports every few seconds still gives a steady slide, not a jump.
            var nowMs = performance.now();
            glideMs = lastFixAt ? Math.min(4000, Math.max(ANIM_MS, nowMs - lastFixAt)) : ANIM_MS;
            lastFixAt = nowMs;
          }
          lastFix = pos;

          if (!driverMarker) {
            driverMarker = new google.maps.Marker({
              position: pos,
              map: map,
              title: data.driver_name,
              icon: gozyCarIcon(newHeading),
              zIndex: 2,
            });
            animFrom = pos; animTo = pos;
            animHeadingFrom = newHeading; animHeadingTo = newHeading;
            animStart = performance.now();
          } else if (!sameFix) {
            // start a new glide from wherever the car currently is → new pos
            var cur = driverMarker.getPosition();
            animFrom = { lat: cur.lat(), lng: cur.lng() };
            animTo = pos;
            animHeadingFrom = animHeadingTo;
            animHeadingTo = newHeading;
            animStart = performance.now();
          }

          // Prediction state for the frames after this glide finishes. Only
          // predict when the phone says the car is moving and the fix is fresh;
          // a stale or parked car must sit exactly where it was last seen.
          // On a repeated fix the prediction is left alone: it has already run
          // its few seconds ahead and the car simply holds there.
          var spd = (data.speed_kmh !== null && data.speed_kmh !== undefined) ? Number(data.speed_kmh) : 0;
          if (data.stale || spd <= 3) {
            predSpeedMs = 0;
            predFrom = null;
            // Signal gone: bring the car back to the last real point if the
            // prediction had already carried it a few metres past.
            if (data.stale && driverMarker && sameFix && !returnedToFix) {
              var here = driverMarker.getPosition();
              animFrom = { lat: here.lat(), lng: here.lng() };
              animTo = pos;
              animStart = performance.now();
              returnedToFix = true;
            }
          } else if (!sameFix) {
            predSpeedMs = spd / 3.6;
            predHeading = newHeading;
            predFrom = pos;
            predStart = animStart + glideMs;
          }

          // Fit driver + pickup in view (once)
          if (pickupMarker && !fittedBounds) {
            var b = new google.maps.LatLngBounds();
            b.extend(pos);
            b.extend(pickupMarker.getPosition());
            if (destMarker) b.extend(destMarker.getPosition());
            map.fitBounds(b, 90);
            fittedBounds = true;
          }

          // ETA — prefer Google's traffic-aware minutes; fall back to estimate
          if (data.status === 'arrived') {
            document.getElementById('eta-text').textContent = 'Your driver is here — head down whenever you are ready.';
          } else if (data.status !== 'active' && data.pickup_lat && data.pickup_lng) {
            var etaMin = (data.eta_minutes !== null && data.eta_minutes !== undefined)
              ? data.eta_minutes
              : estimateEtaMinutes(pos.lat, pos.lng, parseFloat(data.pickup_lat), parseFloat(data.pickup_lng));
            document.getElementById('eta-text').textContent =
              (etaMin <= 1) ? 'Arriving now' : 'Arriving in ~' + etaMin + ' min';
          } else if (data.status === 'active' && data.waiting_at_stop) {
            document.getElementById('eta-text').textContent = 'Your driver is waiting for you';
          } else if (data.status === 'active' && data.eta_minutes) {
            document.getElementById('eta-text').textContent = '~' + data.eta_minutes + ' min to destination';
          } else {
            document.getElementById('eta-text').textContent = 'Location updated just now';
          }
        } else if (!data.lat) {
          document.getElementById('eta-text').textContent = 'Waiting for driver location...';
        }

      } catch (e) {
        console.error('Tracking error:', e);
        document.getElementById('eta-text').textContent = 'Updating...';
      } finally {
        inFlight = false;
      }
    }

    window.initMap = function() {
      map = new google.maps.Map(document.getElementById('map'), {
        zoom: 14,
        center: { lat: 25.2048, lng: 55.2708 },
        disableDefaultUI: true,
        zoomControl: false,
        gestureHandling: 'greedy',
        styles: [
          { featureType: 'poi', elementType: 'labels', stylers: [{ visibility: 'off' }] },
          { featureType: 'transit', stylers: [{ visibility: 'off' }] },
          { featureType: 'road', elementType: 'geometry',
            stylers: [{ color: '#f5f5f5' }] },
          { featureType: 'road.arterial', elementType: 'geometry',
            stylers: [{ color: '#ffffff' }] },
          { featureType: 'road.highway', elementType: 'geometry',
            stylers: [{ color: '#e8e8e8' }] },
          { featureType: 'water', stylers: [{ color: '#c9e8f0' }] },
          { featureType: 'landscape', stylers: [{ color: '#f2f2f2' }] },
        ]
      });
      mapReady = true;
      requestAnimationFrame(animateCar);
      fetchPosition();
      pollTimer = setInterval(fetchPosition, POLL_MS);
      // Coming back from another app or a locked screen: fetch straight away
      // instead of waiting for the next tick.
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') fetchPosition();
      });
    };
  </script>

  <script async defer
    src="https://maps.googleapis.com/maps/api/js?key=${mapsKey}&libraries=geometry&callback=initMap">
  </script>

</body>
</html>`
}
