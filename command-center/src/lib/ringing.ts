// ============================================================
// GOZY — which driver the system is ringing for a ride with no driver (pure, no database)
// File: gozy-ops/src/lib/ringing.ts   (NEW, 21 Nov 2026 — task 3.3, approved by AK)
//
// The assignment engine (backend) rings drivers by itself: the main driver,
// then the backups, then it hands the ride to ops. It writes one row per ring
// in assignment_offers and stamps bookings.ops_alerted_at when it gives up.
// This file only READS that: it changes nothing about how drivers are rung.
// ============================================================

export interface Offer { booking_id: string; driver_id: string; stage?: string | null; status?: string | null; offered_at?: string | null; expires_at?: string | null }
export interface RingRide { driver_id?: string | null; status?: string | null; ops_alerted_at?: string | null; plan_reason?: string | null }
export type Answer = 'no_answer' | 'said_no'
export type Ring =
  | { kind: 'ringing'; stage: 'main' | 'backup'; drivers: string[]; until: number; before: { driverId: string; answer: Answer }[] }
  | { kind: 'next'; before: { driverId: string; answer: Answer }[] }       // one round ended, the engine has not started the next one yet
  | { kind: 'nobody'; before: { driverId: string; answer: Answer }[] }     // the engine gave up and told ops
  | { kind: 'held' }                                                       // ops took the driver off on the DCM Board (Unassigned)
  | { kind: 'none' }                                                       // nobody is being asked

const WINDOW_MS = 6 * 3600_000        // only the rings of this try: within 6 hours of the newest one
const DONE = ['completed', 'cancelled', 'reset', 'no_show', 'expired', 'failed']
const ms = (v: string | null | undefined): number => { const n = v ? new Date(v).getTime() : NaN; return isFinite(n) ? n : 0 }

/** null = the ride has a driver or is over: nothing to show. */
export function ringOf(ride: RingRide, offers: Offer[], now: number): Ring | null {
  if (ride.driver_id || DONE.includes(String(ride.status ?? '').toLowerCase())) return null
  const newest = Math.max(0, ...offers.map(o => ms(o.offered_at)))
  const recent = offers.filter(o => ms(o.offered_at) >= newest - WINDOW_MS).sort((a, b) => ms(a.offered_at) - ms(b.offered_at))
  const live = recent.filter(o => o.status === 'pending' && ms(o.expires_at) > now)
  const liveIds = [...new Set(live.map(o => o.driver_id))]
  // what each driver answered before (his latest ring), without the ones ringing now
  const last = new Map<string, Answer>()
  for (const o of recent) {
    if (liveIds.includes(o.driver_id)) continue
    if (o.status === 'declined') last.set(o.driver_id, 'said_no')
    else if (o.status === 'expired' || (o.status === 'pending' && ms(o.expires_at) <= now)) last.set(o.driver_id, 'no_answer')
  }
  const before = [...last.entries()].map(([driverId, answer]) => ({ driverId, answer }))
  if (live.length) return { kind: 'ringing', stage: live.some(o => o.stage === 'main') ? 'main' : 'backup', drivers: liveIds, until: Math.max(...live.map(o => ms(o.expires_at))), before }
  if (ride.plan_reason === 'hold') return { kind: 'held' }
  if (ride.ops_alerted_at) return { kind: 'nobody', before }
  if (before.length && now - Math.max(...recent.map(o => ms(o.expires_at))) < 3 * 60_000) return { kind: 'next', before }
  return { kind: 'none' }
}

/** 200 000 ms → "3:20" */
export function clock(msLeft: number): string {
  const s = Math.max(0, Math.ceil(msLeft / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
