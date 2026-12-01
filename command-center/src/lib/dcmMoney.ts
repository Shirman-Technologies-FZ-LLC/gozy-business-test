// ============================================================
// GOZY — DCM MONEY: driver earnings and Gozy margin (pure, no database)
// File: gozy-ops/src/lib/dcmMoney.ts   (NEW, 12 Nov 2026)
//
// Saad's rate card (all numbers are gozy_settings, changed in Settings):
//   after fee = ride rate × (1 − service fee)      always the driver's
//   reward    = ride rate × reward %               only in a month with no missed ride
//   margin    = revenue − (after fee + reward) − RTA fee
// ============================================================

import type { Shift } from './dcmRules'
import { SHIFT_WINDOW } from './dcmRules'

export const WEEKS_PER_MONTH = 4.33
export const SHIFTS: Shift[] = ['M', 'A', 'E', 'W']

export interface Money {
  revenue: number                 // AED a trip
  rta: number                     // AED a trip
  feePct: number                  // service fee on the ride rate, 0..1
  rewardPct: number               // completion reward on the ride rate, 0..1
  missedAllowed: number           // missed rides in a month that still earn the reward
  rate: Record<Shift, number>     // driver ride rate per block
  weekendRidesPerBlock: number
  kmPoolPerRide: number
  kmExcessAed: number
  maxDayHours: number             // colour only: a longer day is shown red
  targetLo: number                // slots filled, target band (percent)
  targetHi: number
}
export const DEFAULT_MONEY: Money = {
  revenue: 55, rta: 5, feePct: 0.5, rewardPct: 0.2, missedAllowed: 0,
  rate: { M: 44.29, A: 48.57, E: 58.57, W: 50 },
  weekendRidesPerBlock: 1.5, kmPoolPerRide: 20, kmExcessAed: 2, targetLo: 80, targetHi: 90, maxDayHours: 8,
}
export function moneyFromSettings(s: Record<string, string | undefined>): Money {
  const n = (k: string, d: number) => { const v = Number(s[k]); return s[k] != null && s[k] !== '' && isFinite(v) && v >= 0 ? v : d }
  const D = DEFAULT_MONEY
  return {
    revenue: n('trip_revenue_aed', D.revenue), rta: n('rta_fee_aed', D.rta),
    feePct: n('pilot_fee_pct', D.feePct * 100) / 100, rewardPct: n('pilot_reward_pct', D.rewardPct * 100) / 100,
    missedAllowed: n('pilot_missed_allowed', D.missedAllowed),
    rate: { M: n('pilot_rate_m', D.rate.M), A: n('pilot_rate_a', D.rate.A), E: n('pilot_rate_e', D.rate.E), W: n('pilot_rate_w', D.rate.W) },
    weekendRidesPerBlock: n('weekend_rides_per_block', D.weekendRidesPerBlock),
    kmPoolPerRide: n('km_pool_per_ride', D.kmPoolPerRide), kmExcessAed: n('km_excess_aed', D.kmExcessAed),
    targetLo: n('slots_filled_target_lo', D.targetLo), targetHi: n('slots_filled_target_hi', D.targetHi),
    maxDayHours: n('max_day_hours', D.maxDayHours),
  }
}

export interface RateLine { shift: Shift; rate: number; fee: number; afterFee: number; reward: number; pilotTotal: number; margin: number; marginPct: number }
/** One ride, per block. */
export function rateCard(m: Money): RateLine[] {
  return SHIFTS.map(shift => {
    const rate = m.rate[shift]
    const fee = rate * m.feePct, afterFee = rate - fee, reward = rate * m.rewardPct, pilotTotal = afterFee + reward
    const margin = m.revenue - pilotTotal - m.rta
    return { shift, rate, fee, afterFee, reward, pilotTotal, margin, marginPct: m.revenue > 0 ? margin / m.revenue : 0 }
  })
}

export type RidesByShift = Record<Shift, number>
export const noRides = (): RidesByShift => ({ M: 0, A: 0, E: 0, W: 0 })

export interface StatementLine { shift: Shift; rides: number; rate: number; gross: number; fee: number; afterFee: number; reward: number; total: number }
export interface Statement {
  lines: StatementLine[]
  rides: number; gross: number; fee: number; afterFee: number; reward: number
  rewardEarned: boolean           // no more missed rides than allowed
  estimated: number               // after fee + reward (what he earns with no missed ride)
  paid: number                    // after fee + reward if earned + km excess pay
  kmPool: number; kmExcess: number; kmExcessPay: number
  revenue: number; rtaTotal: number; margin: number     // Gozy, on his rides
}
/** A driver's month. rides = rides a month per block (already × 4.33 for a projection). */
export function statement(m: Money, ridesIn: RidesByShift, o: { missed?: number; swapsWeekly?: boolean; passengerKm?: number } = {}): Statement {
  const rides = { ...ridesIn }
  if (o.swapsWeekly) { const half = (rides.M + rides.E) / 2; rides.M = half; rides.E = half }   // mornings one week, evenings the next
  const lines: StatementLine[] = SHIFTS.map(shift => {
    const rate = m.rate[shift], n = rides[shift], gross = n * rate
    const fee = gross * m.feePct, reward = gross * m.rewardPct
    return { shift, rides: n, rate, gross, fee, afterFee: gross - fee, reward, total: gross - fee + reward }
  })
  const sum = (f: (l: StatementLine) => number) => lines.reduce((a, l) => a + f(l), 0)
  const total = sum(l => l.rides), gross = sum(l => l.gross), fee = sum(l => l.fee), afterFee = gross - fee, reward = sum(l => l.reward)
  const rewardEarned = (o.missed ?? 0) <= m.missedAllowed
  const kmPool = total * m.kmPoolPerRide
  const kmExcess = Math.max(0, (o.passengerKm ?? 0) - kmPool)
  const kmExcessPay = kmExcess * m.kmExcessAed
  const paid = afterFee + (rewardEarned ? reward : 0) + kmExcessPay
  const revenue = total * m.revenue, rtaTotal = total * m.rta
  return { lines, rides: total, gross, fee, afterFee, reward, rewardEarned, estimated: afterFee + reward, paid, kmPool, kmExcess, kmExcessPay, revenue, rtaTotal, margin: revenue - paid - rtaTotal }
}

/** Hours a month from the blocks a driver accepted in one week. */
export function monthHours(weekShifts: Shift[]): number {
  return weekShifts.reduce((h, s) => h + SHIFT_WINDOW[s].hours, 0) * WEEKS_PER_MONTH
}
/** "Every accepted slot booked": rides a month from the accepted blocks of one week. */
export function fullRides(m: Money, weekShifts: Shift[]): RidesByShift {
  const r = noRides()
  for (const s of weekShifts) r[s] += (s === 'W' ? m.weekendRidesPerBlock : 3) * WEEKS_PER_MONTH
  return r
}

export const aed = (n: number, digits = 0): string =>
  (isFinite(n) ? n : 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
export const aedK = (n: number): string => `AED ${(n / 1000).toFixed(1)}k`
