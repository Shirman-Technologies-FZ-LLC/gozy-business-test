// ============================================================
// GOZY BUSINESS — WHO DRIVES   (plan 1.16 dispatch · 1.17 acknowledge timers)
// File: apps/api/src/business/dispatch.ts
//
// B5 / Gozmander phase 1: the engine ASSIGNS (drivers cannot decline — they acknowledge).
// Candidates = drivers who are in a car now (driver_vehicle_assignments open), car active,
// right car type, no other trip within 60 min. Order:
//   1 a car dedicated to this company   2 a car at the pickup office's site
//   3 a car at the user's base-office site   4 a car of the same hub   5 any other car (cloud fleet later)
// Not acknowledged within 5 min → the next candidate; nobody left → Gozy team (ops) told once.
// Assigning = one guarded UPDATE (driver_id is null) → the existing bookings webhook pushes the
// driver and the B2C machinery (tracking, driver app) works unchanged.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { trace } from '../trace'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

export const CLASH_MIN = 60
export const ACK_MIN = 5
/** trips further out than this are assigned later by the tick (keeps cars free for near trips) */
export const ASSIGN_AHEAD_MIN = 12 * 60

export interface Candidate { driverId: string; vehicleId: string; driverName: string; plate: string; rank: number; why: string }

export async function candidates(bookingId: string): Promise<Candidate[]> {
  const rows = rowsOf(await db.execute(sql`
    with t as (
      select b.id, b.company_id, b.scheduled_for, coalesce(b.vehicle_type, 'team') as vtype, coalesce(b.declined_by, '{}'::uuid[]) as passed,
             (select cp.site_id from company_places cp where cp.id = (b.waypoints->0->>'office_id')::uuid) as pickup_site,
             (select cp.site_id from users u join company_places cp on cp.id = u.base_office_id where u.id = b.user_id) as base_site
        from bookings b where b.id = ${bookingId}::uuid
    )
    select a.driver_id, v.id as vehicle_id, d.name as driver_name, v.plate,
           case
             when exists (select 1 from vehicle_dedications vd where vd.vehicle_id = v.id and vd.company_id = t.company_id
                            and vd.from_date <= (t.scheduled_for)::date and (vd.to_date is null or vd.to_date >= (t.scheduled_for)::date)) then 1
             when v.site_id is not null and v.site_id = t.pickup_site then 2
             when v.site_id is not null and v.site_id = t.base_site then 3
             when v.hub_id is not null and v.hub_id = (select hub_id from sites where id = coalesce(t.pickup_site, t.base_site)) then 4
             else 5 end as rank
      from t
      join vehicles v on v.status = 'active' and v.vehicle_type = t.vtype
      join driver_vehicle_assignments a on a.vehicle_id = v.id and a.ended_at is null
      join drivers d on d.id = a.driver_id and coalesce(d.status, 'active') = 'active'
     where not (a.driver_id = any (t.passed))
       -- a car dedicated to ANOTHER company is never used
       and not exists (select 1 from vehicle_dedications vd where vd.vehicle_id = v.id and vd.company_id <> t.company_id
                         and vd.from_date <= (t.scheduled_for)::date and (vd.to_date is null or vd.to_date >= (t.scheduled_for)::date))
       and not exists (select 1 from bookings o where o.driver_id = a.driver_id and o.id <> t.id
                         and o.status not in ('completed','cancelled','reset','no_show')
                         and o.scheduled_for > t.scheduled_for - make_interval(mins => ${CLASH_MIN})
                         and o.scheduled_for < t.scheduled_for + make_interval(mins => ${CLASH_MIN}))
     order by rank, v.plate`))
  const why = ['', 'dedicated car', 'car at pickup site', 'car at base-office site', 'car at the same hub', 'other car']
  return rows.map(r => ({ driverId: String(r.driver_id), vehicleId: String(r.vehicle_id), driverName: String(r.driver_name ?? ''),
                          plate: String(r.plate ?? ''), rank: Number(r.rank), why: why[Number(r.rank)] }))
}

/** Assign the best free driver. Returns the candidate used, or null. Safe to call many times. */
export async function assignTrip(bookingId: string): Promise<Candidate | null> {
  const list = await candidates(bookingId)
  for (const c of list) {
    const r = rowsOf(await db.execute(sql`
      update bookings set driver_id = ${c.driverId}::uuid, vehicle_id = ${c.vehicleId}::uuid, status = 'assigned',
                          business_assigned_at = now(), acknowledged_at = null
       where id = ${bookingId}::uuid and driver_id is null and status in ('scheduled','assigned')
       returning id`))
    if (r.length) {
      trace.event({ stage: 'net', name: 'business_assigned', payload: { bookingId, driver: c.driverName, plate: c.plate, why: c.why } })
      return c
    }
    return null                                          // somebody else placed it meanwhile
  }
  trace.event({ stage: 'net', name: 'business_no_candidate', ok: false, payload: { bookingId } })
  return null
}

/** Driver tapped "Got it". */
export async function acknowledge(bookingId: string, driverId: string): Promise<boolean> {
  const r = rowsOf(await db.execute(sql`
    update bookings set acknowledged_at = coalesce(acknowledged_at, now())
     where id = ${bookingId}::uuid and driver_id = ${driverId}::uuid returning id`))
  return r.length > 0
}

/** Not acknowledged in time → move to the next driver (the first one is remembered and skipped). */
export async function reassignUnacknowledged(bookingId: string): Promise<Candidate | null> {
  const r = rowsOf(await db.execute(sql`
    update bookings set declined_by = array_append(coalesce(declined_by, '{}'::uuid[]), driver_id),
                        driver_id = null, vehicle_id = null, status = 'scheduled', business_assigned_at = null
     where id = ${bookingId}::uuid and driver_id is not null and acknowledged_at is null and en_route_at is null
     returning id`))
  if (!r.length) return null
  trace.event({ stage: 'net', name: 'business_reassign', payload: { bookingId } })
  return assignTrip(bookingId)
}
