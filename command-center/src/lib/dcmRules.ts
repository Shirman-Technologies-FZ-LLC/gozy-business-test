// ============================================================
// GOZY — DCM RULES: one file, used by the planner AND the Command Center
// File: gozy-ops/src/lib/dcmRules.ts  ==  apps/api/src/dispatch/dcmRules.ts  (keep the two copies identical below this header)
//
// Pure functions, no imports, no database. They answer three questions:
//   1. Which block is a pickup time in?            shiftOf()
//   2. What does a driver's day look like?         evalChain()   (arrive / pickup / end per ride)
//   3. Is a ride green, amber or red?              evaluateDay()
// The planner uses 1 + 2 to decide; the Board uses 1 + 2 + 3 to colour.
// Same numbers on both sides, so the Board never shows red for what the planner chose.
// ============================================================

export type Shift = 'M' | 'A' | 'E' | 'W'
export type Level = 'green' | 'amber' | 'red'

export const MIN = 60_000
const DUBAI_OFFSET_MIN = 240                       // Dubai is UTC+4 all year (no summer time)

/** The nine pickup slots, by block. */
export const SHIFT_SLOTS: Record<'M' | 'A' | 'E', string[]> = {
  M: ['06:45', '07:45', '08:45'],
  A: ['13:30', '14:30', '15:45'],
  E: ['17:30', '18:30', '19:30'],
}
export const SLOT_TIMES: string[] = [...SHIFT_SLOTS.M, ...SHIFT_SLOTS.A, ...SHIFT_SLOTS.E]
export const SHIFT_NAME: Record<Shift, string> = { M: 'Morning', A: 'Afternoon', E: 'Evening', W: 'Weekend' }
/** Block window incl. positioning (minutes of the day) and its length in hours. */
export const SHIFT_WINDOW: Record<Shift, { start: number; end: number; hours: number }> = {
  M: { start: 6 * 60 + 15, end: 9 * 60 + 45, hours: 3.5 },
  A: { start: 13 * 60, end: 16 * 60 + 45, hours: 3.75 },
  E: { start: 17 * 60, end: 20 * 60 + 30, hours: 3.5 },
  W: { start: 9 * 60, end: 12 * 60, hours: 3 },
}

/** Dubai calendar parts of an instant. dow: 0 = Sunday … 6 = Saturday (as in driver_days_off / driver_shifts). */
export function dubaiParts(ms: number): { ymd: string; dow: number; minutes: number } {
  const d = new Date(ms + DUBAI_OFFSET_MIN * MIN)
  const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  return { ymd, dow: d.getUTCDay(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() }
}
/** "07:45" in Dubai. */
export function hhmm(ms: number | null | undefined): string {
  if (ms == null || !isFinite(ms)) return '—'
  const m = dubaiParts(ms).minutes
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}
/** The instant of "HH:MM" on a Dubai day. */
export function dubaiTime(ymd: string, hm: string): number {
  return new Date(`${ymd}T${hm}:00+04:00`).getTime()
}
/** Which block a pickup time is in. Saturday and Sunday are the weekend block.
 *  Must stay equal to the SQL function gozy_shift_of(). */
export function shiftOf(ms: number): Shift {
  const p = dubaiParts(ms)
  if (p.dow === 0 || p.dow === 6) return 'W'
  if (p.minutes < 11 * 60 + 30) return 'M'
  if (p.minutes < 16 * 60 + 45) return 'A'
  return 'E'
}

// ─── the numbers ops can change (gozy_settings) ──────────────
export interface Rules {
  earlyMin: number        // planned at the door this many minutes before the pickup → green
  lateMaxMin: number      // up to this many minutes after the pickup is still allowed → amber
  boardingMin: number     // added to every ride
  stopMin: number         // added per stop
  minGapMin: number       // two rides of one driver closer than this = the same slot
  maxFaces: number        // different drivers a customer may see in one week
  maxDayHours: number     // COLOUR ONLY (AK, 12 Nov): a longer day is shown red on the Board, the planner does not limit it
}
export const DEFAULT_RULES: Rules = {
  earlyMin: 5, lateMaxMin: 10, boardingMin: 3, stopMin: 6, minGapMin: 60, maxFaces: 4, maxDayHours: 8,
}
export function rulesFromSettings(s: Record<string, string | undefined>): Rules {
  const n = (k: string, d: number) => { const v = Number(s[k]); return s[k] != null && s[k] !== '' && isFinite(v) && v >= 0 ? v : d }
  return {
    earlyMin: n('plan_early_min', DEFAULT_RULES.earlyMin),
    lateMaxMin: n('plan_late_max_min', DEFAULT_RULES.lateMaxMin),
    boardingMin: n('ride_boarding_min', DEFAULT_RULES.boardingMin),
    stopMin: n('ride_stop_min', DEFAULT_RULES.stopMin),
    minGapMin: DEFAULT_RULES.minGapMin,
    maxFaces: Math.max(1, Math.round(n('max_drivers_per_customer_week', DEFAULT_RULES.maxFaces))),
    maxDayHours: n('max_day_hours', DEFAULT_RULES.maxDayHours),
  }
}

// ─── a driver's day is a chain ───────────────────────────────
/** Drive time in minutes between two places (area ids in production). Unknown → 0. */
export type Drive<P> = (from: P | null, to: P | null) => number

export interface ChainRide<P> {
  id: string
  at: number              // the slot: when the customer expects the car (ms)
  from: P | null          // pickup place
  to: P | null            // drop-off place
  stops: number           // stops between pickup and drop-off
  durationMin?: number    // known ride length; else worked out from drive + boarding + stops
  noHours?: boolean       // an on-demand ride: it is in his chain, but is not counted in his hours on the Board
}
export interface ChainStep {
  id: string
  first: boolean          // first ride of his block: he is in position
  arrive: number | null   // when he reaches the pickup (null for the first ride of a block)
  lateness: number        // arrive − slot, in minutes (negative = early). First ride of a block: −Infinity
  pickup: number          // when the ride really starts = later of arrive and slot
  end: number             // drop-off time
  emptyMin: number        // empty driving to this pickup (0 for the first ride of a block)
}

export function rideMinutes<P>(r: ChainRide<P>, drive: Drive<P>, rules: Rules): number {
  if (r.durationMin != null && isFinite(r.durationMin)) return r.durationMin
  return drive(r.from, r.to) + rules.boardingMin + rules.stopMin * Math.max(0, r.stops || 0)
}

/** Walk one driver's rides in time order. The first ride of each block starts in position. */
export function evalChain<P>(rides: ChainRide<P>[], drive: Drive<P>, rules: Rules): ChainStep[] {
  const sorted = [...rides].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const out: ChainStep[] = []
  let prevRide: ChainRide<P> | null = null
  let prevEnd = 0
  for (const r of sorted) {
    const sameBlock: boolean = prevRide != null && shiftOf(prevRide.at) === shiftOf(r.at) && dubaiParts(prevRide.at).ymd === dubaiParts(r.at).ymd
    let arrive: number | null = null
    let emptyMin = 0
    if (prevRide != null && sameBlock) { emptyMin = drive(prevRide.to, r.from); arrive = prevEnd + emptyMin * MIN }
    const pickup: number = arrive != null && arrive > r.at ? arrive : r.at
    const end: number = pickup + rideMinutes(r, drive, rules) * MIN
    out.push({ id: r.id, first: arrive == null, arrive, lateness: arrive == null ? -Infinity : (arrive - r.at) / MIN, pickup, end, emptyMin })
    prevRide = r
    prevEnd = end
  }
  return out
}

/** Blocks a set of rides touches on one day, and their hours. A weekend time range (minutes from–to) counts its own length. */
export function hoursOfShifts(shifts: Iterable<Shift>, weekend?: Range | null): number {
  let h = 0
  for (const s of new Set(shifts)) h += s === 'W' && weekend ? (weekend[1] - weekend[0]) / 60 : SHIFT_WINDOW[s].hours
  return h
}
/** Weekend time range of a driver on one day: [from, to) in minutes of the day. null = the whole day. */
export type Range = [number, number]
/** Is this pickup inside his weekend range? (Mon–Fri, or no range = always.) Same rule as the SQL gozy_driver_on_shift(). */
export function inRange(weekend: Range | null | undefined, at: number): boolean {
  if (!weekend || shiftOf(at) !== 'W') return true
  const m = dubaiParts(at).minutes
  return m >= weekend[0] && m < weekend[1]
}
/** "10:00–18:00" */
export function rangeLabel(r: Range): string {
  const t = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  return `${t(r[0])}–${t(r[1])}`
}

export type FitMode = 'green' | 'amber'
/** Can this driver add ride r to his chain?
 *  green: he is at the door earlyMin before the slot. amber: up to lateMaxMin after it.
 *  In both modes no other ride of his may get worse than it is today (or worse than "green"). */
export function fitsChain<P>(chain: ChainRide<P>[], r: ChainRide<P>, drive: Drive<P>, rules: Rules, mode: FitMode): boolean {
  const others = chain.filter(x => x.id !== r.id)
  for (const s of others) if (Math.abs(s.at - r.at) < rules.minGapMin * MIN) return false     // one car, one ride per slot
  // What "worse" is measured against: the chain as it is today. When r is already on it
  // (asking "can he keep it?") that includes r — keeping what is already planned can never count as
  // making a neighbour worse, so a plan that stands is left alone on every later run.
  const has = others.length !== chain.length
  const before = new Map(evalChain(has ? chain : others, drive, rules).map(s => [s.id, s.lateness]))
  const after = evalChain([...others, r], drive, rules)
  const limit = mode === 'green' ? -rules.earlyMin : rules.lateMaxMin
  for (const s of after) {
    if (s.id === r.id) { if (s.lateness > limit) return false; continue }
    const was = before.get(s.id) ?? -Infinity
    if (s.lateness > Math.max(was, -rules.earlyMin)) return false
  }
  return true
}

// ─── green / amber / red for the Board ───────────────────────
export interface Issue { level: Level | 'info'; code: string; text: string }

export interface BoardRide<P> extends ChainRide<P> {
  subscriberId: string
  driverId: string | null
  bookedAt: number | null         // the slot the customer booked (null = unknown)
  mainDriverId: string | null     // the customer's preferred driver
  ghost?: boolean                 // the planner said nobody can take it; the old driver is kept on it only so it is never empty
}
export interface BoardDriver {
  id: string
  name: string
  shifts: Shift[] | null          // blocks he is on that day; null = no shifts entered for him yet (works in every block, as before)
  off: boolean                    // day off
  weekend?: Range | null          // Sat / Sun: his time range that day (null = the whole day)
}
export interface RideVerdict { level: Level; issues: Issue[]; step: ChainStep | null }
export interface DriverVerdict { level: Level | 'off'; rides: number; hours: number; overHours: boolean; shifts: Shift[] }
export interface DayVerdict {
  rides: Map<string, RideVerdict>
  drivers: Map<string, DriverVerdict>
  totals: { rides: number; green: number; amber: number; red: number; unassigned: number; moved: number; emptyMin: number; onDuty: number; overHours: number; overFaces: number }
}

const worst = (a: Level, b: Level): Level => (a === 'red' || b === 'red') ? 'red' : (a === 'amber' || b === 'amber') ? 'amber' : 'green'

/** Colour every ride of one day.
 *  facesThisWeek: per customer, how many different drivers she has this week (all days). */
export function evaluateDay<P>(
  rides: BoardRide<P>[], drivers: BoardDriver[], drive: Drive<P>, rules: Rules,
  facesThisWeek: Map<string, number> = new Map(),
): DayVerdict {
  const byDriver = new Map<string, BoardRide<P>[]>()
  // a "nobody fits" ride holds no place on its old driver's chain (the planner does not count it there either)
  for (const r of rides) if (r.driverId && !r.ghost) { const a = byDriver.get(r.driverId) ?? []; a.push(r); byDriver.set(r.driverId, a) }
  const drv = new Map(drivers.map(d => [d.id, d]))
  const onShift = (d: BoardDriver | undefined, s: Shift, at: number): boolean => !!d && !d.off && (d.shifts == null || (d.shifts.includes(s) && inRange(d.weekend, at)))

  const out = new Map<string, RideVerdict>()
  const steps = new Map<string, ChainStep>()
  for (const [, list] of byDriver) for (const st of evalChain(list, drive, rules)) steps.set(st.id, st)

  let emptyMin = 0, moved = 0
  for (const r of rides) {
    const issues: Issue[] = []
    const shift = shiftOf(r.at)
    const d = r.driverId ? drv.get(r.driverId) : undefined
    const step = steps.get(r.id) ?? null
    if (!r.driverId) {
      issues.push({ level: 'red', code: 'no_driver', text: 'no driver' })
    } else if (r.ghost) {
      issues.push({ level: 'red', code: 'nobody_fits', text: `nobody can take this ride — still with ${d ? d.name : 'its old driver'} until you move it` })
    } else {
      if (!d) issues.push({ level: 'red', code: 'driver_inactive', text: 'driver is not active' })
      else if (d.off) issues.push({ level: 'red', code: 'driver_off', text: `${d.name} is off that day` })
      else if (d.shifts != null && !d.shifts.includes(shift)) issues.push({ level: 'red', code: 'not_rostered', text: `${d.name} is not on ${SHIFT_NAME[shift].toLowerCase()} that day` })
      else if (d.shifts != null && !inRange(d.weekend, r.at)) issues.push({ level: 'red', code: 'not_rostered', text: `${d.name} works ${rangeLabel(d.weekend!)} that day` })
      const same = (byDriver.get(r.driverId) ?? []).filter(x => x.id !== r.id && Math.abs(x.at - r.at) < rules.minGapMin * MIN)
      if (same.length) issues.push({ level: 'red', code: 'double_booked', text: `double-booked at ${hhmm(r.at)}` })
      if (step && step.arrive != null) {
        const late = Math.round(step.lateness)
        if (late > rules.lateMaxMin) issues.push({ level: 'red', code: 'cannot_reach', text: `can't reach pickup: arrives ${hhmm(step.arrive)}, ${late} min late` })
        else if (late > 0) issues.push({ level: 'amber', code: 'late', text: `pickup about ${late} min late` })
        else if (late > -rules.earlyMin) issues.push({ level: 'amber', code: 'tight', text: `tight: arrives ${hhmm(step.arrive)}, less than ${rules.earlyMin} min before` })
        emptyMin += step.emptyMin
      }
      if (r.mainDriverId && r.mainDriverId !== r.driverId) {
        const main = drv.get(r.mainDriverId)
        if (onShift(main, shift, r.at)) issues.push({ level: 'amber', code: 'not_main', text: `not the main driver (${main!.name} is on ${SHIFT_NAME[shift].toLowerCase()})` })
        else issues.push({ level: 'info', code: 'main_off', text: `main driver${main ? ' ' + main.name : ''} is not on this block` })
      }
    }
    if (r.bookedAt != null && Math.abs(r.bookedAt - r.at) >= MIN) { issues.push({ level: 'amber', code: 'moved', text: `moved from ${hhmm(r.bookedAt)}` }); moved++ }
    const faces = facesThisWeek.get(r.subscriberId) ?? 0
    if (faces > rules.maxFaces) issues.push({ level: 'amber', code: 'faces', text: `${faces} different drivers this week` })
    let level: Level = 'green'
    for (const i of issues) if (i.level !== 'info') level = worst(level, i.level)
    out.set(r.id, { level, issues, step })
  }

  const dv = new Map<string, DriverVerdict>()
  let onDuty = 0, overHours = 0
  for (const d of drivers) {
    const list = byDriver.get(d.id) ?? []
    const shifts = d.shifts != null ? d.shifts : Array.from(new Set(list.filter(x => !x.noHours).map(x => shiftOf(x.at))))
    const hours = hoursOfShifts(shifts, d.weekend)
    const over = hours > rules.maxDayHours                    // colour only — nothing is refused because of it
    let level: Level = over ? 'red' : 'green'
    for (const r of list) level = worst(level, out.get(r.id)!.level)
    const working = !d.off && (shifts.length > 0 || list.length > 0)
    if (working) onDuty++
    if (over) overHours++
    dv.set(d.id, { level: d.off && !list.length ? 'off' : level, rides: list.length, hours, overHours: over, shifts })
  }
  const totals = { rides: rides.length, green: 0, amber: 0, red: 0, unassigned: 0, moved, emptyMin: Math.round(emptyMin), onDuty, overHours, overFaces: 0 }
  for (const r of rides) { const v = out.get(r.id)!; totals[v.level]++; if (!r.driverId) totals.unassigned++ }
  for (const [, n] of facesThisWeek) if (n > rules.maxFaces) totals.overFaces++
  return { rides: out, drivers: dv, totals }
}
