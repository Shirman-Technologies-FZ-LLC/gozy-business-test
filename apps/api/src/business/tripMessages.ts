// ============================================================
// GOZY BUSINESS — WHAT THE USER IS TOLD DURING A TRIP + THE TRIP CLOCK   (plan 1.14–1.17)
// File: apps/api/src/business/tripMessages.ts
//
// One idempotent "message once" table (business_trip_events) decides what was already sent,
// so the same check can run after every change AND every 30 s without double messages:
//   driver card (green) · tracking link 15 min before / when Driver starts · arrived ·
//   cancelled by the Gozy team · trip complete (km + tokens)
// The 30-s tick also does: assign trips coming within 12 h · reassign when not acknowledged
// in 5 min · tell the Gozy team when a trip 15 min away has no car · waiting charges (B4.2).
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { sendText } from '../tripChat/send'
import { trace } from '../trace'
import { sendOpsAlert } from '../opsAlert'
import { BT, whenLabel, trackUrl } from './texts'
import { tripById, asUtc } from './trips'
import { assignTrip, reassignUnacknowledged, ACK_MIN, ASSIGN_AHEAD_MIN } from './dispatch'
import { chargeTrip, tripTokensUsed } from './ledger'
import { tripTokens, waitBlocks, FREE_WAIT_MIN, noShowTokens, Emirate } from './rules'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

/** Claim a message. true = not sent before (send it now). */
async function once(bookingId: string, kind: string): Promise<boolean> {
  const r = rowsOf(await db.execute(sql`
    insert into business_trip_events (booking_id, kind) values (${bookingId}::uuid, ${kind}) on conflict do nothing returning kind`))
  return r.length > 0
}
async function unclaim(bookingId: string, kind: string) {
  await db.execute(sql`delete from business_trip_events where booking_id = ${bookingId}::uuid and kind = ${kind}`)
}

async function riderPhones(bookingId: string): Promise<string[]> {
  const r = rowsOf(await db.execute(sql`
    select u.whatsapp as rider, bb.whatsapp as booker from bookings b
      left join users u on u.id = b.user_id left join users bb on bb.id = b.booked_by_user_id where b.id = ${bookingId}::uuid`))[0]
  if (!r) return []
  const team = rowsOf(await db.execute(sql`select u.whatsapp from business_trip_people p join users u on u.id = p.user_id where p.booking_id = ${bookingId}::uuid`))
  return [...new Set([r.rider, r.booker, ...team.map(t => t.whatsapp)].filter(Boolean).map((p: string) => p.replace(/\D/g, '')))]
}

async function tell(bookingId: string, kind: string, text: string): Promise<void> {
  if (!(await once(bookingId, kind))) return
  try { for (const p of await riderPhones(bookingId)) await sendText(p, text) }
  catch (e: any) { await unclaim(bookingId, kind); throw e }
  trace.event({ stage: 'outbound', name: `business_${kind.split(':')[0]}`, payload: { bookingId } })
}

/** Send whatever this trip's state still owes the user. Safe to call any time, any number of times. */
export async function ensureTripMessages(bookingId: string, now = new Date()): Promise<void> {
  const b = rowsOf(await db.execute(sql`
    select id, status, driver_id, scheduled_for, en_route_at, arrived_at, journey_started_at, completed_at, cancelled_by,
           tracking_token, waypoints, airport_pickup from bookings where id = ${bookingId}::uuid and company_id is not null`))[0]
  if (!b) return
  const t = await tripById(bookingId)
  if (!t) return
  if (b.status === 'cancelled') {
    if (b.cancelled_by === 'ops' || b.cancelled_by === 'system' || b.cancelled_by === 'driver') await tell(bookingId, 'cancelled', BT.cancelledByGozy(t.ref))
    return
  }
  if (b.status === 'completed') return            // the completion message comes from completeBusinessTrip
  if (b.status === 'no_show') { await tell(bookingId, 'no_show', BT.noShow(t.ref)); return }
  if (b.driver_id && t.driverName) {
    await tell(bookingId, `driver:${b.driver_id}`, BT.driverCard({ ref: t.ref, when: whenLabel(t.scheduledFor, now), from: t.from, to: t.to,
      driver: t.driverName, car: t.car ?? (t.vehicleType === 'executive' ? 'Executive car' : 'Team car'), plate: t.plate ?? '' }))
  }
  const mins = (asUtc(b.scheduled_for).getTime() - now.getTime()) / 60_000
  if (b.tracking_token && (b.en_route_at || (b.driver_id && mins <= 15))) await tell(bookingId, 'tracking', BT.tracking(trackUrl(b.tracking_token)))
  if (b.arrived_at && !b.journey_started_at) {
    await tell(bookingId, 'arrived', BT.arrived(t.from, b.airport_pickup ? FREE_WAIT_MIN.airport : FREE_WAIT_MIN.pickup))
  }
}

// ── completion (called from ride-complete.ts when the trip is a company trip) ──
export async function completeBusinessTrip(bookingId: string, km: number): Promise<{ tokens: number }> {
  const b = rowsOf(await db.execute(sql`select waypoints, airport_pickup, est_tokens, booking_ref from bookings where id = ${bookingId}::uuid`))[0]
  if (!b) return { tokens: 0 }
  const wp: any[] = Array.isArray(b.waypoints) ? b.waypoints : JSON.parse(b.waypoints ?? '[]')
  const pick = wp.find(w => w.type === 'pickup'), drop = wp.find(w => w.type === 'destination')
  const price = tripTokens({ pickupEmirate: (pick?.emirate ?? null) as Emirate | null, dropoffEmirate: (drop?.emirate ?? null) as Emirate | null,
                             km, stops: wp.filter(w => w.type === 'stop').length, airportPickup: !!b.airport_pickup })
  for (const p of price.parts) await chargeTrip(bookingId, p.reason, p.tokens, { km: p.reason === price.parts[0].reason ? km : null })
  const used = await tripTokensUsed(bookingId)
  await db.execute(sql`update bookings set rides_deducted = ${Math.min(99, used)} where id = ${bookingId}::uuid`)
  await db.execute(sql`update tasks set status = 'completed', updated_at = now() where id = (select task_id from bookings where id = ${bookingId}::uuid)
    and status not in ('completed','cancelled')`)
  await tell(bookingId, 'completed', BT.completed({ ref: String(b.booking_ref ?? ''), km: Math.round(km * 10) / 10, tokens: used }))
  return { tokens: used }
}

// ── waiting (B4.2): pickup 20 free · airport 40 free · stop 10 free · then +0.5 per started 30 min ──
export async function chargeWaiting(now = new Date()): Promise<void> {
  const rows = rowsOf(await db.execute(sql`
    select id, arrived_at, journey_started_at, airport_pickup, pickup_is_office from bookings
     where company_id is not null and arrived_at is not null and journey_started_at is null and status not in ('completed','cancelled','no_show')`))
  for (const b of rows) {
    if (b.pickup_is_office) continue                         // company office pickup: waiting is free (B4)
    const kind = b.airport_pickup ? 'airport' : 'pickup'
    const n = waitBlocks(kind, (now.getTime() - new Date(b.arrived_at).getTime()) / 60_000)
    for (let i = 1; i <= n; i++) await chargeTrip(b.id, 'waiting', 0.5, { ref: `${kind}:${i}` })
  }
  const stops = rowsOf(await db.execute(sql`
    select s.booking_id, s.sequence, s.stop_confirmed_at, coalesce(s.departure_at, ${now.toISOString()}::timestamptz at time zone 'UTC') as until
      from stops s join bookings b on b.id = s.booking_id
     where b.company_id is not null and s.stop_confirmed_at is not null and b.status not in ('cancelled','no_show')
       and (s.departure_at is null or s.departure_at > ${new Date(now.getTime() - 3600_000).toISOString()}::timestamptz at time zone 'UTC')`))
  for (const s of stops) {
    const n = waitBlocks('stop', (asUtc(s.until).getTime() - asUtc(s.stop_confirmed_at).getTime()) / 60_000)
    for (let i = 1; i <= n; i++) await chargeTrip(s.booking_id, 'waiting', 0.5, { ref: `stop:${s.sequence}:${i}` })
  }
}

/** Driver marked no-show (or ops). */
export async function chargeNoShow(bookingId: string): Promise<number> {
  const b = rowsOf(await db.execute(sql`select pickup_is_office from bookings where id = ${bookingId}::uuid`))[0]
  if (!b) return 0
  const tokens = noShowTokens({ pickupIsCompanyOffice: !!b.pickup_is_office })
  if (tokens > 0) await chargeTrip(bookingId, 'no_show', tokens)
  return tokens
}

// ── the 30-second tick ───────────────────────────────────────
export async function businessTick(now = new Date()): Promise<void> {
  // 1 assign trips coming within 12 h that still have no car
  const todo = rowsOf(await db.execute(sql`
    select id from bookings where company_id is not null and driver_id is null and status = 'scheduled'
       and scheduled_for < ${new Date(now.getTime() + ASSIGN_AHEAD_MIN * 60_000).toISOString()}::timestamptz at time zone 'UTC'
       and scheduled_for > ${new Date(now.getTime() - 30 * 60_000).toISOString()}::timestamptz at time zone 'UTC'`))
  for (const r of todo) { try { await assignTrip(r.id) } catch (e: any) { console.warn('[business] assign failed', e?.message) } }

  // 2 not acknowledged within 5 min → next driver
  const late = rowsOf(await db.execute(sql`
    select id from bookings where company_id is not null and driver_id is not null and acknowledged_at is null and en_route_at is null
       and status = 'assigned' and business_assigned_at < ${new Date(now.getTime() - ACK_MIN * 60_000).toISOString()}::timestamptz`))
  for (const r of late) { try { await reassignUnacknowledged(r.id) } catch (e: any) { console.warn('[business] reassign failed', e?.message) } }

  // 3 trip within 15 min and still no car → Gozy team, once
  const noCar = rowsOf(await db.execute(sql`
    select id, booking_ref from bookings where company_id is not null and driver_id is null and status = 'scheduled'
       and scheduled_for < ${new Date(now.getTime() + 15 * 60_000).toISOString()}::timestamptz at time zone 'UTC'`))
  for (const r of noCar) {
    if (await once(r.id, 'ops_no_car')) {
      try { await sendOpsAlert('No driver accepted', String(r.booking_ref ?? r.id), 'Company trip — no free car. Assign in Command Center.') } catch { /* logged inside */ }
    }
  }

  // 4 messages owed for trips that changed (driver set, on the way, arrived, cancelled by ops)
  const active = rowsOf(await db.execute(sql`
    select id from bookings where company_id is not null
       and scheduled_for > ${new Date(now.getTime() - 12 * 3600_000).toISOString()}::timestamptz at time zone 'UTC'
       and (status in ('scheduled','assigned','confirmed') or (status = 'cancelled' and cancelled_by in ('ops','system','driver')))`))
  for (const r of active) { try { await ensureTripMessages(r.id, now) } catch (e: any) { console.warn('[business] message failed', e?.message) } }

  // 5 waiting charges
  try { await chargeWaiting(now) } catch (e: any) { console.warn('[business] waiting charges failed', e?.message) }

  // 6 routines: trips 7 days ahead + day cards at 8 PM
  try {
    const r = await import('./routines')
    if (now.getTime() - lastRoutineRun > 10 * 60_000) { lastRoutineRun = now.getTime(); await r.generateRoutineTrips(now) }
    await r.sendDayCards(now)
  } catch (e: any) { console.warn('[business] routines failed', e?.message) }

  // 7 month end (invoices + carry-over), once a month
  try { await (await import('./invoices')).monthEndIfDue(now) } catch (e: any) { console.warn('[business] month end failed', e?.message) }
}

let started = false
let lastRoutineRun = 0
export function registerBusinessTick(): void {
  if (started || (process.env.BUSINESS_TICK ?? 'on').toLowerCase() === 'off') return
  started = true
  setInterval(() => { void trace.run({ rid: `btick_${Date.now()}`, kind: 'job' }, () => businessTick()).catch(() => {}) }, 30_000).unref?.()
}
