// ============================================================
// GOZY — BOOKING CARD TAPS (yellow + green)
// File: apps/api/src/preBookingButtons.ts
//
// Build 6 (22 Sep 2026, cards designed one by one with AK):
//   YELLOW card  Confirm · Change · Cancel
//     Confirm → create_booking (unchanged)
//     Change  → the card is closed and gozy asks ONE line:
//               "What should I change? Just write it — time, pickup,
//               drop-off, entrance or stop." The customer types, the
//               assistant re-resolves and sends a new yellow card.
//     Cancel  → free (nothing is booked yet).
//   GREEN card   Cancel only (id 'cancel_ride:<booking id>')
//     → the charge is quoted FIRST (free / ½ ride / 1 ride — decided in
//       code by cancelChargeFor in tools.ts), with "Yes, cancel" /
//       "Keep my ride". Nothing is cancelled until "Yes, cancel".
// ============================================================

import { db } from '@gozy/db'
import { subscribers, pending_bookings, bookings } from '@gozy/db/schema'
import { eq, and, sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'
import { executeTool, checkPlanAllows, cancelRideWithCharge, balanceLine } from './tools'
import { sendTopUp } from './tokens'   // Commute B1: [Top up tokens] button
import { handleMessage } from './ai'
import { sendConfirmedCard } from './confirmedCard'
import { loadConversation, saveToConversation } from './conversation'
import { rememberCancelQuote, forgetCancelQuote, pendingCancelQuote, isCancelYes, isCancelNo, noteRealCancel } from './cancelQuoteMemory'
import { isConnected } from './tripChat/session'      // Build 24a: no typed-yes while connected to the driver
import { TRIP_CHAT_ENABLED } from './tripChat/poller'
import { CANCEL_TAP_HINT } from './tripChat/texts'

// The one line gozy says when Change is tapped (agreed with AK, 22 Sep 2026).
export const CHANGE_PROMPT = 'What should I change? Just write it — time, pickup, drop-off, entrance or stop.'

// ---- which taps this file owns ----
const YELLOW_IDS = new Set(['confirm_booking', 'edit_booking', 'cancel_booking'])
const PREFIXES = ['cancel_ride:', 'cancel_ride_yes:', 'cancel_ride_keep:']

export function extractPreBookingButtonId(message: any): string | null {
  // Build 24a: a quick-reply tap on an approved TEMPLATE arrives as type
  // 'button' with the id in button.payload (not 'interactive'). Accept both.
  let id: string | null = null
  if (message?.type === 'interactive') {
    const kind = message.interactive?.type
    id = kind === 'button_reply' ? (message.interactive.button_reply?.id ?? null)
       : kind === 'list_reply'   ? (message.interactive.list_reply?.id ?? null)
       : null
  } else if (message?.type === 'button') {
    id = message.button?.payload ?? null
  }
  if (!id) return null
  if (YELLOW_IDS.has(id)) return id
  if (PREFIXES.some(p => id.startsWith(p))) return id
  return null
}

export async function handlePreBookingButton(
  from: string,
  buttonId: string,
): Promise<void> {
  const phone = from.replace(/\+/g, '').replace(/\s/g, '')
  const [sub] = await db
    .select({ id: subscribers.id })
    .from(subscribers)
    .where(eq(subscribers.phone, phone))
  if (!sub) {
    const [sub2] = await db
      .select({ id: subscribers.id })
      .from(subscribers)
      .where(eq(subscribers.phone, `+${phone}`))
    if (!sub2) {
      console.warn(`[preBookingButton] no subscriber for ${from}`)
      return
    }
    return routeButton(sub2.id, from, buttonId)
  }
  return routeButton(sub.id, from, buttonId)
}

// ---- 360dialog helpers (same conventions as whatsapp.ts) ----
function normPhone(to: string): string { return to.replace(/\+/g, '').replace(/\s/g, '') }
async function send360(payload: Record<string, any>, what: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error(`${what}: 360dialog env not set`)
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`${what}: ${res.status} — ${await res.text()}`)
}
// Up to 3 reply buttons (titles ≤ 20 chars).
async function sendButtons(to: string, body: string, buttons: Array<{ id: string; title: string }>): Promise<void> {
  await send360({
    messaging_product: 'whatsapp', recipient_type: 'individual', to: normPhone(to), type: 'interactive',
    interactive: {
      type: 'button', body: { text: body },
      action: { buttons: buttons.slice(0, 3).map(b => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) },
    },
  }, 'buttons')
}
// ---- helpers ----
function chargeWords(charge: number): string {
  return charge === 0 ? 'free' : charge === 0.5 ? '0.5 token' : '1 token'
}

// Send a line AND keep it in the conversation, so the assistant sees what
// gozy asked when the customer's answer arrives ("7pm" only makes sense
// after "What should I change?"). Best-effort on the save.
// memo = true (default): the request is closed; the AI sees only the latest such line.
// memo = false: a question the AI must see to understand the answer ("What should I change?").
export async function sayAndRemember(from: string, text: string, memo = true): Promise<void> {
  await sendWhatsAppMessage(from, text)
  await remember(from, text, memo)
}

// Memory-only: write one assistant line into the conversation without sending
// anything. Used after a button tap so the assistant later sees how the request
// ended (booked / cancelled / kept) instead of an open request it keeps offering.
// Best-effort: never throws, never delays the tap.
export async function remember(from: string, text: string, memo = true): Promise<void> {
  try {
    const { conversationId } = await loadConversation(from)
    await saveToConversation(from, conversationId, 'assistant', text, 'outbound', memo)   // memo: not shown to the AI more than once
  } catch (e: any) {
    console.warn('[preBookingButton] could not save to context:', e?.message)
  }
}

// ============================================================
// ROUTER
// ============================================================
async function routeButton(subscriberId: string, from: string, buttonId: string): Promise<void> {
  // Any tap other than "Yes, cancel" closes an open typed-cancel quote
  // (a fresh green-card Cancel re-opens it in quoteCancel).
  if (!buttonId.startsWith('cancel_ride_yes:')) forgetCancelQuote(from)
  // ── Green card: Cancel (quote → confirm → cancel) ──────────────────
  if (buttonId.startsWith('cancel_ride_yes:')) {
    const [, bookingId, quoted] = buttonId.split(':')
    return doCancel(subscriberId, from, bookingId, Number(quoted))
  }
  if (buttonId.startsWith('cancel_ride_keep:')) {
    // WhatsApp lets the buttons of a message be tapped only once, so the green
    // card's Cancel is dead after the first tap. Re-send a live Cancel with the
    // "Kept" line, so the customer can always cancel later.
    const bookingId = buttonId.slice('cancel_ride_keep:'.length)
    try {
      await sendButtons(from, 'Kept 👍 Your ride is on.', [{ id: `cancel_ride:${bookingId}`, title: 'Cancel' }])
    } catch (e: any) {
      console.warn('[preBookingButton] keep+button failed, plain text:', e?.message)
      await sendWhatsAppMessage(from, 'Kept 👍 Your ride is on.')
    }
    await remember(from, 'Kept 👍 Your ride is on.')
    return
  }
  if (buttonId.startsWith('cancel_ride:')) {
    return quoteCancel(subscriberId, from, buttonId.slice('cancel_ride:'.length))
  }
  // ── Yellow card: Confirm / Change / Cancel ────────────────────────
  const [pending] = await db
    .select()
    .from(pending_bookings)
    .where(and(
      eq(pending_bookings.subscriber_id, subscriberId),
      eq(pending_bookings.status, 'awaiting_confirmation'),
    ))
    .orderBy(pending_bookings.created_at)
    .limit(1)

  if (!pending) {
    // No pre-booking awaiting confirmation. Before Build 6 the GREEN card had
    // an Edit button with this id; a tap on an old card still lands here.
    // Handle it the same way: open the chat and ask what they'd like to change.
    if (buttonId === 'edit_booking') {
      const reply = await handleMessage(
        from,
        '[System: the subscriber tapped Edit on their confirmed ride card. Ask them what they’d like to change — pickup, drop-off, stops, or time — then help them update it.]',
      )
      if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)
      return
    }
    await sendWhatsAppMessage(from, 'That request has expired or was already handled. Just let me know if you’d like to book again. 🙂')
    return
  }

  if (pending.expires_at && new Date(pending.expires_at).getTime() < Date.now()) {
    await db.update(pending_bookings)
      .set({ status: 'expired' })
      .where(eq(pending_bookings.id, pending.id))
    await sendWhatsAppMessage(from, 'That request timed out. Want me to set it up again? 🙂')
    return
  }

  if (buttonId === 'cancel_booking') {
    // Yellow card — nothing is booked, so cancelling is always free.
    await db.update(pending_bookings)
      .set({ status: 'cancelled' })
      .where(eq(pending_bookings.id, pending.id))
    await sayAndRemember(from, 'No problem — I’ve cancelled that. Let me know whenever you’d like to book. 🙂')
    await remember(from, 'That ride request is cancelled — nothing is booked and nothing is pending.')
    return
  }

  if (buttonId === 'edit_booking') {
    // Build 6: "Change" — close the card (a late Confirm must not book the
    // trip being changed) and ask one line. The customer's typed answer goes
    // to the assistant, which re-resolves and sends a new card.
    await db.update(pending_bookings)
      .set({ status: 'superseded' })
      .where(eq(pending_bookings.id, pending.id))
    await sayAndRemember(from, CHANGE_PROMPT, false)
    return
  }

  if (pending.booking_id) {
    await sendWhatsAppMessage(from, 'You’re all set — that ride is already booked. ✅')
    return
  }

  const claimed = await db.update(pending_bookings)
    .set({ status: 'confirmed' })
    .where(and(
      eq(pending_bookings.id, pending.id),
      eq(pending_bookings.status, 'awaiting_confirmation'),
    ))
    .returning({ id: pending_bookings.id })

  if (claimed.length === 0) {
    console.log(`[preBookingButton] confirm race avoided for pending ${pending.id}`)
    return
  }

  // PLAN GATE — the same rule and the same wording as everywhere else
  // (status, expiry, trips). Km is checked inside create_booking below, where
  // the addresses are known. A member who is short is NOT cancelled: the card
  // stays alive so that once they top up, one more tap books the ride.
  const ridesNeeded = Number(pending.rides_declared ?? '1.0')
  try {
    const [balSub] = await db.select().from(subscribers).where(eq(subscribers.id, subscriberId))
    const block = balSub ? await checkPlanAllows(balSub, ridesNeeded) : null
    if (block) {
      console.warn(`🚫 Plan gate (confirm button): ${block.reason} for ${subscriberId}`)
      await db.update(pending_bookings)
        .set({ status: 'awaiting_confirmation' })
        .where(eq(pending_bookings.id, pending.id))
      // The refusal is sent in its own try: a send failure must never fall into the
      // "check failed → allow" path below.
      try { if (block.button) await sendTopUp(from, block.message); else await sendWhatsAppMessage(from, block.message) }
      catch (se: any) { console.error('[plan] refusal send failed:', se?.message) }
      return
    }
  } catch (e: any) {
    // Never refuse a member because a check failed — carry on and let
    // create_booking have the final say.
    console.warn('[preBookingButton] plan check failed (allowing):', e?.message)
  }

  try {
    if (!pending.cache_id) {
      await db.update(pending_bookings)
        .set({ status: 'awaiting_confirmation' })
        .where(eq(pending_bookings.id, pending.id))
      await sendWhatsAppMessage(from, 'I need to reconfirm those addresses. Let me set that up again for you. 🙂')
      const reply = await handleMessage(from, '[System: pending booking lost its address cache. Re-resolve the addresses and send a fresh card.]')
      if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)
      return
    }

    const resultStr = await executeTool('create_booking', {
      subscriber_id: subscriberId,
      cache_id: pending.cache_id,
      scheduled_for: new Date(pending.scheduled_for as any).toISOString(),
      card_created_at: pending.created_at ? new Date(pending.created_at as any).toISOString() : undefined,   // D11a: Confirm within 5 min of the card
    })
    const result = JSON.parse(resultStr)

    if (result?.error || result?.success === false) {
      // A PLAN block is not a failure — it is an answer. Say it in the member's
      // own words (with the top-up link) and keep the card alive for a retry.
      // Anything else is a real error: cancel the card and apologise.
      if (result?.blocked && typeof result.customer_message === 'string') {
        await db.update(pending_bookings)
          .set({ status: 'awaiting_confirmation' })
          .where(eq(pending_bookings.id, pending.id))
        if (result.customer_button) await sendTopUp(from, result.customer_message)   // [Top up tokens]
        else await sendWhatsAppMessage(from, result.customer_message)
        return
      }
      await db.update(pending_bookings)
        .set({ status: 'cancelled' })
        .where(eq(pending_bookings.id, pending.id))
      // Never show the member an internal error string.
      console.warn('[preBookingButton] create_booking failed:', result?.error)
      await sendWhatsAppMessage(from, 'I couldn’t complete the booking just now. Let me know and I’ll set it up again. 🙏')
      return
    }

    const bookingId = result.booking_id ?? result.id ?? null
    if (bookingId) {
      await db.update(pending_bookings)
        .set({ booking_id: bookingId })
        .where(eq(pending_bookings.id, pending.id))
    }
    // Green confirmed card (replaces the old "Booked!" text). Best-effort:
    // this block can NEVER throw, so a card failure can't cancel the booking.
    try {
      await sendConfirmedCard(from, subscriberId, {
        waypoints:     pending.waypoints as any[],
        when_label:    (pending as any).when_label,
        scheduled_for: pending.scheduled_for as any,
      }, bookingId ?? undefined)
    } catch (cardErr: any) {
      console.warn('[preBookingButton] green card failed, text fallback:', cardErr?.message)
      try {
        await sendWhatsAppMessage(from, 'Booked! ✅ See you soon! 🚗')
      } catch (e2: any) {
        console.error('[preBookingButton] fallback text also failed:', e2?.message)
      }
    }
    // Memory: the request is closed — booked. (ref + when, so the assistant can answer "what do I have?")
    const whenText = String(result.scheduled_for_dubai ?? (pending as any).when_label ?? '').trim()
    await remember(from, `Booked ✅${whenText ? ` Your ride for ${whenText} is confirmed` : ' Your ride is confirmed'} — nothing else is pending.`)
  } catch (err: any) {
    await db.update(pending_bookings)
      .set({ status: 'cancelled' })
      .where(eq(pending_bookings.id, pending.id))
    console.error(`[preBookingButton] confirm failed:`, err?.stack ?? err)
    await sendWhatsAppMessage(from, 'Something went wrong completing that booking. Just let me know and I’ll set it up again. 🙏')
  }
}

// ============================================================
// GREEN — Cancel with the charge quoted first
// ============================================================
async function loadOwnBooking(bookingId: string, subscriberId: string): Promise<any | null> {
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) return null
  const [b] = await db.select().from(bookings)
    .where(and(eq(bookings.id, bookingId), eq(bookings.subscriber_id, subscriberId)))
    .limit(1)
  return b ?? null
}

async function quoteCancel(subscriberId: string, from: string, bookingId: string): Promise<void> {
  const b = await loadOwnBooking(bookingId, subscriberId)
  if (!b) { await sendWhatsAppMessage(from, 'I couldn’t find that ride. Tell me which one and I’ll help. 🙂'); return }
  const r = await cancelRideWithCharge(bookingId, { quoteOnly: true })
  if (!r.ok) { await sendWhatsAppMessage(from, r.reason); return }
  if (r.already) { await sendWhatsAppMessage(from, 'That ride is already cancelled. ✅'); return }
  // P1: one open question at a time — an older skip / plan question is closed,
  // so a typed "yes" can only answer THIS card.
  try { await db.execute(sql`update plan_actions set status = 'expired', done_at = now() where subscriber_id = ${subscriberId}::uuid and status = 'quoted'`) }
  catch (e: any) { console.warn('[preBookingButton] could not close plan questions:', e?.message) }
  let text = `Cancelling now is ${chargeWords(r.charge)} — go ahead?`   // confirmed wording (AK, 28 Oct)
  // Build 24a: while the customer is connected to their driver, a typed "ok"
  // is for the driver, never a cancel. The quote is then answered by the
  // button only — no typed-yes memory, and the text says so.
  const connected = TRIP_CHAT_ENABLED && await isConnected(from)
  if (connected) {
    text += CANCEL_TAP_HINT
  } else {
    rememberCancelQuote(from, bookingId, r.charge)   // a typed "yes" also works (hotfix 2)
  }
  try {
    await sendButtons(from, text, [
      { id: `cancel_ride_yes:${bookingId}:${r.charge}`, title: 'Yes, cancel' },
      { id: `cancel_ride_keep:${bookingId}`, title: 'Keep my ride' },
    ])
  } catch (e: any) {
    console.warn('[preBookingButton] cancel quote buttons failed:', e?.message)
    // Connected: no button to tap and typed words go to the driver → send them back to gozy first.
    await sendWhatsAppMessage(from, connected
      ? text.replace(CANCEL_TAP_HINT, '') + ' Tap ↩️ Back to Gozy, then ask me again to cancel.'
      : text + ' Reply "yes, cancel" to confirm.')
  }
}

/** P1: the AI's cancel_booking tool only SENDS this quote card (it can never cancel). */
export async function sendCancelQuote(subscriberId: string, from: string, bookingId: string): Promise<void> {
  forgetCancelQuote(from)
  return quoteCancel(subscriberId, from, bookingId)
}

async function doCancel(subscriberId: string, from: string, bookingId: string, quoted: number): Promise<void> {
  forgetCancelQuote(from)   // a re-quote below re-opens it
  const b = await loadOwnBooking(bookingId, subscriberId)
  if (!b) { await sendWhatsAppMessage(from, 'I couldn’t find that ride. Tell me which one and I’ll help. 🙂'); return }
  // The price is judged at THIS moment. If it went up since the quote (the
  // customer waited past a band), say the new price and ask again.
  const now = await cancelRideWithCharge(bookingId, { quoteOnly: true })
  if (!now.ok) { await sendWhatsAppMessage(from, now.reason); return }
  if (now.already) { await sendWhatsAppMessage(from, 'That ride is already cancelled. ✅'); return }
  if (Number.isFinite(quoted) && now.charge > quoted) return quoteCancel(subscriberId, from, bookingId)

  const r = await cancelRideWithCharge(bookingId)
  if (!r.ok) { await sendWhatsAppMessage(from, r.reason); return }
  if (r.already) { await sendWhatsAppMessage(from, 'That ride is already cancelled. ✅'); return }
  // Confirmed wording (AK, 28 Oct) + the balance after the charge.
  noteRealCancel(from)   // P1: the AI guard knows this cancel is real
  const line = r.charge === 0 ? 'Cancelled. No charge.' : `Cancelled. It was ${chargeWords(r.charge)}.`
  await sayAndRemember(from, `${line}${await balanceLine(subscriberId)}`)
}

// ── Hotfix 2: a typed answer to an open cancel quote ─────────────────────
// Called by the text webhook BEFORE the assistant. Returns true when the
// message was handled here (cancelled, or kept), false to let the assistant
// answer as usual. Only fires while a quote is open (10 min) and the message
// is a plain yes/no — anything longer or different goes to the assistant.
export async function answerTypedCancelReply(from: string, text: string): Promise<boolean> {
  const q = pendingCancelQuote(from)
  if (!q) return false
  const yes = isCancelYes(text)
  const no  = !yes && isCancelNo(text)
  // Anything else means the customer moved on — the quote is closed, so a
  // later "ok" (to a different question) can never cancel this ride.
  if (!yes && !no) { forgetCancelQuote(from); return false }

  const phone = from.replace(/\+/g, '').replace(/\s/g, '')
  let [sub] = await db.select({ id: subscribers.id }).from(subscribers).where(eq(subscribers.phone, phone))
  if (!sub) [sub] = await db.select({ id: subscribers.id }).from(subscribers).where(eq(subscribers.phone, `+${phone}`))
  if (!sub) return false

  // Keep the customer's word in the conversation history (audit + assistant context).
  try {
    const { conversationId } = await loadConversation(from)
    await saveToConversation(from, conversationId, 'user', text, 'inbound')
  } catch (e: any) { console.warn('[cancelQuote] could not save inbound:', e?.message) }

  if (no) {
    forgetCancelQuote(from)
    try {
      await sendButtons(from, 'Kept 👍 Your ride is on.', [{ id: `cancel_ride:${q.bookingId}`, title: 'Cancel' }])
    } catch {
      await sendWhatsAppMessage(from, 'Kept 👍 Your ride is on.')
    }
    return true
  }
  await doCancel(sub.id, from, q.bookingId, q.charge)
  return true
}

// ============================================================
// TYPED YES TO THE YELLOW CARD (AK, 30 Sep 2026)
// The AI has no booking tool any more. When a member answers a waiting
// yellow card with a plain "yes" / "ok" / "confirm" instead of tapping the
// button, CODE presses Confirm for them — the exact same path as the tap
// (routeButton → create_booking → green card). Nothing else is touched:
//   · no yellow card waiting, or the card already expired → false, and the
//     message goes to the assistant as before (it can only talk, not book);
//   · anything that is not a bare yes → false, same.
// ============================================================
const TYPED_YES = /^(y|yes|yep|yeah|yup|sure|ok|okay|go ahead|book it|do it|confirm(ed)?|please do|yes[ ,]+(please|pls|plz|confirm|book it|do it|go ahead)|نعم|好的|是的|да|👍|✅)(?:[\s,]+(please|pls|plz|thanks|thank you))?[\s.!👍✅🙏🙂]*$/iu   // anchored: "yes but 6pm" must reach the assistant

export function isTypedYes(text: string): boolean {
  const t = (text || '').trim()
  return t.length <= 40 && TYPED_YES.test(t)   // length cap: a bare yes is short; also keeps the regex cheap
}

export async function answerTypedConfirmReply(from: string, text: string): Promise<boolean> {
  if (!isTypedYes(text)) return false

  const phone = from.replace(/\+/g, '').replace(/\s/g, '')
  let [sub] = await db.select({ id: subscribers.id }).from(subscribers).where(eq(subscribers.phone, phone))
  if (!sub) [sub] = await db.select({ id: subscribers.id }).from(subscribers).where(eq(subscribers.phone, `+${phone}`))
  if (!sub) return false

  const [pending] = await db
    .select({ id: pending_bookings.id, expires_at: pending_bookings.expires_at, created_at: pending_bookings.created_at })
    .from(pending_bookings)
    .where(and(
      eq(pending_bookings.subscriber_id, sub.id),
      eq(pending_bookings.status, 'awaiting_confirmation'),
    ))
    .orderBy(pending_bookings.created_at)
    .limit(1)
  if (!pending) return false
  // An expired card is not "waiting": a late "ok" may answer something else.
  if (pending.expires_at && new Date(pending.expires_at).getTime() < Date.now()) return false
  // 11 Nov (live 19:52): the card was waiting, gozy then asked "Shall I save this as your home?", the customer
  // said "yes" → the ride got booked. A typed yes confirms the card ONLY when gozy's last line was the card
  // (its caption, or code's "[Card sent]" note). After any other gozy line, "yes" answers that line (the AI).
  try {
    const { history } = await loadConversation(from)
    const last = [...history].reverse().find((m: any) => m.role === 'assistant' && typeof m.content === 'string' && !(m as any).memo)
    const lastTs = Number((last as any)?.ts ?? 0)
    const cardAt = pending.created_at ? new Date(pending.created_at as any).getTime() : 0
    // a gozy line written AFTER the card (a question, an answer) → "yes" is for that line
    // (a gozy line about the card itself — "tap Confirm on the card" — still counts as the card)
    if (last && lastTs && cardAt && lastTs > cardAt + 3000 && !/\b(?:card|confirm)\b/i.test(String(last.content))) {
      console.log(`[typedConfirm] "yes" after a gozy line newer than the card → the assistant answers`)
      return false
    }
  } catch (e: any) { console.warn('[typedConfirm] last line check failed (confirming as before):', e?.message) }

  // Keep the customer's word in the conversation history (audit + assistant context).
  try {
    const { conversationId } = await loadConversation(from)
    await saveToConversation(from, conversationId, 'user', text, 'inbound')
  } catch (e: any) { console.warn('[typedConfirm] could not save inbound:', e?.message) }

  console.log(`✅ Typed yes from ${from} → confirming pending ${pending.id} (same path as the Confirm button)`)
  await routeButton(sub.id, from, 'confirm_booking')
  return true
}
