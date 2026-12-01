// ============================================================
// GOZY — DELIVERY WATCH (Build 24a fix 1, 10 Oct 2026; template case 11 Oct)
// File: apps/api/src/tripChat/deliveryWatch.ts
//
// 360dialog can answer 200 and WhatsApp can still drop the message later
// (it reports that as a 'failed' status webhook). For the T-15 card we keep
// what we sent for 30 min; if WhatsApp reports it failed, we re-send it in
// the format proven in production since September: the card image with the
// text and the tracking link in the caption — plus, when the failed message
// was the one-message template, the two reply buttons (Write to driver ·
// Cancel ride) in a second message. The customer always gets the card.
// ============================================================

import { sendImage, sendReplyButtons, type ReplyButton } from './send'
import { trace } from '../trace'

interface Watched {
  to: string; mediaId: string; caption: string; at: number
  buttons?: { body: string; replies: ReplyButton[] }   // only for the template case
}
const watched = new Map<string, Watched>()
const KEEP_MS = 30 * 60 * 1000

export function watchT15(wamid: string | null, w: Omit<Watched, 'at'>): void {
  if (!wamid) return
  watched.set(wamid, { ...w, at: Date.now() })
  if (watched.size > 500) for (const [k, v] of watched) if (Date.now() - v.at > KEEP_MS) watched.delete(k)
}

/** Called from the webhook for every 'failed' status. Never throws. */
export async function onDeliveryFailed(wamid: string): Promise<void> {
  const w = watched.get(wamid)
  if (!w) return
  watched.delete(wamid)                       // one re-send, never a loop
  if (Date.now() - w.at > KEEP_MS) return
  try {
    await sendImage(w.to, w.mediaId, w.caption)
    console.warn(`[deliveryWatch] T-15 card failed in WhatsApp — re-sent as image + link to ${w.to}`)
    trace.event({ stage: 'net', name: 't15_resent_plain', rid: `wa_${wamid.slice(-12)}`, phone: w.to, payload: { wamid } })
  } catch (e: any) {
    console.error('[deliveryWatch] re-send failed:', e?.message)
    trace.event({ stage: 'net', name: 't15_resend_failed', ok: false, rid: `wa_${wamid.slice(-12)}`, phone: w.to, error: e?.message })
    return
  }
  if (w.buttons) {
    try { await sendReplyButtons(w.to, w.buttons.body, w.buttons.replies) }
    catch (e: any) { console.warn('[deliveryWatch] re-send buttons failed:', e?.message) }
  }
}
