// ============================================================
// GOZY — Tracking link, step 4 (15 Oct 2026): the light "where is the car" call
// File: apps/api/src/trackingLive.ts   (NEW)
//
// The page asks every second. This answers with ONE database read, no Google,
// cached 500 ms per ride so ten viewers of the same ride cost one query.
//
// Where the car comes from — in this order:
//   1. drivers.last_lat / last_lng / last_heading / last_speed_kmh / last_seen_at
//      (written every second by update_my_location, whatever the ride gate says)
//   2. bookings.driver_lat / driver_lng / driver_updated_at (the old source)
//
// When the customer sees the car (AK, 15 Oct): from the driver's Start tap, or
// 30 minutes before the booked time, whichever comes first — and never after the
// ride is finished.
//
// The link closes 30 minutes after the ride finished (completed, cancelled,
// no-show, reset). Before that the page shows the finished screen; after that
// `expired`.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

/** A short version tag of the route (step 5): the page compares it every second. Same function as tracking.ts. */
export function routeVersion(waypoints: any): string {
  try {
    const wps = typeof waypoints === 'string' ? JSON.parse(waypoints) : (waypoints ?? [])
    // only what the customer can see: type, position, door, address — not every enrichment field
    const raw = JSON.stringify((Array.isArray(wps) ? wps : []).map((w: any) => [w?.type, w?.lat, w?.lng, w?.access_point_name, w?.address, w?.place_name]))
    let h = 0
    for (let i = 0; i < raw.length; i++) h = (h * 31 + raw.charCodeAt(i)) | 0
    return (h >>> 0).toString(36)
  } catch { return '0' }
}

const CACHE_MS         = 500
const STALE_AFTER_S    = 30          // the app sends one fix a second; quiet for 30 s = signal lost
const SHOW_BEFORE_MIN  = 30          // car visible this long before the booked time
const CLOSE_AFTER_MIN  = 30          // link open this long after the ride finished
export const FINISHED_STATUSES = ['completed', 'cancelled', 'no_show', 'reset', 'expired']
const IN_RIDE_STATUSES = ['active', 'at_stop_free', 'at_stop_charged', 'at_stop_warning']

export type Live = {
  ok: true
  status: string            // scheduled | assigned | en_route | arrived | active | completed | cancelled | no_show | …
  show_car: boolean
  lat: number | null
  lng: number | null
  heading: number | null
  speed_kmh: number | null
  age_s: number | null      // seconds since the phone's last point
  stale: boolean            // age_s > STALE_AFTER_S
  route_v: string           // 15 Oct (step 5): changes when the route changes → the page refetches /position at once
  at_stop: boolean          // the booking sits in an at_stop_* status → the page refetches /position at once
  server_time: string
} | { ok: false; error: 'not_found' } | { ok: false; expired: true; status: string }

const cache = new Map<string, { at: number; v: Live }>()

function rowsOf(r: any): any[] { return (r?.rows ?? (Array.isArray(r) ? r : [])) as any[] }

/** The page status from the booking row alone (no dispatches). Exported for the full call too. */
export function pageStatusOf(b: { status: string | null; completed_at: any; journey_started_at: any; arrived_at: any; en_route_at: any }): string {
  const st = String(b.status ?? 'scheduled')
  if (FINISHED_STATUSES.includes(st)) return st
  if (b.completed_at) return 'completed'
  if (IN_RIDE_STATUSES.includes(st) || b.journey_started_at) return 'active'
  if (b.arrived_at) return 'arrived'
  if (b.en_route_at) return 'en_route'
  return st
}

/**
 * When the ride ended, for the 30-minute link closure. Completed → completed_at.
 * Cancelled / no-show / reset → the LATER of the row's last update and the booked
 * time (a ride cancelled before its time stays open until 30 min after the booked
 * time; a row with neither never closes — the old behaviour).
 */
export function finishedAtOf(b: { status: string | null; completed_at: any; updated_at: any; scheduled_for?: any }): Date | null {
  const st = String(b.status ?? '')
  if (b.completed_at) return new Date(b.completed_at)
  if (FINISHED_STATUSES.includes(st)) {
    const t = Math.max(b.updated_at ? new Date(b.updated_at).getTime() : 0, b.scheduled_for ? new Date(b.scheduled_for).getTime() : 0)
    return t > 0 ? new Date(t) : null
  }
  return null
}

/** A driver-row fix is used only while it is reasonably fresh; before the ride
 *  starts, a point from yesterday must not be drawn as "the car". */
export const DRIVER_FIX_MAX_AGE_S = 10 * 60

export async function getLive(token: string): Promise<Live> {
  const hit = cache.get(token)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.v
  const v = await readLive(token)
  cache.set(token, { at: Date.now(), v })
  if (cache.size > 5000) { const k = cache.keys().next().value; if (k) cache.delete(k) }
  return v
}

async function readLive(token: string): Promise<Live> {
  const r = rowsOf(await db.execute(sql`
    select b.id, b.status, b.driver_id, b.scheduled_for, b.en_route_at, b.journey_started_at, b.arrived_at,
           (b.completed_at at time zone 'utc') as completed_at,   -- stored without a zone (UTC): read as UTC whatever the process TZ
           b.updated_at, b.driver_lat, b.driver_lng, b.driver_updated_at, b.waypoints,
           d.last_lat, d.last_lng, d.last_seen_at, d.last_heading, d.last_speed_kmh
      from bookings b
      left join drivers d on d.id = b.driver_id
     where b.tracking_token = ${token}
     limit 1`))
  const b = r[0]
  if (!b) return { ok: false, error: 'not_found' }

  const status = pageStatusOf(b)
  const finishedAt = finishedAtOf(b)
  if (finishedAt && Date.now() > finishedAt.getTime() + CLOSE_AFTER_MIN * 60_000) return { ok: false, expired: true, status }

  // Is the car meant to be visible?
  const started = !!(b.en_route_at || b.journey_started_at)
  const due = b.scheduled_for ? new Date(b.scheduled_for).getTime() : null
  const soon = due != null && due <= Date.now() + SHOW_BEFORE_MIN * 60_000
  const showCar = !!b.driver_id && !finishedAt && (started || soon)

  // The freshest position: the driver's live row, else the ride row.
  let lat: number | null = null, lng: number | null = null, heading: number | null = null, speed: number | null = null, ageS: number | null = null
  const num = (x: any) => (x == null || x === '' ? null : Number(x))
  const dLat = num(b.last_lat), dLng = num(b.last_lng), bLat = num(b.driver_lat), bLng = num(b.driver_lng)
  const dAt = b.last_seen_at ? new Date(b.last_seen_at).getTime() : 0
  const bAt = b.driver_updated_at ? new Date(b.driver_updated_at).getTime() : 0
  const driverFixFresh = dAt > 0 && (started || Date.now() - dAt <= DRIVER_FIX_MAX_AGE_S * 1000)
  if (showCar) {
    if (dLat != null && dLng != null && dAt >= bAt && driverFixFresh) {
      lat = dLat; lng = dLng
      ageS = Math.max(0, Math.round((Date.now() - dAt) / 1000))
      speed = num(b.last_speed_kmh)
      const h = num(b.last_heading)
      if (h != null && isFinite(h) && (speed == null || speed > 3)) heading = ((h % 360) + 360) % 360
    } else if (bLat != null && bLng != null) {
      lat = bLat; lng = bLng
      ageS = bAt ? Math.max(0, Math.round((Date.now() - bAt) / 1000)) : null
    }
  }
  return {
    ok: true, status, show_car: showCar,
    lat, lng, heading, speed_kmh: speed, age_s: ageS,
    stale: ageS != null && ageS > STALE_AFTER_S,
    route_v: routeVersion(b.waypoints),
    at_stop: ['at_stop_free', 'at_stop_charged', 'at_stop_warning'].includes(String(b.status ?? '')),
    server_time: new Date().toISOString(),
  }
}

// ── 4.7 Silence watch: a ride in progress whose phone is quiet → ops told ───
// Runs every 30 s. One WhatsApp line per ride per SILENCE_REPEAT_MIN.
const SILENCE_AFTER_MIN  = Math.max(1, Number(process.env.TRACKING_SILENCE_MIN ?? 2) || 2)   // env: minutes of silence before ops is told
const SILENCE_REPEAT_MIN = 10
const SILENCE_WATCH_ON   = process.env.TRACKING_SILENCE_WATCH !== 'off'                      // env: set 'off' to pause the watch
const alerted = new Map<string, number>()
let watching = false

type OpsAlert = (problem: string, ride: string, details: string) => Promise<void>

export function startSilenceWatch(sendOpsAlert: OpsAlert): void {
  if (watching || !SILENCE_WATCH_ON) return
  watching = true
  setInterval(() => { void silenceTick(sendOpsAlert) }, 30_000).unref?.()
}

/** One pass (exported for tests). Returns the number of alerts sent. */
export async function silenceTick(sendOpsAlert: OpsAlert): Promise<number> {
  let sent = 0
  {
    try {
      const rows = rowsOf(await db.execute(sql`
        select b.id, b.booking_ref, d.name as driver, d.last_seen_at,
               extract(epoch from (now() - d.last_seen_at))::int as quiet_s
          from bookings b
          join drivers d on d.id = b.driver_id
         where coalesce(b.status,'') not in ('completed','cancelled','no_show','reset','expired')
           and b.completed_at is null
           and coalesce(b.journey_started_at, b.en_route_at) is not null
           and coalesce(b.journey_started_at, b.en_route_at) > now() - interval '8 hours'
           and (d.last_seen_at is null or d.last_seen_at < now() - make_interval(mins => ${SILENCE_AFTER_MIN}::int))`))
      const now = Date.now()
      for (const [k, t] of alerted) if (now - t > 3 * 3600_000) alerted.delete(k)
      for (const x of rows) {
        const id = String(x.id)
        const last = alerted.get(id) ?? 0
        if (now - last < SILENCE_REPEAT_MIN * 60_000) continue
        alerted.set(id, now)
        const quiet = x.quiet_s == null ? 'never' : `${Math.round(Number(x.quiet_s) / 60)} min`
        const ref = x.booking_ref ? String(x.booking_ref) : id.slice(0, 8)
        // The ops-alert door de-duplicates per (problem | ride) for an hour; the
        // minute count in the problem text makes each 10-minute repeat distinct.
        await sendOpsAlert(`Driver GPS silent ${quiet}`, ref, `${x.driver ?? 'Driver'}: no location for ${quiet} during the ride. Customer link shows "signal lost". Please call the driver.`)
        sent++
      }
    } catch (e: any) {
      console.warn('[tracking] silence watch skipped:', e?.message)
    }
  }
  return sent
}
