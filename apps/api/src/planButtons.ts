// ============================================================
// GOZY — P1: taps on the plan questions (skip / cancel plan / ride list)
// File: apps/api/src/planButtons.ts   (NEW, 30 Oct 2026)
//
//   pa_yes:<actionId>    → planActions.onYes   (the ONLY tap that changes rides)
//   pa_keep:<actionId>   → planActions.onKeep  (nothing changes)
//   pa_pick:<bookingId>  → a ride picked from the list → the skip question
//   pa_skip1:<bookingId> → "Skip this ride" → the skip question
//   pa_noop              → "Keep" under a message with no open question
// ============================================================

import { onYes, onKeep, askSkip, subscriberByPhone } from './planActions'
import { sendWhatsAppMessage } from './whatsapp'

export type PlanButton =
  | { action: 'yes' | 'keep'; id: string }
  | { action: 'pick' | 'skip1'; id: string }
  | { action: 'noop'; id: '' }

const UUID = /^[0-9a-f-]{36}$/i

export function extractPlanButton(message: any): PlanButton | null {
  let id: string | null = null
  if (message?.type === 'interactive') {
    const kind = message.interactive?.type
    id = kind === 'button_reply' ? (message.interactive.button_reply?.id ?? null)
       : kind === 'list_reply'   ? (message.interactive.list_reply?.id ?? null)
       : null
  } else if (message?.type === 'button') {
    id = message.button?.payload ?? null
  }
  if (!id || !id.startsWith('pa_')) return null
  if (id === 'pa_noop') return { action: 'noop', id: '' }
  const m = id.match(/^pa_(yes|keep|pick|skip1):(.+)$/)
  if (!m || !UUID.test(m[2])) return null
  return { action: m[1] as 'yes' | 'keep' | 'pick' | 'skip1', id: m[2] }
}

export async function handlePlanButton(from: string, b: PlanButton): Promise<void> {
  switch (b.action) {
    case 'yes':  return onYes(from, b.id)
    case 'keep': return onKeep(from, b.id)
    case 'noop': await sendWhatsAppMessage(from, 'Kept 👍 Your rides stay as planned.'); return
    case 'pick':
    case 'skip1': {
      const sub = await subscriberByPhone(from)
      if (!sub) return
      await askSkip(sub, { part: 'both', rideRef: b.id })
      return
    }
  }
}
