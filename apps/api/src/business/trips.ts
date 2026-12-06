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
}): Promise<CreatedTrip> {
  const d = x.draft
  const at = pickupInstant(d.when) ?? new Date()
  const wp = [
    { ...wpOf(d.pickup!), type: 'pickup' },
    ...(d.stops ?? []).map(s => ({ ...wpOf(s), type: 'stop' })),
    { ...wpOf(d.dropoff!), type: 'destination' },
  ]
  const token = randomUUID()
  const rows = rowsOf(await db.execute(sql`
    insert into bookings (subscriber_id, company_id, user_id, booked_by_user_id, waypoints, scheduled_for, status, tracking_token,
                          rides_declared, km_estimated, est_tokens, est_km, vehicle_type, pickup_is_office, airport_pickup, flight_no, note)
    values (null, ${x.companyId}::uuid, ${x.userId}::uuid, ${x.bookedByUserId}::uuid, ${JSON.stringify(wp)}::jsonb,
            ${at.toISOString()}::timestamptz at time zone 'UTC', 'scheduled', ${token},
            ${Math.min(99, x.quote.tokens)}, ${x.quote.km != null ? Math.round(x.quote.km) : null}, ${x.quote.tokens}, ${x.quote.km},
            ${x.vehicleType}, ${d.pickup?.kind === 'office'}, ${!!d.pickup?.airport}, ${d.flightNo ?? null}, ${d.note ?? null})
    returning id`))
  const id = String(rows[0].id)
  // B2C code rule A####. The Supabase trigger may have set it already — keep that one.
  const ref = String(rowsOf(await db.execute(sql`
    update bookings set booking_ref = coalesce(booking_ref, business_next_booking_ref()) where id = ${id}::uuid returning booking_ref`))[0].booking_ref)
  const stops = d.stops ?? []
  for (let i = 0; i < stops.length; i++) {
    await db.execute(sql`insert into stops (booking_id, sequence, address, lat, lng) values (${id}::uuid, ${i + 1}, ${stops[i].address}, ${stops[i].lat}, ${stops[i].lng})`)
  }
  trace.event({ stage: 'tool_result', name: 'business_trip_created', payload: { id, ref, at: at.toISOString(), tokens: x.quote.tokens, km: x.quote.km } })
  return { bookingId: id, ref, scheduledFor: at, trackingToken: token }
}

function wpOf(p: Place) {
  return { address: p.address, lat: p.lat, lng: p.lng, place_name: p.label, emirate: p.emirate, kind: p.kind, office_id: p.officeId ?? null }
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
  // the offer to the driver (if any) is closed
  try { await db.execute(sql`update assignment_offers set status = 'expired' where booking_id = ${bookingId}::uuid and status = 'pending'`) } catch { /* table missing in some tests */ }
  trace.event({ stage: 'tool_result', name: 'business_trip_cancelled', payload: { bookingId, by, tokens } })
  return { already: false, tokens }
}
