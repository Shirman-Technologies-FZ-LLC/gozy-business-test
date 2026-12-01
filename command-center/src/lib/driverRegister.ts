// ============================================================
// GOZY — the driver register (AK's standard Excel file, 21 Nov 2026)
// File: gozy-ops/src/lib/driverRegister.ts   (NEW — Drivers page, tasks 6.1 / 6.2 / 6.3)
//
// 20 columns, all must be filled. The same rules are checked again on the
// server (apps/api/src/web/opsDrivers.ts) — this file only lets the page say
// what is wrong before anything is sent.
// ============================================================

import type { Sheet, Cell } from './xlsxRead'
import { SHIFT_WINDOW, SHIFT_NAME, dubaiParts, type Shift } from './dcmRules'

export const FIELDS = [
  { key: 'driver_id',        label: 'Driver ID',                    group: 'driver', kind: 'text' },
  { key: 'name',             label: 'Driver full name',             group: 'driver', kind: 'text' },
  { key: 'nationality',      label: 'Nationality',                  group: 'driver', kind: 'text' },
  { key: 'phone',            label: 'Driver Contact No',            group: 'driver', kind: 'phone' },
  { key: 'rta_permit_no',    label: 'RTA driver permit card no.',   group: 'docs',   kind: 'text' },
  { key: 'permit_expiry',    label: 'Permit expiry',                group: 'docs',   kind: 'date' },
  { key: 'licence_no',       label: 'Driving licence no.',          group: 'docs',   kind: 'text' },
  { key: 'base_location',    label: 'Driver base location',         group: 'driver', kind: 'text' },
  { key: 'usual_areas',      label: 'Usual Job Areas',              group: 'driver', kind: 'text' },
  { key: 'licence_expiry',   label: 'Licence expiry',               group: 'docs',   kind: 'date' },
  { key: 'vehicle_make',     label: 'Vehicle Make',                 group: 'car',    kind: 'text' },
  { key: 'color',            label: 'Color',                        group: 'car',    kind: 'text' },
  { key: 'vehicle_year',     label: 'Vehicle Year',                 group: 'car',    kind: 'year' },
  { key: 'plate_no',         label: 'Plate no.',                    group: 'car',    kind: 'text' },
  { key: 'plate_code',       label: 'Plate code',                   group: 'car',    kind: 'text' },
  { key: 'emirate',          label: 'Emirate',                      group: 'car',    kind: 'text' },
  { key: 'chassis_no',       label: 'Vehicle permit / chassis no.', group: 'docs',   kind: 'text' },
  { key: 'insurance_expiry', label: 'Insurance expiry',             group: 'docs',   kind: 'date' },
  { key: 'photo_received',   label: 'Photo received',               group: 'driver', kind: 'yesno' },
  { key: 'uber_rating',      label: 'Uber Rating',                  group: 'driver', kind: 'rating' },
] as const
export type FieldKey = typeof FIELDS[number]['key']
export type RegisterRow = Record<FieldKey, string>
export const emptyRow = (): RegisterRow => Object.fromEntries(FIELDS.map(f => [f.key, ''])) as RegisterRow
const LABEL = Object.fromEntries(FIELDS.map(f => [f.key, f.label])) as Record<FieldKey, string>

const clean = (v: unknown): string => String(v ?? '').replace(/[\u00a0\s]+/g, ' ').trim()
const norm = (v: unknown): string => clean(v).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const pad = (n: number) => String(n).padStart(2, '0')
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** 050 123 4567, +971 50 123 4567, 00971501234567 → 971501234567. '' = not a phone. (Same rule as the server and the driver app.) */
export function normPhone(input: unknown): string {
  let d = String(input ?? '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (d.startsWith('0')) d = '971' + d.slice(1)
  return d.length >= 9 && d.length <= 15 ? d : ''
}
export function niceName(input: unknown): string {
  const s = clean(input)
  if (!s || (s !== s.toUpperCase() && s !== s.toLowerCase())) return s
  return s.toLowerCase().replace(/(^|[\s\-'])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase())
}
const validYmd = (y: number, m: number, d: number): string | null => {
  const dt = new Date(Date.UTC(y, m - 1, d))
  return y >= 1990 && y <= 2100 && dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null
}
/** A date cell → YYYY-MM-DD. Reads a real Excel date (a number) and text as 03.10.2028 / 03/10/2028 / 03-10-2028 (day first) or 2028-10-03. */
export function readDate(v: Cell | undefined): string | null {
  if (typeof v === 'number') {
    if (v < 32874 || v > 73415) return null                    // 1990 … 2100 as Excel day numbers
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000)
    return validYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())
  }
  const s = clean(v)
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (m) return validYmd(+m[1], +m[2], +m[3])
  m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(s)
  if (m) return validYmd(+m[3], +m[2], +m[1])
  return null
}
export const showDate = (ymd: string | null | undefined): string => (ymd && /^\d{4}-\d{2}-\d{2}/.test(ymd) ? `${ymd.slice(8, 10)} ${MON[+ymd.slice(5, 7) - 1]} ${ymd.slice(0, 4)}` : '—')
export const isExpired = (ymd: string | null | undefined, today: string): boolean => !!ymd && /^\d{4}-\d{2}-\d{2}/.test(ymd) && ymd.slice(0, 10) < today
export const plateOf = (r: { plate_code?: string; plate_no?: string }): string => `${clean(r.plate_code).toUpperCase()} ${clean(r.plate_no)}`.trim()

/** One row → clean values, or what is wrong with it (the first problem, in plain words). */
export function checkRow(input: Partial<Record<FieldKey, unknown>>): { ok: true; row: RegisterRow; phone: string } | { ok: false; error: string } {
  const row = emptyRow()
  for (const f of FIELDS) row[f.key] = clean(input[f.key])
  const empty = FIELDS.filter(f => !row[f.key])
  if (empty.length) return { ok: false, error: empty.length > 3 ? `${empty.length} empty cells: ${empty.slice(0, 3).map(f => f.label).join(', ')} …` : `empty: ${empty.map(f => f.label).join(', ')}` }
  const phone = normPhone(row.phone)
  if (!phone) return { ok: false, error: `${LABEL.phone} is not a phone number` }
  for (const f of FIELDS) if (f.kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(row[f.key])) return { ok: false, error: `${f.label} is not a date` }
  const year = Number(row.vehicle_year)
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return { ok: false, error: `${LABEL.vehicle_year} is not a year` }
  const rating = Number(row.uber_rating)
  if (!isFinite(rating) || rating < 0 || rating > 5) return { ok: false, error: `${LABEL.uber_rating} must be 0 to 5` }
  const photo = row.photo_received.toLowerCase()
  if (photo !== 'yes' && photo !== 'no') return { ok: false, error: `${LABEL.photo_received} must be Yes or No` }
  row.photo_received = photo === 'yes' ? 'Yes' : 'No'
  row.name = niceName(row.name)
  row.plate_code = row.plate_code.toUpperCase()
  for (const f of FIELDS) if (row[f.key].length > 120) return { ok: false, error: `${f.label} is too long` }
  return { ok: true, row, phone }
}

// ─── the Excel file ──────────────────────────────────────────
export interface FileRow { line: number; raw: RegisterRow; check: ReturnType<typeof checkRow> }
export type FileRead = { ok: true; rows: FileRow[] } | { ok: false; error: string }

const cellText = (v: Cell | undefined): string => {
  if (v === undefined) return ''
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000)
  return clean(v)
}
/** The register sheet → its rows. The header row is the one that has "Driver full name"; the example row and empty rows are skipped. */
export function readRegister(sheet: Sheet): FileRead {
  const want = new Map<string, FieldKey>(FIELDS.map(f => [norm(f.label), f.key]))
  let head = -1
  for (let r = 0; r < Math.min(sheet.length, 40); r++) if ((sheet[r] ?? []).some(c => norm(c) === norm('Driver full name'))) { head = r; break }
  if (head < 0) return { ok: false, error: 'This is not the driver register: the column "Driver full name" was not found. Use "Download template".' }
  const col = new Map<FieldKey, number>()
  ;(sheet[head] ?? []).forEach((c, i) => { const k = want.get(norm(c)); if (k && !col.has(k)) col.set(k, i) })
  const missing = FIELDS.filter(f => !col.has(f.key))
  if (missing.length) return { ok: false, error: `Column${missing.length > 1 ? 's' : ''} missing in the file: ${missing.map(f => f.label).join(', ')}. Nobody was added — use "Download template".` }
  const rows: FileRow[] = []
  for (let r = head + 1; r < sheet.length; r++) {
    const cells = sheet[r] ?? []
    const raw = emptyRow()
    for (const f of FIELDS) {
      const v = cells[col.get(f.key)!]
      raw[f.key] = f.kind === 'date' ? (v === undefined || clean(v) === '' ? '' : readDate(v) ?? cellText(v)) : cellText(v)
    }
    if (FIELDS.every(f => !raw[f.key])) continue                         // an empty line
    if (/\(example\)/i.test(raw.driver_id)) continue                     // the example line of the template
    rows.push({ line: r + 1, raw, check: checkRow(raw) })
  }
  if (!rows.length) return { ok: false, error: 'The file has no drivers below the header (the example line does not count).' }
  if (rows.length > 200) return { ok: false, error: 'At most 200 drivers in one file.' }
  // the same phone or Driver ID twice in the file
  const phones = new Map<string, string>(), ids = new Map<string, string>()
  for (const x of rows) {
    if (!x.check.ok) continue
    const id = x.check.row.driver_id.toUpperCase()
    if (phones.has(x.check.phone)) x.check = { ok: false, error: `same phone as ${phones.get(x.check.phone)}` }
    else if (ids.has(id)) x.check = { ok: false, error: `same Driver ID as ${ids.get(id)}` }
    else { phones.set(x.check.phone, x.check.row.driver_id); ids.set(id, x.check.row.name) }
  }
  return { ok: true, rows }
}

/** A driver as the database has him → the 20 fields (for the profile and the Edit form). */
export function rowOfDriver(d: { name?: string | null; phone?: string | null; vehicle_model?: string | null; vehicle_plate?: string | null; register?: Record<string, unknown> | null }): RegisterRow {
  const row = emptyRow()
  const reg = d.register ?? {}
  for (const f of FIELDS) row[f.key] = clean(reg[f.key])
  row.name = clean(d.name); row.phone = clean(d.phone); row.vehicle_make = clean(d.vehicle_model)
  if (!row.plate_no && !row.plate_code && d.vehicle_plate) {             // a driver from before the register: "L 40247" → code + number
    const m = /^([A-Za-z]{1,3})\s+(.+)$/.exec(clean(d.vehicle_plate))
    if (m) { row.plate_code = m[1].toUpperCase(); row.plate_no = m[2] } else row.plate_no = clean(d.vehicle_plate)
  }
  return row
}

/** The phone as the driver types it in the app: 050 194 2354 (any way of typing it logs him in). */
export function phoneForDriver(phone: string): string {
  const d = normPhone(phone)
  if (!d) return String(phone ?? '')
  return d.startsWith('971') && d.length === 12 ? `0${d.slice(3, 5)} ${d.slice(5, 8)} ${d.slice(8)}` : `00${d.slice(0, 3)} ${d.slice(3)}`
}

/** The file ops gets after adding drivers: one line per new driver with his app login. Opens in Excel. */
export function loginsCsv(added: { driver_id: string; name: string; phone: string; password: string }[]): string {
  const q = (s: string) => `"${String(s).replace(/"/g, '""')}"`
  const safe = (s: string) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s)          // never a formula when the file is opened in Excel
  return '\ufeff' + ['Driver ID,Driver full name,Phone (app login),Password', ...added.map(a => [safe(a.driver_id), safe(a.name), phoneForDriver(a.phone), a.password].map(q).join(','))].join('\r\n') + '\r\n'
}

// ════════════════════════════════════════════════════════════
// Drivers page (22 Nov 2026, AK): where every driver is now, his documents,
// what Pause / Left Gozy would do. Pure — no database. Words on the page:
//   Working = active · Paused = suspended (or inactive) · Left Gozy = removed
// ════════════════════════════════════════════════════════════

export const OPEN_RIDE = ['pending', 'scheduled', 'assigned', 'confirmed']
const FINAL_RIDE = ['completed', 'cancelled', 'reset', 'expired', 'failed', 'no_show']
/** In-ride words — the driver app's (en_route, waiting_*, active, at_stop_*) and the older ones. */
const LIVE_WORDS = ['en_route', 'waiting_free', 'waiting_charged', 'no_show_warning', 'active', 'at_stop_free', 'at_stop_charged', 'at_stop_warning',
  'on_the_way', 'arrived', 'waiting', 'journey_started', 'back_in_car', 'activated', 'in_progress']

export interface DRide {
  id: string; driver_id: string | null; status: string | null; scheduled_for: string
  en_route_at?: string | null; arrived_at?: string | null; journey_started_at?: string | null; completed_at?: string | null
  group_ref?: string | null; booking_ref?: string | null; customer?: string | null
}
const ts = (v: string | null | undefined): number | null => {
  if (!v) return null
  const s = String(v).trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')
  const t = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}Z`)
  return isNaN(t) ? null : t
}
/** He is on this ride right now: driving to the pickup, waiting there, customer in the car, or at a stop. */
export function isLiveRide(r: DRide, now: number): boolean {
  const s = String(r.status ?? '').toLowerCase()
  if (FINAL_RIDE.includes(s) || ts(r.completed_at) != null) return false
  const at = ts(r.scheduled_for)
  if (at == null || at < now - 8 * 3600_000 || at > now + 2 * 3600_000) return false        // an old ride nobody closed is not "now"
  return LIVE_WORDS.includes(s) || ts(r.en_route_at) != null || ts(r.arrived_at) != null || ts(r.journey_started_at) != null
}
export function rideStage(r: DRide): string {
  const s = String(r.status ?? '').toLowerCase()
  if (s.startsWith('at_stop')) return 'at a stop'
  if (ts(r.journey_started_at) != null || ['active', 'journey_started', 'back_in_car', 'in_progress'].includes(s)) return 'customer in the car'
  if (ts(r.arrived_at) != null || s.startsWith('waiting') || s === 'no_show_warning' || s === 'arrived') return 'waiting at the pickup'
  return 'driving to the pickup'
}

/** His DCM shifts for today. rostered = false → no shifts entered: the planner may give him rides at any time. */
export interface ShiftDay { rostered: boolean; shifts: Shift[]; weekend: [number, number] | null; off: boolean; weekendDay: boolean }
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
function windows(day: ShiftDay): { shift: Shift; start: number; end: number }[] {
  if (day.weekendDay) {
    if (!day.shifts.includes('W')) return []
    return [{ shift: 'W', start: day.weekend ? day.weekend[0] : 0, end: day.weekend ? day.weekend[1] : 24 * 60 }]
  }
  return (['M', 'A', 'E'] as Shift[]).filter(s => day.shifts.includes(s)).map(s => ({ shift: s, start: SHIFT_WINDOW[s].start, end: SHIFT_WINDOW[s].end }))
}
export function onShiftNow(day: ShiftDay, minutes: number): boolean {
  if (day.off) return false
  if (!day.rostered) return true
  return windows(day).some(w => minutes >= w.start && minutes < w.end)
}
/** "Afternoon 13:00–16:45" · "Morning · Evening" · "Weekend 10:00–18:00" · "Day off" · "No shift today" · "No shifts entered" */
export function shiftText(day: ShiftDay): string {
  if (day.off) return 'Day off'
  if (!day.rostered) return 'No shifts entered'
  const w = windows(day)
  if (!w.length) return 'No shift today'
  if (w.length === 1) return `${SHIFT_NAME[w[0].shift]} ${hm(w[0].start)}–${hm(w[0].end)}`
  return w.map(x => SHIFT_NAME[x.shift]).join(' · ')
}
function laterShift(day: ShiftDay, minutes: number): string {
  const next = windows(day).find(w => w.start > minutes)
  if (next) return `${SHIFT_NAME[next.shift]} from ${hm(next.start)}`
  return windows(day).length ? 'shift ended' : 'no shift today'
}

export type NowKey = 'on_ride' | 'on_shift' | 'off_shift' | 'day_off' | 'paused' | 'left'
export const NOW_LABEL: Record<NowKey, string> = { on_ride: 'ON RIDE', on_shift: 'ON SHIFT · FREE', off_shift: 'OFF SHIFT', day_off: 'DAY OFF', paused: 'PAUSED', left: 'LEFT GOZY' }
export interface DriverNow { key: NowKey; text: string; ride: DRide | null; anyTime: boolean }
/** Where the driver is now. rides = his rides around today (any status). */
export function driverNow(status: string | null | undefined, rides: DRide[], day: ShiftDay, now: number, backOn?: string | null): DriverNow {
  const st = String(status ?? '')
  if (st === 'removed') return { key: 'left', text: '', ride: null, anyTime: false }
  if (st !== 'active') return { key: 'paused', text: '', ride: null, anyTime: false }
  const live = rides.filter(r => isLiveRide(r, now)).sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for))[0]
  if (live) return { key: 'on_ride', text: `${rideStage(live)}${live.customer ? ` · ${live.customer}` : ''}`, ride: live, anyTime: false }
  const minutes = dubaiParts(now).minutes
  const next = nextRide(rides, now)
  const nextText = next ? `next ride ${hm(dubaiParts(ts(next.scheduled_for)!).minutes)}${next.customer ? ` ${next.customer}` : ''}` : ''
  if (day.off) return { key: 'day_off', text: backOn ? `back ${backOn}` : 'day off today', ride: null, anyTime: false }
  if (onShiftNow(day, minutes)) return { key: 'on_shift', text: !day.rostered ? 'no shifts entered — any time' : nextText || 'no ride yet', ride: null, anyTime: !day.rostered }
  return { key: 'off_shift', text: [laterShift(day, minutes), nextText].filter(Boolean).join(' · '), ride: null, anyTime: false }
}
/** His next ride still to come today (not under way, not finished). */
export function nextRide(rides: DRide[], now: number): DRide | null {
  const today = dubaiParts(now).ymd
  return rides.filter(r => OPEN_RIDE.includes(String(r.status ?? '')) && !isLiveRide(r, now))
    .filter(r => { const t = ts(r.scheduled_for); return t != null && t > now - 15 * 60_000 && dubaiParts(t).ymd === today })
    .sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for))[0] ?? null
}
/** His rides today that count (not cancelled). */
export const ridesToday = (rides: DRide[], now: number): number => {
  const today = dubaiParts(now).ymd
  return rides.filter(r => { const t = ts(r.scheduled_for); return t != null && dubaiParts(t).ymd === today && !['cancelled', 'reset', 'expired', 'failed'].includes(String(r.status ?? '')) }).length
}

// ─── documents ───────────────────────────────────────────────
export const SOON_DAYS = 30
export type DocKey = 'permit' | 'licence' | 'insurance'
export interface Doc { key: DocKey; label: string; no: string; date: string; state: 'ok' | 'soon' | 'expired' | 'missing'; days: number | null }
const dayNum = (ymd: string) => Math.round(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10)) / 86400000)
/** RTA permit, driving licence, car insurance — from his register. */
export function docsOf(register: Record<string, unknown> | null | undefined, today: string): Doc[] {
  const reg = register ?? {}
  const one = (key: DocKey, label: string, noKey: string, dateKey: string): Doc => {
    const date = clean(reg[dateKey]).slice(0, 10), no = clean(reg[noKey])
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { key, label, no, date: '', state: 'missing', days: null }
    const days = dayNum(date) - dayNum(today)
    return { key, label, no, date, days, state: days < 0 ? 'expired' : days <= SOON_DAYS ? 'soon' : 'ok' }
  }
  return [one('licence', 'Driving licence', 'licence_no', 'licence_expiry'), one('permit', 'RTA permit', 'rta_permit_no', 'permit_expiry'), one('insurance', 'Car insurance', '', 'insurance_expiry')]
}
const RANK = { expired: 0, soon: 1, missing: 2, ok: 3 } as const
/** The one to show first: expired, then the soonest to expire, then missing. */
export function worstDoc(docs: Doc[]): Doc | null {
  return [...docs].sort((a, b) => RANK[a.state] - RANK[b.state] || (a.days ?? 99999) - (b.days ?? 99999))[0] ?? null
}
export function docText(d: Doc): string {
  if (d.state === 'missing') return 'not entered'
  if (d.state === 'expired') return `expired ${showDate(d.date)}`
  if (d.state === 'soon') return d.days === 0 ? 'expires today' : `expires in ${d.days} day${d.days === 1 ? '' : 's'}`
  return `valid until ${showDate(d.date)}`
}
/** "Hi Mohammed, your driving licence expires on 28 Nov 2026. Please send us the new one." */
export function docMessage(name: string, d: Doc): string {
  const first = clean(name).split(/\s+/).find(w => !/^(mr|mrs|ms|dr)\.?$/i.test(w)) ?? ''
  const what = d.label.toLowerCase()
  const when = d.state === 'expired' ? `expired on ${showDate(d.date)}` : `expires on ${showDate(d.date)}`
  return `Hi ${first}, your ${what} ${when}. Please send us the new one.`
}

// ─── Pause / Left Gozy: what would happen ────────────────────
/** His coming rides that would lose him, and how many ops must give a driver by hand
 *  (the same rule as the server: on-demand rides, commute today, commute tomorrow once it is 17:00 in Dubai). */
export function releaseCount(rides: DRide[], now: number): { total: number; byHand: number } {
  const p = dubaiParts(now)
  const tomorrow = new Date(Date.UTC(+p.ymd.slice(0, 4), +p.ymd.slice(5, 7) - 1, +p.ymd.slice(8, 10) + 1)).toISOString().slice(0, 10)
  let total = 0, byHand = 0
  for (const r of rides) {
    const t = ts(r.scheduled_for)
    if (t == null || t <= now || !OPEN_RIDE.includes(String(r.status ?? ''))) continue
    total++
    const day = dubaiParts(t).ymd
    if (!String(r.group_ref ?? '').startsWith('RS') || day <= p.ymd || (day === tomorrow && p.minutes >= 17 * 60)) byHand++
  }
  return { total, byHand }
}
/** The word ops types to confirm "Left Gozy": his last name, in capitals. */
export const confirmWord = (name: string): string => (clean(name).split(/\s+/).filter(Boolean).pop() ?? '').toUpperCase()
