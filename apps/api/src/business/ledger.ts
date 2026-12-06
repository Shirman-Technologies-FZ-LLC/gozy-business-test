// ============================================================
// GOZY BUSINESS — COMPANY TOKEN LEDGER   (plan 1.13)
// File: apps/api/src/business/ledger.ts
//
// Every token a company uses is one append-only row in company_token_ledger.
// The same charge can never be written twice: unique (booking_id, reason, ref).
//   trip / short_trip / airport / stop      at trip completion       ref ''
//   waiting                                  each started 30 min      ref 'pickup:1', 'stop:2:1', 'airport:1'
//   stay_with_me                             each started 30 min      ref 'stay:1'
//   no_show / cancel                         once                     ref ''
// Companies are post-paid above their base, so a charge is never refused here.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { trace } from '../trace'

export type LedgerReason = 'trip' | 'short_trip' | 'airport' | 'stop' | 'waiting' | 'stay_with_me' | 'no_show' | 'cancel' | 'extra_km' | 'carry_over' | 'correction'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

/** Write one charge for a trip. Returns true when written, false when it was already there. */
export async function chargeTrip(bookingId: string, reason: LedgerReason, tokens: number, opts: { km?: number | null; ref?: string; note?: string } = {}): Promise<boolean> {
  if (!(tokens > 0) && reason !== 'trip') return false
  const r = rowsOf(await db.execute(sql`
    insert into company_token_ledger (company_id, user_id, booking_id, reason, tokens, km, ref, note)
    select b.company_id, b.user_id, b.id, ${reason}, ${tokens}, ${opts.km ?? null}, ${opts.ref ?? ''}, ${opts.note ?? null}
      from bookings b where b.id = ${bookingId}::uuid and b.company_id is not null
    on conflict do nothing
    returning id`))
  const written = r.length > 0
  trace.event({ stage: 'net', name: 'business_ledger', ok: true, payload: { bookingId, reason, tokens, ref: opts.ref ?? '', written } })
  return written
}

/** Tokens a trip has used so far (all reasons). */
export async function tripTokensUsed(bookingId: string): Promise<number> {
  const r = rowsOf(await db.execute(sql`select coalesce(sum(tokens), 0) as t from company_token_ledger where booking_id = ${bookingId}::uuid`))
  return Number(r[0]?.t ?? 0)
}

/** This month so far for a company: tokens and km used, base. */
export async function companyMonth(companyId: string, month?: string): Promise<{ base: number; used: number; km: number; kmPool: number }> {
  const r = rowsOf(await db.execute(sql`
    select coalesce((select base_tokens from company_packages where company_id = ${companyId}::uuid and status = 'active' limit 1), 0) as base,
           coalesce(sum(l.tokens) filter (where l.reason <> 'carry_over'), 0) as used,
           coalesce(sum(l.km), 0) as km,
           coalesce(sum(l.tokens) filter (where l.reason = 'carry_over'), 0) as carry
      from company_token_ledger l
     where l.company_id = ${companyId}::uuid
       and l.month = coalesce(${month ?? null}::date, date_trunc('month', now() at time zone 'Asia/Dubai')::date)`))
  const base = Number(r[0]?.base ?? 0), carry = Number(r[0]?.carry ?? 0)
  return { base, used: Number(r[0]?.used ?? 0), km: Number(r[0]?.km ?? 0), kmPool: Math.round((base + carry) * 20) }
}
