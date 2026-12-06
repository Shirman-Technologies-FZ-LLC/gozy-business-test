// ============================================================
// GOZY BUSINESS — DRIVER APP API   (plan step 2: 2.1–2.10)
// File: apps/api/src/business/driverApi.ts
//
// The Business driver app talks only to this API (login: business/auth.ts, kind driver).
//   GET  /api/driver/me                     driver + car + on shift
//   POST /api/driver/shift/start {qr}       take a car (in-car QR code or plate)
//   POST /api/driver/shift/end              leave the car (not during a trip)
//   GET  /api/driver/trips                  my trips (today and next)
//   GET  /api/driver/trips/:id              one trip with stops
//   POST /api/driver/trips/:id/:action      ack · start · arrive · begin · arrive_stop · depart_stop · complete · no_show
//   POST /api/driver/location               GPS point (the tracking page reads it)
// Drivers cannot decline (B5): "Got it" acknowledges. Every step is checked in order and is
// safe to send twice. After every step the user's messages are brought up to date.
// ============================================================

import type { Context, Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { trace } from '../trace'
import { sessionOf, Session } from './auth'
import { ensureTripMessages, completeBusinessTrip, chargeNoShow } from './tripMessages'
import { asUtc } from './trips'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const one = async (q: any) => rowsOf(await db.execute(q))[0] ?? null

export type DriverAction = 'ack' | 'start' | 'arrive' | 'begin' | 'arrive_stop' | 'depart_stop' | 'complete' | 'no_show'

async function myCar(driverId: string) {
  return one(sql`select v.id, v.plate, v.vehicle_type, v.make_model, v.color, v.qr_code, a.started_at
    from driver_vehicle_assignments a join vehicles v on v.id = a.vehicle_id where a.driver_id = ${driverId}::uuid and a.ended_at is null limit 1`)
}

export async function startShift(driverId: string, qrOrPlate: string): Promise<{ ok: true; car: any } | { error: string }> {
  const q = qrOrPlate.trim()
  const v = await one(sql`select id, plate, status from vehicles where upper(qr_code) = upper(${q}) or upper(plate) = upper(${q}) limit 1`)
  if (!v) return { error: 'This car code is not known. Please scan the QR code inside the car again.' }
  if (v.status !== 'active') return { error: 'This car is not in service. Please call the Gozy team.' }
  const other = await one(sql`select d.name from driver_vehicle_assignments a join drivers d on d.id = a.driver_id
    where a.vehicle_id = ${v.id}::uuid and a.ended_at is null and a.driver_id <> ${driverId}::uuid`)
  if (other) return { error: `This car is in use by ${other.name}. Please call the Gozy team.` }
  await db.execute(sql`update driver_vehicle_assignments set ended_at = now()
    where driver_id = ${driverId}::uuid and ended_at is null and vehicle_id <> ${v.id}::uuid`)
  await db.execute(sql`insert into driver_vehicle_assignments (driver_id, vehicle_id, set_by)
    select ${driverId}::uuid, ${v.id}::uuid, 'driver_app'
     where not exists (select 1 from driver_vehicle_assignments where driver_id = ${driverId}::uuid and vehicle_id = ${v.id}::uuid and ended_at is null)`)
  trace.event({ stage: 'net', name: 'driver_shift_start', payload: { driverId, plate: v.plate } })
  return { ok: true, car: await myCar(driverId) }
}

export async function endShift(driverId: string): Promise<{ ok: true } | { error: string }> {
  const busy = await one(sql`select booking_ref from bookings where driver_id = ${driverId}::uuid and en_route_at is not null
    and status not in ('completed','cancelled','no_show','reset') limit 1`)
  if (busy) return { error: `Please finish trip ${busy.booking_ref} first.` }
  await db.execute(sql`update driver_vehicle_assignments set ended_at = now() where driver_id = ${driverId}::uuid and ended_at is null`)
  return { ok: true }
}

function tripJson(r: any, stops: any[] = []) {
  const wp: any[] = Array.isArray(r.waypoints) ? r.waypoints : JSON.parse(r.waypoints ?? '[]')
  const phase = r.status === 'completed' ? 'completed' : r.status === 'cancelled' ? 'cancelled' : r.status === 'no_show' ? 'no_show'
    : r.journey_started_at ? 'driving' : r.arrived_at ? 'at_pickup' : r.en_route_at ? 'to_pickup' : r.acknowledged_at ? 'acknowledged' : 'new'
  return {
    id: r.id, ref: r.booking_ref, status: r.status, phase, scheduledFor: asUtc(r.scheduled_for).toISOString(),
    user: { name: r.rider_name, phone: r.rider_phone }, company: r.company_name,
    vehicleType: r.vehicle_type, note: r.note, flightNo: r.flight_no, airportPickup: !!r.airport_pickup,
    pickup: wp.find(w => w.type === 'pickup') ?? null, destination: wp.find(w => w.type === 'destination') ?? null,
    stops: wp.filter(w => w.type === 'stop').map((w, i) => {
      const s = stops.find(x => Number(x.sequence) === i + 1)
      return { ...w, sequence: i + 1, arrivedAt: s?.stop_confirmed_at ?? null, departedAt: s?.departure_at ?? null }
    }),
    arrivedAt: r.arrived_at ? new Date(r.arrived_at).toISOString() : null,
    tokensUsed: r.rides_deducted != null ? Number(r.rides_deducted) : null, km: r.km_actual != null ? Number(r.km_actual) : null,
  }
}

const TRIP_SELECT = sql`select b.*, u.full_name as rider_name, u.whatsapp as rider_phone, c.name as company_name
  from bookings b left join users u on u.id = b.user_id left join companies c on c.id = b.company_id`

export async function myTrips(driverId: string) {
  const rows = rowsOf(await db.execute(sql`${TRIP_SELECT}
    where b.driver_id = ${driverId}::uuid and b.company_id is not null
      and (b.status not in ('completed','cancelled','no_show','reset')
           or b.completed_at > (now() at time zone 'UTC') - interval '18 hours')
    order by b.scheduled_for limit 50`))
  return rows.map(r => tripJson(r))
}

export async function tripDetail(driverId: string, id: string) {
  const r = await one(sql`${TRIP_SELECT} where b.id = ${id}::uuid and b.driver_id = ${driverId}::uuid`)
  if (!r) return null
  const st = rowsOf(await db.execute(sql`select sequence, stop_confirmed_at, departure_at from stops where booking_id = ${id}::uuid`))
  return tripJson(r, st)
}

/** One driver step. Returns the trip after the step, or an error the driver can read. */
export async function driverAction(driverId: string, id: string, action: DriverAction, sequence?: number): Promise<{ trip: any } | { error: string }> {
  const b = await one(sql`select * from bookings where id = ${id}::uuid and driver_id = ${driverId}::uuid`)
  if (!b) return { error: 'This trip is not yours any more. Please pull to refresh.' }
  if (['cancelled', 'reset'].includes(b.status)) return { error: 'This trip was cancelled.' }
  const done = ['completed', 'no_show'].includes(b.status)
  const upd = async (q: any) => { await db.execute(q) }
  switch (action) {
    case 'ack': if (!done) await upd(sql`update bookings set acknowledged_at = coalesce(acknowledged_at, now()) where id = ${id}::uuid`); break
    case 'start':
      if (done) break
      await upd(sql`update bookings set acknowledged_at = coalesce(acknowledged_at, now()), en_route_at = coalesce(en_route_at, now()) where id = ${id}::uuid`); break
    case 'arrive':
      if (done) break
      await upd(sql`update bookings set acknowledged_at = coalesce(acknowledged_at, now()), en_route_at = coalesce(en_route_at, now()),
                                        arrived_at = coalesce(arrived_at, now()) where id = ${id}::uuid`); break
    case 'begin':
      if (done) break
      if (!b.arrived_at) return { error: 'Please tap "Arrived" at the pickup first.' }
      await upd(sql`update bookings set journey_started_at = coalesce(journey_started_at, now()) where id = ${id}::uuid`); break
    case 'arrive_stop':
    case 'depart_stop': {
      if (!b.journey_started_at) return { error: 'Please start the trip first.' }
      if (!sequence) return { error: 'Which stop?' }
      if (action === 'arrive_stop') await upd(sql`update stops set stop_confirmed_at = coalesce(stop_confirmed_at, now() at time zone 'UTC')
                                                   where booking_id = ${id}::uuid and sequence = ${sequence}`)
      else await upd(sql`update stops set departure_at = coalesce(departure_at, now() at time zone 'UTC')
                          where booking_id = ${id}::uuid and sequence = ${sequence} and stop_confirmed_at is not null`)
      break
    }
    case 'complete': {
      if (b.status === 'completed') break
      if (!b.journey_started_at) return { error: 'Please start the trip first.' }
      await upd(sql`update bookings set status = 'completed', completed_at = now() at time zone 'UTC' where id = ${id}::uuid and status <> 'completed'`)
      // km from GPS (B2C code) → company ledger; if that fails, the booked route km is used
      try {
        if ((process.env.BUSINESS_GPS_KM ?? 'on') === 'off') throw new Error('GPS km switched off')
        await (await import('../ride-complete')).completeRideBilling(id)
      }
      catch (e: any) {
        console.warn('[driver] GPS km failed, booked km used:', e?.message)
        const est = Number(b.est_km ?? 0)
        await upd(sql`update bookings set km_actual = ${est}, balance_deducted_at = coalesce(balance_deducted_at, now()) where id = ${id}::uuid`)
        await completeBusinessTrip(id, est)
      }
      break
    }
    case 'no_show': {
      if (done) break
      if (!b.arrived_at) return { error: 'Please tap "Arrived" at the pickup first.' }
      const waited = (Date.now() - new Date(b.arrived_at).getTime()) / 60_000
      const free = b.airport_pickup ? 40 : 20
      if (waited < free) return { error: `Please wait ${Math.ceil(free - waited)} more min before marking no-show.` }
      await upd(sql`update bookings set status = 'no_show', completed_at = now() at time zone 'UTC' where id = ${id}::uuid`)
      await chargeNoShow(id)
      break
    }
    default: return { error: 'Unknown step.' }
  }
  trace.event({ stage: 'net', name: `driver_${action}`, payload: { id, driverId, sequence } })
  try { await ensureTripMessages(id) } catch (e: any) { console.warn('[driver] messages failed', e?.message) }
  return { trip: await tripDetail(driverId, id) }
}

export async function recordLocation(driverId: string, p: { lat: number; lng: number; heading?: number; speed?: number; at?: string }) {
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return
  const trip = await one(sql`select id from bookings where driver_id = ${driverId}::uuid and en_route_at is not null
    and status not in ('completed','cancelled','no_show','reset')
    order by (journey_started_at is not null) desc, (arrived_at is not null) desc, en_route_at desc limit 1`)   // the trip he is really doing
  await db.execute(sql`insert into driver_locations (driver_id, booking_id, lat, lng, heading, speed_kmh, recorded_at)
    values (${driverId}::uuid, ${trip?.id ?? null}, ${p.lat}, ${p.lng}, ${p.heading != null ? Math.round(p.heading) : null},
            ${p.speed != null ? Math.round(p.speed * 3.6 * 10) / 10 : null}, ${(p.at ? new Date(p.at) : new Date()).toISOString()}::timestamptz at time zone 'UTC')`)
}

export function registerDriverRoutes(app: Hono): void {
  const guard = async (c: Context): Promise<Session | Response> => (await sessionOf(c, 'driver')) ?? c.json({ error: 'Please log in again.' }, 401)
  app.get('/api/driver/me', async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const d = await one(sql`select id, name, phone from drivers where id = ${s.id}::uuid`)
    return c.json({ ...d, car: await myCar(s.id) })
  })
  app.post('/api/driver/shift/start', async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b: any = await c.req.json().catch(() => ({}))
    const r = await startShift(s.id, String(b.qr ?? ''))
    return 'error' in r ? c.json(r, 400) : c.json(r)
  })
  app.post('/api/driver/shift/end', async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const r = await endShift(s.id)
    return 'error' in r ? c.json(r, 400) : c.json(r)
  })
  app.get('/api/driver/trips', async c => {
    const s = await guard(c); if (s instanceof Response) return s
    return c.json(await myTrips(s.id))
  })
  app.get('/api/driver/trips/:id', async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const t = await tripDetail(s.id, c.req.param('id'))
    return t ? c.json(t) : c.json({ error: 'Trip not found.' }, 404)
  })
  app.post('/api/driver/trips/:id/:action', async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b: any = await c.req.json().catch(() => ({}))
    const r = await driverAction(s.id, c.req.param('id'), c.req.param('action') as DriverAction, b.sequence ? Number(b.sequence) : undefined)
    return 'error' in r ? c.json(r, 400) : c.json(r)
  })
  app.post('/api/driver/location', async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b: any = await c.req.json().catch(() => ({}))
    const pts = Array.isArray(b.points) ? b.points : [b]
    for (const p of pts.slice(0, 50)) await recordLocation(s.id, { lat: Number(p.lat), lng: Number(p.lng), heading: p.heading, speed: p.speed, at: p.at })
    return c.json({ ok: true })
  })
}
