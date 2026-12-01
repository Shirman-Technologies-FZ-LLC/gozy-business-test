// ============================================================
// GOZY — WEBSITE CHECKOUT · plans and money
// File: apps/api/src/web/plans.ts
//
// Plans come from the `packages` table (never from the website).
// All amounts are whole dirhams. The discount rounds to whole AED:
//   Signature 2,599 · 12 % → total 2,287, discount 312.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from './db'
import { webEnv } from './env'

// Commute B1 (28 Oct 2026): plan keys come from packages.plan_key
// (commute_flex, gozy_family — and the old explorer/signature/premium rows
// until the website moves in B4). `trips` = TOKENS for a token package.
export type PlanKey = string
export const LEGACY_PLAN_KEYS = ['explorer', 'signature', 'premium']

export interface Plan {
  key: PlanKey
  id: string           // packages.id
  name: string         // 'Commute Flex'
  trips: number        // tokens for a token package (name kept: the website and Stripe metadata use it)
  km: number           // km that comes with the package (token packages: 20 per token)
  seats: number        // people on one account (Gozy Family = 4)
  tokens: boolean      // true = token package
  list: number         // whole AED
}

export function isPlanKey(v: unknown): v is PlanKey {
  return typeof v === 'string' && /^[a-z0-9_]{3,40}$/.test(v) && !/^__/.test(v) && v !== 'constructor'
}

/** Read every active plan, keyed by plan_key. Throws if a plan has no price. */
export async function loadPlans(): Promise<Record<PlanKey, Plan>> {
  let res: any
  try {
    res = await db.execute(sql`
      select id, name, rides_per_month, km_per_month, price_aed, tokens, seats,
             coalesce(plan_key, lower(regexp_replace(trim(name), '\\s+', '_', 'g'))) as plan_key
        from packages where is_active = true`)
  } catch (e: any) {
    // SQL 01 not run yet (no tokens/seats/plan_key columns): the old packages still sell.
    console.error('[web] packages read with token columns failed — using the old columns:', e?.message)
    res = await db.execute(sql`
      select id, name, rides_per_month, km_per_month, price_aed, null::int as tokens, 1 as seats,
             lower(regexp_replace(trim(name), '\\s+', '_', 'g')) as plan_key
        from packages where is_active = true`)
  }
  const rows: any[] = res?.rows ?? (Array.isArray(res) ? res : [])   // postgres-js returns an array
  const out: Record<PlanKey, Plan> = Object.create(null)
  for (const r of rows as any[]) {
    const key = String(r.plan_key)
    const list = Math.round(Number(r.price_aed))
    if (!Number.isFinite(list) || list <= 0) { console.warn(`[web] packages: "${r.name}" has no price — not offered`); continue }
    const tokens = r.tokens != null && Number(r.tokens) > 0
    out[key] = {
      key, id: String(r.id), name: String(r.name).trim(),
      trips: tokens ? Number(r.tokens) : Number(r.rides_per_month ?? 0),
      km: tokens ? (Number(r.km_per_month ?? 0) || Number(r.tokens) * 20) : Number(r.km_per_month ?? 0),   // each token comes with 20 km
      seats: Number(r.seats ?? 1), tokens, list,
    }
  }
  if (!Object.keys(out).length) throw new Error('packages: no active plan')
  return out
}

/** B4 (1 Nov 2026): the plans gozy.ai sells — Commute Flex and Gozy Family.
 *  The old Explorer / Signature / Premium rows are never sold on the website again. */
export const WEB_PLAN_KEYS = ['commute_flex', 'gozy_family']
export async function loadWebPlans(): Promise<Record<PlanKey, Plan>> {
  const all = await loadPlans()
  const out: Record<PlanKey, Plan> = Object.create(null)
  for (const k of WEB_PLAN_KEYS) if (all[k]) out[k] = all[k]
  if (!Object.keys(out).length) throw new Error('packages: commute_flex / gozy_family are not active')
  return out
}

/** B4: a code can carry a discount per package ({"commute_flex":10,"gozy_family":15});
 *  a package not in the list uses the code's discount_pct. A bad value is ignored (→ discount_pct). */
export function pctFor(code: { discount_pct: number; discounts?: unknown } | null | undefined, planKey: string): number {
  if (!code) return 0
  const d = code.discounts
  if (d && typeof d === 'object' && !Array.isArray(d)) {
    const v = Number((d as Record<string, unknown>)[planKey])
    if (Object.prototype.hasOwnProperty.call(d, planKey) && Number.isFinite(v) && v >= 0 && v <= 90) return Math.round(v)
  }
  return Number(code.discount_pct) || 0
}

/** Special price per package on a code: invite_codes.prices {"commute_flex": 2} (whole AED).
 *  Used instead of the % discount for that package. Ignored unless it is a whole number from AED 2
 *  (Stripe's minimum) up to the normal price. */
export function specialPriceFor(code: { prices?: unknown } | null | undefined, planKey: string, list: number): number | null {
  const p = code?.prices
  if (!p || typeof p !== 'object' || Array.isArray(p) || !Object.prototype.hasOwnProperty.call(p, planKey)) return null
  const v = Number((p as Record<string, unknown>)[planKey])
  if (!Number.isFinite(v) || v !== Math.round(v) || v < 2 || v > list) return null
  return v
}

/** The price a code gives for one package: its special price if it has one, otherwise its % discount. */
export function codePrice(code: { discount_pct: number; discounts?: unknown; prices?: unknown } | null | undefined, planKey: string, list: number):
  { list: number; total: number; discount: number; pct: number; special: boolean } {
  const sp = specialPriceFor(code, planKey, list)
  if (sp != null) return { list, total: sp, discount: list - sp, pct: Math.min(100, Math.round((list - sp) / list * 100)), special: true }
  const pct = pctFor(code, planKey)
  return { ...priceWithDiscount(list, pct), pct, special: false }
}

export function priceWithDiscount(list: number, pct: number): { list: number; total: number; discount: number } {
  if (!Number.isFinite(pct) || pct < 0 || pct > 90) throw new Error(`invite_codes: discount_pct ${pct} is out of range (0–90)`)
  const total = Math.round(list * (1 - pct / 100))
  if (total < 2) throw new Error(`pricing: total ${total} AED is below the minimum charge`)
  return { list, total, discount: list - total }
}

// ── dates (Dubai, UTC+4, no DST) ─────────────────────────────
export function dubaiToday(): Date {
  const d = new Date(Date.now() + 4 * 3600 * 1000)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
}
export function addDays(d: Date, n: number): Date { return new Date(d.getTime() + n * 86400000) }
export function isoDate(d: Date): string { return d.toISOString().slice(0, 10) }           // 2026-09-09 (for date columns)
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
export function prettyDate(d: Date): string {                                                // 9 Sep 2026 (for people)
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}
/** B2.14 (AK 29 Oct): a package is 30 days INCLUDING the first day → the last day is start + 29. */
export function lastDayOf(start: Date): Date { return addDays(start, webEnv.planDays - 1) }
export function planWindow(from = dubaiToday()): { from: Date; until: Date } {
  return { from, until: lastDayOf(from) }
}
/** B4 (AK, 1 Nov): a new package can start from the day after tomorrow (Dubai) up to 30 days from today. */
export const START_EARLIEST_DAYS = 2
export const START_LATEST_DAYS = 30
export function earliestStart(today = dubaiToday()): Date { return addDays(today, START_EARLIEST_DAYS) }
export function latestStart(today = dubaiToday()): Date { return addDays(today, START_LATEST_DAYS) }
const WD = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']
/** "Wed 9 Dec" (renewal and top-up messages) */
export function dayLabel(d: Date): string { return `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` }
/** "Ali S." — first name + last initial, never the full name (renew on /start, /topup). Titles dropped. */
export function shortName(name: string | null | undefined): string {
  const parts = String(name ?? '').replace(/[^\p{L}\p{M}\s'.-]/gu, ' ').split(/\s+/).filter(Boolean)
    .filter((w, i, a) => !(a.length > 1 && i === 0 && /^(mr|mrs|ms|miss|dr|eng|sheikh)\.?$/i.test(w)))
  if (!parts.length) return 'gozy member'
  const first = parts[0].charAt(0).toUpperCase() + parts[0].slice(1)
  return parts.length > 1 ? `${first} ${parts[parts.length - 1].charAt(0).toUpperCase()}.` : first
}
