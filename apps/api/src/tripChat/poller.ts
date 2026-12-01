// ============================================================
// GOZY — TRIP CHAT — driver → customer relay + housekeeping (Build 24a)
// File: apps/api/src/tripChat/poller.ts
//
// The driver app writes rows into trip_messages (sender='driver') by RPC;
// nothing tells the API. So, like push/notifier.ts, we look every 3 s:
//
//   relayDriverMessages  rows with relayed_at null, written in the last
//                        15 min, whose trip is INSIDE the chat window
//                        (T-15 sent, not started, not finished, same driver)
//                        → "🚗 Imran: …" to the customer
//                          · connected      → plain text / image
//                          · not connected  → + 💬 Reply button (connects)
//                        Outside the window → marked skipped, never sent.
//   sweepSessions        every 10 s: close sessions whose trip is no longer eligible
//
// Delivery is CLAIM → SEND → MARK. Two API tasks (deploys) cannot both send:
// the claim is an UPDATE … WHERE relay_claimed_at IS NULL RETURNING. A task
// that dies between send and mark releases its claim after 60 s and the row
// is sent again — at most one duplicate, never a lost message.
//
// Failures back off (5 s · 30 s · 2 min · 10 min) and then stop with one ops
// alert. A shut 24-hour window (customer silent > 23 h) needs the approved
// template `driver_message` — until AK creates it the row is parked as
// needs_template and ops is told once per trip.
//
// Kill switch: TRIP_CHAT=off → nothing here runs (and index.ts skips the hooks).
// ============================================================

import { sql } from 'drizzle-orm'
import { q } from './db'
import { eventsTick } from './events'
import { trace } from '../trace'
import { isWindowOpen } from '../window'
import { sendOpsAlert } from '../opsAlert'
import { sendText, sendReplyButtons, sendImage, sendImageReplyButtons, SendError } from './send'
import { downloadTripPhoto, uploadWhatsAppMedia } from './media'
import { readTrip, ineligibleReason, openSessionForBooking, sweepSessions, type TripRow } from './session'
import { BTN, driverLine, PHOTO_NOT_SHOWN } from './texts'
import { sendRichTemplate, richTemplateUsable } from '../templates'   // 20 Nov: driver_message template for a quiet customer

export const TRIP_CHAT_ENABLED = (process.env.TRIP_CHAT ?? 'on').toLowerCase() !== 'off'

const RELAY_EVERY_MS = 3000
const SWEEP_EVERY_MS = 10000
// Fresh rows: 15 min. Rows PARKED for a shut 24-h window stay eligible 45 min.
// A row written before the T-15 is skipped (AK: the chat exists only from the T-15).
const CLAIM_STALE_S = 300          // a task that died mid-send releases after 5 min (review M1)
const BACKOFF_S = [5, 30, 120, 600]
const MAX_ATTEMPTS = 4

interface DriverRow {
  id: string; booking_id: string; body: string | null; photo_path: string | null; created_at: string; relay_attempts: number
  driver_id: string | null   // filled by the app RPC once AK updates it; null until then
}

async function claim(id: string): Promise<boolean> {
  const rows = await q<{ id: string }>('claim', sql`
    update trip_messages set relay_claimed_at = now()
     where id = ${id}::uuid and relayed_at is null
       and (relay_claimed_at is null or relay_claimed_at < now() - make_interval(secs => ${CLAIM_STALE_S}))
     returning id`)
  return !!rows && rows.length > 0
}

async function markSent(id: string, status: string): Promise<void> {
  await q('markSent', sql`update trip_messages set relayed_at = now(), relay_status = ${status}, relay_error = null where id = ${id}::uuid`)
}
async function markSkipped(id: string, reason: string): Promise<void> {
  await q('markSkipped', sql`update trip_messages set relayed_at = now(), relay_status = ${'skipped_' + reason} where id = ${id}::uuid`)
}
async function markFailed(id: string, attempts: number, err: string, terminal: boolean): Promise<void> {
  const next = BACKOFF_S[Math.min(attempts, BACKOFF_S.length - 1)]
  await q('markFailed', sql`
    update trip_messages
       set relay_attempts = ${attempts}, relay_error = ${err.slice(0, 300)}, relay_claimed_at = null,
           relay_status = ${terminal ? 'failed' : 'retry'},
           relay_next_at = ${terminal ? null : sql`now() + make_interval(secs => ${next})`}
     where id = ${id}::uuid`)
}

async function deliver(trip: TripRow, row: DriverRow, connected: boolean): Promise<void> {
  const phone = trip.phone
  const replyBtn = [{ id: `reply_driver:${trip.id}`, title: BTN.reply }]
  if (row.photo_path) {
    let mediaId: string
    try {
      const { buf, mime } = await downloadTripPhoto(row.photo_path)
      mediaId = await uploadWhatsAppMedia(buf, mime)
    } catch (e: any) {
      // The photo itself is the problem (type/size): say so, do not retry forever.
      const line = PHOTO_NOT_SHOWN(trip.driver_first) + (row.body ? `\n🚗 ${trip.driver_first}: ${row.body}` : '')
      if (connected) await sendText(phone, line); else await sendReplyButtons(phone, line, replyBtn)
      return
    }
    // Caption/body cap is 1024: a long text with a photo goes as photo first, then the text (split).
    const full = driverLine(trip.driver_first, row.body?.trim() ? row.body.trim() : '📷')
    const caption = full.length <= 1000 ? full : driverLine(trip.driver_first, '📷')
    if (connected) await sendImage(phone, mediaId, caption)
    else if (full.length <= 1000) await sendImageReplyButtons(phone, mediaId, caption, replyBtn)
    else await sendImage(phone, mediaId, caption)
    if (full.length > 1000) {
      const parts = splitText(full, connected ? 4000 : 1000)
      for (let i = 0; i < parts.length; i++) {
        const last = i === parts.length - 1
        if (connected || !last) await sendText(phone, parts[i])
        else await sendReplyButtons(phone, parts[i], replyBtn)
      }
    }
    return
  }
  const text = driverLine(trip.driver_first, String(row.body ?? '').trim())
  // WhatsApp: text 4096, interactive body 1024. Long driver texts are split; the button rides on the last part.
  const parts = splitText(text, connected ? 4000 : 1000)
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1
    if (connected || !last) await sendText(phone, parts[i])
    else await sendReplyButtons(phone, parts[i], replyBtn)
  }
}

function splitText(s: string, max: number): string[] {
  if (s.length <= max) return [s]
  const out: string[] = []
  let rest = s
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max)
    if (cut < max * 0.5) cut = max
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).trimStart()
  }
  if (rest) out.push(rest)
  return out
}

// Rows this process has already SENT. If marking relayed_at fails (DB blip),
// the row must not be sent again by this task when the claim goes stale.
const sentIds = new Map<string, number>()
function rememberSent(id: string): void {
  sentIds.set(id, Date.now())
  if (sentIds.size > 2000) for (const [k, t] of sentIds) if (Date.now() - t > 3600e3) sentIds.delete(k)
}
// One ops alert per trip for the missing template; pruned after a day.
const templateAlerted = new Map<string, number>()

async function relayOne(row: DriverRow): Promise<void> {
  if (sentIds.has(row.id)) { await markSent(row.id, 'sent'); return }   // sent earlier, mark failed then
  if (!(await claim(row.id))) return
  await trace.run({ rid: `bk_${row.booking_id}`, kind: 'chat' }, async () => {
    let trip: TripRow | null
    try { trip = await readTrip(row.booking_id) } catch (e: any) {
      await markFailed(row.id, row.relay_attempts + 1, e?.message ?? 'db', false); return
    }
    const why = ineligibleReason(trip)
    if (why || !trip) {
      await markSkipped(row.id, why ?? 'not_found')
      trace.event({ stage: 'net', name: 'chat_driver_skipped', payload: { message_id: row.id, booking_id: row.booking_id, reason: why } })
      return
    }
    if (!trip.phone) { await markSkipped(row.id, 'no_phone'); return }
    // Never attribute an old driver's words to the new driver (review H3):
    //   (a) the row carries the writer (once the app RPC fills driver_id) and it is not the current driver, or
    //   (b) the row is older than the moment the current driver accepted the trip.
    if (row.driver_id && trip.driver_id && row.driver_id !== trip.driver_id) {
      await markSkipped(row.id, 'driver_changed'); return
    }
    if (trip.driver_since && new Date(row.created_at).getTime() < new Date(trip.driver_since).getTime()) {
      await markSkipped(row.id, 'driver_changed'); return
    }

    if (!(await isWindowOpen(trip.phone))) {
      // AK 20 Nov: the customer was quiet for 24 hours → the driver's words go as the approved template `driver_message`
      // ("Driver sent you a message: / … / Please tap Reply to answer 🙏" + [Reply] — the tap connects them as usual).
      // A photo cannot ride in it, and a template that is not approved yet / refused → parked as before (below).
      const words = String(row.body ?? '').trim()
      if (words && !row.photo_path && richTemplateUsable('driver_message')) {
        try {
          await sendRichTemplate(trip.phone, 'driver_message', { values: [words], payloads: [`reply_driver:${trip.id}`] })
          rememberSent(row.id)
          await markSent(row.id, 'sent_template')
          trace.event({ stage: 'net', name: 'chat_driver_relayed', payload: { message_id: row.id, booking_id: trip.id, driver_id: trip.driver_id, mode: 'template', photo: false } })
          return
        } catch (e: any) {
          console.warn('[tripChat] driver_message template not sent, parked as before:', e?.message)
          trace.event({ stage: 'net', name: 'chat_template_failed', ok: false, error: e?.message, payload: { message_id: row.id, booking_id: trip.id } })
        }
      }
      // Business-initiated message after > 23 h of customer silence → template only (24a-2).
      // Parked, re-checked every 2 min while the row is still fresh (15 min): the
      // moment the customer writes or taps anything, the window opens and it goes.
      await q('park', sql`update trip_messages set relay_status = 'needs_template', relay_error = 'window_closed',
                            relay_claimed_at = null, relay_next_at = now() + interval '2 minutes' where id = ${row.id}::uuid`)
      trace.event({ stage: 'net', name: 'chat_template_missing', payload: { message_id: row.id, booking_id: trip.id } })
      for (const [k, t] of templateAlerted) if (Date.now() - t > 24 * 3600e3) templateAlerted.delete(k)
      if (!templateAlerted.has(trip.id)) {
        templateAlerted.set(trip.id, Date.now())
        try { await sendOpsAlert('Driver message could not be delivered (24h window closed, template not set up)', trip.booking_ref ?? trip.id, `${trip.driver_first} → customer ••••${trip.phone.slice(-4)}`) } catch { /* best effort */ }
      }
      return
    }

    let connected = false
    try {
      const s = await openSessionForBooking(trip.id)
      connected = !!s && s.phone === trip.phone && s.driver_id === trip.driver_id
    } catch { connected = false }   // unknown → send with the Reply button (safe either way)

    try {
      await deliver(trip, row, connected)
      rememberSent(row.id)
      await markSent(row.id, connected ? 'sent' : 'sent_reply_button')
      trace.event({ stage: 'net', name: 'chat_driver_relayed', payload: {
        message_id: row.id, booking_id: trip.id, driver_id: trip.driver_id, mode: connected ? 'plain' : 'reply_button', photo: !!row.photo_path,
      } })
    } catch (e: any) {
      const attempts = row.relay_attempts + 1
      // A payload refusal (4xx other than 429) will not get better by retrying.
      const refused = e instanceof SendError && e.status >= 400 && e.status < 500 && e.status !== 429
      const terminal = refused || attempts >= MAX_ATTEMPTS
      await markFailed(row.id, attempts, e?.message ?? String(e), terminal)
      trace.event({ stage: 'net', name: 'chat_relay_failed', ok: false, error: e?.message, payload: { message_id: row.id, booking_id: trip.id, attempts, terminal } })
      if (terminal) {
        try { await sendOpsAlert(refused ? 'Driver message to customer refused by WhatsApp' : 'Driver message to customer failed 4 times', trip.booking_ref ?? trip.id, String(e?.message ?? e).slice(0, 120)) } catch { /* best effort */ }
      }
    }
  })
}

export async function relayDriverMessages(): Promise<number> {
  const rows = await q<DriverRow>('pending driver rows', sql`
    select id, booking_id, body, photo_path, created_at, relay_attempts, driver_id
      from trip_messages
     where sender = 'driver' and relayed_at is null
       and (relay_next_at is null or relay_next_at <= now())
       and (
             (relay_status is null and created_at > now() - interval '15 minutes')
          or (relay_status = 'retry' and created_at > now() - interval '15 minutes')
          or (relay_status = 'needs_template' and created_at > now() - interval '45 minutes')
       )
       and (relay_claimed_at is null or relay_claimed_at < now() - make_interval(secs => ${CLAIM_STALE_S}))
     order by created_at
     limit 20`)
  if (!rows) return -1          // select failed → caller pauses the loop 60 s
  for (const r of rows) {
    try { await relayOne(r) } catch (e: any) { console.error('[tripChat] relayOne:', e?.message) }
  }
  return rows.length
}

// ─── scheduling (one pass at a time, like the notifier) ───────
let relayPass: Promise<number> | null = null
let sweepPass: Promise<unknown> | null = null

let relayPausedUntil = 0   // after a failed select (DB down / SQL not applied) try again in 60 s, not every 3 s
async function relayTick(): Promise<void> {
  if (relayPass || Date.now() < relayPausedUntil) return
  const t0 = Date.now()
  relayPass = relayDriverMessages()
  try { if (await relayPass < 0) relayPausedUntil = Date.now() + 60_000 }
  catch (e: any) { console.error('[tripChat] relay tick failed:', e?.message); relayPausedUntil = Date.now() + 60_000 }
  finally {
    relayPass = null
    const ms = Date.now() - t0
    if (ms > 2000) console.warn(`[tripChat] relay pass took ${ms} ms`)
  }
}
/** Rows that fell out of every lookback (outage, kill switch) are closed with a mark and ONE alert. */
async function expireOldRows(): Promise<void> {
  const rows = await q<{ id: string; booking_id: string }>('expire', sql`
    update trip_messages set relayed_at = now(), relay_status = 'expired_unrelayed'
     where sender = 'driver' and relayed_at is null
       and coalesce(relay_status, '') <> 'failed'          -- failed: already alerted once
       and created_at < now() - interval '45 minutes'
     returning id, booking_id`)
  if (rows && rows.length) {
    console.warn(`[tripChat] expired ${rows.length} undelivered driver message(s)`)
    try { await sendOpsAlert(`${rows.length} driver message(s) expired undelivered (relay was down?)`, rows[0].booking_id, 'see trip_messages.relay_status = expired_unrelayed') } catch { /* best effort */ }
  }
}

async function sweepTick(): Promise<void> {
  if (sweepPass) return
  sweepPass = (async () => { const n = await sweepSessions(); await expireOldRows(); return n })()
  try { const n = await sweepPass; if (n) console.log(`[tripChat] closed ${n} stale session(s)`) }
  catch (e: any) { console.error('[tripChat] sweep failed:', e?.message) }
  finally { sweepPass = null }
}

/** Called once at boot from index.ts. */
export function registerTripChat(): void {
  if (!TRIP_CHAT_ENABLED) { console.warn('[tripChat] TRIP_CHAT=off — driver chat disabled'); return }
  setInterval(relayTick, RELAY_EVERY_MS).unref?.()
  setInterval(sweepTick, SWEEP_EVERY_MS).unref?.()
  setInterval(eventsTick, RELAY_EVERY_MS).unref?.()   // 24a-2: Arrived / Start journey → customer messages
  console.log('[tripChat] driver chat relay running (every 3 s)')
}
