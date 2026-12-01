// ============================================================
// GOZY — P2.6 ETA WATCH: will the driver be at the pickup on time?
// File: apps/api/src/dispatch/etaWatch.ts   (NEW, 31 Oct 2026 — confirmed by AK)
//
// For every ride with a driver, before he taps "On the way":
//   FREE  must-leave check   pickup − 20 min − drive time: has he tapped "On the way"?
//                            no → ops alert "hasn't left"           (our own data, no Google)
//   1     drop-off check     the moment he taps Completed on his previous customer:
//                            Google ETA from there to the next pickup
//   2     20 min before      Google ETA from his live position
//   3     10 min before      Google ETA from his live position
// Late = expected arrival later than pickup − eta_late_margin_min (5).
// One "late" alert per ride, one "hasn't left" alert per ride. Ops change the
// driver (P1) or tell the customer. Nothing is changed here.
// Within 200 m of the pickup = he is there. No GPS for 10 min = no Google check.
// Once "On the way" is tapped, the customer's tracking link works as today.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { fetchRoute } from '../tracking'
import { sendOpsAlert } from '../opsAlert'
import { trace } from '../trace'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
const DUBAI = 'Asia/Dubai'
const GPS_FRESH_MIN = 10
const AT_PICKUP_M = 200
const FALLBACK_DRIVE_MIN = 30        // must-leave estimate when the clusters are unknown
const CHECKPOINTS = [20, 10]         // Google checks, minutes before the pickup
const PARALLEL = 5
export type EtaFn = (from: { lat: number; lng: number }, to: { lat: number; lng: number }, key: string) => Promise<number | null>

async function setting(key: string, dflt: number): Promise<number> {
  try { const r = rowsOf(await db.execute(sql`select value from gozy_settings where key = ${key}`))[0]; const n = Math.round(Number(r?.value)); return Number.isFinite(n) && n > 0 ? n : dflt }
  catch { return dflt }
}
const googleEta: EtaFn = async (from, to, key) => {
  const r = await fetchRoute(`eta_${key}`, 60_000, from, to, [])
  return r?.etaMinutes ?? null
}
function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dy = (a.lat - b.lat) * 111_000, dx = (a.lng - b.lng) * 111_000 * Math.cos((a.lat * Math.PI) / 180)
  return Math.sqrt(dx * dx + dy * dy)
}
function hhmm(d: Date): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: DUBAI, hour: '2-digit', minute: '2-digit', hour12: false }).format(d)
}

/** Rides to watch: driver set, not yet on the way, pickup within the next 2 h (or 15 min past). */
function ridesSql(onlyDriver: string | null) {
  return sql`
    select b.id, b.booking_ref, b.scheduled_for, b.driver_id, b.en_route_at,
           b.late_alerted_at, b.not_left_alerted_at, b.eta_checkpoint, b.eta_checked_at, b.eta_at, b.eta_minutes, b.eta_source,
           case when (b.waypoints->0->>'lat') ~ '^-?[0-9]+([.][0-9]+)?$' then (b.waypoints->0->>'lat')::numeric end as p_lat,
           case when (b.waypoints->0->>'lng') ~ '^-?[0-9]+([.][0-9]+)?$' then (b.waypoints->0->>'lng')::numeric end as p_lng,
           d.name as driver, d.last_lat, d.last_lng, d.last_seen_at,
           s.name as customer,
           -- he is still on an earlier ride (tapped On the way / arrived / started): the drop-off check covers the next one
           exists (select 1 from bookings p where p.driver_id = b.driver_id and p.id <> b.id and p.scheduled_for < b.scheduled_for
                     and p.scheduled_for > b.scheduled_for - interval '4 hours'
                     and (p.en_route_at is not null or p.arrived_at is not null or p.journey_started_at is not null)
                     and p.status not in ('completed','cancelled','reset','no_show')) as prev_active,
           -- DCM: this ride follows another ride of his (same block): he comes straight from that drop-off
           exists (select 1 from bookings p where p.driver_id = b.driver_id and p.id <> b.id and p.scheduled_for < b.scheduled_for
                     and p.scheduled_for > b.scheduled_for - interval '2 hours'
                     and p.status not in ('cancelled','reset','no_show')) as chained,
           -- planned drive time to this pickup: from where his previous ride ends (or his base) → pickup cluster
           (select coalesce(x.mins_evening_peak, x.mins_normal) from gozy_cluster_distances x
             where x.to_cluster_id = b.pickup_cluster_id
               and x.from_cluster_id = coalesce(
                 (select p.dropoff_cluster_id from bookings p
                   where p.driver_id = b.driver_id and p.id <> b.id and p.scheduled_for < b.scheduled_for
                     and p.scheduled_for > b.scheduled_for - interval '4 hours' and p.status not in ('cancelled','reset','no_show')
                   order by p.scheduled_for desc limit 1),
                 d.base_cluster_id)) as drive_est
      from bookings b
      join drivers d on d.id = b.driver_id
      left join subscribers s on s.id = b.subscriber_id
     where b.status in ('scheduled','assigned','confirmed')
       and b.en_route_at is null and b.arrived_at is null
       and b.scheduled_for > now() - interval '15 minutes'
       and b.scheduled_for < now() + interval '2 hours'
       and (${onlyDriver}::uuid is null or b.driver_id = ${onlyDriver}::uuid)
     order by b.scheduled_for limit 100`
}

async function alertLate(r: any, etaAt: Date, mins: number, pickupAt: Date, how: string): Promise<boolean> {
  const claimed = rowsOf(await db.execute(sql`update bookings set late_alerted_at = now() where id = ${r.id}::uuid and late_alerted_at is null returning id`))
  if (!claimed.length) return false
  const minsLate = Math.round((etaAt.getTime() - pickupAt.getTime()) / 60_000)
  const sent = await sendOpsAlert(`${r.driver ?? 'Driver'} running late for ${r.customer ?? 'customer'} ${hhmm(pickupAt)}`, r.booking_ref ?? '-',
    `ETA ${hhmm(etaAt)} (${minsLate >= 0 ? `${minsLate} min after` : `${-minsLate} min before`} pickup, ${mins} min away, ${how}). Change the driver (ops) or tell the customer.`)
  if (!sent) { await db.execute(sql`update bookings set late_alerted_at = null where id = ${r.id}::uuid`); return false }
  trace.event({ stage: 'net', name: 'driver_late_alert', payload: { ride: r.booking_ref, driver: r.driver_id, eta_minutes: mins, how } })
  return true
}

/** One Google check for one ride. `how` = 'dropoff' | '20' | '10'. */
async function googleCheck(r: any, how: string, eta: EtaFn, lateMargin: number): Promise<'late' | 'ok' | 'no_gps' | 'at_pickup' | 'no_route'> {
  const pickupAt = new Date(r.scheduled_for)
  const pickup = { lat: Number(r.p_lat), lng: Number(r.p_lng) }
  const fresh = r.last_seen_at && Date.now() - new Date(r.last_seen_at).getTime() < GPS_FRESH_MIN * 60_000
  const pickupKnown = r.p_lat != null && r.p_lng != null && isFinite(pickup.lat) && isFinite(pickup.lng) && !(pickup.lat === 0 && pickup.lng === 0)
  const cp = /^\d+$/.test(how) ? Number(how) : null
  if (!fresh || r.last_lat == null || r.last_lng == null || !pickupKnown) {
    await db.execute(sql`update bookings set eta_source = 'no_gps', eta_checked_at = now(), eta_checkpoint = coalesce(${cp}::int, eta_checkpoint) where id = ${r.id}::uuid`)
    return 'no_gps'
  }
  const here = { lat: Number(r.last_lat), lng: Number(r.last_lng) }
  if (metres(here, pickup) < AT_PICKUP_M) {
    await db.execute(sql`update bookings set eta_minutes = 0, eta_at = now(), eta_checked_at = now(), eta_source = 'at_pickup', eta_checkpoint = coalesce(${cp}::int, eta_checkpoint) where id = ${r.id}::uuid`)
    return 'at_pickup'
  }
  let mins: number | null = null
  try { mins = await eta(here, pickup, `${r.id}_${how}`) } catch (e: any) { console.warn('[eta] google failed:', e?.message) }
  if (mins == null) {
    await db.execute(sql`update bookings set eta_source = 'no_route', eta_checked_at = now(), eta_checkpoint = coalesce(${cp}::int, eta_checkpoint) where id = ${r.id}::uuid`)
    return 'no_route'
  }
  const etaAt = new Date(Date.now() + mins * 60_000)
  await db.execute(sql`update bookings set eta_minutes = ${mins}, eta_at = ${etaAt.toISOString()}::timestamptz, eta_checked_at = now(), eta_source = ${'google:' + how},
    eta_checkpoint = coalesce(${cp}::int, eta_checkpoint) where id = ${r.id}::uuid`)
  const isLate = mins >= 2 && etaAt.getTime() > pickupAt.getTime() - lateMargin * 60_000
  if (isLate && !r.late_alerted_at) { if (await alertLate(r, etaAt, mins, pickupAt, how)) return 'late' }
  return isLate ? 'late' : 'ok'
}

/** A late ride whose alert could not be sent earlier (WhatsApp down): try again, no Google. */
async function retryLateAlert(r: any, lateMargin: number): Promise<boolean> {
  if (r.late_alerted_at || !r.eta_at || !r.eta_source?.startsWith('google') || Number(r.eta_minutes) < 2) return false
  const pickupAt = new Date(r.scheduled_for), etaAt = new Date(r.eta_at)
  if (etaAt.getTime() <= pickupAt.getTime() - lateMargin * 60_000) return false
  return alertLate(r, etaAt, Number(r.eta_minutes ?? 0), pickupAt, 'retry')
}

/** FREE check: at the must-leave time he should have tapped "On the way". */
async function notLeftCheck(r: any, margin: number): Promise<boolean> {
  if (r.not_left_alerted_at || r.en_route_at || r.prev_active) return false   // on an earlier ride = he is working, not missing
  const pickupAt = new Date(r.scheduled_for)
  const drive = Number(r.drive_est) > 0 ? Number(r.drive_est) : FALLBACK_DRIVE_MIN
  const mustLeave = pickupAt.getTime() - (margin + drive) * 60_000
  if (Date.now() < mustLeave) return false
  // already at the door without tapping? then he has not "not left"
  const fresh = r.last_seen_at && Date.now() - new Date(r.last_seen_at).getTime() < GPS_FRESH_MIN * 60_000
  if (fresh && r.last_lat != null && r.p_lat != null && metres({ lat: Number(r.last_lat), lng: Number(r.last_lng) }, { lat: Number(r.p_lat), lng: Number(r.p_lng) }) < AT_PICKUP_M) return false
  const claimed = rowsOf(await db.execute(sql`update bookings set not_left_alerted_at = now() where id = ${r.id}::uuid and not_left_alerted_at is null returning id`))
  if (!claimed.length) return false
  const sent = await sendOpsAlert(`${r.driver ?? 'Driver'} hasn't left for ${r.customer ?? 'customer'} ${hhmm(pickupAt)}`, r.booking_ref ?? '-',
    `Should have left by ${hhmm(new Date(mustLeave))} (${drive} min drive + ${margin} min early). No "On the way" tap yet. Call him or change the driver (ops).`)
  if (!sent) { await db.execute(sql`update bookings set not_left_alerted_at = null where id = ${r.id}::uuid`); return false }
  trace.event({ stage: 'net', name: 'driver_not_left_alert', payload: { ride: r.booking_ref, driver: r.driver_id, must_leave: new Date(mustLeave).toISOString() } })
  return true
}

/** The clock pass (every minute): must-leave check + the 20 / 10 min Google checks. */
export async function runEtaWatch(eta: EtaFn = googleEta): Promise<{ checked: number; late: number; notLeft: number }> {
  if (!process.env.GOOGLE_MAPS_API_KEY && eta === googleEta) return { checked: 0, late: 0, notLeft: 0 }
  const margin = await setting('plan_margin_min', 20)
  // DCM: the planner chains rides with the driver at the next door 5 min early (plan_early_min), not 20. For a ride that
  // follows another one the "hasn't left" clock uses that; the first ride of a block keeps today's 20-minute warning.
  const chainMargin = (await setting('planner_version', 1)) === 2 ? await setting('plan_early_min', 5) : margin
  const lateMargin = await setting('eta_late_margin_min', 5)
  const rides = rowsOf(await db.execute(ridesSql(null)))
  let checked = 0, late = 0, notLeft = 0
  const one = async (r: any): Promise<void> => {
    if (await notLeftCheck(r, r.chained ? chainMargin : margin)) notLeft++
    const minsToPickup = (new Date(r.scheduled_for).getTime() - Date.now()) / 60_000
    const due = [...CHECKPOINTS].reverse().find(cp => minsToPickup <= cp && (r.eta_checkpoint == null || r.eta_checkpoint > cp))
    if (due == null) { if (await retryLateAlert(r, lateMargin)) late++; return }
    if (r.eta_checked_at && Date.now() - new Date(r.eta_checked_at).getTime() < 90_000) return   // the drop-off check just ran
    const res = await googleCheck(r, String(due), eta, lateMargin)
    if (res === 'ok' || res === 'late' || res === 'at_pickup') checked++
    if (res === 'late') late++
  }
  for (let i = 0; i < rides.length; i += PARALLEL) {
    await Promise.all(rides.slice(i, i + PARALLEL).map(r => one(r).catch((e: any) => console.warn('[eta] ride skipped:', e?.message))))
  }
  return { checked, late, notLeft }
}

/** The drop-off pass: he just finished a customer → check his next pickup now. */
export async function checkNextPickup(driverId: string, eta: EtaFn = googleEta): Promise<string | null> {
  if (!driverId || (!process.env.GOOGLE_MAPS_API_KEY && eta === googleEta)) return null
  try {
    const lateMargin = await setting('eta_late_margin_min', 5)
    const next = rowsOf(await db.execute(ridesSql(driverId))).find((r: any) => new Date(r.scheduled_for).getTime() > Date.now())
    if (!next) return null
    return await googleCheck(next, 'dropoff', eta, lateMargin)
  } catch (e: any) { console.warn('[eta] next-pickup check failed:', e?.message); return null }
}

/** Same, from the ride that was just completed. Never throws. */
export async function checkNextPickupOfRide(bookingId: string): Promise<void> {
  try {
    const r = rowsOf(await db.execute(sql`select driver_id from bookings where id = ${bookingId}::uuid`))[0]
    if (r?.driver_id) await checkNextPickup(String(r.driver_id))
  } catch (e: any) { console.warn('[eta] next-pickup trigger skipped:', e?.message) }
}

let running = false
export function registerEtaWatch(): void {
  if ((process.env.ETA_WATCH ?? '').trim().toLowerCase() === 'off') { console.log('[eta] disabled — ETA_WATCH=off'); return }
  if (!process.env.GOOGLE_MAPS_API_KEY) { console.log('[eta] no GOOGLE_MAPS_API_KEY — ETA watch idle'); return }
  const tick = async () => {
    if (running) return
    running = true
    try { const r = await runEtaWatch(); if (r.late || r.notLeft) console.log(`[eta] checked ${r.checked}, late ${r.late}, not left ${r.notLeft}`) }
    catch (e: any) { console.error('[eta] tick failed:', e?.message) }
    finally { running = false }
  }
  setInterval(() => { void tick() }, 60_000).unref?.()
  console.log('[eta] ETA watch on — must-leave check + Google at drop-off / 20 / 10 min before pickup')
}
