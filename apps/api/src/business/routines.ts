// ============================================================
// GOZY BUSINESS — ROUTINES (repeating trips)   (plan 1.22)
// File: apps/api/src/business/routines.ts
//
// "Every weekday at 8 AM from home to the office" → routine RS4821.
//   · trips are made 7 days ahead (B4), one per chosen day: RS4821-01, -02 …
//   · the evening before (8 PM Dubai) a day card: [OK] [Change time] [Skip tomorrow]
//   · a skipped or cancelled day is never made again; the routine goes on
// Access: the Admin's "routines" switch + the normal checks for each trip.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { sendReplyButtons } from '../tripChat/send'
import { trace } from '../trace'
import { Place } from './geo'
import { createTrip, quote, asUtc } from './trips'
import { checkAccess } from './accessCheck'
import { assignTrip, ASSIGN_AHEAD_MIN } from './dispatch'
import { DUBAI_OFFSET_MS } from './brain'
import { clock } from './texts'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
export const AHEAD_DAYS = 7
export const DAY_CARD_HOUR = 20
const DAY = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

export function daysLabel(days: number[]): string {
  const d = [...new Set(days)].sort()
  if (d.join() === '1,2,3,4,5') return 'Mon–Fri'
  if (d.join() === '1,2,3,4,5,6,7') return 'Every day'
  if (d.join() === '6,7') return 'Sat–Sun'
  return d.map(x => DAY[x]).join(', ')
}

export async function createRoutine(x: { companyId: string; userId: string; bookedBy: string; days: number[]; time: string; pickup: Place; dropoff: Place; vehicle: 'team' | 'executive' }) {
  const r = rowsOf(await db.execute(sql`
    insert into business_routines (company_id, user_id, booked_by_user_id, days, pickup_time, pickup, dropoff, vehicle_type)
    values (${x.companyId}::uuid, ${x.userId}::uuid, ${x.bookedBy}::uuid, ${'{' + x.days.join(',') + '}'}::int[], ${x.time}::time,
            ${JSON.stringify(x.pickup)}::jsonb, ${JSON.stringify(x.dropoff)}::jsonb, ${x.vehicle})
    returning id, code`))[0]
  trace.event({ stage: 'tool_result', name: 'business_routine_created', payload: { code: r.code, days: x.days, time: x.time } })
  return { id: String(r.id), code: String(r.code) }
}

/** Make the trips of the next 7 days. Safe to run any time (one trip per routine per day, ever). */
export async function generateRoutineTrips(now = new Date()): Promise<number> {
  const routines = rowsOf(await db.execute(sql`
    select r.*, to_char(r.pickup_time, 'HH24:MI') as hhmm from business_routines r
      join users u on u.id = r.user_id join companies c on c.id = r.company_id
     where r.status = 'active' and u.status = 'active' and c.status = 'active'`))
  let made = 0
  const dubaiNow = new Date(now.getTime() + DUBAI_OFFSET_MS)
  for (const r of routines) {
    for (let i = 0; i <= AHEAD_DAYS; i++) {
      const day = new Date(Date.UTC(dubaiNow.getUTCFullYear(), dubaiNow.getUTCMonth(), dubaiNow.getUTCDate() + i))
      const iso = day.getUTCDay() === 0 ? 7 : day.getUTCDay()
      if (!(r.days as number[]).includes(iso)) continue
      const [h, m] = String(r.hhmm).split(':').map(Number)
      const at = new Date(day.getTime() + (h * 60 + m) * 60_000 - DUBAI_OFFSET_MS)
      if (at.getTime() < now.getTime() + 30 * 60_000) continue          // too close: never surprise a driver
      const dayIso = day.toISOString().slice(0, 10)
      const claimed = rowsOf(await db.execute(sql`insert into business_routine_trips (routine_id, day) values (${r.id}::uuid, ${dayIso}::date)
        on conflict do nothing returning day`))
      if (!claimed.length) continue
      const access = await checkAccess(r.user_id, { pickupAt: at, routine: true, vehicleType: r.vehicle_type,
        pickupCompanyPlace: ['office', 'shared'].includes(r.pickup?.kind), dropoffCompanyPlace: ['office', 'shared'].includes(r.dropoff?.kind) })
      if (!access.allowed) { trace.event({ stage: 'net', name: 'routine_day_not_allowed', payload: { code: r.code, day: dayIso, rule: access.rule } }); continue }
      const seq = Number(rowsOf(await db.execute(sql`update business_routines set seq = seq + 1 where id = ${r.id}::uuid returning seq`))[0].seq)
      const draft = { pickup: r.pickup as Place, dropoff: r.dropoff as Place, stops: [], when: null as any, vehicle: r.vehicle_type }
      const q = await quote(draft)
      const trip = await createTrip({ companyId: r.company_id, userId: r.user_id, bookedByUserId: r.booked_by_user_id ?? r.user_id,
        draft, vehicleType: r.vehicle_type, quote: q, at, ref: `${r.code}-${String(seq).padStart(2, '0')}`, groupRef: r.code })
      await db.execute(sql`update business_routine_trips set booking_id = ${trip.bookingId}::uuid where routine_id = ${r.id}::uuid and day = ${dayIso}::date`)
      if (at.getTime() - now.getTime() <= ASSIGN_AHEAD_MIN * 60_000) await assignTrip(trip.bookingId)
      made++
    }
  }
  if (made) trace.event({ stage: 'net', name: 'routine_trips_made', payload: { made } })
  return made
}

export const RT = { ok: 'rt_ok', change: 'rt_change', skip: 'rt_skip' }

/** 8 PM Dubai: a day card for each routine trip of tomorrow (once). */
export async function sendDayCards(now = new Date()): Promise<number> {
  const dub = new Date(now.getTime() + DUBAI_OFFSET_MS)
  if (dub.getUTCHours() < DAY_CARD_HOUR) return 0
  const from = new Date(Date.UTC(dub.getUTCFullYear(), dub.getUTCMonth(), dub.getUTCDate() + 1) - DUBAI_OFFSET_MS)
  const to = new Date(from.getTime() + 86400_000)
  const rows = rowsOf(await db.execute(sql`
    select b.id, b.booking_ref, b.scheduled_for, b.waypoints, u.whatsapp from bookings b join users u on u.id = b.user_id
     where b.company_id is not null and b.group_ref is not null and b.status in ('scheduled','assigned')
       and b.scheduled_for >= ${from.toISOString()}::timestamptz at time zone 'UTC' and b.scheduled_for < ${to.toISOString()}::timestamptz at time zone 'UTC'`))
  let n = 0
  for (const b of rows) {
    const claimed = rowsOf(await db.execute(sql`insert into business_trip_events (booking_id, kind) values (${b.id}::uuid, 'day_card') on conflict do nothing returning kind`))
    if (!claimed.length || !b.whatsapp) continue
    const wp: any[] = Array.isArray(b.waypoints) ? b.waypoints : JSON.parse(b.waypoints ?? '[]')
    const text = `🗓 *Tomorrow ${clock(asUtc(b.scheduled_for))}* · ${b.booking_ref}\n📍 ${wp.find(w => w.type === 'pickup')?.place_name} → ${wp.find(w => w.type === 'destination')?.place_name}`
    try { await sendReplyButtons(String(b.whatsapp).replace(/\D/g, ''), text, [{ id: `${RT.ok}:${b.id}`, title: 'OK' }, { id: `${RT.change}:${b.id}`, title: 'Change time' }, { id: `${RT.skip}:${b.id}`, title: 'Skip tomorrow' }]); n++ }
    catch (e: any) { await db.execute(sql`delete from business_trip_events where booking_id = ${b.id}::uuid and kind = 'day_card'`); console.warn('[routine] day card failed', e?.message) }
  }
  return n
}

export async function myRoutines(userId: string) {
  return rowsOf(await db.execute(sql`select id, code, days, to_char(pickup_time, 'HH24:MI') as hhmm, pickup->>'label' as from_label, dropoff->>'label' as to_label, status
    from business_routines where user_id = ${userId}::uuid and status <> 'ended' order by created_at`))
}

/** Stop a routine: no new trips; trips already made are cancelled (free, nobody is on the way yet). */
export async function endRoutine(id: string): Promise<number> {
  await db.execute(sql`update business_routines set status = 'ended' where id = ${id}::uuid`)
  const { cancelTrip } = await import('./trips')
  const open = rowsOf(await db.execute(sql`select b.id from business_routine_trips t join bookings b on b.id = t.booking_id
    where t.routine_id = ${id}::uuid and b.status in ('scheduled','assigned') and b.en_route_at is null`))
  for (const b of open) await cancelTrip(b.id, 'user')
  return open.length
}
