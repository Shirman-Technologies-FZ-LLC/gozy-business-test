// ============================================================
// GOZY — TRIP CHAT — who is connected to whom (Build 24a, 9 Oct 2026)
// File: apps/api/src/tripChat/session.ts
//
// THE ONE RULE
//   connected → everything the customer sends goes to the driver
//   not connected → everything goes to gozy (today's behaviour, untouched)
//
// A session is one open row in trip_chat_sessions (one per phone). It is
// NEVER trusted blindly: every read re-checks the trip (status, driver,
// started, completed, time) and closes the row on the spot if the trip is
// no longer eligible. So a stale row can never route a message.
//
// The chat window is: T-15 message sent (bookings.t15_sent_at)  →  driver
// taps Start journey (bookings.journey_started_at). Nothing before, nothing
// after (AK, 9 Oct 2026).
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { q } from './db'
import { trace } from '../trace'
import { forgetCancelQuote } from '../cancelQuoteMemory'   // a connect/disconnect closes any typed-cancel memory (review M3)
import { sendOpsAlert } from '../opsAlert'

// Table missing (SQL not applied yet / wrong project): the chat must step aside, never block the AI.
let missingTableAlertedAt = 0
async function tableMissing(e: any, where: string): Promise<boolean> {
  if (e?.code !== '42P01') return false
  console.error(`[tripChat] ${where}: trip_chat tables missing (42P01) — chat OFF for this message, AI continues`)
  if (Date.now() - missingTableAlertedAt > 60 * 60 * 1000) {
    missingTableAlertedAt = Date.now()
    try { await sendOpsAlert('Driver chat: trip_chat_sessions table missing — run sql/build24a-trip-chat.sql', '-', where) } catch { /* best effort */ }
  }
  return true
}

export interface TripRow {
  id: string
  booking_ref: string | null
  subscriber_id: string | null
  driver_id: string | null
  driver_first: string
  driver_car: string           // "white Tesla Model 3"
  driver_plate: string
  status: string | null
  t15_sent_at: string | null
  journey_started_at: string | null
  completed_at: string | null
  scheduled_for: string | null
  phone: string               // bare digits
  customer_first: string      // first word of the subscriber's name, never the number
  driver_since: string | null // when the CURRENT driver accepted (assignment_offers); null when unknown (ops/main driver)
}

export interface Session {
  id: string
  phone: string
  booking_id: string
  driver_id: string
  door: string
  opened_at: string
}

export const DEAD_STATUSES = ['completed', 'cancelled', 'reset', 'no_show', 'expired', 'failed']
const WINDOW_AFTER_PICKUP_HOURS = 2

export function normPhone(from: string): string {
  return String(from || '').replace(/\+/g, '').replace(/\s/g, '')
}

export function firstName(full: string | null | undefined): string {
  const s = String(full ?? '').trim()
  if (!s) return 'your driver'
  return s.split(/\s+/)[0]
}

/** 'Mr Alishir' → 'Alishir'; 'Saad' → 'Saad'; '' → 'Customer'. The driver never sees the number. */
export function customerFirst(full: string | null | undefined): string {
  const words = String(full ?? '').trim().split(/\s+/).filter(Boolean)
  const titles = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'sir', 'madam', 'mr.', 'mrs.', 'ms.', 'dr.'])
  const w = words.find(x => !titles.has(x.toLowerCase())) ?? words[0]
  return w ? w : 'Customer'
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isUuid(s: string | null | undefined): boolean { return !!s && UUID.test(s) }

/**
 * Read one trip with everything the chat needs.
 * null = no such trip. THROWS when the database did not answer, so a DB
 * hiccup can never be mistaken for "not connected" (which would send a
 * connected customer's words to the AI).
 */
export async function readTrip(bookingId: string): Promise<TripRow | null> {
  if (!isUuid(bookingId)) return null
  const rows = await q<any>('readTrip', sql`
    select b.id, b.booking_ref, b.subscriber_id, b.driver_id, b.status,
           b.t15_sent_at, b.journey_started_at, b.completed_at, b.scheduled_for,
           coalesce(d.name, '') as driver_name,
           trim(coalesce(d.vehicle_color, '') || ' ' || coalesce(d.vehicle_model, '')) as driver_car,
           coalesce(d.vehicle_plate, '') as driver_plate,
           regexp_replace(coalesce(s.phone, ''), '[^0-9]', '', 'g') as phone,
           coalesce(s.name, '') as customer_name,
           (select max(o.responded_at) from assignment_offers o
             where o.booking_id = b.id and o.driver_id = b.driver_id and o.status = 'accepted') as driver_since
      from bookings b
      left join drivers d on d.id = b.driver_id
      left join subscribers s on s.id = b.subscriber_id
     where b.id = ${bookingId}::uuid
     limit 1`)
  if (rows === null) throw new Error('tripChat: database did not answer (readTrip)')
  const r = rows[0]
  if (!r) return null
  return {
    id: r.id, booking_ref: r.booking_ref, subscriber_id: r.subscriber_id, driver_id: r.driver_id,
    driver_first: firstName(r.driver_name), driver_car: r.driver_car, driver_plate: r.driver_plate,
    status: r.status, t15_sent_at: r.t15_sent_at, journey_started_at: r.journey_started_at,
    completed_at: r.completed_at, scheduled_for: r.scheduled_for, phone: r.phone,
    customer_first: customerFirst(r.customer_name),
    driver_since: r.driver_since ?? null,
  }
}

/**
 * Why this trip is NOT in the chat window right now — or null when it is.
 * Used before every open, every relay and every send.
 */
export function ineligibleReason(t: TripRow | null, phone?: string, driverId?: string): string | null {
  if (!t) return 'not_found'
  if (phone && t.phone !== normPhone(phone)) return 'wrong_customer'
  if (!t.driver_id) return 'no_driver'
  if (driverId && t.driver_id !== driverId) return 'driver_changed'
  if (t.status && DEAD_STATUSES.includes(String(t.status).toLowerCase())) return `status_${t.status}`
  if (t.completed_at) return 'completed'
  if (t.journey_started_at) return 'started'
  if (!t.t15_sent_at) return 'before_t15'
  if (t.scheduled_for) {
    const pickup = new Date(t.scheduled_for).getTime()
    if (Number.isFinite(pickup) && Date.now() - pickup > WINDOW_AFTER_PICKUP_HOURS * 3600 * 1000) return 'expired'
  }
  return null
}

/** Raw open row for a phone (no validation). */
async function rawOpenSession(phone: string): Promise<Session | null> {
  const read = () => q<Session>('rawOpenSession', sql`
    select id, phone, booking_id, driver_id, door, opened_at
      from trip_chat_sessions
     where phone = ${normPhone(phone)} and closed_at is null
     limit 1`)
  let rows = await read()
  if (rows === null) { await new Promise(r => setTimeout(r, 300)); rows = await read() }   // one retry on a pool blip (review M7)
  if (rows === null) {
    // The chat pool is down but the main pool may be fine. This lookup runs on EVERY
    // customer message, so a chat-only fault must never silence the AI: ask the main
    // pool once (same fate as the AI path), and only then give up.
    try {
      const r: any = await db.execute(sql`
        select id, phone, booking_id, driver_id, door, opened_at
          from trip_chat_sessions
         where phone = ${normPhone(phone)} and closed_at is null
         limit 1`)
      rows = (r?.rows ?? (Array.isArray(r) ? r : [])) as Session[]
      console.warn('[tripChat] chat pool failed, main pool answered (rawOpenSession)')
    } catch (e: any) {
      if (await tableMissing(e, 'rawOpenSession')) return null   // not connected → today's path
      throw new Error(`tripChat: database did not answer (rawOpenSession): ${e?.message}`)
    }
  }
  return rows[0] ?? null
}

export async function closeSession(s: Pick<Session, 'id' | 'phone' | 'booking_id'>, reason: string): Promise<void> {
  await q('closeSession', sql`
    update trip_chat_sessions set closed_at = now(), closed_reason = ${reason}
     where id = ${s.id}::uuid and closed_at is null`)
  forgetCancelQuote(s.phone)
  trace.event({ stage: 'net', name: 'chat_session_close', rid: trace.current()?.rid ?? `bk_${s.booking_id}`, phone: s.phone,
                payload: { session_id: s.id, booking_id: s.booking_id, reason } })
}

/**
 * The customer's open, STILL VALID session — or null. A stale row (trip
 * started / cancelled / driver changed / expired) is closed here and null
 * is returned, so callers can never route on a dead session.
 */
export type OpenLookup =
  | { session: Session; trip: TripRow; closed?: undefined }
  | { closed: string; trip: TripRow | null; session?: undefined }   // a stale row was just closed, for this reason

export async function findOpenSession(phone: string): Promise<OpenLookup | null> {
  const s = await rawOpenSession(phone)
  if (!s) return null
  const trip = await readTrip(s.booking_id)          // throws on DB error
  const why = ineligibleReason(trip, phone, s.driver_id)
  if (why) { await closeSession(s, why); return { closed: why, trip } }
  return { session: s, trip: trip! }
}

/** Is this phone connected to a driver right now? For the existing nets (cancel quote). Never throws. */
export async function isConnected(phone: string): Promise<boolean> {
  try { const r = await findOpenSession(phone); return !!r && !r.closed } catch { return false }
}

/**
 * Open a session for this phone + trip. Any other open session for the phone
 * is closed first (one at a time). Returns the trip when open, or the reason
 * it could not be opened.
 */
export async function openSession(phone: string, bookingId: string, door: string):
  Promise<{ ok: true; trip: TripRow; reopened: boolean; closedPrev: Session | null } | { ok: false; reason: string; trip: TripRow | null }> {
  const trip = await readTrip(bookingId)
  const why = ineligibleReason(trip, phone)
  if (why || !trip) return { ok: false, reason: why ?? 'not_found', trip }

  const existing = await rawOpenSession(phone)
  if (existing && existing.booking_id === trip.id && existing.driver_id === trip.driver_id) {
    await q('touch', sql`update trip_chat_sessions set last_activity_at = now() where id = ${existing.id}::uuid`)
    return { ok: true, trip, reopened: true, closedPrev: null }
  }
  // The arrival message never pulls the customer out of another driver's chat by itself.
  if (existing && door === 'arrival') return { ok: false, reason: 'other_open', trip }
  let closedPrev: Session | null = null
  if (existing) { await closeSession(existing, 'switched_trip'); closedPrev = existing }

  const insert = () => q<{ id: string }>('openSession', sql`
    insert into trip_chat_sessions (phone, booking_id, driver_id, door)
    values (${normPhone(phone)}, ${trip.id}::uuid, ${trip.driver_id}::uuid, ${door})
    on conflict do nothing
    returning id`)
  let rows = await insert()
  if (!rows) return { ok: false, reason: 'db', trip }
  if (rows.length === 0) {
    // Lost a race with another open (two taps, two tasks): accept it when it is
    // the same trip; otherwise close that one and insert once more.
    const again = await rawOpenSession(phone)
    if (again && again.booking_id === trip.id && again.driver_id === trip.driver_id) return { ok: true, trip, reopened: true, closedPrev }
    if (again && door === 'arrival') return { ok: false, reason: 'other_open', trip }
    if (again) { await closeSession(again, 'switched_trip'); closedPrev = again }
    rows = await insert()
    if (!rows) return { ok: false, reason: 'db', trip }
    if (rows.length === 0) return { ok: false, reason: 'race', trip }
  }
  forgetCancelQuote(phone)   // a typed "ok" from now on is for the driver, never a cancel
  trace.event({ stage: 'net', name: 'chat_session_open', payload: { session_id: rows[0].id, booking_id: trip.id, driver_id: trip.driver_id, door } })
  return { ok: true, trip, reopened: false, closedPrev }
}

export async function closeOpenSessionForPhone(phone: string, reason: string): Promise<Session | null> {
  const s = await rawOpenSession(phone)
  if (!s) return null
  await closeSession(s, reason)
  return s
}

export async function touchSession(sessionId: string): Promise<void> {
  await q('touch', sql`update trip_chat_sessions set last_activity_at = now() where id = ${sessionId}::uuid`)
}

/** Open session for a booking (any phone) — used by the poller to decide plain vs Reply. */
export async function openSessionForBooking(bookingId: string): Promise<Session | null> {
  const rows = await q<Session>('openSessionForBooking', sql`
    select id, phone, booking_id, driver_id, door, opened_at
      from trip_chat_sessions
     where booking_id = ${bookingId}::uuid and closed_at is null
     limit 1`)
  if (rows === null) throw new Error('tripChat: database did not answer (openSessionForBooking)')
  return rows[0] ?? null
}

/** Close every open session whose trip is no longer eligible. Returns how many. */
/** Called for every session the sweep closes (inbound.ts writes the AI memory line here; avoids an import cycle). */
let onSweptClosed: ((s: Session, reason: string) => Promise<void>) | null = null
export function setSweptClosedHook(fn: (s: Session, reason: string) => Promise<void>): void { onSweptClosed = fn }

export async function sweepSessions(): Promise<number> {
  const rows = await q<Session>('sweep', sql`
    select id, phone, booking_id, driver_id, door, opened_at
      from trip_chat_sessions where closed_at is null limit 200`)
  if (!rows) return 0
  let n = 0
  for (const s of rows) {
    let trip: TripRow | null
    try { trip = await readTrip(s.booking_id) } catch { continue }   // DB hiccup → next pass
    const why = ineligibleReason(trip, s.phone, s.driver_id)
    if (why) {
      await closeSession(s, why); n++
      if (onSweptClosed) { try { await onSweptClosed(s, why) } catch (e: any) { console.warn('[tripChat] swept hook:', e?.message) } }
    }
  }
  return n
}
