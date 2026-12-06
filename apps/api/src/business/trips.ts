// ============================================================
// GOZY BUSINESS — TRIPS   (plan 1.12 one trip · 1.13 tokens · 1.14 cancel)
// File: apps/api/src/business/trips.ts
//
// Code only. Creates, lists, finds and cancels company trips (bookings with company_id).
// Trip codes follow the B2C rule (A#### on-demand). Tokens are worked out by rules.ts and
// written to the company ledger at completion; cancel / no-show charges straight away.
// ============================================================

import { randomUUID } from 'crypto'
import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { trace } from '../trace'
import { Place, geo } from './geo'
import { tripTokens, cancelTokens } from './rules'
import { chargeTrip } from './ledger'
import { dubaiToInstant } from './brain'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

export interface TripDraft {
  come?: boolean | null           // destination told later
  pickup?: Place | null
  dropoff?: Place | null
  stops?: Place[]
  when?: string | null            // 'now' | Dubai 'YYYY-MM-DD HH:MM'
  vehicle?: 'team' | 'executive' | null
  flightNo?: string | null
  note?: string | null
}

export interface Quote { tokens: number; km: number | null; parts: ReturnType<typeof tripTokens>['parts'] }

export async function quote(d: TripDraft): Promise<Quote> {
  const pts = [d.pickup, ...(d.stops ?? []), d.dropoff].filter(Boolean) as Place[]
  const km = await geo.routeKm(pts.map(p => ({ lat: p.lat, lng: p.lng })))
  const t = tripTokens({
    pickupEmirate: d.pickup?.emirate ?? null, dropoffEmirate: d.dropoff?.emirate ?? null,
    km, stops: d.stops?.length ?? 0, airportPickup: !!d.pickup?.airport,
  })
  return { tokens: t.tokens, km, parts: t.parts }
}

/** Pickup instant for a draft ('now' → now). */
export function pickupInstant(when: string | null | undefined, now = new Date()): Date | null {
  if (!when) return null
  if (when === 'now') return now
  return dubaiToInstant(when)
}

export interface CreatedTrip { bookingId: string; ref: string; scheduledFor: Date; trackingToken: string }

export async function createTrip(x: {
  companyId: string; userId: string; bookedByUserId: string; draft: TripDraft; vehicleType: 'team' | 'executive'; quote: Quote
  /** an order for someone else → one task (T-12345) that holds the trip */
  taskTitle?: string | null
  /** routine trips: fixed time, code RS####-NN, group RS#### */
  at?: Date; ref?: string; groupRef?: string
  /** "come" trips always go ahead; outside the person's access → flagged for the Admin with this reason */
  outsideAccess?: string | null
}): Promise<CreatedTrip> {
  const d = x.draft
  const at = x.at ?? pickupInstant(d.when) ?? new Date()
  const wp = [
    { ...wpOf(d.pickup!), type: 'pickup' },
    ...(d.stops ?? []).map(s => ({ ...wpOf(s), type: 'stop' })),
    d.dropoff ? { ...wpOf(d.dropoff), type: 'destination' } : { type: 'destination', address: '', lat: null, lng: null, place_name: 'Destination later', later: true },
  ]
  const token = randomUUID()
  const rows = rowsOf(await db.execute(sql`
    insert into bookings (subscriber_id, company_id, user_id, booked_by_user_id, waypoints, scheduled_for, status, tracking_token,
                          rides_declared, km_estimated, est_tokens, est_km, vehicle_type, pickup_is_office, airport_pickup, flight_no, note, is_come,
                          outside_access, outside_access_reason)
    values (null, ${x.companyId}::uuid, ${x.userId}::uuid, ${x.bookedByUserId}::uuid, ${JSON.stringify(wp)}::jsonb,
            ${at.toISOString()}::timestamptz at time zone 'UTC', 'scheduled', ${token},
            ${Math.min(99, x.quote.tokens)}, ${x.quote.km != null ? Math.round(x.quote.km) : null}, ${x.quote.tokens}, ${x.quote.km},
            ${x.vehicleType}, ${d.pickup?.kind === 'office'}, ${!!d.pickup?.airport}, ${d.flightNo ?? null}, ${d.note ?? null}, ${!!d.come},
            ${!!x.outsideAccess}, ${x.outsideAccess ?? null})
    returning id`))
  const id = String(rows[0].id)
  // B2C code rule A####. The Supabase trigger may have set it already — keep that one.
  const ref = String(rowsOf(await db.execute(x.ref
    ? sql`update bookings set booking_ref = ${x.ref}, group_ref = ${x.groupRef ?? null} where id = ${id}::uuid returning booking_ref`
    : sql`update bookings set booking_ref = coalesce(booking_ref, business_next_booking_ref()) where id = ${id}::uuid returning booking_ref`))[0].booking_ref)
  if (x.taskTitle) {
    await db.execute(sql`with t as (insert into tasks (company_id, requested_by_user_id, channel, title, status)
      values (${x.companyId}::uuid, ${x.bookedByUserId}::uuid, 'whatsapp', ${x.taskTitle}, 'confirmed') returning id)
      update bookings set task_id = (select id from t) where id = ${id}::uuid`)
  }
  const stops = d.stops ?? []
  for (let i = 0; i < stops.length; i++) {
    await db.execute(sql`insert into stops (booking_id, sequence, address, lat, lng) values (${id}::uuid, ${i + 1}, ${stops[i].address}, ${stops[i].lat}, ${stops[i].lng})`)
  }
  trace.event({ stage: 'tool_result', name: 'business_trip_created', payload: { id, ref, at: at.toISOString(), tokens: x.quote.tokens, km: x.quote.km } })
  return { bookingId: id, ref, scheduledFor: at, trackingToken: token }
}

function wpOf(p: Place) {
  return { address: p.address, lat: p.lat, lng: p.lng, place_name: p.label, emirate: p.emirate, kind: p.kind, office_id: p.officeId ?? null, airport: !!p.airport }
}

export interface TripRow {
  id: string; ref: string; status: string; scheduledFor: Date; from: string; to: string; stops: string[]
  driverName: string | null; plate: string | null; car: string | null; enRoute: boolean; arrived: boolean; started: boolean
  trackingToken: string | null; vehicleType: string | null; userId: string; companyId: string
}

function toRow(r: any): TripRow {
  const wp: any[] = Array.isArray(r.waypoints) ? r.waypoints : (typeof r.waypoints === 'string' ? JSON.parse(r.waypoints) : [])
  return {
    id: String(r.id), ref: String(r.booking_ref ?? ''), status: String(r.status), scheduledFor: asUtc(r.scheduled_for),
    from: wp.find(w => w.type === 'pickup')?.place_name ?? '', to: wp.find(w => w.type === 'destination')?.place_name ?? '',
    stops: wp.filter(w => w.type === 'stop').map(w => w.place_name),
    driverName: r.driver_name ?? null, plate: r.plate ?? null, car: r.car ?? null,
    enRoute: !!r.en_route_at, arrived: !!r.arrived_at, started: !!r.journey_started_at,
    trackingToken: r.tracking_token ?? null, vehicleType: r.vehicle_type ?? null, userId: String(r.user_id), companyId: String(r.company_id),
  }
}

/** bookings.scheduled_for is "timestamp without time zone" holding UTC. */
export function asUtc(v: any): Date {
  if (v instanceof Date) return v
  const s = String(v)
  return new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z')
}

const TRIP_COLS = sql`b.id, b.booking_ref, b.status, b.scheduled_for, b.waypoints, b.en_route_at, b.arrived_at, b.journey_started_at,
  b.tracking_token, b.vehicle_type, b.user_id, b.company_id,
  d.name as driver_name, coalesce(v.plate, d.vehicle_plate) as plate, coalesce(v.make_model, d.vehicle_model) as car`

export async function upcomingTrips(userId: string, limit = 5): Promise<TripRow[]> {
  return rowsOf(await db.execute(sql`
    select ${TRIP_COLS} from bookings b left join drivers d on d.id = b.driver_id left join vehicles v on v.id = b.vehicle_id
     where (b.user_id = ${userId}::uuid or b.booked_by_user_id = ${userId}::uuid)
       and b.status not in ('completed','cancelled','reset','no_show')
     order by b.scheduled_for limit ${limit}`)).map(toRow)
}

export async function tripByRef(userId: string, ref: string): Promise<TripRow | null> {
  const r = rowsOf(await db.execute(sql`
    select ${TRIP_COLS} from bookings b left join drivers d on d.id = b.driver_id left join vehicles v on v.id = b.vehicle_id
     where upper(b.booking_ref) = ${ref.toUpperCase()} and (b.user_id = ${userId}::uuid or b.booked_by_user_id = ${userId}::uuid) limit 1`))
  return r[0] ? toRow(r[0]) : null
}

export async function tripById(id: string): Promise<TripRow | null> {
  const r = rowsOf(await db.execute(sql`
    select ${TRIP_COLS} from bookings b left join drivers d on d.id = b.driver_id left join vehicles v on v.id = b.vehicle_id where b.id = ${id}::uuid`))
  return r[0] ? toRow(r[0]) : null
}

/** What cancelling would cost now (B4: free until the driver is on the way, then 0.5; company office always free). */
export async function cancelQuote(bookingId: string): Promise<number> {
  const r = rowsOf(await db.execute(sql`select en_route_at, pickup_is_office from bookings where id = ${bookingId}::uuid`))[0]
  if (!r) return 0
  return cancelTokens({ driverOnTheWay: !!r.en_route_at, pickupIsCompanyOffice: !!r.pickup_is_office })
}

/** Cancel a trip. Idempotent: a second call returns { already: true } and charges nothing. */
export async function cancelTrip(bookingId: string, by: 'user' | 'admin' | 'ops' | 'system'): Promise<{ already: boolean; tokens: number }> {
  const tokens = await cancelQuote(bookingId)
  const r = rowsOf(await db.execute(sql`
    update bookings set status = 'cancelled', cancelled_by = ${by}, cancel_tokens = ${tokens}
     where id = ${bookingId}::uuid and status not in ('completed','cancelled','reset','no_show') and journey_started_at is null
     returning id`))
  if (!r.length) return { already: true, tokens: 0 }
  if (tokens > 0 && by !== 'ops') await chargeTrip(bookingId, 'cancel', tokens)
  await db.execute(sql`update tasks set status = 'cancelled', updated_at = now() where id = (select task_id from bookings where id = ${bookingId}::uuid)
    and status not in ('completed','cancelled')`)
  // the offer to the driver (if any) is closed
  try { await db.execute(sql`update assignment_offers set status = 'expired' where booking_id = ${bookingId}::uuid and status = 'pending'`) } catch { /* table missing in some tests */ }
  trace.event({ stage: 'tool_result', name: 'business_trip_cancelled', payload: { bookingId, by, tokens } })
  return { already: false, tokens }
}

/** A booked trip as a draft (to change it). */
export async function draftOfTrip(id: string): Promise<{ draft: TripDraft; forUserId: string | null; forName: string | null } | null> {
  const b = rowsOf(await db.execute(sql`select b.waypoints, b.scheduled_for, b.vehicle_type, b.flight_no, b.note, b.user_id, b.booked_by_user_id, u.full_name
    from bookings b left join users u on u.id = b.user_id where b.id = ${id}::uuid`))[0]
  if (!b) return null
  const wp: any[] = Array.isArray(b.waypoints) ? b.waypoints : JSON.parse(b.waypoints ?? '[]')
  const toPlace = (w: any): Place => ({ label: w.place_name ?? w.address, address: w.address, lat: w.lat ?? null, lng: w.lng ?? null, emirate: w.emirate ?? null,
                                        kind: w.kind ?? 'google', officeId: w.office_id ?? null, airport: false })
  const at = asUtc(b.scheduled_for)
  const p = (n: number) => String(n).padStart(2, '0')
  const dub = new Date(at.getTime() + 4 * 3600_000)
  const when = `${dub.getUTCFullYear()}-${p(dub.getUTCMonth() + 1)}-${p(dub.getUTCDate())} ${p(dub.getUTCHours())}:${p(dub.getUTCMinutes())}`
  const pick = wp.find(w => w.type === 'pickup'), drop = wp.find(w => w.type === 'destination')
  const other = b.user_id !== b.booked_by_user_id
  return {
    draft: { pickup: pick ? { ...toPlace(pick), airport: !!pick.airport } : null, dropoff: drop ? toPlace(drop) : null,
             stops: wp.filter(w => w.type === 'stop').map(toPlace), when, vehicle: b.vehicle_type ?? null, flightNo: b.flight_no, note: b.note },
    forUserId: other ? String(b.user_id) : null, forName: other ? String(b.full_name ?? '') : null,
  }
}

/** Change a trip that has not started (Driver not on the way). New time / type → the car is found again. */
export async function changeTrip(id: string, d: TripDraft, vehicleType: 'team' | 'executive', q: Quote): Promise<{ at: Date } | { error: string }> {
  const at = pickupInstant(d.when) ?? new Date()
  const wp = [
    { ...wpOf(d.pickup!), type: 'pickup' },
    ...(d.stops ?? []).map(s => ({ ...wpOf(s), type: 'stop' })),
    { ...wpOf(d.dropoff!), type: 'destination' },
  ]
  const before = rowsOf(await db.execute(sql`select scheduled_for, vehicle_type from bookings where id = ${id}::uuid`))[0]
  const moved = !before || asUtc(before.scheduled_for).getTime() !== at.getTime() || before.vehicle_type !== vehicleType
  const r = rowsOf(await db.execute(sql`
    update bookings set waypoints = ${JSON.stringify(wp)}::jsonb, scheduled_for = ${at.toISOString()}::timestamptz at time zone 'UTC',
           vehicle_type = ${vehicleType}, est_tokens = ${q.tokens}, est_km = ${q.km}, rides_declared = ${Math.min(99, q.tokens)},
           km_estimated = ${q.km != null ? Math.round(q.km) : null}, pickup_is_office = ${d.pickup?.kind === 'office'},
           airport_pickup = ${!!d.pickup?.airport}, flight_no = ${d.flightNo ?? null}, note = ${d.note ?? null},
           driver_id = case when ${moved} then null else driver_id end, vehicle_id = case when ${moved} then null else vehicle_id end,
           status = case when ${moved} then 'scheduled' else status end, acknowledged_at = case when ${moved} then null else acknowledged_at end
     where id = ${id}::uuid and en_route_at is null and journey_started_at is null and status in ('scheduled','assigned','confirmed')
     returning id`))
  if (!r.length) return { error: 'started' }
  await db.execute(sql`delete from stops where booking_id = ${id}::uuid and stop_confirmed_at is null`)
  const stops = d.stops ?? []
  for (let i = 0; i < stops.length; i++) {
    await db.execute(sql`insert into stops (booking_id, sequence, address, lat, lng) values (${id}::uuid, ${i + 1}, ${stops[i].address}, ${stops[i].lat}, ${stops[i].lng})`)
  }
  // the user is told the (new) driver and tracking again
  if (moved) await db.execute(sql`delete from business_trip_events where booking_id = ${id}::uuid and (kind like 'driver:%' or kind = 'tracking')`)
  trace.event({ stage: 'tool_result', name: 'business_trip_changed', payload: { id, at: at.toISOString(), moved } })
  return { at }
}

/** A "come" trip of this user still waiting for its destination (newest). */
export async function openComeTrip(userId: string): Promise<{ id: string; ref: string } | null> {
  const r = rowsOf(await db.execute(sql`select id, booking_ref from bookings where user_id = ${userId}::uuid and is_come
    and status in ('scheduled','assigned','confirmed') and coalesce((waypoints->-1->>'later')::boolean, false) order by created_at desc limit 1`))[0]
  return r ? { id: String(r.id), ref: String(r.booking_ref) } : null
}
export async function setDestination(id: string, p: Place): Promise<void> {
  await db.execute(sql`update bookings set waypoints = jsonb_set(waypoints, array[(jsonb_array_length(waypoints) - 1)::text],
    ${JSON.stringify({ ...wpOf(p), type: 'destination' })}::jsonb) where id = ${id}::uuid`)
  trace.event({ stage: 'tool_result', name: 'business_come_destination', payload: { id, to: p.label } })
}
