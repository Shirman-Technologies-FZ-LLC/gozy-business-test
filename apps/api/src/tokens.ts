// ============================================================
// GOZY — TOKENS   (Commute B1, 28 Oct 2026)
// File: apps/api/src/tokens.ts   (NEW)
//
// One unit for everything the customer pays with: 1 token per ride, 0.5 per
// stop. Each token comes with 20 km; km is a second balance, shown as
// "21 tokens + 283 km". A ride longer than the km left (+5 km allowance) is
// refused, like an empty token balance. No surge (AK, 28 Oct 2026).
//
// The balance lives in subscribers.tokens_remaining. SQL 01 keeps the
// old rides_remaining column equal to it through a trigger, so code that
// still writes rides_remaining (and the Command Center, which reads it)
// stays correct. Every change goes through debitTokens / creditTokens so
// it is written to token_ledger — the one place ops can see why a
// balance moved.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

export type LedgerReason =
  | 'ride' | 'stop' | 'wait_pickup' | 'wait_stop' | 'no_show' | 'cancel' | 'address_change'
  | 'package' | 'topup' | 'allocation' | 'adjust'

// Where a member buys more tokens. B4 (1 Nov 2026): the top-up center gozy.ai/topup
// (+5 / +10 packs). GOZY_TOPUP_PAGE_URL overrides it (e.g. a test site).
export const TOKENS_URL = process.env.GOZY_TOPUP_PAGE_URL || 'https://gozy.ai/topup'
export const PACKS_LIVE = true
// Where a member renews (gozy ID in the code box on /start). [Manage subscription] opens it.
export const RENEW_URL = process.env.GOZY_RENEW_URL || 'https://gozy.ai/start'
/** One sentence with the right link: packs when they exist, the package page until then. */
export function tokensLine(): string {
  return PACKS_LIVE
    ? `You can add a 5 or 10 token pack here: ${TOKENS_URL}`
    : `You can pick up your next package here: ${TOKENS_URL}`
}

// The one link button used by every balance message (AK, 28 Oct 2026). B4: it opens gozy.ai/topup.
export const TOPUP_BUTTON = { title: 'Top up tokens', url: TOKENS_URL }

/** Send a balance message with the [Top up tokens] button; plain text + link if the button is refused. */
export async function sendTopUp(to: string, body: string): Promise<void> {
  const { sendCtaUrl, SendError } = await import('./tripChat/send')
  try {
    await sendCtaUrl(to, body, TOPUP_BUTTON)
  } catch (e: any) {
    // Text fallback only when 360dialog REFUSED the button. A timeout may have
    // been delivered late — a second message would duplicate it.
    if (!(e instanceof SendError)) throw e
    console.warn('[tokens] top-up button refused, sending text:', e?.message)
    const { sendWhatsAppMessage } = await import('./whatsapp')
    await sendWhatsAppMessage(to, `${body}\n${TOPUP_BUTTON.url}`)
  }
}

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

/** "1 token" · "1.5 tokens" · "0 tokens" — half tokens shown as 1.5, never 1.50. */
export function tokenLabel(n: number): string {
  const v = Math.max(0, Math.round(Number(n || 0) * 2) / 2)
  const s = Number.isInteger(v) ? String(v) : v.toFixed(1)
  return `${s} ${v === 1 ? 'token' : 'tokens'}`
}

/** Half-token rounding for display of a balance ("23", "22.5"). */
export function tokenNumber(n: number): string {
  const v = Math.max(0, Math.round(Number(n || 0) * 2) / 2)
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

const MARK = sql`select set_config('gozy.ledger', '1', true)`   // "this transaction writes its own ledger row"

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
async function ledger(tx: Tx, subscriberId: string, delta: number, balanceAfter: number | null, reason: LedgerReason,
  opts: { bookingId?: string | null; note?: string; createdBy?: string }): Promise<void> {
  await tx.execute(sql`
    insert into token_ledger (subscriber_id, booking_id, delta, balance_after, reason, note, created_by)
    values (${subscriberId}::uuid, ${opts.bookingId ?? null}::uuid, ${delta}, ${balanceAfter}, ${reason},
            ${opts.note ?? null}, ${opts.createdBy ?? 'api'})`)
}

/**
 * Take tokens from a member. Never goes below 0. Returns the balance after,
 * or null when the member row was not found. Balance and ledger row are
 * written in ONE transaction, with the REAL change (a take of 1.5 on a
 * balance of 0.5 records -0.5). Throws if the write fails.
 */
export async function debitTokens(subscriberId: string, amount: number, reason: LedgerReason,
  opts: { bookingId?: string | null; note?: string; createdBy?: string } = {}): Promise<number | null> {
  const take = Math.max(0, Math.round(Number(amount || 0) * 2) / 2)
  return db.transaction(async (tx) => {
    await tx.execute(MARK)
    const rows = rowsOf(await tx.execute(sql`
      with b as (select coalesce(tokens_remaining, 0) as before from subscribers where id = ${subscriberId}::uuid for update)
      update subscribers s
         set tokens_remaining = greatest(0, coalesce(s.tokens_remaining, 0) - ${take})
        from b
       where s.id = ${subscriberId}::uuid
       returning s.tokens_remaining, b.before`))
    if (!rows.length) return null
    const after = Number(rows[0].tokens_remaining ?? 0)
    const before = Number(rows[0].before ?? 0)
    if (take > 0) await ledger(tx, subscriberId, after - before, after, reason, opts)
    return after
  })
}

/** Give tokens to a member (package start, top-up, family allocation, ops adjustment). */
export async function creditTokens(subscriberId: string, amount: number, reason: LedgerReason,
  opts: { bookingId?: string | null; note?: string; createdBy?: string } = {}): Promise<number | null> {
  const add = Math.max(0, Math.round(Number(amount || 0) * 2) / 2)
  return db.transaction(async (tx) => {
    await tx.execute(MARK)
    const rows = rowsOf(await tx.execute(sql`
      update subscribers
         set tokens_remaining = coalesce(tokens_remaining, 0) + ${add}
       where id = ${subscriberId}::uuid
       returning tokens_remaining`))
    if (!rows.length) return null
    const after = Number(rows[0].tokens_remaining ?? 0)
    if (add > 0) await ledger(tx, subscriberId, add, after, reason, opts)
    return after
  })
}

/** Set the balance to an exact number (new package) and record the real change. */
export async function setTokens(subscriberId: string, balance: number, reason: LedgerReason,
  opts: { note?: string; createdBy?: string } = {}): Promise<void> {
  const to = Math.max(0, Math.round(Number(balance || 0) * 2) / 2)
  await db.transaction(async (tx) => {
    await tx.execute(MARK)
    const rows = rowsOf(await tx.execute(sql`
      with b as (select coalesce(tokens_remaining, 0) as before from subscribers where id = ${subscriberId}::uuid for update)
      update subscribers s set tokens_remaining = ${to} from b where s.id = ${subscriberId}::uuid
      returning b.before`))
    const before = Number(rows[0]?.before ?? 0)
    await ledger(tx, subscriberId, to - before, to, reason, opts)
  })
}

/** Current balance, 0 when unknown. */
export async function tokensOf(subscriberId: string): Promise<number> {
  const rows = rowsOf(await db.execute(sql`
    select coalesce(tokens_remaining, 0) as t from subscribers where id = ${subscriberId}::uuid limit 1`))
  return Number(rows[0]?.t ?? 0)
}
