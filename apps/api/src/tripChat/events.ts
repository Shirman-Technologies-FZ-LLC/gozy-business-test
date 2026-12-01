// ============================================================
// GOZY — TRIP CHAT — driver taps → customer messages (Build 24a-2, 9 Oct 2026)
// File: apps/api/src/tripChat/events.ts
//
// The driver app writes bookings.arrived_at / journey_started_at by RPC;
// nothing tells the API. Like poller.ts, we look every 3 s for bookings
// inside the chat window (T-15 sent, not started/finished) whose tap has
// no row yet in trip_chat_events, and send ONE message per tap:
//
//   C · arrived_at set          "Driver has arrived ✅ / Free waiting until 07:55 AM"   (AK, 20 Nov)
//                               buttons 👍 I'm coming · ⏱ Need 5 min
//                               → opens the channel by itself. If the customer is
//                                 connected to ANOTHER driver right now: no auto-
//                                 connect, 💬 Write to driver button instead.
//   D · journey_started_at set  on-demand: "✅ Your ride has started, go easy habibi!…" + change buttons
//                               commute: no message — a 🚗 mark on the arrival message (AK, 20 Nov)
//                               (channel is closed by the sweep; typing goes to gozy)
//
// Sent once: the trip_chat_events row is the claim (INSERT … ON CONFLICT DO
// NOTHING RETURNING). Rows for every past ride were backfilled by the SQL, so
// nothing old is ever sent. A send failure deletes the claim once so the next
// pass retries; a second failure keeps the row (one message max, never a loop).
//
// C needs the chat window (T-15 sent); D is sent whenever the journey starts,
// window or not — the customer is told the ride began either way.
//
// Customer's 24-h window shut → cannot send (no template yet) → row kept with
// a note, one trace event, no alert storm. Kill switch: TRIP_CHAT=off.
// ============================================================

import { sql } from 'drizzle-orm'
import { q } from './db'
import { trace } from '../trace'
import { isWindowOpen } from '../window'
import { sendReplyButtons, sendText, sendReaction, SendError } from './send'
import { readTrip, ineligibleReason, findOpenSession, openSession, type TripRow } from './session'
import { BTN, arrivedText, RIDE_STARTED, RIDE_STARTED_MARK, RIDE_STARTED_SHORT, waitLine } from './texts'
import { removeStopAvailable } from './removeOk'

const LOOKBACK_MIN = 30     // a tap older than this is history, never messaged
const failedOnce = new Set<string>()   // `${bookingId}:${kind}` — one retry per tap

interface Due { id: string; kind: 'arrived' | 'started' }

async function dueEvents(): Promise<Due[] | null> {
  return q<Due>('due events', sql`
    select b.id, e.kind
      from bookings b
      cross join (values ('arrived'), ('started')) as e(kind)
     where b.completed_at is null
       and coalesce(b.status, '') not in ('cancelled', 'completed', 'reset')
       and b.scheduled_for > now() - interval '6 hours'          -- keeps the scan small
       and (
             -- C needs the chat window: T-15 out (and 20 s old, so the card lands first)
             (e.kind = 'arrived' and b.arrived_at is not null
               and b.t15_sent_at is not null and b.t15_sent_at < now() - interval '20 seconds'
               and greatest(b.arrived_at, b.t15_sent_at) > now() - make_interval(mins => ${LOOKBACK_MIN})
               and b.journey_started_at is null)
             -- D does not: the ride started, the customer is told either way
          or (e.kind = 'started' and b.journey_started_at is not null
               and b.journey_started_at > now() - make_interval(mins => ${LOOKBACK_MIN}))
           )
       and not exists (select 1 from trip_chat_events x where x.booking_id = b.id and x.kind = e.kind)
     order by b.arrived_at, b.journey_started_at
     limit 20`)
}

/** The claim. Returns false when another task already took it. */
async function claim(bookingId: string, kind: string): Promise<boolean> {
  const rows = await q<{ booking_id: string }>('claim event', sql`
    insert into trip_chat_events (booking_id, kind) values (${bookingId}::uuid, ${kind})
    on conflict do nothing returning booking_id`)
  return !!(rows && rows.length)
}
async function unclaim(bookingId: string, kind: string): Promise<void> {
  await q('unclaim event', sql`delete from trip_chat_events where booking_id = ${bookingId}::uuid and kind = ${kind}`)
}
async function note(bookingId: string, kind: string, text: string): Promise<void> {
  await q('note event', sql`update trip_chat_events set note = ${text} where booking_id = ${bookingId}::uuid and kind = ${kind}`)
}

/**
 * "Free waiting until HH:MM" for the arrival message — computed in the
 * database with EXACTLY the wait-charge rule (billing/wait-charges.ts):
 *   free until = later of (arrival, booked pickup) + pickup_wait_free_mins (config, default 10)
 *   driver 15+ min late (arrival > booked + 15) → no waiting charge at all
 * Dubai time, AM/PM ("07:55 AM" — AK, 20 Nov; same as the 15-minute message). Any failure → no wait line.
 */
async function waitInfo(bookingId: string): Promise<string> {
  const rows = await q<{ free_until: string | null; late: boolean | null }>('arrival wait', sql`
    select to_char((greatest(coalesce(b.arrived_at, now()), coalesce(b.scheduled_for, b.arrived_at, now()))
                    + make_interval(mins => coalesce(gozy_config_num('pickup_wait_free_mins', 10), 10)::int))
                   at time zone 'Asia/Dubai', 'HH12:MI AM') as free_until,
           (b.arrived_at is not null and b.scheduled_for is not null
            and b.arrived_at > b.scheduled_for + make_interval(mins => 15)) as late
      from bookings b where b.id = ${bookingId}::uuid limit 1`)
  const r = rows?.[0]
  if (!r) return ''
  return waitLine(r.free_until ?? null, r.late === true)
}

/** The arrival message's WhatsApp id is kept on its ledger row (note = "wamid:…"), so the 🚗 mark can be put on it at ride start. */
const WAMID = 'wamid:'
async function keepArrivalId(bookingId: string, id: string | null): Promise<void> {
  if (id) await note(bookingId, 'arrived', `${WAMID}${id}`)
}
async function arrivalId(bookingId: string): Promise<string | null> {
  const rows = await q<{ note: string | null }>('arrival id', sql`
    select note from trip_chat_events where booking_id = ${bookingId}::uuid and kind = 'arrived' limit 1`)
  const n = String(rows?.[0]?.note ?? '')
  return n.startsWith(WAMID) && n.length > WAMID.length ? n.slice(WAMID.length) : null
}

async function sendArrived(trip: TripRow): Promise<void> {
  const wait = await waitInfo(trip.id)
  const open = await findOpenSession(trip.phone)
  const otherDriverOpen = !!(open && open.session && open.session.booking_id !== trip.id)
  if (otherDriverOpen) {
    // Locked design: never pull the customer out of another driver's chat by itself.
    await keepArrivalId(trip.id, await sendReplyButtons(trip.phone, arrivedText(wait), [
      { id: `write_driver:${trip.id}`, title: BTN.writeDriver },
    ]))
    trace.event({ stage: 'net', name: 'chat_arrived_sent', payload: { booking_id: trip.id, auto_connect: false } })
    return
  }
  // Open the channel first (same trip → reopened, nothing changes), then the message.
  const r = await openSession(trip.phone, trip.id, 'arrival')
  if (!r.ok && r.reason === 'other_open') {
    // The customer connected to another driver in the last 100 ms → the no-auto-connect version.
    await keepArrivalId(trip.id, await sendReplyButtons(trip.phone, arrivedText(wait), [
      { id: `write_driver:${trip.id}`, title: BTN.writeDriver },
    ]))
    trace.event({ stage: 'net', name: 'chat_arrived_sent', payload: { booking_id: trip.id, auto_connect: false } })
    return
  }
  if (!r.ok) {
    // Window closed between the select and now (started / cancelled): nothing to say.
    trace.event({ stage: 'net', name: 'chat_arrived_skipped', payload: { booking_id: trip.id, reason: r.reason } })
    return
  }
  // AK 20 Nov (review 3.5): two buttons only — ❌ Cancel ride is already on the driver card above.
  await keepArrivalId(trip.id, await sendReplyButtons(trip.phone, arrivedText(wait), [
    { id: `im_coming:${trip.id}`,   title: BTN.imComing },
    { id: `need5:${trip.id}`,       title: BTN.need5 },
  ]))
  trace.event({ stage: 'net', name: 'chat_arrived_sent', payload: { booking_id: trip.id, auto_connect: true } })
}

async function sendStarted(trip: TripRow): Promise<void> {
  // AK, 1 Nov 2026: a COMMUTE ride can't be changed during the ride → the same line, no buttons
  const cm = await q<{ c: boolean }>('started commute', sql`
    select exists (select 1 from bookings b join schedule_groups g on g.group_ref = b.group_ref
                    where b.id = ${trip.id}::uuid and g.label = 'commute') as c`)
  if (cm && cm[0] && cm[0].c === true) {
    // AK 20 Nov (review 3.6): NO new message — a 🚗 mark on the "Driver has arrived" message.
    // No arrival message to mark, or WhatsApp refuses the mark → the short line instead (one of the two, never both).
    const id = await arrivalId(trip.id)
    let marked = false
    if (id) {
      try { await sendReaction(trip.phone, id, RIDE_STARTED_MARK); marked = true }
      catch (e: any) {
        // a timeout may have put the mark → no second message; a refusal → the short line
        if (e?.name === 'TimeoutError' || e?.name === 'AbortError') marked = true
        console.warn('[tripChat] ride-started mark failed:', e?.message)
      }
    }
    if (!marked) await sendText(trip.phone, RIDE_STARTED_SHORT)
    await note(trip.id, 'started', marked ? 'mark' : 'text')
    trace.event({ stage: 'net', name: 'chat_started_sent', payload: { booking_id: trip.id, commute: true, how: marked ? 'mark' : 'text' } })
    return
  }
  // ➖ Remove stop only when the ride has a stop (24b fix 3, AK 11 Oct). A failed check → 2 buttons, as before.
  const st = await q<{ has_stop: boolean }>('started has stop', sql`
    select exists (select 1 from jsonb_array_elements(case when jsonb_typeof(waypoints) = 'array' then waypoints else '[]'::jsonb end) w
                    where lower(coalesce(w ->> 'type', '')) = 'stop') as has_stop
      from bookings where id = ${trip.id}::uuid`)
  const hasStop = !!(st && st[0] && st[0].has_stop === true) && await removeStopAvailable()
  await sendReplyButtons(trip.phone, RIDE_STARTED, [
    { id: `change_address:${trip.id}`, title: BTN.changeAddress },
    { id: `add_stop:${trip.id}`,       title: BTN.addStop },
    ...(hasStop ? [{ id: `remove_stop:${trip.id}`, title: BTN.removeStop }] : []),
  ])
  trace.event({ stage: 'net', name: 'chat_started_sent', payload: { booking_id: trip.id } })
}

async function handleOne(d: Due): Promise<void> {
  if (!(await claim(d.id, d.kind))) return
  const key = `${d.id}:${d.kind}`
  await trace.run({ rid: `bk_${d.id}`, kind: 'chat' }, async () => {
    let trip: TripRow | null
    try { trip = await readTrip(d.id) } catch (e: any) {
      await unclaim(d.id, d.kind); return          // DB blip → next pass
    }
    // 'started' is sent when the journey has started, so that reason is expected for D.
    const why = ineligibleReason(trip)
    const blocked = d.kind === 'started' ? (why && why !== 'started') : why
    if (!trip || blocked) {
      await note(d.id, d.kind, `skipped_${why ?? 'not_found'}`)
      trace.event({ stage: 'net', name: `chat_${d.kind}_skipped`, payload: { booking_id: d.id, reason: why } })
      return
    }
    if (!trip.phone) { await note(d.id, d.kind, 'skipped_no_phone'); return }
    if (!(await isWindowOpen(trip.phone))) {
      // isWindowOpen is also false on a DB blip → check once more next pass before giving up.
      // No approved template for these yet (AK: later), so a truly shut window keeps the claim.
      if (!failedOnce.has(key)) { failedOnce.add(key); await unclaim(d.id, d.kind); return }
      await note(d.id, d.kind, 'skipped_window_closed')
      trace.event({ stage: 'net', name: `chat_${d.kind}_skipped`, payload: { booking_id: d.id, reason: 'window_closed' } })
      return
    }
    try {
      if (d.kind === 'arrived') await sendArrived(trip)
      else await sendStarted(trip)
      failedOnce.delete(key)
    } catch (e: any) {
      console.error(`[tripChat] ${d.kind} message failed for ${d.id}:`, e?.message)
      trace.event({ stage: 'net', name: `chat_${d.kind}_failed`, ok: false, error: e?.message, payload: { booking_id: d.id } })
      // A timeout may have delivered; a 4xx will fail the same way again → keep the claim (one message max).
      const maybeSent = e?.name === 'TimeoutError' || e?.name === 'AbortError'
      const refused   = e instanceof SendError && e.status >= 400 && e.status < 500 && e.status !== 429
      if (maybeSent || refused || failedOnce.has(key)) { await note(d.id, d.kind, `failed: ${String(e?.message ?? '').slice(0, 200)}`); return }
      failedOnce.add(key)
      await unclaim(d.id, d.kind)                   // one retry on the next pass (network / 5xx only)
    }
  })
}

let pass: Promise<void> | null = null
let pausedUntil = 0
export async function eventsTick(): Promise<void> {
  if (pass || Date.now() < pausedUntil) return
  pass = (async () => {
    const due = await dueEvents()
    if (due === null) { pausedUntil = Date.now() + 60_000; return }   // select failed (DB down / SQL not applied)
    for (const d of due) {
      try { await handleOne(d) } catch (e: any) { console.error('[tripChat] event:', e?.message) }
    }
    if (failedOnce.size > 500) failedOnce.clear()
  })()
  try { await pass } catch (e: any) { console.error('[tripChat] events tick failed:', e?.message); pausedUntil = Date.now() + 60_000 }
  finally { pass = null }
}
