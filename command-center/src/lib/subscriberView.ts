// ============================================================
// GOZY — Subscribers page: groups, package, months with Gozy (pure, no database)
// File: gozy-ops/src/lib/subscriberView.ts   (NEW, 21 Nov 2026 — task 5.4, approved by AK)
//
//   Active       package running (ends today or later)
//   Expired      had a package, it ended
//   Not started  no package yet, or paid but not activated on WhatsApp (phone 'pending:…')
// ============================================================

import { dubaiParts, hhmm, shiftOf, Shift } from './dcmRules'

export type Group = 'active' | 'expired' | 'not_started'
export const GROUPS: { key: Group; label: string; note: string; color: string }[] = [
  { key: 'active',      label: 'ACTIVE',      note: 'package running',                              color: '#16a34a' },
  { key: 'expired',     label: 'EXPIRED',     note: 'package ended',                                color: '#d97706' },
  { key: 'not_started', label: 'NOT STARTED', note: 'no package yet / not activated on WhatsApp',   color: '#94a3b8' },
]

export interface SubLike {
  phone?: string | null
  package_id?: string | null
  package_start?: string | null
  package_expiry?: string | null
  created_at?: string | null
  rides_remaining?: number | string | null
  tokens_remaining?: number | string | null
  km_remaining?: number | string | null
}
export interface PackageRow {
  id: string; name: string; plan_key?: string | null
  tokens?: number | null; rides_per_month?: number | null; km_per_month?: number | null
}
export interface PayRow { subscriber_id: string; months: number; since: string | null }

/** Today in Dubai as YYYY-MM-DD. */
export function dubaiToday(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })
}
const ymd = (d?: string | null): string | null => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : null)
const dayNo = (d: string): number => Math.round(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000)
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** The customer has paid but has not sent the activation message yet. */
export const notActivated = (s: SubLike): boolean => String(s.phone ?? '').startsWith('pending:')

export function groupOf(s: SubLike, today: string): Group {
  const exp = ymd(s.package_expiry)
  if (notActivated(s) || !exp) return 'not_started'
  return exp >= today ? 'active' : 'expired'
}

/** "ends 04 Dec · 13 days" / "ends today" / "expired 16 Nov" / "—" */
export function packageDate(s: SubLike, today: string): { text: string; tone: 'ok' | 'soon' | 'expired' | 'none' } {
  const exp = ymd(s.package_expiry)
  if (groupOf(s, today) === 'not_started' || !exp) return { text: '—', tone: 'none' }
  const label = `${exp.slice(8, 10)} ${MON[+exp.slice(5, 7) - 1]}`
  const left = dayNo(exp) - dayNo(today)
  if (left < 0) return { text: `expired ${label}`, tone: 'expired' }
  if (left === 0) return { text: 'ends today', tone: 'soon' }
  return { text: `ends ${label} · ${left === 1 ? '1 day' : `${left} days`}`, tone: left <= 7 ? 'soon' : 'ok' }
}

/** Package name and what a full package holds. Unknown package → null totals (the bar shows the number only). */
export function packageOf(s: SubLike, pkgs: Record<string, PackageRow>): { name: string | null; tokens: number | null; km: number | null } {
  const p = s.package_id ? pkgs[s.package_id] : undefined
  if (!p) return { name: null, tokens: null, km: null }
  const tokens = Number(p.tokens ?? 0) || Number(p.rides_per_month ?? 0) || null
  const km = Number(p.km_per_month ?? 0) || (tokens ? tokens * 20 : null)   // each token comes with 20 km
  const name = p.plan_key === 'commute_flex' ? 'Commute Flex' : p.plan_key === 'gozy_family' ? 'Gozy Family' : p.name
  return { name, tokens, km }
}

export const tokensLeft = (s: SubLike): number => Number(s.tokens_remaining ?? s.rides_remaining ?? 0) || 0
export const kmLeft = (s: SubLike): number => Number(s.km_remaining ?? 0) || 0

/**
 * Months with Gozy. Paid months come from the payments (pay); when there is no payment
 * on record for the customer, it is counted from the day he joined to today (or to the
 * day his package ended), in 30-day months, at least 1.
 */
export function withGozy(s: SubLike, today: string, pay?: PayRow | null): { months: number; since: string } | null {
  if (groupOf(s, today) === 'not_started') return null
  const sinceLabel = (d: string) => `${MON[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`
  const paySince = ymd(pay?.since)
  if (pay && pay.months > 0 && paySince) return { months: pay.months, since: sinceLabel(paySince) }
  const start = ymd(s.created_at) ?? ymd(s.package_start)
  if (!start) return null
  const exp = ymd(s.package_expiry)
  const end = exp && exp < today ? exp : today
  const months = Math.max(1, Math.ceil((dayNo(end) - dayNo(start)) / 30))
  return { months, since: sinceLabel(start) }
}

// ─── profile: this week's commute slots (5.6) ────────────────
const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']
const addDays = (d: string, n: number): string => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)).toISOString().slice(0, 10)

/** Monday–Friday of this week; on Saturday and Sunday: of the coming week. */
export function commuteWeek(now: number = Date.now()): { days: string[]; next: boolean } {
  const p = dubaiParts(now)                       // dow: 0 = Sunday … 6 = Saturday
  const weekend = p.dow === 6 || p.dow === 0
  const monday = addDays(p.ymd, p.dow === 0 ? 1 : p.dow === 6 ? 2 : 1 - p.dow)
  return { days: DOW.map((_, i) => addDays(monday, i)), next: weekend }
}

export interface SlotRow { shift: Shift; time: string; days: { label: string; time: string | null }[] }
/** One line per block (Morning / Afternoon / Evening): the usual time, and the days with a ride. Cancelled rides do not count. */
export function slotRows(rides: { scheduled_for: string; status: string }[], days: string[]): SlotRow[] {
  const by: Partial<Record<Shift, Record<string, string>>> = {}
  for (const r of [...rides].sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for))) {
    if (r.status === 'cancelled') continue
    const ms = new Date(r.scheduled_for).getTime()
    if (isNaN(ms)) continue
    const day = dubaiParts(ms).ymd
    if (!days.includes(day)) continue
    const sh = shiftOf(ms)
    if (sh === 'W') continue
    const m = (by[sh] ??= {})
    if (!m[day]) m[day] = hhmm(ms)                // the first ride of the block that day
  }
  return (['M', 'A', 'E'] as Shift[]).filter(sh => by[sh]).map(sh => {
    const m = by[sh]!
    const count: Record<string, number> = {}
    for (const t of Object.values(m)) count[t] = (count[t] ?? 0) + 1
    const time = Object.keys(count).sort((a, b) => count[b] - count[a] || a.localeCompare(b))[0]
    return { shift: sh, time, days: days.map((d, i) => ({ label: DOW[i], time: m[d] ?? null })) }
  })
}

// ─── profile: edit tokens, km and the end date (5.2) ─────────
export interface BalanceWas { tokens: number; km: number; ends: string }
export type BalanceCheck =
  | { ok: false; error: string }
  | { ok: true; changed: boolean; summary: string; patch: { tokens_remaining?: number; km_remaining?: number; package_expiry?: string } }

/** What ops typed → what is saved. Only the fields that changed are written. */
export function checkBalanceEdit(was: BalanceWas, typed: { tokens: string; km: string; ends: string }): BalanceCheck {
  const t = Number(typed.tokens), k = Number(typed.km)
  if (typed.tokens.trim() === '' || !isFinite(t) || t < 0 || t > 999) return { ok: false, error: 'Tokens: a number from 0 to 999' }
  if (Math.round(t * 2) !== t * 2) return { ok: false, error: 'Tokens go in halves: 41, 41.5, 42' }
  if (typed.km.trim() === '' || !isFinite(k) || k < 0 || k > 99999 || !Number.isInteger(k)) return { ok: false, error: 'Km: a whole number from 0 to 99,999' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(typed.ends) || isNaN(new Date(typed.ends + 'T00:00:00Z').getTime())) return { ok: false, error: 'Package ends: pick a date' }
  const patch: { tokens_remaining?: number; km_remaining?: number; package_expiry?: string } = {}
  const parts: string[] = []
  const d = (x: string) => `${x.slice(8, 10)} ${MON[+x.slice(5, 7) - 1]}`
  if (t !== was.tokens)      { patch.tokens_remaining = t;         parts.push(`Tokens ${was.tokens} → ${t}`) }
  if (k !== was.km)          { patch.km_remaining = k;             parts.push(`Km ${was.km} → ${k}`) }
  if (typed.ends !== was.ends) { patch.package_expiry = typed.ends; parts.push(`Ends ${was.ends ? d(was.ends) : '—'} → ${d(typed.ends)}`) }
  return { ok: true, changed: parts.length > 0, summary: parts.join(' · '), patch }
}

// ─── Performance page: customers to call (task 10.3) ─────────
/**
 * Package ends within 7 days (today included), or ended in the last 30 days and was not renewed.
 * Soonest to end first, then the most recently ended. Paid-but-not-activated customers are left out.
 */
export function toCall<T extends SubLike>(subs: T[], today: string): { sub: T; days: number }[] {
  const out: { sub: T; days: number }[] = []
  for (const s of subs) {
    const exp = ymd(s.package_expiry)
    if (!exp || notActivated(s)) continue
    const days = dayNo(exp) - dayNo(today)          // 0 = ends today, −3 = ended 3 days ago
    if (days <= 7 && days >= -30) out.push({ sub: s, days })
  }
  return out.sort((a, b) => (a.days >= 0) === (b.days >= 0) ? (a.days >= 0 ? a.days - b.days : b.days - a.days) : a.days >= 0 ? -1 : 1)
}
