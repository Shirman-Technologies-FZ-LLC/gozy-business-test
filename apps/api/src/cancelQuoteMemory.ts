// ============================================================
// GOZY — CANCEL QUOTE MEMORY (Build 6 hotfix 2, 23 Sep 2026)
// File: apps/api/src/cancelQuoteMemory.ts
//
// Live finding: after gozy quoted "Cancelling now is free — go ahead?", the
// assistant answered "ok" and "yes" by QUOTING AGAIN (three questions before
// the ride was cancelled). So the yes is no longer left to the assistant:
// whoever sends a cancel quote (chat tool or green-card button) remembers it
// here for 10 minutes, and the next plain "yes"/"ok"/"go ahead" from that
// phone cancels directly — the same code path as the "Yes, cancel" button.
// A plain "no"/"keep" clears it. Anything else goes to the assistant as before.
//
// In-memory only: one API task runs at a time; on a restart the memory is
// empty and the flow simply falls back to the assistant (old behaviour).
// ============================================================

export interface CancelQuote { bookingId: string; charge: number; at: number }

const TTL_MS = 10 * 60 * 1000
const quotes = new Map<string, CancelQuote>()

function key(phone: string): string { return phone.replace(/[+\s]/g, '') }

export function rememberCancelQuote(phone: string | undefined, bookingId: string, charge: number): void {
  if (!phone || !bookingId) return
  quotes.set(key(phone), { bookingId, charge, at: Date.now() })
}

export function forgetCancelQuote(phone: string | undefined): void {
  if (phone) quotes.delete(key(phone))
}

// The quote still open for this phone, or null (expired ones are dropped).
export function pendingCancelQuote(phone: string | undefined): CancelQuote | null {
  if (!phone) return null
  const q = quotes.get(key(phone))
  if (!q) return null
  if (Date.now() - q.at > TTL_MS) { quotes.delete(key(phone)); return null }
  return q
}

// Short, unambiguous replies only. Long messages are never judged here.
// Any negation word ("don't cancel it", "no need") is NEVER a yes.
const NEGATED = /\b(no|not|don'?t|dont|do not|never|no need|stop|keep|wait)\b/i
const YES = /^((y|yes|yes please|yep|yeah|yah|ya|ok|okay|okey|k|sure|fine|go|go ahead|do it|please do|proceed|cancel|cancel it|cancel please|yes cancel|ok cancel|sure cancel|👍|👍🏻|👍🏼|👍🏽|👍🏾|👍🏿|✅|👌)\s?)+$/i
const YES_INSIDE = /\b(go ahead|do it|cancel it|cancel please|cancel now|yes cancel|please cancel)\b/i
// A question is never a yes ("how much if I cancel later?").
const QUESTION = /\?|^(how|what|when|why|if|can you|could you|would|is it|are you|do you|does)\b/i
// A change request is never a yes ("do it tomorrow instead", "go ahead but at 8pm").
const CHANGE = /\b(but|instead|change|book|rebook|then|other|another|tomorrow|today|tonight|later|at|to)\b|\d/i
const NO = /^(n|no|nope|nah|no thanks|no thank you|keep|keep it|keep my ride|keep the ride|don'?t|dont cancel|don'?t cancel|do not cancel|no need|leave it|never mind|nevermind|stop|wait)$/i

function clean(text: string): string {
  return text.trim().toLowerCase().replace(/[.!?,]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function isCancelYes(text: string): boolean {
  if (QUESTION.test(text.trim())) return false
  const t = clean(text)
  if (!t || t.length > 40) return false
  if (NEGATED.test(t)) return false
  if (YES.test(t)) return true
  return YES_INSIDE.test(t) && !CHANGE.test(t)
}

export function isCancelNo(text: string): boolean {
  const t = clean(text)
  if (!t || t.length > 40) return false
  return NO.test(t) || NEGATED.test(t)
}

// ── P1 (30 Oct 2026): a ride REALLY cancelled by code a moment ago ──────
// The AI guard (ai/claude.ts) lets a "Cancelled ✅" line through only when a
// cancel really happened. Plan skips are proven by plan_actions; a single
// cancel (green card / quote card) is noted here.
const realCancels = new Map<string, number>()
export function noteRealCancel(phone: string | undefined): void {
  if (phone) realCancels.set(key(phone), Date.now())
}
export function cancelledRecently(phone: string | undefined, ms = 3 * 60 * 1000): boolean {
  if (!phone) return false
  const t = realCancels.get(key(phone))
  if (!t) return false
  if (Date.now() - t > ms) { realCancels.delete(key(phone)); return false }
  return true
}
