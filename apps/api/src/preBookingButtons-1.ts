import { db } from '@gozy/db'
import { subscribers, pending_bookings } from '@gozy/db/schema'
import { eq, and } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'
import { executeTool, checkPlanAllows } from './tools'
import { handleMessage } from './ai'
import { sendConfirmedCard } from './confirmedCard'

export function extractPreBookingButtonId(message: any): string | null {
  if (message?.type !== 'interactive') return null
  if (message.interactive?.type !== 'button_reply') return null
  const id = message.interactive.button_reply?.id ?? null
  if (id === 'confirm_booking' || id === 'edit_booking' || id === 'cancel_booking') {
    return id
  }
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

async function routeButton(subscriberId: string, from: string, buttonId: string): Promise<void> {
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
    // No pre-booking awaiting confirmation. A tap here is almost always the
    // Edit button on the GREEN (confirmed) card. Handle it the SAME way as the
    // yellow card's Edit: open the chat and ask what they'd like to change.
    // (No booking/credit changes here — that is handled later in conversation.)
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
    await db.update(pending_bookings)
      .set({ status: 'cancelled' })
      .where(eq(pending_bookings.id, pending.id))
    await sendWhatsAppMessage(from, 'No problem — I’ve cancelled that. Let me know whenever you’d like to book. 🙂')
    return
  }

  if (buttonId === 'edit_booking') {
    await db.update(pending_bookings)
      .set({ status: 'superseded' })
      .where(eq(pending_bookings.id, pending.id))
    const reply = await handleMessage(
      from,
      '[System: the subscriber tapped Edit on their ride confirmation card. Ask them what they’d like to change — pickup, drop-off, stops, or time — then re-resolve and send an updated card.]',
    )
    if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)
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
      await sendWhatsAppMessage(from, block.message)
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
        await sendWhatsAppMessage(from, result.customer_message)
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
  } catch (err: any) {
    await db.update(pending_bookings)
      .set({ status: 'cancelled' })
      .where(eq(pending_bookings.id, pending.id))
    console.error(`[preBookingButton] confirm failed:`, err?.stack ?? err)
    await sendWhatsAppMessage(from, 'Something went wrong completing that booking. Just let me know and I’ll set it up again. 🙏')
  }
}