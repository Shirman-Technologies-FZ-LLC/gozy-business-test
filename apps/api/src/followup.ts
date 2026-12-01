// ============================================================
// GOZY — TEMPLATE FOLLOW-UP (Build 5, 26 Sep 2026)
// File: apps/api/src/followup.ts   (NEW)
//
// When a template was sent because the 24-hour window was shut, the real
// message (the 8pm list, the Sunday card) was parked on the subscriber.
// The customer's reply re-opens the window, so we deliver it right away —
// before the assistant sees the reply. Returns true when the reply was
// just "ok / hi / yes / send it" and needs no assistant answer.
// ============================================================

import { sendWhatsAppMessage } from './whatsapp'
import { loadConversation, saveToConversation } from './conversation'
import { takePendingFollowup, setPendingFollowup } from './templates'
import { sendSundayCardByRef } from './dispatch/schedule-notify'
import { trace } from './trace'

const JUST_AN_ACK = /^(hi|hello|hey|ok|okay|yes|yep|sure|please|send|send it|list|full list|go|👍|✅|🙏|thanks|thank you)[.!\s]*$/i

export async function deliverPendingFollowup(from: string, text: string): Promise<boolean> {
  const f = await takePendingFollowup(from)
  if (!f) return false
  trace.event({ stage: 'net', name: 'template_followup', payload: { kind: f.kind } })
  try {
    if (f.kind === 'text') {
      await sendWhatsAppMessage(from, f.text)
      try {
        const { conversationId } = await loadConversation(from)
        await saveToConversation(from, conversationId, 'assistant', f.text, 'outbound')
      } catch (e: any) { console.warn('[followup] could not save to context:', e?.message) }
    } else if (f.kind === 'routine_week') {
      const sent = await sendSundayCardByRef(from, f.group_ref)
      if (!sent) return false   // routine no longer active → let the assistant answer
    }
  } catch (e: any) {
    console.error('[followup] delivery failed:', e?.message)
    // Keep the promise: park the list again so the next reply delivers it.
    if (f.kind === 'text') await setPendingFollowup(from, { kind: 'text', text: f.text }).catch(() => {})
    return false
  }
  return JUST_AN_ACK.test((text || '').trim())
}
