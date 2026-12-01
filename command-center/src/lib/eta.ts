import { Booking } from '../types'
import { parseTs, hhmm } from './journey'

/**
 * The driver's ETA to the pickup, as the backend's on-time check (P2.6) stores it
 * on the booking: eta_at / eta_checked_at / eta_source.
 *
 * The backend checks when he finishes the previous ride, 20 min before and 10 min
 * before the pickup — only until he taps "On the way". Target: at the door
 * 20 min before the pickup (plan_margin_min). The backend alerts ops when the ETA
 * is later than pickup − 5 min (eta_late_margin_min).
 */
export const PLAN_MARGIN_MIN = 20
export const LATE_MARGIN_MIN = 5

export type EtaTone = 'green' | 'amber' | 'red'

export interface EtaView {
  at:        number          // expected arrival at the pickup
  target:    number          // pickup − 20 min
  checkedAt: number | null
  tone:      EtaTone
  label:     string          // "on time" · "6 min behind" · "17 min late" · "at pickup"
}

const DONE = ['completed', 'cancelled', 'reset', 'no_show']

export function etaView(b: Booking, now = Date.now()): EtaView | null {
  if (!b.driver_id || DONE.includes(b.status) || b.arrived_at) return null
  const src = String(b.eta_source ?? '')
  const pickup = parseTs(b.scheduled_for)
  if (pickup == null) return null
  const target = pickup - PLAN_MARGIN_MIN * 60_000
  const checkedAt = parseTs(b.eta_checked_at)
  // After "On the way" the backend stops checking; an old ETA would mislead.
  if (b.en_route_at && (checkedAt == null || now - checkedAt > 5 * 60_000)) return null
  if (src === 'at_pickup') return { at: checkedAt ?? now, target, checkedAt, tone: 'green', label: 'at pickup' }
  if (!src.startsWith('google')) return null
  const at = parseTs(b.eta_at)
  if (at == null) return null
  const behind = Math.round((at - target) / 60_000)
  if (at <= target) return { at, target, checkedAt, tone: 'green', label: 'on time' }
  if (at <= pickup - LATE_MARGIN_MIN * 60_000) return { at, target, checkedAt, tone: 'amber', label: `${behind} min behind` }
  return { at, target, checkedAt, tone: 'red', label: `${behind} min late` }
}

export const ETA_COLOUR: Record<EtaTone, string> = { green: '#0f6e56', amber: '#d97706', red: '#dc2626' }

/** "1 token" · "1.5 tokens" */
export function fmtTokens(v: unknown): string | null {
  const n = Number(v)
  if (v == null || !isFinite(n)) return null
  const s = Number.isInteger(n) ? String(n) : n.toFixed(1)
  return `${s} token${n === 1 ? '' : 's'}`
}

/** 1.7 — the ride's cost line: charged after the ride, booked before it. */
export function costLine(b: Booking): { text: string; note: 'charged' | 'booked' } | null {
  const done = b.status === 'completed'
  if (done && b.rides_deducted != null) {
    const t = fmtTokens(b.rides_deducted)
    const km = Number(b.km_actual)
    if (!t) return null
    return { text: isFinite(km) && b.km_actual != null ? `${t} · ${Math.round(km)} km` : t, note: 'charged' }
  }
  const t = fmtTokens(b.rides_declared)
  if (!t) return null
  const est = Number(b.estimated_km ?? b.km_estimated)
  return { text: isFinite(est) && est > 0 ? `${t} · ~${Math.round(est)} km` : t, note: 'booked' }
}

export { hhmm }
