// ============================================================
// GOZY — COMMUTE FLEX: which days take on-demand rides   (B3 step 5, AK 1 Nov 2026)
// File: apps/api/src/commute/rules.ts   (NEW)
//
//   • Commute Flex: Mon – Fri are for the commute. Any other ride on a weekday
//     (today or later) is NOT booked — CODE refuses it, never the AI:
//     "Sorry, on weekdays gozy is reserved for your commute 🚗 You're welcome
//      to book any ride on weekends and public holidays 🙏"
//   • Saturday, Sunday and public holidays (public_holidays): rides as today.
//   • A new member whose package has not started yet: no ride before the start
//     (a member who already rode — e.g. a renewal waiting — is never stopped here).
// Dubai dates. A failed read never blocks a ride.
//
// T2 (AK, 2 Nov 2026): one rules text for gozy (COMMUTE_RULES / ANY_DAY_RULES), given to
// EVERY Commute Flex member from day one (with or without a commute plan).
// subscribers.any_day_rides = true (SQL 13) → this account skips BOTH rules: any
// ride, any day — booked, sent to the driver app and charged as usual.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { COMMUTE_PLAN_KEY } from './plan'
import { dowOf, holidaysBetween } from './week'
import * as T from './texts'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

export interface DayBlock { reason: 'commute_weekday' | 'before_start'; message: string }

/** The pure rule: weekday (Mon–Fri) and not a holiday → refused. */
export function isCommuteWeekday(ymd: string, holidays: Set<string>): boolean {
  const d = dowOf(ymd)
  return d >= 1 && d <= 5 && !holidays.has(ymd)
}

/** null = allowed. dates = the Dubai days of the ride(s) (YYYY-MM-DD). */
export async function commuteDayBlock(subscriberId: string, dates: string[]): Promise<DayBlock | null> {
  const days = dates.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
  if (!days.length) return null
  try {
    const s = rowsOf(await db.execute(sql`
      select p.plan_key, to_char(s.package_start, 'YYYY-MM-DD') as start, s.any_day_rides
        from subscribers s left join packages p on p.id = s.package_id where s.id = ${subscriberId}::uuid limit 1`))[0]
    if (!s || s.plan_key !== COMMUTE_PLAN_KEY) return null
    if (s.any_day_rides === true) return null   // T2: "any ride, any day" account
    const first = [...days].sort()[0]
    if (s.start && first < s.start) {
      const rode = rowsOf(await db.execute(sql`
        select 1 from bookings where subscriber_id = ${subscriberId}::uuid and status = 'completed' limit 1`)).length > 0
      if (!rode) return { reason: 'before_start', message: T.BEFORE_START(String(s.start)) }
    }
    const sorted = [...days].sort()
    const hol = await holidaysBetween(sorted[0], sorted[sorted.length - 1])
    if (days.some(d => isCommuteWeekday(d, hol))) return { reason: 'commute_weekday', message: T.WEEKDAY_REFUSAL }
    return null
  } catch (e: any) {
    console.warn('[rules] commute day check failed (allowing):', e?.message)
    return null
  }
}

/** A routine's weekdays (0=Sun … 6=Sat) — any Mon–Fri day is refused (holidays move, so no exception here). */
export async function commuteRoutineBlock(subscriberId: string, daysOfWeek: number[]): Promise<DayBlock | null> {
  try {
    const s = rowsOf(await db.execute(sql`
      select p.plan_key, s.any_day_rides from subscribers s left join packages p on p.id = s.package_id where s.id = ${subscriberId}::uuid limit 1`))[0]
    if (!s || s.plan_key !== COMMUTE_PLAN_KEY) return null
    if (s.any_day_rides === true) return null   // T2: "any ride, any day" account
    return daysOfWeek.some(d => Number(d) >= 1 && Number(d) <= 5) ? { reason: 'commute_weekday', message: T.WEEKDAY_REFUSAL } : null
  } catch (e: any) {
    console.warn('[rules] commute routine check failed (allowing):', e?.message)
    return null
  }
}

// ── T2: what gozy is told (one source, every Commute Flex member, from day one) ──

/** The Commute Flex rules as gozy must explain them. Code (above) enforces the same rules. */
export const COMMUTE_RULES = `COMMUTE FLEX RULES (this member, from day one — with or without a commute plan):
- Monday to Friday are for the weekly plan only (the rides on their plan card — home → office and back, with stops, or any other saved places, T12). Every weekday ride goes INTO the plan (plan_commute), never as a separate booking.
- Any other ride on a weekday (Mon–Fri) is NOT available. If they ask for one, still use the booking tools as usual: CODE refuses it with the exact words. If they only ASK whether they can, answer: "${T.WEEKDAY_REFUSAL}" and offer a weekend ride.
- Saturday, Sunday and public holidays: any ride, booked as usual.
- No ride before the package start date (code checks it).
- NEVER say on-demand rides are available on weekdays, "anytime" or "any day".`

/** For an account with the "any ride, any day" switch on. */
export const ANY_DAY_RULES = `ANY-DAY ACCOUNT (Commute Flex with the "any ride, any day" switch): this member may book ANY ride on ANY day — Monday to Friday too, and before the package start date. Book on-demand rides and schedules as usual (tokens and km as usual). The commute plan works as usual. Never tell this member that weekdays are reserved for the commute.`

/** Commute Flex member? + the switch. null = not Commute Flex (or the read failed → no rules text added). */
export async function commuteRulesFor(subscriberId: string): Promise<{ anyDay: boolean } | null> {
  try {
    const s = rowsOf(await db.execute(sql`
      select p.plan_key, s.any_day_rides from subscribers s left join packages p on p.id = s.package_id where s.id = ${subscriberId}::uuid limit 1`))[0]
    if (!s || s.plan_key !== COMMUTE_PLAN_KEY) return null
    return { anyDay: s.any_day_rides === true }
  } catch (e: any) {
    console.warn('[rules] commute rules read failed:', e?.message)
    return null
  }
}
