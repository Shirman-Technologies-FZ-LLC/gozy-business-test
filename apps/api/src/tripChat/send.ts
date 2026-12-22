// ============================================================
// GOZY — TRIP CHAT — WhatsApp sends used by the chat and the T-15 (Build 24a)
// File: apps/api/src/tripChat/send.ts
//
// Same conventions as whatsapp.ts / preBookingButtons.ts: POST to
// `${DIALOG360_BASE_URL}/messages`, throw on non-2xx (the caller decides the
// fallback). trace.patchOutbound() records every call automatically.
// ============================================================

export interface ReplyButton { id: string; title: string }

function env() {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error('tripChat/send: 360dialog env not set')
  return { apiKey, baseUrl }
}
export function normPhone(to: string): string { return String(to || '').replace(/\+/g, '').replace(/\s/g, '') }

/** A title longer than 20 UTF-16 units is refused by WhatsApp. We never cut (it could split an emoji). */
export function assertTitle(t: string): string {
  if (t.length > 20) throw new Error(`tripChat/send: button title over 20 chars: "${t}"`)
  return t
}

export class SendError extends Error {
  constructor(public status: number, public body: string, what: string) {
    super(`${what}: ${status} — ${body.slice(0, 300)}`)
  }
}

/** Returns the WhatsApp message id (wamid) when 360dialog gives one. */
async function post(payload: Record<string, any>, what: string): Promise<string | null> {
  const { apiKey, baseUrl } = env()
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),     // never hang the chain on a slow 360dialog
  })
  if (!res.ok) throw new SendError(res.status, await res.text(), what)
  try { const j: any = await res.json(); return j?.messages?.[0]?.id ?? null } catch { return null }
}

const base = (to: string) => ({ messaging_product: 'whatsapp', recipient_type: 'individual', to: normPhone(to) })

/** Plain text. */
export async function sendText(to: string, text: string): Promise<void> {
  await post({ ...base(to), type: 'text', text: { body: text } }, 'text')
}

/** Text + up to 3 reply buttons. Returns the message id (for a later mark on it). */
export async function sendReplyButtons(to: string, body: string, buttons: ReplyButton[]): Promise<string | null> {
  return post({ ...base(to), type: 'interactive', interactive: {
    type: 'button', body: { text: body },
    action: { buttons: buttons.slice(0, 3).map(b => ({ type: 'reply', reply: { id: b.id, title: assertTitle(b.title) } })) },
  } }, 'reply_buttons')
}

/** WhatsApp's own "📍 Send location" button under a text (opens the map on the phone). Gozy Business, AK 21 Dec. */
export async function sendLocationRequest(to: string, body: string): Promise<string | null> {
  return post({ ...base(to), type: 'interactive', interactive: {
    type: 'location_request_message', body: { text: body }, action: { name: 'send_location' },
  } }, 'location_request')
}

/** One emoji mark on one of OUR messages (the same call as the check-in card's ✅). An empty emoji removes it. */
export async function sendReaction(to: string, messageId: string, emoji: string): Promise<void> {
  await post({ ...base(to), type: 'reaction', reaction: { message_id: messageId, emoji } }, 'reaction')
}

/** Image header + text + up to 3 reply buttons, in one message. */
export async function sendImageReplyButtons(to: string, mediaId: string, body: string, buttons: ReplyButton[]): Promise<void> {
  await post({ ...base(to), type: 'interactive', interactive: {
    type: 'button', header: { type: 'image', image: { id: mediaId } }, body: { text: body },
    action: { buttons: buttons.slice(0, 3).map(b => ({ type: 'reply', reply: { id: b.id, title: assertTitle(b.title) } })) },
  } }, 'image_reply_buttons')
}

/** Image header + text + ONE link button + reply buttons (Meta "mixed buttons"). May be refused → caller falls back. */
export async function sendImageMixedButtons(to: string, mediaId: string, body: string,
  link: { title: string; url: string }, replies: ReplyButton[]): Promise<void> {
  await post({ ...base(to), type: 'interactive', interactive: {
    type: 'button', header: { type: 'image', image: { id: mediaId } }, body: { text: body },
    action: { buttons: [
      { type: 'cta_url', cta_url: { display_text: assertTitle(link.title), url: link.url } },
      ...replies.slice(0, 2).map(b => ({ type: 'reply', reply: { id: b.id, title: assertTitle(b.title) } })),
    ] },
  } }, 'image_mixed_buttons')
}

/** Image header + text + one link button (standard cta_url message). */
export async function sendImageCtaUrl(to: string, mediaId: string, body: string, link: { title: string; url: string }): Promise<string | null> {
  return post({ ...base(to), type: 'interactive', interactive: {
    type: 'cta_url', header: { type: 'image', image: { id: mediaId } }, body: { text: body },
    action: { name: 'cta_url', parameters: { display_text: assertTitle(link.title), url: link.url } },
  } }, 'image_cta_url')
}

/** Text + one link button (cta_url, no image). Commute B1: "Top up tokens". */
export async function sendCtaUrl(to: string, body: string, link: { title: string; url: string }): Promise<string | null> {
  return post({ ...base(to), type: 'interactive', interactive: {
    type: 'cta_url', body: { text: body },
    action: { name: 'cta_url', parameters: { display_text: assertTitle(link.title), url: link.url } },
  } }, 'cta_url')
}

/** Image with caption (today's card style). */
export async function sendImage(to: string, mediaId: string, caption: string): Promise<void> {
  await post({ ...base(to), type: 'image', image: { id: mediaId, caption } }, 'image')
}

export interface ListRow { id: string; title: string; description?: string }

/** Text + one list (WhatsApp: up to 10 rows, row title ≤ 24, description ≤ 72). */
export async function sendList(to: string, body: string, buttonLabel: string, rows: ListRow[]): Promise<void> {
  const clean = rows.slice(0, 10).map(r => {
    if (r.title.length > 24) throw new Error(`tripChat/send: list row title over 24 chars: "${r.title}"`)
    return { id: r.id, title: r.title, ...(r.description ? { description: r.description.slice(0, 72) } : {}) }
  })
  await post({ ...base(to), type: 'interactive', interactive: {
    type: 'list', body: { text: body },
    action: { button: assertTitle(buttonLabel), sections: [{ title: 'Options', rows: clean }] },
  } }, 'list')
}

/**
 * T-15 as ONE approved template message (AK, 11 Oct): image header, body with
 * pickup time + route, a dynamic URL button (tracking token) and two quick
 * replies whose payloads are our button ids. Tries 'en' then 'en_US'.
 * Returns the wamid. Throws SendError when the template is not usable.
 */
export const T15_TEMPLATE_NAME = 't15_driver_card'
export async function sendT15Template(to: string, p: {
  mediaId: string; pickupTime: string; route: string; token: string; writeId: string; cancelId: string
}): Promise<string | null> {
  const flat = (v: string) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim()
  const components = [
    { type: 'header', parameters: [{ type: 'image', image: { id: p.mediaId } }] },
    { type: 'body', parameters: [
      { type: 'text', text: flat(p.pickupTime) || '—' },
      { type: 'text', text: flat(p.route).slice(0, 120) || 'your trip' },
    ] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: p.token }] },
    { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: p.writeId }] },
    { type: 'button', sub_type: 'quick_reply', index: '2', parameters: [{ type: 'payload', payload: p.cancelId }] },
  ]
  let last: SendError | null = null
  for (const code of ['en', 'en_US']) {
    try {
      return await post({ ...base(to), type: 'template',
        template: { name: T15_TEMPLATE_NAME, language: { code }, components } }, 't15_template')
    } catch (e: any) {
      if (!(e instanceof SendError)) throw e
      last = e
      // Only "template does not exist in this language" (132001) is worth the 2nd language;
      // any other error is thrown as it is, so the log shows the real cause.
      if (!/132001/.test(e.body)) throw e
    }
  }
  throw last ?? new Error('t15 template failed')
}
