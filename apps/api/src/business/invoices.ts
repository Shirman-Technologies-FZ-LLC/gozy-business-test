// ============================================================
// GOZY BUSINESS — MONTH END   (plan 1.31; B4.5)
// File: apps/api/src/business/invoices.ts
//
// For each company, once per month (first tick after the 1st, Dubai time), for the month before:
//   tokens used + extra km (20 km = 1 token) → base, up to 20% above at normal price, beyond at the
//   higher price (open: normal price until set) → 5% VAT → invoice INV-DC950-2612 (draft, by the 5th).
//   Up to 10% of the base unused → carry-over row for the next month.
// Safe to run again: one invoice per company per month; one carry-over row per month.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { monthBill } from './rules'
import { trace } from '../trace'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

export function prevMonth(now = new Date()): string {
  const d = new Date(now.getTime() + 4 * 3600_000)
  const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1))
  return m.toISOString().slice(0, 7)
}

export async function runMonthEnd(month?: string): Promise<{ month: string; invoices: number }> {
  const m = /^\d{4}-\d{2}$/.test(String(month ?? '')) ? String(month) : prevMonth()
  const first = `${m}-01`
  const next = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 1)).toISOString().slice(0, 10)
  const cos = rowsOf(await db.execute(sql`
    select c.id, p.base_tokens, p.token_price_aed,
           coalesce(sum(l.tokens) filter (where l.reason <> 'carry_over'), 0)::float as used,
           coalesce(sum(l.km), 0)::float as km,
           coalesce(sum(l.tokens) filter (where l.reason = 'carry_over'), 0)::float as carry_in
      from companies c join company_packages p on p.company_id = c.id and p.status = 'active'
      left join company_token_ledger l on l.company_id = c.id and l.month = ${first}::date
     where c.status <> 'closed' and p.starts_on < ${next}::date
     group by c.id, p.base_tokens, p.token_price_aed`))
  let n = 0
  for (const c of cos) {
    const r = monthBill({ baseTokens: Number(c.base_tokens), carryIn: Number(c.carry_in), usedTokens: Number(c.used), usedKm: Number(c.km),
                          price: Number(c.token_price_aed), highPrice: null })
    const ins = rowsOf(await db.execute(sql`
      insert into invoices (company_id, month, base_tokens, carry_over_in, used_tokens, above_normal_tokens, above_high_tokens,
                            token_price_aed, extra_km, extra_km_tokens, amount_aed, vat_aed, total_aed)
      values (${c.id}::uuid, ${first}::date, ${Number(c.base_tokens)}, ${Number(c.carry_in)}, ${Number(c.used)}, ${r.aboveNormal}, ${r.aboveHigh},
              ${Number(c.token_price_aed)}, ${r.extraKm}, ${r.extraKmTokens}, ${r.amount}, ${r.vat}, ${r.total})
      on conflict (company_id, month) do nothing returning id`))
    if (!ins.length) continue
    n++
    if (r.carryOut > 0) {
      await db.execute(sql`insert into company_token_ledger (company_id, month, reason, tokens, note)
        select ${c.id}::uuid, ${next}::date, 'carry_over', ${r.carryOut}, ${'from ' + m}
         where not exists (select 1 from company_token_ledger where company_id = ${c.id}::uuid and month = ${next}::date and reason = 'carry_over')`)
    }
  }
  trace.event({ stage: 'net', name: 'business_month_end', payload: { month: m, invoices: n } })
  return { month: m, invoices: n }
}

let lastRun = ''
/** Called by the 30-s tick: runs once per month, after 02:00 on the 1st (Dubai). */
export async function monthEndIfDue(now = new Date()): Promise<void> {
  const m = prevMonth(now)
  const dubai = new Date(now.getTime() + 4 * 3600_000)
  if (lastRun === m || (dubai.getUTCDate() === 1 && dubai.getUTCHours() < 2)) return
  await runMonthEnd(m)
  lastRun = m
}
