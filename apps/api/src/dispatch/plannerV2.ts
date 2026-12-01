// ============================================================
// GOZY — DCM PLANNER v2 (pure): familiar face first, then the closest driver after each drop-off
// File: apps/api/src/dispatch/plannerV2.ts   (NEW, 12 Nov 2026)
//
// Used only when gozy_settings.planner_version = 2 (commutePlanner.ts picks v1 or v2).
// Same input and output as planDay(), so the slot check for new customers, the ops
// slot test and the 30-minute tick all follow the same rules.
//
// THE PLAN AS IT STANDS IS THE STARTING POINT. Every ride that has a driver sits on his chain.
// Rides are then looked at in time order, and a ride only leaves its driver when he can no
// longer do it — or, if he can only do it a few minutes late, when another driver can do it on time.
// So running the planner again on its own result changes nothing (no shuffling, no extra pushes).
//
// Never moved: a ride confirmed by the driver / placed by ops / under way / on-demand ("fixed").
//   Filters (dcmRules.fitsChain + here):  on this block that weekday (once his shifts are entered) · not off · did not decline ·
//     no other ride in that slot · at the door in time from his previous drop-off · his later
//     rides not made worse than they are today · at most N different drivers per customer a week.
//     (No limit on hours a day — AK, 12 Nov 2026. A long day is only coloured red on the Board.)
//   Order for a ride:
//     1. the driver who has it now, on time                                   → kept
//     2. familiar faces, on time: main driver → crew (same ride last week first, then who drove
//        the customer most in the last weeks) → the two stored backups
//     3. slot by slot: of all (free ride, driver) pairs the shortest empty drive from his
//        previous drop-off wins, then the next shortest, …                    → nearest
//     4. nobody can be on time: the driver who has it now, up to lateMaxMin after the slot → kept;
//        else the same order as 2 and 3, allowing up to lateMaxMin
//     5. still nobody: the closest driver even if he is one face too many
//     6. a last look: a ride that ended a little late gets an on-time driver if one has appeared meanwhile
//     7. nobody at all: none (ops see it red on the Board, and get one alert)
// ============================================================

import type { PlanRide, PlanDriver, Minutes, Assignment } from './commutePlanner'
import { fitsChain, evalChain, shiftOf, inRange, type ChainRide, type Drive, type FitMode, type Rules } from './dcmRules'

const UNKNOWN_BASE_MIN = 30     // a driver with no base area and no earlier ride: assume half an hour away

export function planDayV2(rides: PlanRide[], drivers: PlanDriver[], mins: Minutes, rules: Rules): Assignment[] {
  const byId = new Map(drivers.map(d => [d.id, d]))
  const sorted = [...rides].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const isFixed = (r: PlanRide) => !!(r.fixed && r.driverId)
  const link = (r: PlanRide): ChainRide<number> => ({ id: r.id, at: r.at, from: r.fromCluster, to: r.toCluster, stops: r.stops ?? 0, noHours: r.commute === false })
  const drive: Drive<number> = (a, b) => mins(a, b)

  // chains: the plan as it stands — every ride that has a (known) driver is on his chain
  const chains = new Map<string, ChainRide<number>[]>(drivers.map(d => [d.id, []]))
  const home = new Map<string, string>()                            // ride → the driver whose chain it is on right now
  // faces per customer this week: the other days (from the database) + today's chains
  const other = new Map<string, Set<string>>()
  const today = new Map<string, Map<string, number>>()
  for (const r of sorted) { const s = other.get(r.subscriberId) ?? new Set<string>(); for (const id of r.weekFaces ?? []) s.add(id); other.set(r.subscriberId, s) }
  const faceAdd = (sub: string, id: string): void => { const m = today.get(sub) ?? new Map<string, number>(); m.set(id, (m.get(id) ?? 0) + 1); today.set(sub, m) }
  const faceDrop = (sub: string, id: string): void => { const m = today.get(sub); if (!m) return; const n = (m.get(id) ?? 0) - 1; if (n > 0) m.set(id, n); else m.delete(id) }
  const hasFace = (sub: string, id: string): boolean => !!other.get(sub)?.has(id) || !!today.get(sub)?.has(id)
  const faceCount = (sub: string): number => { const s = new Set(other.get(sub) ?? []); for (const id of today.get(sub)?.keys() ?? []) s.add(id); return s.size }
  const put = (r: PlanRide, id: string): void => { chains.get(id)!.push(link(r)); home.set(r.id, id); faceAdd(r.subscriberId, id) }
  const lift = (r: PlanRide): void => {
    const id = home.get(r.id); if (!id) return
    const c = chains.get(id)!; const i = c.findIndex(s => s.id === r.id); if (i >= 0) c.splice(i, 1)
    home.delete(r.id); faceDrop(r.subscriberId, id)
  }
  // A ride the planner already said nobody can take keeps its old driver in the database only so that it is
  // never silently empty ("ghost"). It holds no place on his chain: he is simply asked first when its turn comes.
  const ghost = (r: PlanRide): boolean => !!r.ghost && !isFixed(r)
  for (const r of sorted) if (r.driverId && chains.has(r.driverId) && !ghost(r)) put(r, r.driverId)

  const done = new Map<string, Assignment>()
  /** Where he comes from for ride r and how far that is. */
  const approach = (id: string, r: PlanRide): { before: number | null; empty: number | null; dist: number } => {
    const chain = chains.get(id)!
    const step = evalChain([...chain.filter(x => x.id !== r.id), link(r)], drive, rules).find(s => s.id === r.id)!
    const base = byId.get(id)?.baseCluster ?? null
    if (!step.first) {
      let prev: ChainRide<number> | null = null
      for (const s of chain) if (s.id !== r.id && s.at < r.at && (!prev || s.at > prev.at)) prev = s
      return { before: prev?.to ?? null, empty: step.emptyMin, dist: step.emptyMin }
    }
    const empty = base != null && r.fromCluster != null ? mins(base, r.fromCluster) : null
    return { before: base, empty, dist: empty ?? UNKNOWN_BASE_MIN }
  }
  const ok = (id: string | null | undefined, r: PlanRide, mode: FitMode, newFaceOk: boolean): id is string => {
    if (!id) return false
    const d = byId.get(id); if (!d || d.off) return false
    if (r.declined?.includes(id)) return false
    if (d.shifts != null && !d.shifts.includes(shiftOf(r.at))) return false      // his shifts are entered and this block is not one of them
    if (d.shifts != null && !inRange(d.weekend, r.at)) return false               // Sat / Sun: outside his time range
    if (!newFaceOk) {
      const known = id === r.mainDriverId || id === r.driverId             // the main driver and the driver who has it are never "one too many"
      if (!known && !hasFace(r.subscriberId, id) && faceCount(r.subscriberId) >= rules.maxFaces) return false
    }
    return fitsChain(chains.get(id)!, link(r), drive, rules, mode)
  }
  /** Write down who drives r. If r is not on his chain yet, it is put there (and taken off its old one). */
  const settle = (r: PlanRide, id: string, reason: Assignment['reason']): void => {
    const a = approach(id, r)
    if (home.get(r.id) !== id) { lift(r); put(r, id) }
    const st = evalChain(chains.get(id)!, drive, rules).find(s => s.id === r.id)
    done.set(r.id, { rideId: r.id, driverId: id, reason, changed: id !== r.driverId, beforeCluster: a.before, emptyMin: a.empty,
                     lateMin: st && isFinite(st.lateness) && st.lateness > 0 ? Math.round(st.lateness) : 0 })
  }
  /** main → crew → the two stored backups (never the driver who has it now: that is asked separately). */
  const familiar = (r: PlanRide, mode: FitMode): boolean => {
    const cur = home.get(r.id)
    const tryOne = (id: string | null | undefined, reason: Assignment['reason']): boolean => {
      if (!id || id === cur || !ok(id, r, mode, false)) return false
      settle(r, id, reason); return true
    }
    if (ghost(r) && tryOne(r.driverId, 'kept')) return true
    if (tryOne(r.mainDriverId, 'main')) return true
    for (const id of r.crew ?? []) if (tryOne(id, 'crew')) return true
    return tryOne(r.backup1Id, 'backup1') || tryOne(r.backup2Id, 'backup2')
  }
  /** Driver first: within one slot, the shortest empty drive wins, then the next, … */
  const closest = (group: PlanRide[], mode: FitMode, newFaceOk: boolean): PlanRide[] => {
    let left = [...group]
    for (;;) {
      let best: { r: PlanRide; id: string; dist: number; load: number } | null = null
      for (const r of left) for (const d of drivers) {
        if (d.id === home.get(r.id) || !ok(d.id, r, mode, newFaceOk)) continue
        const c = { r, id: d.id, dist: approach(d.id, r).dist, load: chains.get(d.id)!.length }
        if (!best || c.dist < best.dist || (c.dist === best.dist && (c.load < best.load || (c.load === best.load && (c.r.id + c.id) < (best.r.id + best.id))))) best = c
      }
      if (!best) return left
      settle(best.r, best.id, 'nearest')
      left = left.filter(x => x.id !== best!.r.id)
    }
  }
  const bySlot = (list: PlanRide[]): PlanRide[][] => {
    const m = new Map<number, PlanRide[]>()
    for (const r of list) { const a = m.get(r.at) ?? []; a.push(r); m.set(r.at, a) }
    return [...m.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1])
  }

  // 1 + 2. In time order: can the driver who has it keep it on time? Else a familiar face on time.
  //        A ride its driver can only do a little late stays on his chain for now (nobody takes its place).
  let pending: PlanRide[] = []
  for (const r of sorted) {
    if (isFixed(r)) continue
    const cur = home.get(r.id)
    if (cur && ok(cur, r, 'green', false)) { settle(r, cur, 'kept'); continue }
    if (cur && !ok(cur, r, 'amber', false)) lift(r)               // he cannot do it at all any more
    if (!familiar(r, 'green')) pending.push(r)
  }
  /** Steps 3–5 for the rides that still have no settled driver. */
  const place = (): void => {
    // 3. the closest driver, on time
    pending = bySlot(pending).flatMap(g => closest(g, 'green', false))
    // 4. nobody on time → the driver who has it keeps it a little late; else familiar, then closest, a little late
    pending = pending.filter(r => { const cur = home.get(r.id); if (cur) { settle(r, cur, 'kept'); return false } return !familiar(r, 'amber') })
    pending = bySlot(pending).flatMap(g => closest(g, 'amber', false))
    // 5. one face too many is better than no driver
    pending = bySlot(pending).flatMap(g => closest(g, 'green', true))
    pending = bySlot(pending).flatMap(g => closest(g, 'amber', true))
  }
  place()

  // 6. Last look: a ride that ended a little late (or tight) may have an on-time driver now — the
  //    faces of the week changed while the others were placed. Take it; and if that freed a driver,
  //    the rides that had nobody get one more try. So the next run finds nothing left to improve.
  const onTime = (r: PlanRide): boolean => {
    const id = home.get(r.id); if (!id) return true
    const st = evalChain(chains.get(id)!, drive, rules).find(s => s.id === r.id)
    return !st || st.arrive == null || st.lateness <= -rules.earlyMin
  }
  for (let round = 0; round < 3; round++) {
    let improved = false
    for (const r of sorted) {
      if (isFixed(r) || !home.get(r.id) || onTime(r)) continue
      const was = home.get(r.id)
      if (!familiar(r, 'green')) closest([r], 'green', false)
      if (home.get(r.id) !== was) improved = true
    }
    if (!improved) break
    if (pending.length) { pending = pending.filter(r => !familiar(r, 'green')); place() }
  }

  return sorted.map((r): Assignment => {
    if (isFixed(r)) return { rideId: r.id, driverId: r.driverId, reason: 'fixed', changed: false }
    return done.get(r.id) ?? { rideId: r.id, driverId: null, reason: 'none', changed: r.driverId != null }
  })
}
