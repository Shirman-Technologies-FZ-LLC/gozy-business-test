// ============================================================
// GOZY BUSINESS — ONE DOOR FOR EVERY WHATSAPP MESSAGE   (plan 1.6 / 1.9)
// File: apps/api/src/business/inbound.ts
//
//   unknown / not activated / blocked / company paused → one fixed reply (whoIsWriting.ts)
//   active company user → handler.ts (text, voice note, location pin, button)
// Activation messages are caught before this (activation.ts).
// ============================================================

import { sendText } from '../tripChat/send'
import { trace } from '../trace'
import { findBusinessUser, notServedReply } from './whoIsWriting'
import { handleBusinessInbound, Inbound } from './handler'

const OWN_BUTTON = /^(bk_|bc_|rt_)/
const MEDIA_TEXT = 'I can read text, voice notes and location pins 🙂 Please write where and when you want to go.'

export async function toInbound(message: any, transcribe?: (id: string, mime: string) => Promise<string | null>): Promise<Inbound | null> {
  const t = message?.type
  if (t === 'text') return { text: String(message.text?.body ?? '') }
  if (t === 'interactive' || t === 'button') {
    const id = message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id ?? message.button?.payload ?? ''
    const title = message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? message.button?.text ?? ''
    return OWN_BUTTON.test(String(id)) ? { buttonId: String(id) } : { text: String(title || id) }
  }
  if (t === 'location' && message.location) {
    return { pin: { lat: Number(message.location.latitude), lng: Number(message.location.longitude), name: message.location.name ?? null, address: message.location.address ?? null } }
  }
  if (t === 'audio' && message.audio?.id && transcribe) {
    const text = await transcribe(message.audio.id, message.audio.mime_type ?? 'audio/ogg')
    return text ? { text } : null
  }
  return null
}

export async function routeBusinessMessage(from: string, message: any): Promise<void> {
  const who = await findBusinessUser(from)
  const notYet = notServedReply(who)
  trace.event({ stage: 'net', name: who ? 'business_user' : 'business_unknown',
                payload: who ? { user: who.gozyId, company: who.company.accountId, role: who.role, status: who.status } : null })
  if (notYet) { await sendText(from, notYet); return }
  const inbound = await toInbound(message, async (id, mime) => (await import('../whisper')).transcribeVoiceNote(id, mime))
  if (!inbound) { await sendText(from, MEDIA_TEXT); return }
  await handleBusinessInbound(from, who!, inbound)
}
