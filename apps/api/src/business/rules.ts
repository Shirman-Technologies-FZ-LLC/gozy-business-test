// ============================================================
// GOZY BUSINESS — TOKEN RULES (B4 Rulebook v0.1)   — pure code, no AI, no database
// File: apps/api/src/business/rules.ts
//
//  Trip      same emirate 1 token at any distance · under 7.1 km 0.5 · airport pickup 2
//            · +0.5 per stop · inter-emirate: Dubai hub table (Sharjah 2, Abu Dhabi 3),
//            other pairs by road-km bands (≤25 1 · 26–90 2 · 91–160 3 · 161–220 4 · >220 5)
//            · team trip 1 per car + 0.5 per extra pickup
//  Waiting   pickup 20 min free · stop 10 min free · airport 40 min free after landing
//            · then +0.5 per started 30 min · stay with me +0.5 per started 30 min
//  No-show   1 token · Cancel free until the driver is on the way, then 0.5
//            · company office pickup: no-show and cancel always free
//  Km pool   tokens × 20 km; extra km → 20 km = 1 token (month-end invoice)
// ============================================================

export type Emirate = 'Dubai' | 'Abu Dhabi' | 'Sharjah' | 'Ajman' | 'Umm Al Quwain' | 'Ras Al Khaimah' | 'Fujairah'
export const EMIRATES: Emirate[] = ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Umm Al Quwain', 'Ras Al Khaimah', 'Fujairah']

export const SHORT_TRIP_KM = 7.1
export const KM_PER_TOKEN = 20

/** Dubai hub table (B4.1). Pairs not listed here use the km bands. */
const DUBAI_HUB: Partial<Record<Emirate, number>> = { Sharjah: 2, 'Abu Dhabi': 3 }

export function kmBand(km: number): number {
  if (km <= 25) return 1
  if (km <= 90) return 2
  if (km <= 160) return 3
  if (km <= 220) return 4
  return 5
}

/** Tokens for crossing emirates (0 = same emirate). */
export function interEmirateTokens(a: Emirate | null, b: Emirate | null, km: number | null): number {
  if (!a || !b || a === b) return 0
  if (a === 'Dubai' && DUBAI_HUB[b] != null) return DUBAI_HUB[b]!
  if (b === 'Dubai' && DUBAI_HUB[a] != null) return DUBAI_HUB[a]!
  return kmBand(km ?? 0)
}

export interface TripPriceInput {
  pickupEmirate: Emirate | null
  dropoffEmirate: Emirate | null
  /** route km (pickup → stops → drop-off); null = unknown (then no short-trip discount) */
  km: number | null
  stops: number
  airportPickup: boolean
  /** extra pickups in a team trip (same car) */
  extraPickups?: number
}

export interface TripPrice { tokens: number; parts: Array<{ reason: 'trip' | 'short_trip' | 'airport' | 'stop'; tokens: number }> }

export function tripTokens(i: TripPriceInput): TripPrice {
  const parts: TripPrice['parts'] = []
  const cross = interEmirateTokens(i.pickupEmirate, i.dropoffEmirate, i.km)
  if (i.airportPickup) {
    parts.push({ reason: 'airport', tokens: Math.max(2, cross) })
  } else if (cross > 0) {
    parts.push({ reason: 'trip', tokens: cross })
  } else if (i.km != null && i.km < SHORT_TRIP_KM && i.stops === 0 && !(i.extraPickups ?? 0)) {
    parts.push({ reason: 'short_trip', tokens: 0.5 })
  } else {
    parts.push({ reason: 'trip', tokens: 1 })
  }
  const extra = Math.max(0, i.stops) + Math.max(0, i.extraPickups ?? 0)
  if (extra > 0) parts.push({ reason: 'stop', tokens: 0.5 * extra })
  return { tokens: parts.reduce((s, p) => s + p.tokens, 0), parts }
}

// ── waiting ──────────────────────────────────────────────────
export type WaitKind = 'pickup' | 'stop' | 'airport' | 'stay_with_me'
export const FREE_WAIT_MIN: Record<WaitKind, number> = { pickup: 20, stop: 10, airport: 40, stay_with_me: 0 }

/** Total waiting tokens after `minutes` of waiting (0.5 per started 30 min after the free time). */
export function waitTokens(kind: WaitKind, minutes: number): number {
  const over = minutes - FREE_WAIT_MIN[kind]
  if (over <= 0) return 0
  return 0.5 * Math.ceil(over / 30)
}

/** Number of 30-min blocks charged so far (used as the ledger ref: 'wait:pickup:2'). */
export function waitBlocks(kind: WaitKind, minutes: number): number { return waitTokens(kind, minutes) / 0.5 }

// ── cancel / no-show ─────────────────────────────────────────
export function cancelTokens(o: { driverOnTheWay: boolean; pickupIsCompanyOffice: boolean }): number {
  if (o.pickupIsCompanyOffice) return 0
  return o.driverOnTheWay ? 0.5 : 0
}
export function noShowTokens(o: { pickupIsCompanyOffice: boolean }): number { return o.pickupIsCompanyOffice ? 0 : 1 }

// ── month (km pool, carry-over, above base) ─────────────────
export interface MonthInput { baseTokens: number; carryIn: number; usedTokens: number; usedKm: number; price: number; highPrice: number | null }
export interface MonthResult {
  kmPool: number; extraKm: number; extraKmTokens: number
  aboveNormal: number; aboveHigh: number; carryOut: number; amount: number; vat: number; total: number
}
export function monthBill(m: MonthInput): MonthResult {
  const allowance = m.baseTokens + m.carryIn
  const kmPool = Math.round(allowance * KM_PER_TOKEN)
  const extraKm = Math.max(0, Math.round((m.usedKm - kmPool) * 10) / 10)
  const extraKmTokens = Math.ceil(extraKm / KM_PER_TOKEN)
  const totalUsed = m.usedTokens + extraKmTokens
  const above = Math.max(0, totalUsed - allowance)
  const normalCap = 0.2 * m.baseTokens
  const aboveNormal = Math.min(above, normalCap)
  const aboveHigh = Math.max(0, above - normalCap)
  const unused = Math.max(0, allowance - totalUsed)
  const carryOut = Math.min(unused, Math.floor(0.1 * m.baseTokens * 10) / 10)
  const high = m.highPrice ?? m.price            // open in B4: normal price until AK sets it
  const amount = round2(m.baseTokens * m.price + aboveNormal * m.price + aboveHigh * high)
  const vat = round2(amount * 0.05)
  return { kmPool, extraKm, extraKmTokens, aboveNormal, aboveHigh, carryOut, amount, vat, total: round2(amount + vat) }
}
const round2 = (n: number) => Math.round(n * 100) / 100

// ── emirate from coordinates (fallback when Google is not reachable) ──
// Coarse boxes, checked in order; good enough for pricing between emirates. Google's
// administrative_area_level_1 wins whenever we have it (business/geo.ts).
const BOXES: Array<[Emirate, number, number, number, number]> = [
  // emirate,          latMin, latMax, lngMin, lngMax
  ['Ras Al Khaimah',   25.60, 26.10, 55.75, 56.20],
  ['Umm Al Quwain',    25.45, 25.62, 55.55, 55.80],
  ['Ajman',            25.37, 25.45, 55.42, 55.56],
  ['Fujairah',         24.95, 25.70, 56.15, 56.45],
  ['Sharjah',          25.29, 25.45, 55.36, 55.70],
  ['Dubai',            24.60, 25.36, 54.89, 55.65],
  ['Abu Dhabi',        22.60, 25.00, 51.50, 55.99],
]
export function emirateAt(lat: number, lng: number): Emirate | null {
  for (const [e, a, b, c, d] of BOXES) if (lat >= a && lat <= b && lng >= c && lng <= d) return e
  return null
}
export function emirateFromText(s: string | null | undefined): Emirate | null {
  const t = String(s ?? '').toLowerCase()
  if (!t) return null
  if (/abu\s*dhabi|al\s*ain|أبو ظبي/.test(t)) return 'Abu Dhabi'
  if (/sharjah|الشارقة/.test(t)) return 'Sharjah'
  if (/ajman|عجمان/.test(t)) return 'Ajman'
  if (/umm\s*al\s*quwain|uaq/.test(t)) return 'Umm Al Quwain'
  if (/ras\s*al\s*khaimah|\brak\b/.test(t)) return 'Ras Al Khaimah'
  if (/fujairah/.test(t)) return 'Fujairah'
  if (/dubai|دبي/.test(t)) return 'Dubai'
  return null
}

export function isAirportText(s: string | null | undefined): boolean {
  return /\b(airport|dxb|dwc|auh|shj|terminal\s*[123])\b/i.test(String(s ?? ''))
}

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371, rad = (x: number) => x * Math.PI / 180
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
