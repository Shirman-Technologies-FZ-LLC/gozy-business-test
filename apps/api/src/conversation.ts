import { db } from '@gozy/db'
import { conversations, messages } from '@gozy/db/schema'
import { eq } from 'drizzle-orm'

export type ChatMessage = { role: 'user' | 'assistant'; content: string; memo?: boolean; ts?: number }

// Memory-only lines written by CODE after a button tap / a ride change (never sent to the
// customer). The AI copies them when they pile up (live 14 Oct: 12 Cancel taps → every short
// answer got "No problem — I've cancelled that… nothing is pending"). New ones carry memo:true;
// old ones are recognised by their text.
const MEMO_LINE = /^(?:That (?:ride|routine) request is cancelled — nothing is|Booked ✅|Kept 👍|\[System:|\[Card sent\]|No problem — I[’']ve cancelled that\.|No problem — nothing set up\.|Cancelled ✅|.*— nothing else is pending\.$)/
export function isMemoLine(m: { content?: unknown; memo?: boolean }): boolean {
  return !!m.memo || (typeof m.content === 'string' && MEMO_LINE.test(m.content.trim()))
}

export async function loadConversation(phone: string): Promise<{ conversationId: string; history: ChatMessage[] }> {
  let [conv] = await db.select().from(conversations).where(eq(conversations.phone, phone))

  if (!conv) {
    const [created] = await db.insert(conversations).values({ phone }).returning()
    conv = created
  }

  const window = (conv.context_window ?? []) as any[]
  const cutoff = Date.now() - 72 * 60 * 60 * 1000
  const history: ChatMessage[] = window
    .filter((m: any) => !m.ts || m.ts > cutoff)
    .map((m: any) => ({ role: m.role as 'user' | 'assistant', content: m.content, ...(m.memo ? { memo: true } : {}), ...(typeof m.ts === 'number' ? { ts: m.ts } : {}) }))

  return { conversationId: conv.id, history }
}

export async function saveToConversation(
  phone: string,
  conversationId: string,
  role: 'user' | 'assistant',
  content: string,
  direction: 'inbound' | 'outbound',
  memo = false,
): Promise<void> {
  const [conv] = await db.select().from(conversations).where(eq(conversations.phone, phone))
  const window = (conv?.context_window ?? []) as any[]
  window.push({ role, content, ts: Date.now(), ...(memo ? { memo: true } : {}) })

  const cutoff = Date.now() - 72 * 60 * 60 * 1000
  const trimmed = window.filter((m) => m.ts > cutoff)

  await db.update(conversations)
    .set({ context_window: trimmed, last_message_at: new Date() })
    .where(eq(conversations.phone, phone))

  await db.insert(messages).values({
    conversation_id: conversationId,
    direction,
    role,
    content,
  })
}
