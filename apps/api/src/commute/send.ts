// ============================================================
// GOZY — COMMUTE: WhatsApp sends (360dialog)   (B2, 31 Oct 2026)
// File: apps/api/src/commute/send.ts   (NEW)
// Small, loud senders (they throw — callers decide the fallback) + the
// conversation memory line, so the AI knows what code already said.
// ============================================================

import { loadConversation, saveToConversation } from '../conversation'

const norm = (to: string) => String(to || '').replace(/\D/g, '')

/** Sends one message; returns its WhatsApp message id (null when the answer has none). */
async function post(body: any, what: string): Promise<string | null> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error('commute/send: 360dialog env not set')
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST', headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`commute/send: ${what} ${res.status} — ${await res.text()}`)
  try { const j: any = await res.json(); return j?.messages?.[0]?.id ? String(j.messages[0].id) : null } catch { return null }
}
const base = (to: string) => ({ messaging_product: 'whatsapp', recipient_type: 'individual', to: norm(to) })

export interface Btn { id: string; title: string }
function btns(list: Btn[]) {
  return list.slice(0, 3).map(b => {
    if (b.title.length > 20) throw new Error(`commute/send: button title over 20 chars: "${b.title}"`)
    return { type: 'reply', reply: { id: b.id, title: b.title } }
  })
}

export async function sendText(to: string, text: string): Promise<void> {
  await post({ ...base(to), type: 'text', text: { body: text } }, 'text')
}
export async function sendButtons(to: string, text: string, buttons: Btn[]): Promise<void> {
  await post({ ...base(to), type: 'interactive', interactive: { type: 'button', body: { text }, action: { buttons: btns(buttons) } } }, 'buttons')
}
/** Card image on top, text + reply buttons under it (one message). Returns the message id (B3: reactions). */
export async function sendImageButtons(to: string, mediaId: string, text: string, buttons: Btn[]): Promise<string | null> {
  return post({ ...base(to), type: 'interactive', interactive: {
    type: 'button', header: { type: 'image', image: { id: mediaId } }, body: { text }, action: { buttons: btns(buttons) },
  } }, 'image buttons')
}
export async function sendImage(to: string, mediaId: string, caption?: string): Promise<void> {
  await post({ ...base(to), type: 'image', image: caption ? { id: mediaId, caption } : { id: mediaId } }, 'image')
}
/** B3: one emoji on one of OUR messages (✅ ❌ 🏁). A new reaction replaces the old one. */
export async function sendReaction(to: string, messageId: string, emoji: string): Promise<void> {
  await post({ ...base(to), type: 'reaction', reaction: { message_id: messageId, emoji } }, 'reaction')
}

export interface Row { id: string; title: string; description?: string }
/** A list with one or more sections (WhatsApp: max 10 rows in total, title ≤ 24, description ≤ 72). */
export async function sendSectionList(to: string, text: string, button: string, sections: Array<{ title: string; rows: Row[] }>): Promise<void> {
  let n = 0
  const clean = sections.filter(s => s.rows.length).map(s => ({
    title: s.title.slice(0, 24),
    rows: s.rows.map(r => {
      n++
      if (r.title.length > 24) throw new Error(`commute/send: list row title over 24 chars: "${r.title}"`)
      if (r.id.length > 200) throw new Error('commute/send: list row id too long')
      return { id: r.id, title: r.title, ...(r.description ? { description: r.description.slice(0, 72) } : {}) }
    }),
  }))
  if (n > 10) throw new Error(`commute/send: ${n} list rows (max 10)`)
  await post({ ...base(to), type: 'interactive', interactive: {
    type: 'list', body: { text }, action: { button: button.slice(0, 20), sections: clean },
  } }, 'list')
}

/** What gozy said, for the AI's memory (never throws). memo = shown to the AI once. */
export async function remember(phone: string, text: string, memo = false): Promise<void> {
  try {
    const p = norm(phone)
    const { conversationId } = await loadConversation(p)
    await saveToConversation(p, conversationId, 'assistant', text, 'outbound', memo)
  } catch (e: any) { console.warn('[commute] could not save to context:', e?.message) }
}

/** Send a text and remember it. */
export async function say(phone: string, text: string): Promise<void> {
  await sendText(phone, text)
  await remember(phone, text)
}
