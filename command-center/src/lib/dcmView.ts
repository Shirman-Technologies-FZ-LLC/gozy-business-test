// ============================================================
// GOZY — DCM view maths shared by the four pages (pure)   (NEW, 12 Nov 2026)
// File: gozy-ops/src/lib/dcmView.ts
// ============================================================

import { evaluateDay, SLOT_TIMES, SHIFT_SLOTS, SHIFT_WINDOW, dubaiParts, hhmm, type BoardDriver, type BoardRide, type DayVerdict, type Level, type Shift } from './dcmRules'
import { WEEKS_PER_MONTH, noRides, statement, monthHours, type RidesByShift, type Statement } from './dcmMoney'
import { dowOf, facesOf, isOff, shiftsOn, weekendRangeOn, type DcmData, type DcmDriver, type DcmRide } from '../hooks/useDcmData'

export interface DayView {
  ymd: string; dow: number; weekend: boolean
  rides: DcmRide[]
  drivers: BoardDriver[]
  verdict: DayVerdict
  worst: Level | 'none'
}

/** Colour one day with the planner's rules. */
export function dayView(d: DcmData, ymd: string, faces: Map<string, Set<string>>): DayView {
  const dow = dowOf(ymd)
  const weekend = dow === 0 || dow === 6
  // a ride without a driver: commute rides always; on Sat / Sun also on-demand / schedule rides (nobody in range → ops fix)
  const rides = d.rides.filter(r => r.ymd === ymd && (r.driverId != null || r.commute || weekend))
  const withRide = new Set(rides.map(r => r.driverId).filter(Boolean) as string[])
  const drivers: BoardDriver[] = d.drivers.filter(x => x.active || withRide.has(x.id)).map(x => ({
    id: x.id, name: x.name,
    shifts: d.rostered.has(x.id) ? shiftsOn(d.shifts, x.id, dow) : null,            // no shifts entered for him yet → works in every block
    weekend: d.rostered.has(x.id) ? weekendRangeOn(d.shifts, x.id, dow) : null,     // Sat / Sun: his time range
    off: isOff(d.daysOff, x.id, ymd),
  }))
  const board: BoardRide<number>[] = rides.map(r => ({
    id: r.id, at: r.at, from: r.from, to: r.to, stops: r.stops, noHours: !r.commute, ghost: r.ghost,
    subscriberId: r.subscriberId, driverId: r.driverId, bookedAt: r.bookedAt, mainDriverId: r.mainDriverId,
  }))
  const count = new Map<string, number>()
  for (const [sub, set] of faces) count.set(sub, set.size)
  const verdict = evaluateDay(board, drivers, d.drive, d.rules, count)
  const worst: Level | 'none' = !rides.length ? 'none' : verdict.totals.red ? 'red' : verdict.totals.amber ? 'amber' : 'green'
  return { ymd, dow, weekend, rides, drivers, verdict, worst }
}
export function weekViews(d: DcmData): DayView[] {
  const faces = facesOf(d.rides)
  return d.days.map(ymd => dayView(d, ymd, faces))
}

/** A ride counts as served when it has a driver and is not red. */
export const served = (v: DayView, r: DcmRide): boolean => !!r.driverId && v.verdict.rides.get(r.id)?.level !== 'red'

/** Which of the 9 columns a ride sits in: its own slot, else the nearest slot of its block. −1 on a weekend. */
export function columnOf(r: DcmRide): number {
  if (r.shift === 'W') return -1
  const t = hhmm(r.at)
  const exact = SLOT_TIMES.indexOf(t)
  if (exact >= 0) return exact
  const m = dubaiParts(r.at).minutes
  let best = -1, gap = Infinity
  for (const s of SHIFT_SLOTS[r.shift]) { const [h, mm] = s.split(':').map(Number); const g = Math.abs(h * 60 + mm - m); if (g < gap) { gap = g; best = SLOT_TIMES.indexOf(s) } }
  return best
}
export const shiftOfColumn = (i: number): Shift => (i < 3 ? 'M' : i < 6 ? 'A' : 'E')

export interface Headline {
  drivers: number; driversSub: string
  customers: number; perDriver: string
  trips: number; revenue: number
  filled: number | null; filledLevel: Level
  customerRides: number; customerWithDriver: number; customerFilled: number | null
}
export function headline(d: DcmData, views: DayView[]): Headline {
  const rostered = new Set(d.shifts.map(s => s.driver_id))                      // with at least one shift this week
  const active = d.drivers.filter(x => x.active).length
  const drivers = rostered.size || active
  let weekdayCommuteServed = 0
  let customerRides = 0, customerWithDriver = 0                               // customer slots: Mon–Fri commute rides of the week, how many have a driver who can do it (not red)
  for (const v of views) if (!v.weekend) for (const r of v.rides) if (r.commute) {
    customerRides++
    if (served(v, r)) { customerWithDriver++; weekdayCommuteServed++ }
  }
  // trips a month = what the drivers' statements add up to (this week × 4.33, + the weekend blocks)
  let trips = 0
  for (const [, r] of ridesPerDriver(d, views, 'projected')) trips += r.M + r.A + r.E + r.W
  const slots = d.shifts.filter(s => s.shift !== 'W').length * 3
  const filled = slots ? (weekdayCommuteServed / slots) * 100 : null
  const filledLevel: Level = filled == null ? 'amber' : filled > d.money.targetHi ? 'red' : filled < d.money.targetLo ? 'amber' : 'green'
  return {
    drivers, driversSub: rostered.size ? 'with shifts this week' : 'active · shifts not entered',
    customers: d.customers, perDriver: drivers ? `${(d.customers / drivers).toFixed(2)} per driver` : '—',
    trips, revenue: trips * d.money.revenue, filled, filledLevel,
    customerRides, customerWithDriver, customerFilled: customerRides ? (customerWithDriver / customerRides) * 100 : null,
  }
}

/** Rides a month per driver and block — projected from this week, or what was really driven this month. */
export function ridesPerDriver(d: DcmData, views: DayView[], mode: 'projected' | 'actual'): Map<string, RidesByShift> {
  const out = new Map<string, RidesByShift>()
  const add = (id: string, s: Shift, n: number) => { const r = out.get(id) ?? noRides(); r[s] += n; out.set(id, r) }
  if (mode === 'actual') {
    for (const r of d.monthRides) if (r.driverId && r.status === 'completed') add(r.driverId, r.shift, 1)
    return out
  }
  const hasWeekendRide = new Set<string>()
  for (const v of views) for (const r of v.rides) {
    if (!served(v, r) || !r.driverId) continue
    add(r.driverId, v.weekend ? 'W' : r.shift, WEEKS_PER_MONTH)
    if (v.weekend) hasWeekendRide.add(r.driverId)
  }
  // weekend blocks he accepted but with no ride booked yet this week → the expected rides
  for (const s of d.shifts) if (s.shift === 'W' && !hasWeekendRide.has(s.driver_id)) add(s.driver_id, 'W', d.money.weekendRidesPerBlock * WEEKS_PER_MONTH)
  return out
}
export const LEVEL_COLOR: Record<string, string> = { green: '#16a34a', amber: '#d97706', red: '#dc2626', off: '#cbd5e1', none: '#cbd5e1' }

// ── driver statements (Driver earnings + Financials) ───────────

export interface PilotRow {
  driver: DcmDriver
  blocks: number                 // blocks a week on the roster
  hours: number                  // hours a month from the roster
  st: Statement
  filled: number | null          // weekday rides ÷ weekday slots, percent
  missed: number
}
export function pilotRows(d: DcmData, views: DayView[], mode: 'projected' | 'actual'): PilotRow[] {
  const rides = ridesPerDriver(d, views, mode)
  const km = new Map<string, number>()
  if (mode === 'actual') for (const r of d.monthRides) if (r.driverId && r.status === 'completed' && r.km != null) km.set(r.driverId, (km.get(r.driverId) ?? 0) + r.km)
  const weekdayServed = new Map<string, number>()
  for (const v of views) if (!v.weekend) for (const r of v.rides) if (r.driverId && r.commute && served(v, r)) weekdayServed.set(r.driverId, (weekdayServed.get(r.driverId) ?? 0) + 1)
  return d.drivers
    .filter(x => x.active || rides.has(x.id))
    .map((driver): PilotRow => {
      const rows = d.shifts.filter(s => s.driver_id === driver.id)
      const mine = rows.map(s => s.shift)
      const weekendHours = rows.filter(s => s.shift === 'W').reduce((h, s) => h + (s.from_min != null && s.to_min != null ? (Number(s.to_min) - Number(s.from_min)) / 60 : SHIFT_WINDOW.W.hours), 0)
      const weekdayBlocks = mine.filter(s => s !== 'W').length
      const missed = d.missed[driver.id] ?? 0
      return {
        driver, blocks: mine.length, hours: monthHours(mine.filter(s => s !== 'W')) + weekendHours * WEEKS_PER_MONTH, missed,
        st: statement(d.money, rides.get(driver.id) ?? noRides(), { missed, swapsWeekly: mode === 'projected' && driver.swapsWeekly, passengerKm: km.get(driver.id) ?? 0 }),
        filled: weekdayBlocks ? ((weekdayServed.get(driver.id) ?? 0) / (weekdayBlocks * 3)) * 100 : null,
      }
    })
    .sort((a, b) => b.st.gross - a.st.gross || a.driver.name.localeCompare(b.driver.name))
}
