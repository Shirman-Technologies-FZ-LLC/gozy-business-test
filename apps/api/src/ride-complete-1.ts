// ============================================================
// GOZY — RIDE COMPLETION & BALANCE DEDUCTION
// File: apps/api/src/ride-complete.ts
//
// Called (via Supabase webhook) when a booking is updated.
// Deducts the ride from the subscriber's PREPAID package balance
// and records the same km against the driver for settlement.
//
// Gozy sells prepaid packages (e.g. 80 rides + 2000 km). This does
// NOT charge money — it subtracts from the balance already paid for.
//
// IDEMPOTENCY — claim-first pattern (race-proof):
//   Atomically claim the booking with
//     UPDATE ... SET balance_deducted_at = now()
//     WHERE id = ? AND balance_deducted_at IS NULL
//   Only ONE caller can win this claim (Postgres row lock), even if
//   the webhook fires many times at once. Winner proceeds; rest stop.
//
// ORDER:
//   1. load booking
//   2. status guard (must be 'completed')
//   3. calc km (read-only; Google road routing — Build 21)
//   4. atomic claim (returning() — postgres-js has no rowCount)
//   5. won claim? proceed : stop
//   6. write audit row + km_actual + driver ride_km, deduct balance, notify
// ============================================================

import { db } from '@gozy/db'
import { bookings, subscribers, dispatches, driver_locations } from '@gozy/db/schema'
import { eq, and, gte, lte, asc, isNull, sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'
import { maybeWarnLowBalance } from './lowBalance'
import { sendCompletionCard } from './completionCard'

function rowsOf(res: any): any[] {
  return res?.rows ?? (Array.isArray(res) ? res : [])
}

// Resolve the destination's saved-place TAG (Home / Office / …) for a subscriber,
// matched by exact address or by ~60m coordinate proximity. '' if no saved place.
async function resolvePlaceTag(
  subscriberId: string,
  addr: string,
  lat: number | null,
  lng: number | null,
): Promise<string> {
  try {
    const rows = rowsOf(await db.execute(sql`
      select label from subscriber_places
      where subscriber_id = ${subscriberId}::uuid
        and (
          (${addr} <> '' and lower(address_text) = lower(${addr}))
          or (${lat} is not null and ${lng} is not null
              and abs(lat - ${lat}) < 0.0006 and abs(lng - ${lng}) < 0.0006)
        )
      order by last_used_at desc nulls last
      limit 1`))
    const tag = rows[0]?.label ? String(rows[0].label).trim() : ''
    return tag ? tag.charAt(0).toUpperCase() + tag.slice(1) : ''
  } catch {
    return ''
  }
}

// Destination label for the card. Matches the GREEN card exactly by reading the
// same source it used — the destination waypoint's place_name from the
// pending_bookings row this booking came from — then falls back progressively.
async function resolveDestinationLabel(
  bookingId: string,
  subscriberId: string | null,
  lastWp: any,
  addr: string,
  lat: number | null,
  lng: number | null,
): Promise<string> {
  // 1. EXACTLY like the green card: place_name from the pending_bookings row.
  try {
    const pr = rowsOf(await db.execute(sql`
      select waypoints from pending_bookings where booking_id = ${bookingId}::uuid
      order by created_at desc limit 1`))
    const pwps: any[] = Array.isArray(pr[0]?.waypoints) ? pr[0].waypoints : []
    const dest = [...pwps].reverse().find(w => String(w?.type ?? '').toLowerCase() === 'destination') ?? pwps[pwps.length - 1]
    const pn = dest?.place_name ? String(dest.place_name).trim() : ''
    if (pn) return pn
  } catch { /* fall through */ }
  // 2. place_name persisted on the booking's own waypoint, if present.
  const ownPn = lastWp?.place_name ? String(lastWp.place_name).trim() : ''
  if (ownPn) return ownPn
  // 3. saved-place tag (Home / Office) by address or coordinates.
  if (subscriberId) {
    const tag = await resolvePlaceTag(subscriberId, addr, lat, lng)
    if (tag) return tag
  }
  // 4. short address (first segment) as a last resort.
  return addr ? addr.split(',')[0].trim() : ''
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function sumTrailKm(points: Array<{ lat: number; lng: number }>): number {
  if (points.length < 2) return 0
  let total = 0
  for (let i = 1; i < points.length; i++) {
    const seg = haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng)
    if (seg >= 0.005) total += seg
  }
  return total
}

// ════════════════════════════════════════════════════════════
// ROAD-ACCURATE DISTANCE (Build 21, AK 14 Sep 2026)
//
// The old figure joined GPS points with straight lines. With a point every
// 60 seconds that cuts every bend, so gozy read ~20% SHORT of the car's
// odometer. The fix, in order:
//   1. Clean the trail  — drop parked jitter, drop impossible jumps.
//   2. Thin it          — at most MAX_ROUTE_POINTS well-spread points.
//   3. Route along roads— Google Directions through those points (as pass-
//                         through "via" waypoints), and take the road metres
//                         it returns. Straight-line stays as the fallback.
//   4. Measure quality  — how much of the journey the phone actually covered.
// Every ride's old figure, new figure, method and flags go to ride_km_audit
// so the two can be compared before anyone argues about a bill.
// ════════════════════════════════════════════════════════════
const BILL_WITH_ROAD_KM   = true   // false = keep billing the old straight-line figure (audit still written)
const PARKED_MOVE_M       = 20     // moves shorter than this are GPS drift while stopped
const MAX_SPEED_KMH       = 160    // faster than this between two points = a bad point
const MAX_ROUTE_POINTS    = 60     // hard cap on points sent to Google per ride (≤ 3 requests)
const VIA_PER_REQUEST     = 25     // Directions allows 25 waypoints per request
const COVERAGE_BUCKET_S   = 90     // journey is split into 90s slices; a slice with ≥1 fix counts as covered
const LOW_COVERAGE_PCT    = 50     // below this the ride is flagged
const ROAD_RATIO_SUSPECT  = 2.5    // road km more than 2.5× straight km = something routed badly

type TrailPoint = { lat: number; lng: number; t: number; speed: number | null }

// Postgres array literal for a list of short flag words: {a,b} — drizzle's
// sql template would otherwise expand a JS array as (a, b), which is not an array.
function pgTextArray(items: string[]): string {
  return '{' + items.map(f => '"' + f.replace(/["\\]/g, '') + '"').join(',') + '}'
}

// A point is a bad fix when it disagrees with its own neighbours in the RAW
// trail: either the car would have needed an impossible speed to get there
// from the previous raw point (time gap capped, so a long silence cannot make
// a 5 km jump look plausible), or the previous and next points sit close
// together while this one is far from both (a spike). Judging against raw
// neighbours — never against the last kept point — is what stops one bad fix
// from poisoning everything after it.
const MAX_GAP_FOR_SPEED_S = 90   // longer silences are judged as if they were 90 s

function isBadFix(raw: TrailPoint[], i: number): boolean {
  const p = raw[i]
  const prev = raw[i - 1]
  const next = raw[i + 1]
  const speedFrom = (a: TrailPoint, b: TrailPoint) => {
    const dtS = Math.min(MAX_GAP_FOR_SPEED_S, Math.max(1, Math.abs(b.t - a.t) / 1000))
    return (haversineKm(a.lat, a.lng, b.lat, b.lng) / dtS) * 3600
  }
  if (prev && speedFrom(prev, p) > MAX_SPEED_KMH) {
    // Impossible from the previous point. Unless the previous point is the odd
    // one out (the next point agrees with THIS one), this point is bad.
    if (!next || speedFrom(p, next) > MAX_SPEED_KMH) return true
    // Spike test decides: is p far from both neighbours while they are close?
  }
  if (prev && next) {
    const dPrevNext = haversineKm(prev.lat, prev.lng, next.lat, next.lng)
    const detour = haversineKm(prev.lat, prev.lng, p.lat, p.lng) + haversineKm(p.lat, p.lng, next.lat, next.lng)
    if (detour > 0.6 && detour > 3 * dPrevNext + 0.3) return true
  }
  if (!prev && next && raw[i + 2]) {
    // First point: bad if it is impossibly far from the next (and the next two
    // agree), or if it sits way off the line the next two points make.
    if (speedFrom(p, next) > MAX_SPEED_KMH && speedFrom(next, raw[i + 2]) <= MAX_SPEED_KMH) return true
    const d01 = haversineKm(p.lat, p.lng, next.lat, next.lng)
    const d12 = haversineKm(next.lat, next.lng, raw[i + 2].lat, raw[i + 2].lng)
    if (d01 > 0.6 && d01 > 3 * d12 + 0.3) return true
  }
  if (!next && prev && raw[i - 2]) {
    // Last point: same tests looking backwards.
    if (speedFrom(prev, p) > MAX_SPEED_KMH && speedFrom(raw[i - 2], prev) <= MAX_SPEED_KMH) return true
    const d10 = haversineKm(prev.lat, prev.lng, p.lat, p.lng)
    const d21 = haversineKm(raw[i - 2].lat, raw[i - 2].lng, prev.lat, prev.lng)
    if (d10 > 0.6 && d10 > 3 * d21 + 0.3) return true
  }
  return false
}

// A run of consecutive points that (a) is entered by an impossible jump,
// (b) is left by an impossible jump back, and (c) lasts no longer than
// CLUSTER_MAX_S, is a phone stuck on a wrong fix (tunnel, car park) — every
// point in the run agrees with its neighbours, so the single-point test above
// cannot see it. Returns the indexes to drop.
const CLUSTER_MAX_S = 180

function badClusters(raw: TrailPoint[]): Set<number> {
  const drop = new Set<number>()
  const speedFrom = (a: TrailPoint, b: TrailPoint) => {
    const dtS = Math.min(MAX_GAP_FOR_SPEED_S, Math.max(1, Math.abs(b.t - a.t) / 1000))
    return (haversineKm(a.lat, a.lng, b.lat, b.lng) / dtS) * 3600
  }
  let i = 1
  while (i < raw.length - 1) {
    if (speedFrom(raw[i - 1], raw[i]) <= MAX_SPEED_KMH) { i++; continue }
    // Entered by an impossible jump at i. Find where the run leaves again.
    let j = i
    while (j + 1 < raw.length && speedFrom(raw[j], raw[j + 1]) <= MAX_SPEED_KMH) j++
    // raw[i..j] is the run; raw[j+1] (if any) is the point after the exit jump.
    const exitImpossible = j + 1 < raw.length && speedFrom(raw[j], raw[j + 1]) > MAX_SPEED_KMH
    const durationS = (raw[j].t - raw[i].t) / 1000
    const returnsNearby = j + 1 < raw.length &&
      haversineKm(raw[i - 1].lat, raw[i - 1].lng, raw[j + 1].lat, raw[j + 1].lng) <
      0.5 * haversineKm(raw[i - 1].lat, raw[i - 1].lng, raw[i].lat, raw[i].lng)
    if (exitImpossible && durationS <= CLUSTER_MAX_S && returnsNearby) {
      for (let k = i; k <= j; k++) drop.add(k)
    }
    i = j + 1
  }
  return drop
}

function cleanTrail(raw: TrailPoint[], flags: string[]): TrailPoint[] {
  const sane = raw.filter(p => isFinite(p.lat) && isFinite(p.lng))
  // Pass 1 — drop bad fixes, judged against raw neighbours; then runs of them.
  const clusterDrops = badClusters(sane)
  const kept: TrailPoint[] = []
  let dropped = 0
  for (let i = 0; i < sane.length; i++) {
    if (clusterDrops.has(i) || isBadFix(sane, i)) { dropped++; continue }
    kept.push(sane[i])
  }
  if (dropped) flags.push(`dropped_${dropped}_impossible_points`)
  // Pass 2 — collapse parked drift: ignore moves shorter than PARKED_MOVE_M
  // from the last point we kept, and any point the phone itself says was
  // taken while standing still (device speed below walking pace).
  const out: TrailPoint[] = []
  for (const p of kept) {
    const last = out[out.length - 1]
    if (last && p.speed != null && p.speed < 3) continue
    if (last && haversineKm(last.lat, last.lng, p.lat, p.lng) * 1000 < PARKED_MOVE_M) continue
    out.push(p)
  }
  // Never let the parked filter throw away the true end of the ride.
  const lastKept = kept[kept.length - 1]
  if (lastKept && out[out.length - 1] !== lastKept &&
      haversineKm(out[out.length - 1].lat, out[out.length - 1].lng, lastKept.lat, lastKept.lng) * 1000 >= PARKED_MOVE_M) {
    out.push(lastKept)
  }
  return out
}

// Keep the first and last point, and spread the rest evenly so long rides
// stay within the request budget.
function thinTrail(points: TrailPoint[], max: number): TrailPoint[] {
  if (points.length <= max) return points
  const out: TrailPoint[] = [points[0]]
  const step = (points.length - 1) / (max - 1)
  for (let i = 1; i < max - 1; i++) out.push(points[Math.round(i * step)])
  out.push(points[points.length - 1])
  return out
}

// Share of the journey the phone was actually reporting.
function coveragePct(points: TrailPoint[], startMs: number, endMs: number): { pct: number; longestGapS: number } {
  if (!(endMs > startMs)) return { pct: 0, longestGapS: 0 }
  const inWindow = points.filter(p => p.t >= startMs && p.t <= endMs)
  const total = Math.max(1, Math.ceil((endMs - startMs) / (COVERAGE_BUCKET_S * 1000)))
  const seen = new Set<number>()
  let longestGapS = 0
  let prevT = startMs
  for (const p of inWindow) {
    seen.add(Math.min(total - 1, Math.floor((p.t - startMs) / (COVERAGE_BUCKET_S * 1000))))
    longestGapS = Math.max(longestGapS, Math.round((p.t - prevT) / 1000))
    prevT = p.t
  }
  longestGapS = Math.max(longestGapS, Math.round((endMs - prevT) / 1000))
  return { pct: Math.min(100, Math.round((seen.size / total) * 100)), longestGapS }
}

// Road distance through the points, in km. Each chunk of the trail is routed
// along roads; if Google cannot route one chunk, that chunk falls back to
// straight lines (flagged) rather than losing the road figure for the whole
// ride. Returns null only when nothing could be routed at all.
const DIRECTIONS_TIMEOUT_MS = 8000

async function directionsMetres(chunk: TrailPoint[], mapsKey: string): Promise<number | null> {
  const origin = chunk[0]
  const dest   = chunk[chunk.length - 1]
  const via    = chunk.slice(1, -1)
  const wp = via.length
    ? `&waypoints=${encodeURIComponent(via.map(v => `via:${v.lat.toFixed(6)},${v.lng.toFixed(6)}`).join('|'))}`
    : ''
  const url =
    `https://maps.googleapis.com/maps/api/directions/json` +
    `?origin=${origin.lat.toFixed(6)},${origin.lng.toFixed(6)}` +
    `&destination=${dest.lat.toFixed(6)},${dest.lng.toFixed(6)}` +
    `${wp}&mode=driving&units=metric&key=${mapsKey}`
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(DIRECTIONS_TIMEOUT_MS) })
    if (!res.ok) { console.warn('[ride-complete] directions http', res.status); return null }
    const json: any = await res.json()
    if (json?.status === 'OK' && json?.routes?.[0]?.legs?.length) {
      let m = 0
      for (const leg of json.routes[0].legs) m += Number(leg?.distance?.value ?? 0)
      return m > 0 ? m : null
    }
    console.warn('[ride-complete] directions status', json?.status, json?.error_message ?? '')
    if (json?.status !== 'OVER_QUERY_LIMIT') return null
    await new Promise(r => setTimeout(r, 1000))   // one polite retry on rate limit
  }
  return null
}

async function roadDistanceKm(points: TrailPoint[], mapsKey: string, flags: string[]): Promise<number | null> {
  if (!mapsKey || points.length < 2) return null
  let metres = 0
  let routedChunks = 0, straightChunks = 0
  // Chunks of (1 origin + up to 25 via + 1 destination); each chunk starts where the last ended.
  let i = 0
  while (i < points.length - 1) {
    const chunk = points.slice(i, i + VIA_PER_REQUEST + 2)
    let m: number | null = null
    try { m = await directionsMetres(chunk, mapsKey) }
    catch (e: any) { console.warn('[ride-complete] directions failed:', e?.message) }
    // A via point snapped to the wrong carriageway makes Google route a U-turn
    // loop; if the road figure for this chunk is wildly more than the straight
    // figure, the straight figure is the safer one to bill.
    const chunkStraightM = sumTrailKm(chunk) * 1000
    if (m != null && m > Math.max(3 * chunkStraightM, chunkStraightM + 1500)) {
      console.warn(`[ride-complete] chunk road ${Math.round(m)}m vs straight ${Math.round(chunkStraightM)}m — using straight`)
      m = null
    }
    if (m != null) { metres += m; routedChunks++ }
    else { metres += chunkStraightM; straightChunks++ }
    i += chunk.length - 1
  }
  if (routedChunks === 0) return null
  if (straightChunks > 0) flags.push(`road_partial_${straightChunks}_of_${routedChunks + straightChunks}`)
  return metres / 1000
}

const kmInProgress = new Set<string>()

type KmCalc = {
  km: number; method: 'road' | 'straight'; flags: string[]
  kmStraight: number; kmStraightClean: number; kmRoad: number | null
  rawTrail: TrailPoint[]; routed: TrailPoint[]
  cov: { pct: number; longestGapS: number }
}

// Everything needed to decide the kilometres for one completed ride. Read-only.
async function computeRideKm(booking: typeof bookings.$inferSelect, bookingId: string): Promise<KmCalc> {
  // 5. Journey window (timezone-safe; both stored as UTC)
  //    The km clock starts when the passenger gets in (journey_started_at).
  //    If that was never recorded, the next-best is when the driver tapped
  //    "I've arrived" at the pickup (dispatches.arrived_at — the car then sits
  //    still until the passenger boards, and parked drift is filtered out).
  //    NEVER fall back to created_at — a ride booked an hour early would be
  //    billed for the driver's whole approach. With no start time at all we
  //    bill 0 km and flag it for a human.
  const flags: string[] = []
  let startMs = booking.journey_started_at ? new Date(booking.journey_started_at).getTime() : 0
  if (!startMs && booking.driver_id) {
    try {
      const [d] = await db
        .select({ pickup_at: dispatches.pickup_at, arrived_at: dispatches.arrived_at })
        .from(dispatches)
        .where(and(eq(dispatches.booking_id, bookingId), eq(dispatches.driver_id, booking.driver_id)))
        .limit(1)
      const t = d?.pickup_at ?? d?.arrived_at
      if (t) { startMs = new Date(t).getTime(); flags.push(d?.pickup_at ? 'start_from_dispatch_pickup' : 'start_from_dispatch_arrival') }
    } catch { /* fall through */ }
  }
  if (!startMs) flags.push('no_start_time')
  const endMs = booking.completed_at
    ? new Date(booking.completed_at).getTime()
    : Date.now()

  // 6. GPS trail in window, ordered
  let rawTrail: TrailPoint[] = []
  if (startMs) {
    const windowStart = new Date(startMs - 30 * 1000)
    const windowEnd   = new Date(endMs + 30 * 1000)
    const trail = await db
      .select({
        lat: driver_locations.lat,
        lng: driver_locations.lng,
        recorded_at: driver_locations.recorded_at,
        speed_kmh: driver_locations.speed_kmh,
      })
      .from(driver_locations)
      .where(
        and(
          eq(driver_locations.booking_id, bookingId),
          gte(driver_locations.recorded_at, windowStart),
          lte(driver_locations.recorded_at, windowEnd),
        ),
      )
      .orderBy(asc(driver_locations.recorded_at))
    rawTrail = trail.map(p => ({
      lat: Number(p.lat), lng: Number(p.lng),
      t: new Date(p.recorded_at).getTime(),
      speed: p.speed_kmh == null ? null : Number(p.speed_kmh),
    }))
  }

  // 6a. Old figure (straight lines between RAW points, outliers and all) —
  //     exactly what production billed until now; kept for the audit row.
  const kmStraight = Math.round(sumTrailKm(rawTrail) * 100) / 100

  // 6b. New figure — clean, thin, route along roads.
  const cleaned  = cleanTrail(rawTrail, flags)
  const routed   = thinTrail(cleaned, MAX_ROUTE_POINTS)
  // Straight-line over the CLEANED trail: the fallback we bill when roads are
  // unavailable, and the yardstick for judging the road figure.
  const kmStraightClean = Math.round(sumTrailKm(cleaned) * 100) / 100
  let kmRoad: number | null = null
  try {
    kmRoad = await roadDistanceKm(routed, process.env.GOOGLE_MAPS_API_KEY ?? '', flags)
    if (kmRoad != null) kmRoad = Math.round(kmRoad * 100) / 100
  } catch (e: any) {
    console.warn('[ride-complete] road distance failed, using straight-line:', e?.message)
  }
  if (kmRoad == null) flags.push('road_route_unavailable')
  const roadSuspect = kmRoad != null && kmStraightClean > 0.5 && kmRoad / kmStraightClean > ROAD_RATIO_SUSPECT
  if (roadSuspect) flags.push('road_ratio_suspect')

  // 6c. Quality of the trail.
  const cov = startMs ? coveragePct(rawTrail, startMs, endMs) : { pct: 0, longestGapS: 0 }
  if (startMs && cov.pct < LOW_COVERAGE_PCT) flags.push('low_coverage')
  if (rawTrail.length < 2) flags.push('no_gps_trail')

  // 6d. What we bill. The road figure, unless it is missing or looks wrong —
  //     then the cleaned straight-line figure (never the raw one).
  const method = (BILL_WITH_ROAD_KM && kmRoad != null && !roadSuspect) ? 'road' : 'straight'
  const kmBilled = method === 'road' ? (kmRoad as number) : kmStraightClean
  const km = Math.round(kmBilled * 10) / 10

  console.log(
    `[ride-complete] km booking=${bookingId} straight_raw=${kmStraight} straight_clean=${kmStraightClean} road=${kmRoad ?? '—'} billed=${km} (${method}) ` +
    `points=${rawTrail.length}→${routed.length} coverage=${cov.pct}% longest_gap=${cov.longestGapS}s flags=${flags.join(',') || 'none'}`
  )

  return { km, method, flags, kmStraight, kmStraightClean, kmRoad, rawTrail, routed, cov }
}

export interface RideCompleteResult {
  ok: boolean
  km?: number
  rides_deducted?: number
  rides_remaining?: number
  km_remaining?: number
  message?: string
  error?: string
}

export async function completeRideBilling(bookingId: string): Promise<RideCompleteResult> {
  // 1. Load booking
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1)

  if (!booking) return { ok: false, error: 'booking_not_found' }

  // 2. STATUS GUARD — only process a completed ride (check BEFORE claim)
  if (booking.status !== 'completed') {
    return { ok: true, message: 'not_completed_skipped' }
  }

  // 3. WORK OUT THE KILOMETRES FIRST — read-only, may take a few seconds
  //    (Google). Done BEFORE the claim so that a container restart mid-way can
  //    never leave a ride claimed but unbilled. Concurrent webhook firings for
  //    the same booking in this process share one computation.
  //    Cheap early exit: the webhook re-fires on every later update to this
  //    row (km_actual, the claim itself); no point routing again. The atomic
  //    claim below still guards the real race.
  if (booking.balance_deducted_at) return { ok: true, message: 'already_processed' }
  if (kmInProgress.has(bookingId)) return { ok: true, message: 'in_progress' }
  kmInProgress.add(bookingId)
  let kmCalc: KmCalc
  try {
    kmCalc = await computeRideKm(booking, bookingId)
  } finally {
    kmInProgress.delete(bookingId)
  }
  const { km, method, flags, kmStraight, kmStraightClean, kmRoad, rawTrail, routed, cov } = kmCalc

  // 4. ATOMIC CLAIM — only one caller can set balance_deducted_at while NULL.
  //    postgres-js has no rowCount → use .returning() and check length.
  const claimed = await db
    .update(bookings)
    .set({ balance_deducted_at: new Date() })
    .where(and(eq(bookings.id, bookingId), isNull(bookings.balance_deducted_at)))
    .returning({ id: bookings.id })

  // 5. Did we win the claim?
  if (claimed.length === 0) {
    return { ok: true, message: 'already_processed' }
  }
  // claimed.length === 1 → we own this ride.

  // Close the schedule ledger occurrence for routine/schedule trips.
  // Best-effort: a no-op for on-demand (no occurrence) and never blocks billing.
  try {
    await db.execute(sql`
      update schedule_occurrences set status='completed', updated_at=now()
      where booking_id = ${bookingId}::uuid and status not in ('completed','cancelled')
    `)
  } catch (e: any) {
    console.warn('[ride-complete] occurrence writeback failed (non-blocking):', e?.message)
  }

  // 6e. Audit row — old and new side by side. Best-effort; never blocks billing.
  try {
    await db.execute(sql`
      insert into ride_km_audit
        (booking_id, km_straight, km_straight_clean, km_road, km_billed, method, gps_points, points_used, coverage_pct, longest_gap_s, flags)
      values
        (${bookingId}::uuid, ${kmStraight}, ${kmStraightClean}, ${kmRoad}, ${km}, ${method}, ${rawTrail.length}, ${routed.length},
         ${cov.pct}, ${cov.longestGapS}, ${pgTextArray(flags)}::text[])`)
  } catch (e: any) {
    console.warn('[ride-complete] audit row failed (non-blocking):', e?.message)
  }
  if (flags.includes('no_start_time') || flags.includes('low_coverage')) {
    console.error(`[ride-complete] ⚠ km needs a human look: booking=${bookingId} flags=${flags.join(',')}`)
  }

  // ── RIDE COST FORMULA (computed in code, at completion) ──────
  // Count ONLY intermediate stops (waypoints typed 'stop').
  // pickup and destination are SEPARATE types and are NEVER counted.
  //   rides = 1.0 base + 0.5 per stop
  //   0 stops → 1.0 | 1 stop → 1.5 | 2 stops → 2.0 | 3 stops → 2.5
  const wps = Array.isArray(booking.waypoints) ? booking.waypoints as Array<{ type: string }> : []
  const intermediateStops = wps.filter(w => w.type === 'stop').length
  const ridesDeducted = 1.0 + (intermediateStops * 0.5)

  // 7. Write km_actual (informational + records)
  await db
    .update(bookings)
    .set({ km_actual: km.toString() })
    .where(eq(bookings.id, bookingId))

  // 8. Record SAME km for driver settlement (upsert dispatches)
  if (booking.driver_id) {
    const [existingDispatch] = await db
      .select({ id: dispatches.id })
      .from(dispatches)
      .where(and(eq(dispatches.booking_id, bookingId), eq(dispatches.driver_id, booking.driver_id)))
      .limit(1)

    if (existingDispatch) {
      await db
        .update(dispatches)
        .set({ ride_km: km.toString(), completed_at: new Date() })
        .where(eq(dispatches.id, existingDispatch.id))
    } else {
      await db
        .insert(dispatches)
        .values({
          booking_id:   bookingId,
          driver_id:    booking.driver_id,
          booking_type: booking.booking_type ?? 'same_day',
          status:       'completed',
          ride_km:      km.toString(),
          completed_at: new Date(),
        })
    }
  }

  // 9. Deduct from subscriber prepaid balance
  let ridesRemaining: number | null = null
  let kmRemaining: number | null = null

  if (booking.subscriber_id) {
    const [sub] = await db
      .select()
      .from(subscribers)
      .where(eq(subscribers.id, booking.subscriber_id))
      .limit(1)

    if (sub) {
      const newRides = Math.max(0, Number(sub.rides_remaining ?? 0) - ridesDeducted)
      const newKm    = Math.max(0, Number(sub.km_remaining ?? 0) - Math.round(km))

      await db
        .update(subscribers)
        .set({ rides_remaining: newRides.toString(), km_remaining: newKm })
        .where(eq(subscribers.id, booking.subscriber_id))

      ridesRemaining = newRides
      kmRemaining    = newKm

      if (sub.phone) {
        // ── Ride-complete boarding-pass card + "Rate your ride" button.
        //    Best-effort: ALL of this (date formatting included) is inside the
        //    try, so on ANY failure we fall back to the plain text and the
        //    customer always gets their balance.
        try {
          // Derive card fields from existing data.
          const wpsArr = Array.isArray(booking.waypoints) ? booking.waypoints as any[] : []
          const lastWp = wpsArr.length ? wpsArr[wpsArr.length - 1] : null
          const destAddr = lastWp?.address ? String(lastWp.address) : ''
          const destLat = lastWp?.lat != null && lastWp.lat !== '' ? Number(lastWp.lat) : null
          const destLng = lastWp?.lng != null && lastWp.lng !== '' ? Number(lastWp.lng) : null
          // Same label the green card showed (pending place_name), then fallbacks.
          const destination = await resolveDestinationLabel(
            bookingId, booking.subscriber_id ?? null, lastWp, destAddr, destLat, destLng
          )
          const arrivedLabel = booking.completed_at
            ? new Date(booking.completed_at as any).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Dubai' })
            : undefined
          const expiryLabel = sub.package_expiry
            ? new Date(sub.package_expiry as any).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Dubai' })
            : undefined

          // Booking reference (DB-generated).
          let bookingRef: string | undefined
          try {
            const rr = rowsOf(await db.execute(sql`select booking_ref from bookings where id = ${bookingId}::uuid limit 1`))
            bookingRef = rr[0]?.booking_ref ? String(rr[0].booking_ref) : undefined
          } catch { /* ignore — show card without ref */ }

          await sendCompletionCard({
            to:           sub.phone,
            bookingId,
            bookingRef,
            name:         sub.name ?? undefined,
            destination,
            arrivedLabel,
            tripRides:    `${ridesDeducted} ${ridesDeducted === 1 ? 'ride' : 'rides'}`,
            tripKm:       `${Math.round(km)} km`,
            balanceRides: String(newRides),
            balanceKm:    String(newKm),
            expiryLabel,
            // Same threshold as the low-balance warning below, so the card's
            // hint and the message can never disagree in the same moment.
            lowBalance:   newRides <= 3,
          })
        } catch (cardErr: any) {
          console.warn('[ride-complete] card failed, text fallback:', cardErr?.message)
          await sendWhatsAppMessage(
            sub.phone,
            `Ride complete. ✅\n` +
            `Distance: ${km} km\n` +
            `Used: ${ridesDeducted} ${ridesDeducted === 1 ? 'ride' : 'rides'} + ${Math.round(km)} km\n` +
            `Balance: ${newRides} rides · ${newKm} km remaining.`,
          )
        }

        // LOW BALANCE — warn before the package runs out, rather than
        // refusing them mid-booking later. Sent here because the balance
        // has just changed AND the customer is in contact, so the 24-hour
        // window is open and no template is needed. Never throws.
        await maybeWarnLowBalance(
          booking.subscriber_id as string, sub.phone, sub.name ?? null, newRides, newKm,
        )
      }
    }
  }

  return {
    ok: true,
    km,
    rides_deducted: ridesDeducted,
    rides_remaining: ridesRemaining ?? undefined,
    km_remaining: kmRemaining ?? undefined,
    message: 'processed',
  }
}
