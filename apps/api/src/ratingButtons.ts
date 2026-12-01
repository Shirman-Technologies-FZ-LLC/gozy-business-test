// ============================================================
// GOZY — RIDE RATING (WhatsApp, no page)
// File: apps/api/src/ratingButtons.ts   (NEW)
//
// Flow:
//   1. Ride completes -> completionCard.ts sends the boarding-pass card
//      with ONE button id `rate_open:<bookingId>`.
//   2. Customer taps it -> extractRatingOpen() catches it -> handleRatingOpen()
//      sends the native 5-star list menu (rows id `rate:<bookingId>:<stars>`).
//   3. Customer picks a star -> extractRatingReply() -> handleRatingReply()
//      saves the star, refreshes the driver's average, replies.
//   4. For 1–3 stars we ask what went wrong; their next text is captured by
//      maybeCaptureRatingFeedback() into bookings.customer_feedback.
//
// Uses RAW SQL for the three new columns (customer_rating, customer_feedback,
// rated_at) so packages/db/schema.ts does NOT need editing — only the DB
// (three ALTER TABLE lines) does.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'

function rowsOf(res: any): any[] {
  return res?.rows ?? (Array.isArray(res) ? res : [])
}

// ---------- extractors (called from the webhook) ----------
export function extractRatingOpen(message: any): string | null {
  if (message?.type !== 'interactive') return null
  if (message.interactive?.type !== 'button_reply') return null
  const id: string = message.interactive.button_reply?.id ?? ''
  if (id.startsWith('rate_open:')) return id.slice('rate_open:'.length) || null
  return null
}

export function extractRatingReply(message: any): { bookingId: string; stars: number } | null {
  if (message?.type !== 'interactive') return null
  if (message.interactive?.type !== 'list_reply') return null
  const id: string = message.interactive.list_reply?.id ?? ''
  const m = id.match(/^rate:([0-9a-fA-F-]{36}):([1-5])$/)
  if (!m) return null
  return { bookingId: m[1], stars: Number(m[2]) }
}

// ---------- 360dialog: send the native 5-star list menu ----------
async function sendStarMenu(to: string, bookingId: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error('ratingButtons: 360dialog env not set')
  const phone = to.replace(/\+/g, '').replace(/\s/g, '')
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'interactive',
    interactive: {
      type: 'list',
      header: { type: 'text', text: 'How was your ride?' },
      body: { text: 'Please kindly choose a rating 🙏' },   // AK 20 Nov (review 3.9)
      action: {
        button: 'Rate your ride',
        sections: [
          {
            title: 'Your rating',
            rows: [
              { id: `rate:${bookingId}:5`, title: 'Excellent ⭐⭐⭐⭐⭐' },
              { id: `rate:${bookingId}:4`, title: 'Good ⭐⭐⭐⭐' },
              { id: `rate:${bookingId}:3`, title: 'Okay ⭐⭐⭐' },
              { id: `rate:${bookingId}:2`, title: 'Poor ⭐⭐' },
              { id: `rate:${bookingId}:1`, title: 'Bad ⭐' },
            ],
          },
        ],
      },
    },
  }
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`ratingButtons: send list ${res.status} — ${await res.text()}`)
}

// ---------- handlers ----------
export async function handleRatingOpen(from: string, bookingId: string): Promise<void> {
  try {
    await sendStarMenu(from, bookingId)
  } catch (e: any) {
    console.error('[rating] failed to send star menu:', e?.message)
    // Fallback: let them reply with a number.
    await sendWhatsAppMessage(from, 'How was your ride? Reply with a number 1–5 (5 = excellent). 🙏')
  }
}

export async function handleRatingReply(from: string, bookingId: string, stars: number): Promise<void> {
  try {
    await saveRatingAndReply(from, bookingId, stars)
  } catch (e: any) {
    // A star tap must never leave the customer with nothing — send a soft ack.
    console.error('[rating] save failed:', e?.message)
    try { await sendWhatsAppMessage(from, 'Thanks for rating your ride! 🙌') } catch {}
  }
}

async function saveRatingAndReply(from: string, bookingId: string, stars: number): Promise<void> {
  // Claim: only accept the FIRST rating for a booking.
  const claimed = rowsOf(await db.execute(
    sql`update bookings set customer_rating = ${stars}, rated_at = now()
        where id = ${bookingId}::uuid and customer_rating is null
        returning driver_id, subscriber_id`
  ))
  if (claimed.length === 0) {
    await sendWhatsAppMessage(from, 'You’ve already rated this ride — thank you! 🙌')
    return
  }
  const driverId = claimed[0].driver_id as string | null

  // Refresh the driver's running average from all their rated rides.
  if (driverId) {
    try {
      await db.execute(sql`
        update drivers set gozy_rating = sub.avg
        from (select avg(customer_rating)::numeric(3,2) as avg
              from bookings where driver_id = ${driverId}::uuid and customer_rating is not null) sub
        where drivers.id = ${driverId}::uuid`)
    } catch (e: any) {
      console.warn('[rating] driver average update failed:', e?.message)
    }
  }

  if (stars >= 4) {
    await sendWhatsAppMessage(from, 'Thank you for your rating ⭐\nSee you on your next ride!')   // AK 20 Nov (review 3.9)
  } else {
    await sendWhatsAppMessage(
      from,
      'We are sorry the ride was not great 🙏\nPlease kindly tell us what went wrong.'
    )
    // Raise an ops incident so the team can follow up on a poor ride.
    try {
      await db.execute(sql`
        insert into incidents (type, level, title, subscriber_id, driver_id, booking_id)
        select 'subscriber', 3, ${'Low ride rating: ' + stars + '★'}, b.subscriber_id, b.driver_id, b.id
        from bookings b where b.id = ${bookingId}::uuid`)
    } catch (e: any) {
      console.warn('[rating] incident insert failed:', e?.message)
    }
  }
}

// ---------- feedback capture (called from the webhook, text path) ----------
// If the subscriber just gave a low rating and we asked "what went wrong?",
// capture their next text into customer_feedback instead of sending it to the AI.
export async function maybeCaptureRatingFeedback(from: string, text: string): Promise<boolean> {
  const t = (text ?? '').trim()
  if (!t) return false
  // Don't swallow obvious commands / greetings.
  if (/^(book|topup|top\s*up|balance|cancel|confirm|hi|hello|hey|yes|no|menu|help)\b/i.test(t)) return false
  // Don't swallow questions / support requests — let the AI handle those.
  if (t.includes('?')) return false
  // This runs on EVERY inbound text — a DB error (e.g. columns not migrated
  // yet) must NEVER break normal messaging, so swallow and fall through.
  // Short 5-min window: only the immediate reply to "what went wrong?".
  try {
    const phone = from.replace(/\+/g, '').replace(/\s/g, '')
    const rows = rowsOf(await db.execute(sql`
      select b.id from bookings b join subscribers s on s.id = b.subscriber_id
      where (s.phone = ${phone} or s.phone = ${'+' + phone})
        and b.customer_rating is not null and b.customer_rating <= 3
        and b.customer_feedback is null
        and b.rated_at > now() - interval '5 minutes'
      order by b.rated_at desc limit 1`))
    const row = rows[0]
    if (!row) return false
    await db.execute(sql`update bookings set customer_feedback = ${t} where id = ${row.id}::uuid`)
    await sendWhatsAppMessage(from, 'Thank you for telling us 🙏\nOur team will look into it.')
    return true
  } catch (e: any) {
    console.warn('[rating] feedback capture skipped:', e?.message)
    return false
  }
}
