// ============================================================
// GOZY — P2.5 COMMUTE PLANNER: a driver's day is a chain
// File: apps/api/src/dispatch/commutePlanner.ts   (NEW, 31 Oct 2026)
//
// Confirmed design (Gozy_P2_Commute_Dispatch_CONFIRMED_31Oct2026.md):
//   • For every commute ride (RS plan), in time order, the planner asks:
//       1. who is her main driver?  2. where is he at that time?
//       3. can he be at the pickup 20 min before the slot?  4. then he takes it.
//     If not: backup 1 → backup 2 → the nearest free driver → nobody (ops alert).
//   • Where a driver IS = the drop-off cluster of his previous ride, at the time
//     that ride ends; before his first ride = his base cluster. Drive times =
//     gozy_cluster_distances (evening-peak figure). Margin = gozy_settings.
//   • STABLE: a ride that already has a driver keeps him when he still fits
//     (not off, reachable in his chain). Rides the driver confirmed in the app
//     ('assigned' / 'confirmed') are never moved by the planner.
//   • Rides the 17:00 gate released to the live offer cascade
//     (awaiting_driver_since set) belong to the assignment engine — untouched.
//   • Pure core (planDay) + thin DB wrappers, so the same code answers
//     "can a new customer have this slot?" without writing anything.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { pushTripCancelled } from '../push/messages'
import { onDriverAssigned } from '../push/events'
import { sendOpsAlert } from '../opsAlert'
import { trace } from '../trace'
import { planDayV2 } from './plannerV2'                                     // DCM: planner v2 (planner_version = 2)
import { rulesFromSettings, DEFAULT_RULES, dubaiParts, type Rules, type Shift } from './dcmRules'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
const DUBAI = 'Asia/Dubai'
const MIN = 60_000
const FALLBACK_MINS = 0             // unknown cluster → no distance guess: the driver is never moved on guesswork
const DEFAULT_MARGIN = 20
let running = false                 // one planning run at a time (tick or ops)

// ─── pure model ──────────────────────────────────────────────

export interface PlanRide {
  id: string
  subscriberId: string
  at: number                        // pickup time (ms)
  fromCluster: number | null
  toCluster: number | null
  driverId: string | null           // current driver (may be kept)
  fixed: boolean                    // driver confirmed in the app / ride under way → never moved
  mainDriverId: string | null
  backup1Id: string | null
  backup2Id: string | null
  declined?: string[]               // drivers who declined this ride in the app → never again
  // ── planner v2 (DCM) — filled by loadDay only when planner_version = 2 ──
  stops?: number                    // stops between pickup and drop-off (ride length)
  commute?: boolean                 // false = an on-demand ride in his chain
  ghost?: boolean                   // the planner already said nobody fits; the old driver is kept on it only so it is never empty
  crew?: string[]                   // drivers who drove her lately: same ride last week first, then most rides
  weekFaces?: string[]              // drivers on her rides of the OTHER days of this week
}
export interface PlanDriver { id: string; baseCluster: number | null; off: boolean
  shifts?: Shift[] | null           // v2: blocks he is on that weekday; null / undefined = roster not enforced
  weekend?: [number, number] | null } // v2, Sat / Sun: his time range that day (minutes from–to); null = the whole day
export type Minutes = (from: number | null, to: number | null) => number   // drive time between clusters
export interface Assignment {
  rideId: string; driverId: string | null; reason: 'kept' | 'main' | 'crew' | 'backup1' | 'backup2' | 'nearest' | 'none' | 'fixed'; changed: boolean
  lateMin?: number                  // v2: planned minutes after the slot (0 = on time)
  // B3.10: where the driver was before this ride (his previous drop-off, else his base) and the empty
  // driving from there to this pickup, in minutes. null = not known (no previous ride and no base).
  beforeCluster?: number | null; emptyMin?: number | null
}

interface Slot { id: string; at: number; end: number; from: number | null; to: number | null }   // one ride in a driver's chain
const MIN_GAP = 60                  // the assignment engine's clash rule: two rides of one driver ≥ 60 min apart

function rideMinutes(mins: Minutes, r: { fromCluster: number | null; toCluster: number | null }): number {
  return mins(r.fromCluster, r.toCluster)
}

/** Can this driver take ride r, given his chain (sorted by time) and the margin? */
function fits(chain: Slot[], r: PlanRide, mins: Minutes, marginMin: number): boolean {
  const mustArrive = r.at - marginMin * MIN
  const end = r.at + rideMinutes(mins, r) * MIN
  let prev: Slot | null = null, next: Slot | null = null
  for (const s of chain) {
    if (s.id === r.id) continue                         // the ride being planned itself
    if (Math.abs(s.at - r.at) < MIN_GAP * MIN) return false   // one car, one ride per slot (and no two rides within an hour)
    if (s.at <= r.at) prev = s; else { next = s; break }
  }
  if (prev && prev.end + mins(prev.to, r.fromCluster) * MIN > mustArrive) return false
  // no previous ride: he starts from base whenever needed → always in time
  if (next) {
    const nextMust = next.at - marginMin * MIN
    if (end + mins(r.toCluster, next.from) * MIN > nextMust) return false
  }
  return true
}
function insert(chain: Slot[], r: PlanRide, mins: Minutes): void {
  chain.push({ id: r.id, at: r.at, end: r.at + rideMinutes(mins, r) * MIN, from: r.fromCluster, to: r.toCluster })
  chain.sort((a, b) => a.at - b.at)
}
function remove(chain: Slot[], rideId: string): void {
  const i = chain.findIndex(s => s.id === rideId); if (i >= 0) chain.splice(i, 1)
}
/** B3.10: the cluster the driver comes from for ride r — his previous drop-off, else his base. */
function before(chain: Slot[], r: PlanRide, base: number | null): number | null {
  let prev: Slot | null = null
  for (const s of chain) { if (s.id === r.id) continue; if (s.at < r.at) prev = s; else break }
  return prev ? prev.to : base
}
/** How far (minutes) the driver is from r's pickup, given his chain — for "nearest". */
function distanceTo(chain: Slot[], r: PlanRide, mins: Minutes, base: number | null): number {
  let prev: Slot | null = null
  for (const s of chain) { if (s.id === r.id) continue; if (s.at < r.at) prev = s; else break }
  return prev ? mins(prev.to, r.fromCluster) : (base != null ? mins(base, r.fromCluster) : FALLBACK_MINS)
}

/** The core: one day of rides → who drives what. Changes nothing outside.
 *  Two passes: pass 1 judges every ride with the rides that sit with their main
 *  driver already in his chain; pass 2 judges again with only the fixed rides
 *  and what pass 1 kept — so a ride is never moved because of a neighbour that
 *  was itself about to move, and a main-driver ride wins over a backup one. */
export function planDay(rides: PlanRide[], drivers: PlanDriver[], mins: Minutes, marginMin = DEFAULT_MARGIN): Assignment[] {
  const byId = new Map(drivers.map(d => [d.id, d]))
  const sorted = [...rides].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const isFixed = (r: PlanRide) => !!(r.fixed && r.driverId)

  const judge = (seed: (r: PlanRide) => boolean): Assignment[] => {
    const chains = new Map<string, Slot[]>(drivers.map(d => [d.id, []]))
    for (const r of sorted) if (r.driverId && chains.has(r.driverId) && (isFixed(r) || seed(r))) insert(chains.get(r.driverId)!, r, mins)
    const out: Assignment[] = []
    for (const r of sorted) {
      if (isFixed(r)) { out.push({ rideId: r.id, driverId: r.driverId, reason: 'fixed', changed: false }); continue }
      if (r.driverId && chains.has(r.driverId)) remove(chains.get(r.driverId)!, r.id)   // judged afresh
      const ok = (id: string | null | undefined): id is string => {
        if (!id) return false
        const d = byId.get(id); if (!d || d.off) return false
        if (r.declined?.includes(id)) return false
        return fits(chains.get(id)!, r, mins, marginMin)
      }
      let pick: string | null = null, reason: Assignment['reason'] = 'none'
      if (ok(r.driverId))                       { pick = r.driverId; reason = 'kept' }        // stable: keep him
      else if (ok(r.mainDriverId))              { pick = r.mainDriverId; reason = 'main' }
      else if (ok(r.backup1Id))                 { pick = r.backup1Id; reason = 'backup1' }
      else if (ok(r.backup2Id))                 { pick = r.backup2Id; reason = 'backup2' }
      else {
        const cands = drivers.filter(d => !d.off && ok(d.id))
          .map(d => ({ id: d.id, dist: distanceTo(chains.get(d.id)!, r, mins, d.baseCluster), baseMatch: d.baseCluster != null && d.baseCluster === r.fromCluster ? 0 : 1 }))
          .sort((a, b) => a.dist - b.dist || a.baseMatch - b.baseMatch || a.id.localeCompare(b.id))
        if (cands[0]) { pick = cands[0].id; reason = 'nearest' }
      }
      let beforeCluster: number | null = null, emptyMin: number | null = null
      if (pick) {
        const b = before(chains.get(pick)!, r, byId.get(pick)?.baseCluster ?? null)
        beforeCluster = b; emptyMin = b != null && r.fromCluster != null ? mins(b, r.fromCluster) : null
        insert(chains.get(pick)!, r, mins)
      }
      out.push({ rideId: r.id, driverId: pick, reason, changed: pick !== r.driverId, beforeCluster, emptyMin })
    }
    return out
  }
  // pass 1: a ride already with its MAIN driver has the strongest claim on his chain
  const pass1 = judge(r => !!r.driverId && r.driverId === r.mainDriverId)
  const kept = new Set(pass1.filter(a => a.reason === 'kept').map(a => a.rideId))
  return judge(r => kept.has(r.id))                                         // only what survived pass 1 counts
}

// ─── DB wrappers ─────────────────────────────────────────────

export async function setting(key: string, dflt: string): Promise<string> {
  try { const r = rowsOf(await db.execute(sql`select value from gozy_settings where key = ${key}`))[0]; return r?.value ?? dflt }
  catch { return dflt }
}

// ─── DCM: which planner, with which numbers ──────────────────
/** planner_version 1 = the planner above (margin). 2 = plannerV2.ts (roster, familiar faces, closest driver). */
export interface PlanConfig { version: 1 | 2; margin: number; rules: Rules }
let cfgCache: { at: number; cfg: PlanConfig } | null = null
export async function loadPlanConfig(): Promise<PlanConfig> {
  if (cfgCache && Date.now() - cfgCache.at < 20_000) return cfgCache.cfg
  let cfg: PlanConfig = { version: 1, margin: DEFAULT_MARGIN, rules: DEFAULT_RULES }
  try {
    const all: Record<string, string> = {}
    for (const r of rowsOf(await db.execute(sql`select key, value from gozy_settings`))) all[String(r.key)] = String(r.value ?? '')
    cfg = { version: String(all['planner_version'] ?? '1').trim() === '2' ? 2 : 1,
            margin: Number(all['plan_margin_min']) || DEFAULT_MARGIN, rules: rulesFromSettings(all) }
  } catch { /* settings unreadable → the planner as before */ }
  cfgCache = { at: Date.now(), cfg }
  return cfg
}
/** Forget the cached settings (ops just flipped a switch and pressed "Re-plan now"). */
export function resetPlanConfig(): void { cfgCache = null }
/** One day → who drives what, by the configured planner. Pure. */
export function planWith(cfg: PlanConfig, rides: PlanRide[], drivers: PlanDriver[], mins: Minutes): Assignment[] {
  return cfg.version === 2 ? planDayV2(rides, drivers, mins, cfg.rules) : planDay(rides, drivers, mins, cfg.margin)
}

let distCache: { at: number; map: Map<string, number> } | null = null
export async function clusterMinutes(): Promise<Minutes> {
  if (!distCache || Date.now() - distCache.at > 6 * 3600_000) {
    const rows = rowsOf(await db.execute(sql`select from_cluster_id f, to_cluster_id t, coalesce(mins_evening_peak, mins_normal) m from gozy_cluster_distances`))
    distCache = { at: Date.now(), map: new Map(rows.map((r: any) => [`${r.f}-${r.t}`, Number(r.m)])) }
  }
  const map = distCache.map
  return (from, to) => (from == null || to == null) ? FALLBACK_MINS : (map.get(`${from}-${to}`) ?? FALLBACK_MINS)
}

/** Fill pickup / drop-off cluster on commute rides that don't have them yet (from the waypoints' pins). */
async function fillRideClusters(from: string, to: string): Promise<void> {
  try {
  await db.execute(sql`
    with x as (
      select b.id,
             (gozy_zone_for_point(b.waypoints->0->>'address', (b.waypoints->0->>'lat')::numeric, (b.waypoints->0->>'lng')::numeric)).*,
             b.waypoints as w
        from bookings b
       where b.group_ref like 'RS%' and b.pickup_cluster_id is null and b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz
         and b.status in ('pending','scheduled','assigned','confirmed')
       limit 500)
    update bookings b set pickup_zone_id = x.zone_id, pickup_cluster_id = x.cluster_id from x where x.id = b.id`)
  await db.execute(sql`
    with x as (
      select b.id,
             (gozy_zone_for_point(b.waypoints->-1->>'address', (b.waypoints->-1->>'lat')::numeric, (b.waypoints->-1->>'lng')::numeric)).*
        from bookings b
       where b.group_ref like 'RS%' and b.dropoff_cluster_id is null and b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz
         and b.status in ('pending','scheduled','assigned','confirmed')
       limit 500)
    update bookings b set dropoff_zone_id = x.zone_id, dropoff_cluster_id = x.cluster_id from x where x.id = b.id`)
  } catch (e: any) { console.warn('[planner] ride clusters not filled (planning goes on with what is known):', e?.message) }
}

function dubaiDayRange(ymd: string): { from: string; to: string } {
  const next = new Date(new Date(`${ymd}T00:00:00+04:00`).getTime() + 86400_000)
  return { from: `${ymd}T00:00:00+04:00`, to: next.toISOString() }
}
/** Dubai "now" as minutes of the day, and today's ymd. */
function dubaiNow(): { ymd: string; minutes: number } {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: DUBAI, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date())
  const g = (t: string) => Number(p.find(x => x.type === t)?.value ?? 0)
  return { ymd: dubaiYmd(new Date()), minutes: (g('hour') % 24) * 60 + g('minute') }
}
/** From 17:00 the day before, a day belongs to the 17:00 gate + live offers (assignment engine). */
export function dayBelongsToEngine(ymd: string, now = dubaiNow()): boolean {
  const dayBefore = dubaiYmd(new Date(new Date(`${ymd}T12:00:00+04:00`).getTime() - 86400_000))
  return ymd <= now.ymd || (dayBefore === now.ymd && now.minutes >= 17 * 60)
}
function dubaiYmd(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DUBAI, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

/** Everything the planner needs for one Dubai day. */
export async function loadDay(ymd: string): Promise<{ rides: PlanRide[]; drivers: PlanDriver[] }> {
  const { from, to } = dubaiDayRange(ymd)
  await fillRideClusters(from, to)
  const rides = rowsOf(await db.execute(sql`
    select b.id, b.subscriber_id, b.scheduled_for, b.pickup_cluster_id, b.dropoff_cluster_id, b.driver_id, b.status, b.group_ref,
           (b.awaiting_driver_since is not null or (b.ops_alerted_at is not null and b.driver_id is null)) as released,
           (b.plan_reason = 'ops') as by_ops, (b.plan_reason = 'hold') as on_hold, (b.plan_reason = 'none') as was_none, coalesce(b.declined_by, '{}'::uuid[]) as declined_by,
           case when jsonb_typeof(b.waypoints) = 'array' then greatest(jsonb_array_length(b.waypoints) - 2, 0) else 0 end as stops,
           s.main_driver_id, s.backup_driver_2_id as backup1_driver_id, s.backup_driver_3_id as backup2_driver_id
      from bookings b join subscribers s on s.id = b.subscriber_id
     where b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz
       and b.status in ('pending','scheduled','assigned','confirmed','active')
       and (b.driver_id is not null or coalesce(b.group_ref, '') like 'RS%')
     order by b.scheduled_for`))
    .map((r: any) => {
      const commute = String(r.group_ref ?? '').toUpperCase().startsWith('RS')
      const released = !!r.released                           // the 17:00 gate's live offers own it
      const ride: PlanRide & { skip: boolean } = {
        id: String(r.id), subscriberId: String(r.subscriber_id), at: new Date(r.scheduled_for).getTime(),
        fromCluster: r.pickup_cluster_id ?? null, toCluster: r.dropoff_cluster_id ?? null,
        driverId: r.driver_id ?? null,
        // never moved: a non-commute ride, a ride the driver confirmed in the app, a ride under way,
        // a released ride (engine), a driver ops placed by hand
        fixed: !commute || ['assigned', 'confirmed', 'active'].includes(String(r.status)) || released || (!!r.by_ops && !!r.driver_id),
        mainDriverId: r.main_driver_id ?? null, backup1Id: r.backup1_driver_id ?? null, backup2Id: r.backup2_driver_id ?? null,
        declined: Array.isArray(r.declined_by) ? r.declined_by.map(String) : String(r.declined_by ?? '').replace(/[{}]/g, '').split(',').filter(Boolean),
        // nobody yet and the engine is asking → not ours; DCM: ops put it in Unassigned on the Board → theirs
        skip: (released || !!r.on_hold) && !r.driver_id,
        stops: Number(r.stops) || 0, commute, ghost: !!r.was_none && !!r.driver_id,
      }
      return ride
    })
    .filter(r => !r.skip)
  const drivers = rowsOf(await db.execute(sql`
    select d.id, d.base_cluster_id, gozy_driver_is_off(d.id, ${ymd}::date) as off
      from drivers d where d.status = 'active' order by d.total_gozy_rides desc nulls last, d.name`)).map((d: any): PlanDriver => ({ id: String(d.id), baseCluster: d.base_cluster_id ?? null, off: !!d.off }))
  const cfg = await loadPlanConfig()
  if (cfg.version === 2) {
    try { await loadDayV2(ymd, from, to, rides, drivers, cfg) }
    catch (e: any) { console.warn('[planner] v2 extras not loaded (roster / crew ignored this run):', e?.message) }
  }
  return { rides, drivers }
}

/** DCM v2 inputs: the roster for that weekday, her crew, the faces of her other days this week. */
async function loadDayV2(ymd: string, from: string, to: string, rides: PlanRide[], drivers: PlanDriver[], cfg: PlanConfig): Promise<void> {
  // Shifts (AK, 12 Nov 2026): no switch, and each week can have its own shifts.
  //   • a driver's latest defined week on or before this week decides (set once, it carries on);
  //   • a driver with no week defined works in every block, as before.
  try {
    const p = dubaiParts(new Date(`${ymd}T12:00:00+04:00`).getTime())
    const monday = dubaiParts(new Date(`${ymd}T12:00:00+04:00`).getTime() - ((p.dow + 6) % 7) * 86400_000).ymd
    const rows = rowsOf(await db.execute(sql`
      select w.driver_id, s.shift, to_jsonb(s) ->> 'from_min' as from_min, to_jsonb(s) ->> 'to_min' as to_min   -- the range columns come with 17_dcm_weekend.sql (absent before → whole day)
        from (select driver_id, max(week_start) as ws from driver_week where week_start <= ${monday}::date group by driver_id) w
        left join driver_shifts s on s.driver_id = w.driver_id and s.week_start = w.ws and s.weekday = ${p.dow}`))
    const by = new Map<string, Shift[]>(), range = new Map<string, [number, number]>()
    for (const r of rows) {
      const id = String(r.driver_id); const a = by.get(id) ?? []; if (r.shift) a.push(String(r.shift) as Shift); by.set(id, a)
      if (r.shift === 'W' && r.from_min != null && r.to_min != null) range.set(id, [Number(r.from_min), Number(r.to_min)])
    }
    for (const d of drivers) { d.shifts = by.has(d.id) ? by.get(d.id)! : null; d.weekend = range.get(d.id) ?? null }
  } catch (e: any) { console.warn('[planner] shifts not readable (every driver works in every block this run):', e?.message) }
  const subs = [...new Set(rides.map(r => r.subscriberId))]
  if (!subs.length) return
  const subList = sql.join(subs.map(id => sql`${id}::uuid`), sql`, `)
  const weeks = Math.max(1, Math.round(Number(await setting('crew_weeks', '4')) || 4))
  // who drove her in the last weeks (only rides that really happened)
  const drove = rowsOf(await db.execute(sql`
    select b.subscriber_id, b.driver_id, b.scheduled_for
      from bookings b join drivers d on d.id = b.driver_id and d.status = 'active'
     where b.subscriber_id in (${subList}) and b.status = 'completed'
       and b.scheduled_for >= ${from}::timestamptz - (${weeks * 7} || ' days')::interval and b.scheduled_for < ${from}::timestamptz`))
  // the Monday–Sunday week of this day, without the day itself
  const dayMs = new Date(`${ymd}T00:00:00+04:00`).getTime()
  const back = (dubaiParts(dayMs + 12 * 3600_000).dow + 6) % 7                       // days since Monday
  const weekFrom = new Date(dayMs - back * 86400_000).toISOString()
  const weekTo = new Date(dayMs + (7 - back) * 86400_000).toISOString()
  const week = rowsOf(await db.execute(sql`
    select distinct b.subscriber_id, b.driver_id from bookings b
     where b.subscriber_id in (${subList}) and b.driver_id is not null and b.group_ref like 'RS%'
       and b.status not in ('cancelled','reset','no_show')
       and b.scheduled_for >= ${weekFrom}::timestamptz and b.scheduled_for < ${weekTo}::timestamptz
       and not (b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz)`))
  const count = new Map<string, Map<string, number>>()
  const lastWeek = new Map<string, string>()                                        // subscriber|time one week ago → driver
  for (const r of drove) {
    const sub = String(r.subscriber_id), drv = String(r.driver_id)
    const m = count.get(sub) ?? new Map<string, number>(); m.set(drv, (m.get(drv) ?? 0) + 1); count.set(sub, m)
    lastWeek.set(`${sub}|${Math.round(new Date(r.scheduled_for).getTime() / 300_000)}`, drv)
  }
  const faces = new Map<string, string[]>()
  for (const r of week) { const a = faces.get(String(r.subscriber_id)) ?? []; a.push(String(r.driver_id)); faces.set(String(r.subscriber_id), a) }
  for (const r of rides) {
    const ranked = [...(count.get(r.subscriberId)?.entries() ?? [])].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(e => e[0])
    const same = lastWeek.get(`${r.subscriberId}|${Math.round((r.at - 7 * 86400_000) / 300_000)}`)
    r.crew = (same ? [same, ...ranked.filter(id => id !== same)] : ranked).filter(id => id !== r.mainDriverId)
    r.weekFaces = faces.get(r.subscriberId) ?? []
  }
}

/** Plan one day and WRITE the result (only rides whose driver changed). */
/** One day, for ops (guarded like the tick). */
/** Take the one planning slot, waiting (up to maxMs) while another run is going on.
 *  The check and the take happen together (no await in between), so two callers can never both get it. */
async function acquire(maxMs = 30_000): Promise<boolean> {
  const until = Date.now() + maxMs
  while (running) { if (Date.now() >= until) return false; await new Promise(r => setTimeout(r, 300)) }
  running = true
  return true
}
export async function planOneDay(ymd: string, by: string): Promise<{ rides: number; changed: number; none: number; would?: number }> {
  if (!(await acquire())) throw new Error('planner busy — try again in a minute')
  try { return await planAndApplyDay(ymd, by) } finally { running = false }
}
export async function planAndApplyDay(ymd: string, by = 'planner'): Promise<{ rides: number; changed: number; none: number; would?: number }> {
  if (dayBelongsToEngine(ymd)) return { rides: 0, changed: 0, none: 0 }   // tomorrow after 17:00, and today: the live engine's
  const enabled = (await setting('plan_enabled', 'on')) !== 'off'
  const cfg = await loadPlanConfig()
  const mins = await clusterMinutes()
  const { rides, drivers } = await loadDay(ymd)
  const result = planWith(cfg, rides, drivers, mins)
  let changed = 0, none = 0, would = 0                              // would: dry run — rides it would have moved
  const noneRefs: string[] = []
  for (const a of result) {
    const r = rides.find(x => x.id === a.rideId)
    if (!r || a.reason === 'fixed') continue
    if (!a.driverId) {
      none++
      // DCM planner (AK, 12 Nov 2026): "if the driver cannot take it, we shall not assign" — the driver who cannot
      // do the ride is taken off it. The ride shows in Unassigned on the Board, ops get one alert, and the planner
      // keeps looking for a driver on every run.
      if (cfg.version === 2 && r.driverId) {
        if (!enabled) { would++; trace.event({ stage: 'net', name: 'plan_would_unassign', payload: { ride: a.rideId, from: r.driverId, day: ymd } }); continue }
        const old = r.driverId
        const off = rowsOf(await db.execute(sql`
          update bookings set driver_id = null, plan_reason = 'none', planned_at = now()
           where id = ${a.rideId}::uuid and status in ('pending','scheduled') and driver_id is not distinct from ${old}::uuid
           returning booking_ref, scheduled_for, group_ref`))[0]
        if (!off) continue                                 // changed under our feet: next run
        changed++
        try { await db.execute(sql`update assignment_offers set status = 'superseded' where booking_id = ${a.rideId}::uuid and status = 'pending'`) } catch { /* table may not exist */ }
        if (new Date(off.scheduled_for).getTime() - Date.now() < 48 * 3600_000) {
          void pushTripCancelled({ driverId: old, bookingId: a.rideId, bookingRef: off.booking_ref ?? '', pickupAt: new Date(off.scheduled_for), groupRef: off.group_ref, moved: true }).catch(() => {})
        }
        noneRefs.push(`${off.booking_ref} (driver taken off — he cannot do it)`)
        trace.event({ stage: 'net', name: 'plan_driver_removed', payload: { ride: off.booking_ref, from: old, by } })
        continue
      }
      // Old planner: the ride keeps its current driver (if any) so it is never
      // silently empty; ops are told once (planned_at marks it) which one it is.
      const first = rowsOf(await db.execute(sql`update bookings set plan_reason = 'none', planned_at = now()
        where id = ${a.rideId}::uuid and plan_reason is distinct from 'none' returning booking_ref, driver_id`))[0]
      if (first) noneRefs.push(`${first.booking_ref}${first.driver_id ? ' (driver kept, cannot make it)' : ' (no driver)'}`)
      continue
    }
    if (!a.changed) {
      await db.execute(sql`update bookings set plan_reason = ${a.reason}, planned_at = now() where id = ${a.rideId}::uuid and plan_reason is distinct from ${a.reason}`)
      continue
    }
    if (!enabled) {   // dry run: say what would happen, change nothing
      would++
      trace.event({ stage: 'net', name: 'plan_would_set', payload: { ride: a.rideId, from: r.driverId, to: a.driverId, reason: a.reason, day: ymd } })
      continue
    }
    const old = r.driverId
    const upd = rowsOf(await db.execute(sql`
      update bookings set driver_id = ${a.driverId}::uuid, plan_reason = ${a.reason}, planned_at = now()
       where id = ${a.rideId}::uuid and status in ('pending','scheduled') and driver_id is not distinct from ${old}::uuid
       returning booking_ref, scheduled_for, group_ref`))[0]
    if (!upd) continue                                   // changed under our feet: next run
    changed++
    try { await db.execute(sql`update assignment_offers set status = 'superseded' where booking_id = ${a.rideId}::uuid and status = 'pending'`) } catch { /* table may not exist */ }
    if (old && new Date(upd.scheduled_for).getTime() - Date.now() < 48 * 3600_000) {
      void pushTripCancelled({ driverId: old, bookingId: a.rideId, bookingRef: upd.booking_ref ?? '', pickupAt: new Date(upd.scheduled_for), groupRef: upd.group_ref, moved: true }).catch(() => {})
    }
    // The new driver is told through the one push path (push/events.ts): for a
    // planned ride that is "New trip for you", at most one per driver per hour.
    onDriverAssigned(a.rideId)
    trace.event({ stage: 'net', name: 'plan_driver_set', payload: { ride: upd.booking_ref, from: old, to: a.driverId, reason: a.reason, by } })
  }
  if (noneRefs.length) {
    await sendOpsAlert(`${noneRefs.length} commute ride(s) nobody can take on ${ymd}`, noneRefs.slice(0, 10).join(', '), 'driver off or too far — add a driver, change the driver (ops), or change a slot')
  }
  return enabled ? { rides: rides.length, changed, none } : { rides: rides.length, changed, none, would }
}

/** Plan the next N days (stable: only changes what no longer fits). */
export async function runPlanner(by = 'planner'): Promise<Array<{ day: string; rides: number; changed: number; none: number; would?: number }>> {
  if (!(await acquire())) throw new Error('planner busy — try again in a minute')
  try { return await runPlannerInner(by) } finally { running = false }
}
async function runPlannerInner(by: string): Promise<Array<{ day: string; rides: number; changed: number; none: number; would?: number }>> {
  const days = Number(await setting('plan_days_ahead', '8')) || 8
  const out = []
  const start = new Date()
  for (let i = 1; i <= days; i++) {
    const ymd = dubaiYmd(new Date(start.getTime() + i * 86400_000))
    try { out.push({ day: ymd, ...(await planAndApplyDay(ymd, by)) }) }
    catch (e: any) { console.error(`[planner] ${ymd} failed:`, e?.message); out.push({ day: ymd, rides: 0, changed: 0, none: 0 }) }
  }
  return out
}

/** "Can a new customer have this slot?" — simulate, write nothing. */
export async function slotTest(o: { subscriberId: string; fromCluster: number | null; toCluster: number | null; slot: string; days: string[] }):
  Promise<Array<{ day: string; ok: boolean; driverId: string | null; reason: string }>> {
  const cfg = await loadPlanConfig()
  const mins = await clusterMinutes()
  const team = rowsOf(await db.execute(sql`select main_driver_id, backup_driver_2_id as backup1_driver_id, backup_driver_3_id as backup2_driver_id from subscribers where id = ${o.subscriberId}::uuid`))[0] ?? {}
  const out = []
  for (const day of o.days) {
    const { rides, drivers } = await loadDay(day)
    const virtual: PlanRide = {
      id: 'virtual', subscriberId: o.subscriberId, at: new Date(`${day}T${o.slot}:00+04:00`).getTime(),
      fromCluster: o.fromCluster, toCluster: o.toCluster, driverId: null, fixed: false,
      mainDriverId: team.main_driver_id ?? null, backup1Id: team.backup1_driver_id ?? null, backup2Id: team.backup2_driver_id ?? null,
    }
    const others = rides.filter(r => !(r.subscriberId === o.subscriberId && Math.abs(r.at - virtual.at) < MIN_GAP * MIN))   // her own ride at that time is the one being replaced
    const res = planWith(cfg, [...others, virtual], drivers, mins).find(a => a.rideId === 'virtual')!
    out.push({ day, ok: !!res.driverId, driverId: res.driverId, reason: res.reason })
  }
  return out
}

/** Main + 2 backups for a customer, from her commute rides: main = the driver on
 *  most of her planned rides; backups = the next drivers by closeness to her home. */
export async function ensureDriverTeam(subscriberId: string): Promise<{ main: string | null; backup1: string | null; backup2: string | null } | null> {
  const s = rowsOf(await db.execute(sql`select main_driver_id, backup_driver_2_id as backup1_driver_id, backup_driver_3_id as backup2_driver_id, driver_team_set_by from subscribers where id = ${subscriberId}::uuid`))[0]
  if (!s || s.driver_team_set_by === 'ops') return null
  let main: string | null = s.main_driver_id ?? null
  if (!main) {
    main = rowsOf(await db.execute(sql`
      select driver_id from bookings where subscriber_id = ${subscriberId}::uuid and group_ref like 'RS%' and driver_id is not null
        and scheduled_for > now() and status in ('scheduled','assigned','confirmed')
      group by driver_id order by count(*) desc limit 1`))[0]?.driver_id ?? null
  }
  const needMain = !main
  const home = rowsOf(await db.execute(sql`
    select cluster_id from subscriber_places where subscriber_id = ${subscriberId}::uuid and cluster_id is not null
     order by (lower(place_type) = 'home' or lower(label) in ('home','house')) desc, last_used_at desc nulls last limit 1`))[0]?.cluster_id ?? null
  const ranked: string[] = rowsOf(await db.execute(sql`
    select d.id from drivers d
      left join gozy_cluster_distances x on x.from_cluster_id = d.base_cluster_id and x.to_cluster_id = ${home}::int
     where d.status = 'active' and lower(d.name) not like 'test%'
     order by coalesce(x.mins_evening_peak, 999), d.total_gozy_rides desc nulls last limit 4`)).map((r: any) => String(r.id))
  if (needMain && !main) main = ranked[0] ?? null                       // nobody drives her yet: the closest driver
  const pool = ranked.filter(id => id !== main)
  let backup1 = (s.backup1_driver_id && s.backup1_driver_id !== main) ? String(s.backup1_driver_id) : (pool[0] ?? null)
  let backup2 = (s.backup2_driver_id && s.backup2_driver_id !== main && s.backup2_driver_id !== backup1) ? String(s.backup2_driver_id) : (pool.find(id => id !== backup1) ?? null)
  // DCM v2: the two backups are her crew — who really drove her in the last weeks — then the closest drivers.
  // Kept fresh by the daily pass below, so the 17:00 offers go to faces she knows.
  if ((await loadPlanConfig()).version === 2) {
    const weeks = Math.max(1, Math.round(Number(await setting('crew_weeks', '4')) || 4))
    const crew: string[] = rowsOf(await db.execute(sql`
      select b.driver_id from bookings b join drivers d on d.id = b.driver_id and d.status = 'active'
       where b.subscriber_id = ${subscriberId}::uuid and b.status = 'completed' and b.scheduled_for > now() - (${weeks * 7} || ' days')::interval
       group by b.driver_id order by count(*) desc, max(b.scheduled_for) desc limit 4`)).map((r: any) => String(r.driver_id))
    const order = [...crew, ...pool].filter((id, i, a) => id !== main && a.indexOf(id) === i)
    backup1 = order[0] ?? null
    backup2 = order[1] ?? null
  }
  if (main !== (s.main_driver_id ?? null) || backup1 !== (s.backup1_driver_id ?? null) || backup2 !== (s.backup2_driver_id ?? null)) {
    await db.execute(sql`update subscribers set main_driver_id = ${main}::uuid, backup_driver_2_id = ${backup1}::uuid, backup_driver_3_id = ${backup2}::uuid
      where id = ${subscriberId}::uuid and driver_team_set_by <> 'ops'`)
  }
  return { main, backup1, backup2 }
}

let teamsRefreshedOn = ''                                               // DCM v2: the day the crews were last refreshed
export async function ensureAllTeams(): Promise<number> {
  // v2: once a day every commute customer's backups follow her crew; otherwise only the missing ones
  const today = dubaiYmd(new Date())
  const all = (await loadPlanConfig()).version === 2 && teamsRefreshedOn !== today
  const subs = rowsOf(await db.execute(sql`
    select distinct b.subscriber_id from bookings b join subscribers s on s.id = b.subscriber_id
     where b.group_ref like 'RS%' and b.scheduled_for > now() and b.status in ('pending','scheduled','assigned','confirmed')
       and (${all} or s.backup_driver_2_id is null or s.main_driver_id is null) and s.driver_team_set_by <> 'ops' limit ${all ? 2000 : 200}`))
  if (all) teamsRefreshedOn = today
  for (const r of subs) { try { await ensureDriverTeam(String(r.subscriber_id)) } catch (e: any) { console.warn('[planner] team failed:', e?.message) } }
  return subs.length
}

/** The planner's view of one day for ops / the Command Center (no writes). */
export async function dayBoard(ymd: string): Promise<any[]> {
  const { from, to } = dubaiDayRange(ymd)
  return rowsOf(await db.execute(sql`
    select b.booking_ref, b.scheduled_for, b.status, b.group_ref, b.plan_reason, b.driver_id, d.name as driver,
           b.eta_minutes, b.eta_at, b.eta_source, b.late_alerted_at,
           b.pickup_cluster_id, pc.cluster_name as pickup_cluster, b.dropoff_cluster_id, dc.cluster_name as dropoff_cluster,
           s.name as customer
      from bookings b join subscribers s on s.id = b.subscriber_id
      left join drivers d on d.id = b.driver_id
      left join gozy_clusters pc on pc.cluster_id = b.pickup_cluster_id
      left join gozy_clusters dc on dc.cluster_id = b.dropoff_cluster_id
     where b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz
       and b.status in ('pending','scheduled','assigned','confirmed','active')
     order by coalesce(d.name, 'zzz'), b.scheduled_for`))
}

// ─── scheduling ──────────────────────────────────────────────
// ─── AUTOPILOT (AK, 13 Nov 2026) ─────────────────────────────
// gozy_settings.autopilot = on (default) | off — the switch on the DCM Board.
//   on : the planner runs by itself every minute, and right after every change ops make in DCM
//        (Board moves, Customer slots, Driver shifts, days off). Outside changes (WhatsApp, driver app,
//        cancellations) are picked up by the 1-minute run.
//   off: nothing runs by itself; only the Board buttons (Auto-assign day / week) and "Re-plan now".
export async function autopilotOn(): Promise<boolean> {
  return (await setting('autopilot', 'on')).trim().toLowerCase() !== 'off'
}
let wanted = false, looping = false, teamsAt = 0
async function autopilotRun(): Promise<void> {
  let teams = 0
  if (Date.now() - teamsAt >= 30 * 60_000) {                                // customer teams: every 30 min, as before (not every minute)
    teamsAt = Date.now()
    try { teams = await ensureAllTeams() } catch (e: any) { console.warn('[planner] teams skipped:', e?.message) }
  }
  const days = await runPlanner('autopilot')
  const changed = days.reduce((n, d) => n + d.changed, 0), none = days.reduce((n, d) => n + d.none, 0)
  if (changed || none || teams) console.log(`[planner] autopilot · teams ${teams} · changed ${changed} · nobody fits ${none}`)
}
/** Ask for a run soon (a DCM change just happened, or the minute is up). Many asks in a row = one run. */
export function requestPlan(): void {
  wanted = true
  if (looping) return
  looping = true
  void (async () => {
    try {
      while (wanted) {
        wanted = false
        await new Promise(r => setTimeout(r, 1500))                          // a few taps in a row → one run
        if (!(await autopilotOn())) continue
        try { await autopilotRun() } catch (e: any) { console.error('[planner] autopilot run failed:', e?.message) }
      }
    } finally { looping = false }
  })()
}
export function registerCommutePlanner(): void {
  if ((process.env.COMMUTE_PLANNER ?? '').trim().toLowerCase() === 'off') { console.log('[planner] disabled — COMMUTE_PLANNER=off'); return }
  setTimeout(() => requestPlan(), 60_000).unref?.()                         // a minute after boot
  setInterval(() => requestPlan(), 60_000).unref?.()                        // then every minute (only while the autopilot is on)
  console.log('[planner] commute planner on — autopilot every minute + after each DCM change (gozy_settings.autopilot), next days from plan_days_ahead')
}
