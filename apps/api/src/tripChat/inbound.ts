// ============================================================
// GOZY — TRIP CHAT — the customer side (Build 24a, 9 Oct 2026)
// File: apps/api/src/tripChat/inbound.ts
//
// Two entry points, both called from index.ts INSIDE the customer's
// background chain (processInBackground), never from the webhook body:
//
//   handleTripChatButton   Write to driver · Reply · Back to Gozy · (I'm coming · Need 5 min)
//   handleConnectedInbound every other message: when the customer is connected
//                          to a driver it is relayed to the driver's app and
//                          returns true — the AI is never called. When not
//                          connected it returns false and today's path runs
//                          exactly as before.
//
// Nothing in here can throw INTO the AI path: a database failure throws out
// of the chain (the chain's own catch answers "something hiccuped"), which is
// right — a connected customer's words must never fall through to the AI.
// ============================================================

import { sql } from 'drizzle-orm'
import { q } from './db'
import { trace } from '../trace'
import { sendWhatsAppMessage } from '../whatsapp'
import { remember } from '../preBookingButtons'            // one memory line for the AI when a chat closes (review M8)
import { maybeCaptureRatingFeedback } from '../ratingButtons'   // a "what went wrong?" answer is feedback, not a driver message (review M6)
import { pushChatMessage } from '../push/messages'
import { sendReplyButtons } from './send'
import { downloadWhatsAppMedia, uploadTripPhoto } from './media'
import {
  findOpenSession, openSession, closeOpenSessionForPhone, touchSession, readTrip,
  ineligibleReason, isUuid, normPhone, setSweptClosedHook, type Session, type TripRow,
} from './session'
import { BTN, QUICK, connectedText, GOZY_HERE, RIDE_FINISHED, NOT_DELIVERED, TYPE_OR_PHOTO, TRY_AGAIN, DRIVER_CHANGED, JOURNEY_CHANGE_SOON, BACK_TO_GOZY_TEXT, closedMemoryLine, isGozyWord } from './texts'
import { JOURNEY_CHANGES_ENABLED, startJourneyChange } from './journey'

// A chat closed by the sweep (journey started, ride done, driver changed) leaves the
// same one-line memory for the AI as Back to Gozy does, so nothing is "pending" to it.
setSweptClosedHook(async (s) => { await remember(s.phone, closedMemoryLine(s.booking_id)) })

// ─── buttons ──────────────────────────────────────────────────

export type ChatAction = 'write_driver' | 'reply_driver' | 'back_gozy' | 'im_coming' | 'need5' | 'change_address' | 'add_stop' | 'remove_stop'
const ACTIONS: ChatAction[] = ['write_driver', 'reply_driver', 'back_gozy', 'im_coming', 'need5', 'change_address', 'add_stop', 'remove_stop']

/** Our button ids: <action>:<booking uuid>. Accepts interactive replies AND template quick replies (message.button.payload). */
export function extractTripChatButton(message: any): { action: ChatAction; bookingId: string } | null {
  let id: string | null = null
  if (message?.type === 'interactive') {
    const k = message.interactive?.type
    id = k === 'button_reply' ? (message.interactive.button_reply?.id ?? null)
       : k === 'list_reply'   ? (message.interactive.list_reply?.id ?? null) : null
  } else if (message?.type === 'button') {
    id = message.button?.payload ?? null
  }
  if (!id) return null
  const i = id.indexOf(':')
  if (i < 0) return null
  const action = id.slice(0, i) as ChatAction
  const bookingId = id.slice(i + 1)
  if (!ACTIONS.includes(action) || !isUuid(bookingId)) return null
  return { action, bookingId }
}

async function sendConnected(from: string, trip: TripRow): Promise<void> {
  const text = connectedText(trip.driver_first)
  try {
    await sendReplyButtons(from, text, [{ id: `back_gozy:${trip.id}`, title: BTN.backToGozy }])
  } catch (e: any) {
    console.warn('[tripChat] connected buttons failed, plain text:', e?.message)
    await sendWhatsAppMessage(from, text + ' (Type Gozy to come back.)')
  }
}

function notOpenText(reason: string, trip: TripRow | null): string {
  if (reason === 'started' && trip) return `You’re in the car with ${trip.driver_first} now — just tell him directly 🙂 I’m here for anything else.`
  if (reason === 'db' || reason === 'race') return TRY_AGAIN
  if (reason === 'wrong_customer' || reason === 'not_found') return 'That ride isn’t on this number. Anything I can help with?'
  if (reason === 'before_t15') return 'Your driver’s details are on their way — the chat opens with them 🙏'
  if (reason === 'no_driver' || reason === 'driver_changed') return DRIVER_CHANGED
  return RIDE_FINISHED
}

export async function handleTripChatButton(from: string, action: ChatAction, bookingId: string): Promise<void> {
  const phone = normPhone(from)
  trace.event({ stage: 'net', name: 'chat_button', payload: { action, booking_id: bookingId } })

  if (action === 'write_driver' || action === 'reply_driver') {
    const r = await openSession(phone, bookingId, action)
    if (!r.ok) {
      trace.event({ stage: 'net', name: 'chat_open_refused', payload: { booking_id: bookingId, reason: r.reason } })
      await sendWhatsAppMessage(from, notOpenText(r.reason, r.trip))
      return
    }
    if (r.closedPrev) await remember(from, closedMemoryLine(r.closedPrev.booking_id))   // a chat with another driver was closed by this tap
    if (r.reopened) return                      // already connected to this driver — the tap bubble is enough
    await sendConnected(from, r.trip)
    return
  }

  if (action === 'change_address' || action === 'add_stop' || action === 'remove_stop') {
    // D buttons → Build 24b (journey.ts). Kill switch JOURNEY_CHANGES=off → the old honest line.
    if (!JOURNEY_CHANGES_ENABLED) { await sendWhatsAppMessage(from, JOURNEY_CHANGE_SOON); return }
    await startJourneyChange(from, action === 'change_address' ? 'address' : action === 'add_stop' ? 'stop' : 'remove', bookingId)
    return
  }

  if (action === 'back_gozy') {
    const closed = await closeOpenSessionForPhone(phone, 'back_gozy')
    if (closed) {
      await remember(from, closedMemoryLine(closed.booking_id))
      // AK, 11 Oct: say it, and give the way back to the driver.
      try {
        await sendReplyButtons(from, BACK_TO_GOZY_TEXT, [{ id: `write_driver:${closed.booking_id}`, title: BTN.writeDriver }])
      } catch (e: any) {
        console.warn('[tripChat] back-to-gozy line failed:', e?.message)
        await sendWhatsAppMessage(from, BACK_TO_GOZY_TEXT.replace('Tap below anytime', 'Write "driver" anytime'))
      }
    }
    return                                      // nothing was open (old button): stay quiet
  }

  // Quick replies (24a-2 messages carry them; handled here so a tap can never be lost):
  // one fixed line to the driver, the channel is left exactly as it is.
  const trip = await readTrip(bookingId)
  const why = ineligibleReason(trip, phone)
  if (why || !trip) {
    trace.event({ stage: 'net', name: 'chat_quick_refused', payload: { booking_id: bookingId, reason: why } })
    await sendWhatsAppMessage(from, notOpenText(why ?? 'not_found', trip))
    return
  }
  const line = action === 'im_coming' ? QUICK.im_coming : QUICK.need5
  const ok = await relayToDriver(trip, { body: line, waMessageId: null, kind: action })
  if (!ok) await sendWhatsAppMessage(from, NOT_DELIVERED(trip.driver_first))
}

// ─── connected inbound ────────────────────────────────────────

/**
 * Returns true when the message was handled here (customer is connected).
 * False = not connected → caller continues with today's logic, unchanged.
 */
export async function handleConnectedInbound(from: string, message: any): Promise<boolean> {
  const open = await findOpenSession(from)        // throws on DB error (never silently "not connected")
  if (!open) return false
  if (open.closed !== undefined) {
    // The row was just closed because the trip changed under the customer.
    // Driver gone/swapped mid-chat: say so ONCE, keep this message away from the
    // AI (it was meant for a driver). Started/finished: silent, today's path.
    if (open.closed === 'no_driver' || open.closed === 'driver_changed') {
      trace.event({ stage: 'net', name: 'chat_closed_driver_changed', payload: { reason: open.closed } })
      await sendWhatsAppMessage(from, DRIVER_CHANGED)
      return true
    }
    return false
  }
  const { session, trip } = open
  const waId: string | null = message?.id ?? null
  const type: string = message?.type ?? ''

  if (type === 'text') {
    const text = String(message.text?.body ?? '')
    if (isGozyWord(text)) {
      const closed = await closeOpenSessionForPhone(from, 'gozy_word')
      trace.event({ stage: 'net', name: 'chat_gozy_word' })
      if (closed) await remember(from, closedMemoryLine(closed.booking_id))
      await sendWhatsAppMessage(from, GOZY_HERE)
      return true
    }
    if (!text.trim()) return true
    // A low-star rating from the PREVIOUS ride may be waiting for "what went wrong?"
    // (5-minute window). That answer is feedback for ops, never a line to the driver.
    if (await maybeCaptureRatingFeedback(from, text)) return true
    const ok = await relayToDriver(trip, { body: text, waMessageId: waId, kind: 'text' }, session)
    if (!ok) await sendWhatsAppMessage(from, NOT_DELIVERED(trip.driver_first))
    return true
  }

  if (type === 'image') {
    const mediaId = message.image?.id
    const caption = String(message.image?.caption ?? '').trim()
    if (!mediaId) return true
    let photoPath: string | null = null
    try {
      const { buf, mime } = await downloadWhatsAppMedia(mediaId, message.image?.url)
      photoPath = await uploadTripPhoto(trip.id, buf, mime)
    } catch (e: any) {
      console.warn('[tripChat] customer photo failed:', e?.message)
      trace.event({ stage: 'net', name: 'chat_relay_failed', ok: false, error: e?.message, payload: { kind: 'photo' } })
      await sendWhatsAppMessage(from, `That photo didn’t go through to ${trip.driver_first}. Try again, or describe it in words.`)
      return true
    }
    const ok = await relayToDriver(trip, { body: caption || null, photoPath, waMessageId: waId, kind: 'photo' }, session)
    if (!ok) await sendWhatsAppMessage(from, NOT_DELIVERED(trip.driver_first))
    return true
  }

  if (type === 'location') {
    const lat = Number(message.location?.latitude), lng = Number(message.location?.longitude)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return true
    const name = String(message.location?.name ?? '').trim()
    const body = `📍 ${name ? name + ' — ' : ''}https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`
    const ok = await relayToDriver(trip, { body, waMessageId: waId, kind: 'location' }, session)
    if (!ok) await sendWhatsAppMessage(from, NOT_DELIVERED(trip.driver_first))
    return true
  }

  if (type === 'reaction') return true            // ignore silently
  if (type === 'interactive' || type === 'button') return true   // a button we do not know: nothing to relay

  // audio, document, video, sticker, contacts, unsupported…
  trace.event({ stage: 'net', name: 'chat_customer_blocked', payload: { kind: type } })
  await sendWhatsAppMessage(from, TYPE_OR_PHOTO)
  return true
}

// ─── relay to the driver ──────────────────────────────────────

interface Outgoing { body: string | null; photoPath?: string | null; waMessageId: string | null; kind: string }

/**
 * One row in trip_messages (sender=customer) + one push to the driver's phone.
 * Returns false only when the ROW could not be written (that is "not delivered";
 * a push hiccup is not — the app re-reads the table when opened).
 */
async function relayToDriver(trip: TripRow, m: Outgoing, session?: Session): Promise<boolean> {
  if (!trip.driver_id) return false
  const rows = await q<{ id: string }>('relayToDriver', sql`
    insert into trip_messages (booking_id, sender, body, photo_path, wa_message_id)
    values (${trip.id}::uuid, 'customer', ${m.body}, ${m.photoPath ?? null}, ${m.waMessageId})
    on conflict (wa_message_id) where wa_message_id is not null do nothing
    returning id`)
  if (rows === null) {
    trace.event({ stage: 'net', name: 'chat_relay_failed', ok: false, error: 'insert failed', payload: { kind: m.kind, booking_id: trip.id } })
    return false
  }
  if (rows.length === 0) {                       // same WhatsApp message delivered twice → already relayed
    trace.event({ stage: 'net', name: 'chat_customer_duplicate', payload: { wa_message_id: m.waMessageId } })
    return true
  }
  if (session) await touchSession(session.id)
  const pushBody = m.photoPath ? (m.body ? `📷 ${m.body}` : '📷 Photo') : (m.body ?? '')
  let pushSent = 0
  try {
    const r = await pushChatMessage({
      driverId: trip.driver_id, bookingId: trip.id, bookingRef: trip.booking_ref ?? '',
      customerFirst: trip.customer_first, body: pushBody,
    })
    pushSent = r.sent
  } catch (e: any) {
    console.warn('[tripChat] push failed:', e?.message)
  }
  trace.event({ stage: 'net', name: 'chat_customer_relayed', payload: {
    booking_id: trip.id, driver_id: trip.driver_id, kind: m.kind, message_id: rows[0].id, push_sent: pushSent,
  } })
  return true
}
