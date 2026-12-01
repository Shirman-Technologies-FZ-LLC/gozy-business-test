// ============================================================
// GOZY — COMMUTE SLOTS: which pickup times to offer   (B2, 31 Oct 2026)
// File: apps/api/src/commute/slots.ts   (NEW)
//
// The fixed slots (view commute_slots; 1 Nov 2026: Commute Flex 7 pickup times,
// 06:45 07:45 08:45 · 15:45 · 17:30 18:30 19:30). For a new commute plan:
//   • TO WORK  → the LATEST open slot whose car reaches the office at least
//                10 min (gozy_settings.commute_arrive_early_min) before work starts.
//   • TO HOME  → the FIRST open slot at or after the finish time.
//   • "or" + 2 other open slots next to each time (the nearest ones).
// "Open" = the P2.5 planner can fit the ride into a driver's chain on every
// day of the first week (the same simulation as /api/ops/plan/slot-test;
// writes nothing). Travel time = the cluster drive-time table (evening peak),
// else a distance estimate. No Google call.
// The picking itself is pure (pickTimes / timeRows) so it is unit-tested.
//
// B3.10 CHAIN FIT (AK, 1 Nov 2026): among the slots that fit the work times
// (to work: up to 1 hour earlier than the latest fitting slot; to home: up to
// 1 hour later than the first slot after work) the one with the LEAST empty
// driving wins — the minutes the driver drives empty from his previous
// drop-off (or his base) to this pickup, from the same planner simulation.
// Less than 10 minutes better than the slot nearest the work time → the
// nearest one stays. Same for the onboarding card, the Saturday card and Edit.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { loadDay, planWith, loadPlanConfig, clusterMinutes, type PlanRide } from '../dispatch/commutePlanner'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

// Commute Flex pickup times (AK, 1 Nov 2026 — SQL 10). Used only when the view can't be read.
export const DEFAULT_SLOTS = ['06:45', '07:45', '08:45', '15:45', '17:30', '18:30', '19:30']

export const toMin = (hhmm: string): number => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m }
export const toHHMM = (min: number): string => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`
/** "07:30" → "07:30 AM", "18:30" → "06:30 PM" (the card's style). */
export function ampm(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** The active slots (view commute_slots), earliest first. Falls back to DEFAULT_SLOTS. */
export async function commuteSlots(): Promise<string[]> {
  try {
    const r = rowsOf(await db.execute(sql`select label from commute_slots order by slot_time`)).map((x: any) => String(x.label))
    const ok = r.filter(s => /^\d{2}:\d{2}$/.test(s))
    return ok.length ? ok : DEFAULT_SLOTS
  } catch { return DEFAULT_SLOTS }
}

// ── pure picking ─────────────────────────────────────────────
export interface PickInput {
  slots: string[]            // all active slots
  openW: string[]            // open for the ride to work
  openH: string[]            // open for the ride home
  workStart: string          // "09:00"
  workFinish: string         // "18:00"
  travelMin: number          // home → office
  earlyMin: number           // arrive this many minutes before work starts
  emptyW?: Record<string, number>   // B3.10: average empty driving (min) before this pickup, per slot
  emptyH?: Record<string, number>
}
export const CHAIN_WINDOW_MIN = 60   // candidates: up to 1 hour from the slot nearest the work time
export const CHAIN_GAIN_MIN = 10     // a slot must save at least this much empty driving to win

/** B3.10: the slot with the least empty driving among the candidates; the nearest one unless another saves ≥ 10 min. */
export function chainPick(nearest: string, candidates: string[], empty?: Record<string, number>): string {
  if (!empty || empty[nearest] == null) return nearest
  let best = nearest
  for (const c of candidates) {
    if (empty[c] == null) continue
    if (empty[c] < empty[best] || (empty[c] === empty[best] && Math.abs(toMin(c) - toMin(nearest)) < Math.abs(toMin(best) - toMin(nearest)))) best = c
  }
  return empty[nearest] - empty[best] >= CHAIN_GAIN_MIN ? best : nearest
}
export interface Picked { w: string; h: string; altsW: string[]; altsH: string[] }

/** Recommended times + 2 alternatives each. Never returns a home time ≤ the work time. */
export function pickTimes(p: PickInput): Picked {
  const start = toMin(p.workStart), finish = toMin(p.workFinish)
  const openW = p.openW.length ? p.openW : p.slots          // nothing open → never block: all slots (the planner alerts ops)
  const openH = p.openH.length ? p.openH : p.slots
  const fitsW = (s: string) => toMin(s) + p.travelMin + p.earlyMin <= start
  // to work: latest fitting slot; none fits → the earliest open one (closest to fitting)
  const wFit = openW.filter(fitsW)
  let w = wFit.length ? wFit[wFit.length - 1] : openW[0]
  if (wFit.length) w = chainPick(w, wFit.filter(s => toMin(s) >= toMin(w) - CHAIN_WINDOW_MIN), p.emptyW)   // B3.10
  // to home: first slot at/after the finish, and after the work ride; none → the latest open one after the work ride
  const after = openH.filter(s => toMin(s) > toMin(w))
  const hFit = after.filter(s => toMin(s) >= finish)
  let h = hFit.length ? hFit[0] : (after.length ? after[after.length - 1] : openH[openH.length - 1])
  if (hFit.length) h = chainPick(h, hFit.filter(s => toMin(s) <= toMin(h) + CHAIN_WINDOW_MIN), p.emptyH)   // B3.10
  return { w, h, altsW: altsFor(w, openW, 'w', p, h), altsH: altsFor(h, openH, 'h', p, w) }
}

/** The 2 nearest other open slots, the "safe side" first (earlier for work, later for home). */
export function altsFor(cur: string, open: string[], leg: 'w' | 'h', p: Omit<PickInput, 'openW' | 'openH' | 'slots'>, other: string): string[] {
  const c = toMin(cur)
  const pool = open.filter(s => s !== cur && (leg === 'w' ? toMin(s) < toMin(other) : toMin(s) > toMin(other)))
  const safe = pool.filter(s => leg === 'w' ? toMin(s) < c : toMin(s) > c).sort((a, b) => Math.abs(toMin(a) - c) - Math.abs(toMin(b) - c))
  const rest = pool.filter(s => !safe.includes(s)).sort((a, b) => Math.abs(toMin(a) - c) - Math.abs(toMin(b) - c))
  const out = [...safe, ...rest].slice(0, 2)
  return out.sort((a, b) => Math.abs(toMin(a) - c) - Math.abs(toMin(b) - c) || toMin(a) - toMin(b))   // card order: nearest first (08:00 → 07:30, 07:00)
}

export interface TimeRow { leg: 'w' | 'h'; time: string; now: boolean; note: string }
/** The "Pickup times" list: morning rows that reach the office before work, evening rows at/after the finish
 *  (fallback: the nearest few), the current ones always in, max 10 rows. */
export function timeRows(p: PickInput, curW: string, curH: string, alts: { w?: string[]; h?: string[] } = {}, legs: { w?: boolean; h?: boolean } = {}): TimeRow[] {
  const start = toMin(p.workStart), finish = toMin(p.workFinish)
  const openW = (p.openW.length ? p.openW : p.slots).filter(s => toMin(s) < toMin(curH))
  const openH = (p.openH.length ? p.openH : p.slots).filter(s => toMin(s) > toMin(curW))
  let mw = openW.filter(s => toMin(s) + p.travelMin <= start).slice(-5)
  if (!mw.length) mw = openW.slice(0, 3)
  let eh = openH.filter(s => toMin(s) >= finish).slice(0, 5)
  if (!eh.length) eh = openH.slice(-3)
  // the card's own "or" times are always in the list too
  for (const t of [curW, ...(alts.w ?? [])]) if (!mw.includes(t) && toMin(t) < toMin(curH)) mw = [...mw, t]
  for (const t of [curH, ...(alts.h ?? [])]) if (!eh.includes(t) && toMin(t) > toMin(curW)) eh = [...eh, t]
  mw.sort((a, b) => toMin(a) - toMin(b)); eh.sort((a, b) => toMin(a) - toMin(b))
  if (legs.w === false) mw = []          // a ride the customer removed is not offered
  if (legs.h === false) eh = []
  const rows: TimeRow[] = [
    ...mw.map(s => ({ leg: 'w' as const, time: s, now: s === curW, note: `Arrive office ~${ampm(toHHMM(toMin(s) + p.travelMin))}` })),
    ...eh.map(s => ({ leg: 'h' as const, time: s, now: s === curH, note: 'Leave office' })),
  ]
  // keep the current ones when trimming to WhatsApp's 10 rows
  while (rows.length > 10) {
    const nW = rows.filter(r => r.leg === 'w').length, nH = rows.length - nW
    // morning: drop the EARLIEST spare row; evening: drop the LATEST spare row
    const keep = (r: TimeRow) => r.now || (alts[r.leg] ?? []).includes(r.time)   // the card's times stay
    const i = nW >= nH ? rows.findIndex(r => r.leg === 'w' && !keep(r))
                       : rows.map(r => r.leg === 'h' && !keep(r)).lastIndexOf(true)
    if (i < 0) break
    rows.splice(i, 1)
  }
  return rows
}

/** The slot nearest to a wished time (ties: earlier for work, later for home). */
export function nearestSlot(wish: string, open: string[], leg: 'w' | 'h'): string | null {
  if (!open.length || !/^\d{1,2}:\d{2}$/.test(wish)) return null
  const t = toMin(wish.padStart(5, '0'))
  return [...open].sort((a, b) => {
    const d = Math.abs(toMin(a) - t) - Math.abs(toMin(b) - t)
    if (d) return d
    return leg === 'w' ? toMin(a) - toMin(b) : toMin(b) - toMin(a)
  })[0]
}

// ── travel + distance ────────────────────────────────────────
export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371, r = (x: number) => x * Math.PI / 180
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

/** Home → office minutes: cluster table (evening peak) when both clusters are known, else distance × 1.3 at 30 km/h + 5. */
export async function travelMinutes(home: { cluster_id?: number | null; lat: number; lng: number }, office: { cluster_id?: number | null; lat: number; lng: number }): Promise<number> {
  if (home.cluster_id != null && office.cluster_id != null) {
    try {
      const r = rowsOf(await db.execute(sql`
        select coalesce(mins_evening_peak, mins_normal) as m from gozy_cluster_distances
         where from_cluster_id = ${home.cluster_id}::int and to_cluster_id = ${office.cluster_id}::int limit 1`))[0]
      const m = Number(r?.m)
      if (Number.isFinite(m) && m > 0) return Math.round(m)
    } catch { /* fall through */ }
  }
  const km = haversineKm(home, office) * 1.3
  return Math.max(10, Math.round(km / 30 * 60) + 5)
}

// ── which slots are open (driver supply, P2.5 simulation) ───
/** The dates of the plan's first week (each plan weekday once, from startYMD). */
export function firstWeekDates(startYMD: string, days: number[]): string[] {
  const out: string[] = []
  const base = new Date(`${startYMD}T12:00:00Z`)
  for (let i = 0; i < 7; i++) {
    const d = new Date(base.getTime() + i * 86400_000)
    if (days.includes(d.getUTCDay())) out.push(d.toISOString().slice(0, 10))
  }
  return out
}

/**
 * For each slot: can a driver take this customer's ride to work / home on every day of the
 * first week? Same simulation as the planner's slot test; writes nothing. Any failure → null
 * (the caller then offers every slot — onboarding never stops on a planner problem).
 */
/** AK 20 Nov (D8): the commute card no longer checks whether drivers are busy. The customer's times are accepted
 *  (latest slot that reaches work 10 min early · first slot at/after the finish); the Command Center arranges drivers.
 *  false = openSlots is not used by the commute cards (kept for the planner / later). */
export const BUSY_CHECK = false

export async function openSlots(o: {
  subscriberId: string; slots: string[]; dates: string[]
  homeCluster: number | null; officeCluster: number | null
  team?: { main: string | null; backup1: string | null; backup2: string | null }
  // T12: rides 3+ (their own clusters) and, when rides 1 / 2 are not home ↔ office, their clusters
  legs?: Array<{ key: string; fromCluster: number | null; toCluster: number | null }>
  endsW?: { fromCluster: number | null; toCluster: number | null }
  endsH?: { fromCluster: number | null; toCluster: number | null }
}): Promise<{ w: string[]; h: string[]; emptyW?: Record<string, number>; emptyH?: Record<string, number>; more?: Record<string, { open: string[]; empty: Record<string, number> }> } | null> {
  try {
    if (!o.dates.length) return null
    const cfg = await loadPlanConfig()                           // DCM: the same planner (v1 or v2) that will place the ride
    const mins = await clusterMinutes()
    const legs: Array<{ key: string; from: number | null; to: number | null }> = [
      { key: 'w', from: o.endsW?.fromCluster ?? o.homeCluster, to: o.endsW?.toCluster ?? o.officeCluster },
      { key: 'h', from: o.endsH?.fromCluster ?? o.officeCluster, to: o.endsH?.toCluster ?? o.homeCluster },
      ...(o.legs ?? []).map(l => ({ key: l.key, from: l.fromCluster, to: l.toCluster })),
    ]
    const ok: Record<string, Set<string>> = {}
    // B3.10: empty driving before the pickup, summed over the days (unknown on any day → no score for that slot)
    const sum: Record<string, Record<string, number | null>> = {}
    for (const l of legs) { ok[l.key] = new Set(o.slots); sum[l.key] = {} }
    for (const day of o.dates) {
      const { rides, drivers } = await loadDay(day)
      if (!drivers.some(d => !d.off)) return null                 // nobody works that day: no signal, offer all
      const mine = rides.filter(r => r.subscriberId !== o.subscriberId)
      for (const slot of o.slots) {
        for (const l of legs) {
          const set = ok[l.key]
          if (!set.has(slot)) continue
          const v: PlanRide = {
            id: 'virtual', subscriberId: o.subscriberId, at: new Date(`${day}T${slot}:00+04:00`).getTime(),
            fromCluster: l.from, toCluster: l.to,
            driverId: null, fixed: false,
            mainDriverId: o.team?.main ?? null, backup1Id: o.team?.backup1 ?? null, backup2Id: o.team?.backup2 ?? null,
          }
          const res = planWith(cfg, [...mine, v], drivers, mins).find(a => a.rideId === 'virtual')
          if (!res?.driverId) { set.delete(slot); continue }
          const prev = sum[l.key][slot]
          sum[l.key][slot] = prev === null || res.emptyMin == null ? null : (prev ?? 0) + res.emptyMin
        }
      }
    }
    const avg = (key: string) => {
      const out: Record<string, number> = {}
      for (const s of o.slots) { const v = sum[key][s]; if (ok[key].has(s) && v != null) out[s] = Math.round(v / o.dates.length) }
      return out
    }
    const openOf = (key: string) => o.slots.filter(s => ok[key].has(s))
    const more: Record<string, { open: string[]; empty: Record<string, number> }> = {}
    for (const l of o.legs ?? []) more[l.key] = { open: openOf(l.key), empty: avg(l.key) }
    return { w: openOf('w'), h: openOf('h'), emptyW: avg('w'), emptyH: avg('h'), ...(o.legs?.length ? { more } : {}) }
  } catch (e: any) {
    console.warn('[commute] slot check failed (offering every slot):', e?.message)
    return null
  }
}
