// ============================================================
// GOZY — WHATSAPP 24-HOUR WINDOW
// File: apps/api/src/window.ts   (NEW — templates build, step 1)
//
// WhatsApp only lets a business send a FREE message within 24 hours of
// the customer's last message. Outside that window nothing gets through
// except an approved template — not text, not a card, not a tracking
// link. The customer simply receives nothing.
//
// This file is the clock. Every inbound message or button tap stamps
// `subscribers.last_inbound_at`; every message gozy STARTS by itself
// asks `isWindowOpen()` first and picks the card or the template.
//
// Nothing here decides wording or sends anything — it only answers
// "may we speak freely to this person right now?".
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

// We treat the window as shut an hour early. A card takes a few seconds
// to render, upload and send, and a customer sitting at 23h59m would have
// the send refused mid-flight — and then receive nothing at all. An hour
// of margin costs nothing and removes that whole class of failure.
const WINDOW_HOURS = 23

/**
 * Record that a customer just wrote to us (or tapped a button, which
 * counts the same to WhatsApp). Fire-and-forget: this must never delay a
 * reply and never fail a webhook, so it swallows its own errors.
 */
export function recordInbound(phone: string): void {
  if (!phone) return
  // Phone matching: 360dialog gives digits only ("971551234567"), but some
  // older subscriber rows are stored WITH a leading "+" — the same reason
  // preBookingButtons and ratingButtons both try both forms. Matching only
  // one shape would silently never update those members, and they would
  // then look permanently silent once templates ship.
  const bare = phone.replace(/^\+/, '')
  db.execute(sql`
    update subscribers set last_inbound_at = now()
    where phone = ${bare} or phone = ${'+' + bare}
  `).catch((e: any) => console.warn('[window] could not record last_inbound_at:', e?.message))
}

/**
 * Can we send this customer a normal (free-form) message right now?
 *
 * Returns FALSE when we cannot tell — an unknown number, a customer who
 * has never written, or a failed read. That is deliberate: a template is
 * always delivered, so guessing "closed" costs a plainer message, while
 * guessing "open" costs the customer their reminder entirely.
 */
export async function isWindowOpen(phone: string): Promise<boolean> {
  if (!phone) return false
  const bare = phone.replace(/^\+/, '')
  try {
    const res = await db.execute(sql`
      select last_inbound_at > now() - make_interval(hours => ${WINDOW_HOURS}) as open
      from subscribers
      where phone = ${bare} or phone = ${'+' + bare}
      order by last_inbound_at desc nulls last
      limit 1
    `)
    const row = ((res as any).rows ?? res as any)[0]
    return row?.open === true
  } catch (e: any) {
    console.warn('[window] could not read last_inbound_at:', e?.message)
    return false
  }
}
