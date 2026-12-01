// ============================================================
// GOZY — read ONE place out of a photo / PDF (24b fix 5, 11 Oct 2026)
// File: apps/api/src/ai/readPlace.ts   (NEW)
//
// During a ride, after ✏️ Change address / ➕ Add stop, the customer may answer
// with a photo (screenshot, signboard, invitation) or a PDF instead of typing.
// The booking chat already reads these with the same model; here we only ask
// for the place, and fixed code then searches it exactly like a typed name.
// The model never decides anything else; NONE → "couldn't find that place".
// ============================================================

import Anthropic from '@anthropic-ai/sdk'
import { trace } from '../trace'
import { withModelSwitch } from './model'   // AK 7 Nov: Sonnet 5 switch

const client = withModelSwitch(trace.wrapAnthropic(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })))   // Sonnet 5 switch (ai/model.ts)
const TIMEOUT_MS = 25_000

export interface PlaceMedia { kind: 'image' | 'document'; base64: string; mimeType: string; caption?: string }

export async function readPlaceFromMedia(m: PlaceMedia): Promise<string | null> {
  const block = m.kind === 'image'
    ? { type: 'image', source: { type: 'base64', media_type: m.mimeType, data: m.base64 } }
    : { type: 'document', source: { type: 'base64', media_type: m.mimeType, data: m.base64 } }
  const ask = [
    'A customer in Dubai is in a car and was asked where the driver should go (a new stop or a new drop-off).',
    'They answered with this ' + (m.kind === 'image' ? 'image' : 'document') + '.',
    m.caption ? `Their caption: "${String(m.caption).slice(0, 300)}"` : '',
    'Reply with ONLY the one place the car should go to: the place name, plus the street / area if it is shown.',
    'No other words. If no single place can be read, reply exactly: NONE',
  ].filter(Boolean).join('\n')
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const resp: any = await Promise.race([
      client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 120,
        messages: [{ role: 'user', content: [block as any, { type: 'text', text: ask }] }],
      }, { timeout: TIMEOUT_MS, maxRetries: 1 } as any),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), TIMEOUT_MS + 2_000) }),
    ])
    const out = String(resp?.content?.find((b: any) => b.type === 'text')?.text ?? '').split('\n')[0].trim()
      .replace(/^["'“”]+|["'“”.]+$/g, '').trim()
    if (!out || /^none\b/i.test(out) || out.length < 2) return null
    trace.event({ stage: 'net', name: 'journey_media_place', payload: { kind: m.kind, place: out.slice(0, 120) } })
    return out.slice(0, 200)
  } catch (e: any) {
    console.warn('[readPlace] failed:', e?.message)
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}
