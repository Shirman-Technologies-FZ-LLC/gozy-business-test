// ============================================================
// GOZY — "connect me to my driver" from the Gozy chat (11 Oct 2026)
// File: apps/api/src/tripChat/connect.ts
//
// Called by the AI tool connect_to_driver when the customer asks Gozy to talk
// to / write to their driver. Fixed code decides; the AI only triggers it:
//   ride in the chat window (T-15 sent, not started) → the chat opens exactly
//     like tapping 💬 Write to driver, and the customer gets the connected line;
//   journey already started → "you're in the car with him";
//   no ride in the window   → the chat opens with the 15-minute message.
// The AI's own text is suppressed when the connected line went out
// (__card_sent), so Gozy can never claim it "passed a message" itself.
// Uses the REAL phone of the conversation, never an id the model typed.
// (No import from preBookingButtons here: tools.ts imports this file and
//  preBookingButtons imports tools.ts — that would be a load-order cycle.)
// ============================================================

import { sql } from 'drizzle-orm'
import { q } from './db'
import { trace } from '../trace'
import { sendReplyButtons } from './send'
import { sendWhatsAppMessage } from '../whatsapp'
import { normPhone, openSession } from './session'
import { BTN, connectedText } from './texts'

export async function connectToDriver(phone: string | undefined): Promise<string> {
  if (!phone) return JSON.stringify({ connected: false, error: 'no_phone' })
  const p = normPhone(phone)
  const rows = await q<any>('connect rides', sql`
    select b.id, b.journey_started_at, b.t15_sent_at, coalesce(d.name, '') as driver_name
      from bookings b
      join subscribers s on s.id = b.subscriber_id
      left join drivers d on d.id = b.driver_id
     where regexp_replace(coalesce(s.phone, ''), '[^0-9]', '', 'g') = ${p}
       and b.driver_id is not null
       and b.completed_at is null
       and lower(coalesce(b.status, '')) not in ('cancelled', 'completed', 'reset', 'no_show', 'expired', 'failed')
       and b.scheduled_for between now() - interval '2 hours' and now() + interval '2 hours'
     order by (b.journey_started_at is null and b.t15_sent_at is not null) desc, b.scheduled_for asc
     limit 3`)
  if (rows === null) return JSON.stringify({ connected: false, error: 'db', instruction: 'Say briefly that you could not connect right now and to try again in a moment. Do not say any message was passed.' })

  const inWindow = rows.find(r => r.t15_sent_at && !r.journey_started_at)
  if (inWindow) {
    const r = await openSession(p, inWindow.id, 'gozy_ai')
    if (r.ok) {
      // Same line as tapping Write to driver (also when already connected — the customer asked).
      const text = connectedText(r.trip.driver_first)
      try {
        await sendReplyButtons(phone, text, [{ id: `back_gozy:${r.trip.id}`, title: BTN.backToGozy }])
      } catch (e: any) {
        console.warn('[connect] buttons failed, plain text:', e?.message)
        await sendWhatsAppMessage(phone, text + ' (Type Gozy to come back.)')
      }
      trace.event({ stage: 'net', name: 'chat_connect_by_gozy', payload: { booking_id: r.trip.id } })
      return JSON.stringify({ connected: true, __card_sent: true, instruction: 'The customer is now connected to the driver and already got the message. Write nothing.' })
    }
    return JSON.stringify({ connected: false, reason: r.reason, instruction: 'Say briefly you could not connect them just now; they can tap 💬 Write to driver under the driver card. Never say a message was passed to the driver.' })
  }
  const started = rows.find(r => r.journey_started_at)
  if (started) {
    const first = String(started.driver_name || '').trim().split(/\s+/)[0] || 'your driver'
    return JSON.stringify({ connected: false, reason: 'in_the_car', instruction: `Tell them briefly they are in the car with ${first} now, so they can just tell him directly. Never say a message was passed.` })
  }
  return JSON.stringify({ connected: false, reason: 'not_yet', instruction: 'Tell them briefly the chat with the driver opens with the message 15 minutes before pickup (it has a 💬 Write to driver button). Never say a message was passed to the driver.' })
}
