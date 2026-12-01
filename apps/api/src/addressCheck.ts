// ============================================================
// GOZY — ADDRESS CHECK (AK, 13 Oct 2026 — address fix Groups 1–4)
// File: apps/api/src/addressCheck.ts   (NEW)
//
// One place for the rules AK confirmed. CODE decides whether a place is exact
// enough for a driver; the AI only talks to the customer.
//   • Area (Dubai Marina, JBR) or only a road (Al Wasl Road) → NOT exact → ask.
//   • Same name, several branches more than 1 km apart → "Which X?" list.
//   • Dubai only — anything outside Dubai is refused politely.
//   • A pin / link / list choice the customer really sent is remembered
//     (customer_pins), so the numbers the driver gets are the customer's own,
//     never numbers the AI typed.
// Everything here FAILS OPEN: if Google or the database cannot answer, the
// place is treated exactly as it was before this file existed.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { trace } from './trace'
import { sendList, type ListRow } from './tripChat/send'

// ─── 1. What kind of place did Google give us? ─────────────────────────

export interface GCand {
  name?: string
  formatted_address?: string
  types?: string[]
  business_status?: string
  geometry?: {
    location?: { lat: number; lng: number }
    viewport?: { northeast?: { lat: number; lng: number }; southwest?: { lat: number; lng: number } }
  }
}

const AREA_TYPES = new Set([
  'locality', 'sublocality', 'sublocality_level_1', 'sublocality_level_2', 'sublocality_level_3', 'sublocality_level_4', 'sublocality_level_5',
  'neighborhood', 'colloquial_area', 'administrative_area_level_1', 'administrative_area_level_2', 'administrative_area_level_3',
  'administrative_area_level_4', 'administrative_area_level_5', 'country', 'postal_code', 'postal_town', 'natural_feature', 'archipelago', 'continent',
])
const ROAD_TYPES = new Set(['route', 'intersection'])
const POINT_TYPES = new Set(['premise', 'subpremise', 'street_address', 'plus_code'])
const GENERIC_TYPES = new Set(['establishment', 'point_of_interest', 'political', 'geocode'])
/** A place with only generic types whose box is bigger than this is a whole community, not a door. */
const AREA_VIEWPORT_M = 1500

export type Precision = 'ok' | 'area' | 'road' | 'street'

function specificTypes(types?: string[]): string[] {
  return (types ?? []).filter(t => !GENERIC_TYPES.has(t) && !AREA_TYPES.has(t) && !ROAD_TYPES.has(t) && !POINT_TYPES.has(t))
}

export function metersBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = (bLat - aLat) * 111_320
  const dLng = (bLng - aLng) * 111_320 * Math.cos(((aLat + bLat) / 2) * Math.PI / 180)
  return Math.sqrt(dLat * dLat + dLng * dLng)
}

/**
 * Exact enough for a driver? Decided by Google's own TYPE label, never by the
 * name: "Dubai Marina" (neighborhood) = area, "Dubai Marina Mall" (shopping_mall) = ok.
 */
/** "23 Street 12B", "9 4 St", "14 Road 21" — a house number + a street, no real name. */
export function streetGuessName(name?: string | null): boolean {
  const n = String(name ?? '').trim()
  if (!n) return false
  return /^\d{1,5}[a-z]?\s*,?\s+(?:\d{1,3}[a-z]?\s+)?(?:street|st\.?|road|rd\.?|avenue|ave|lane|ln)(?:\s+\d{1,3}[a-z]?)?\s*$/i.test(n)   // (not "boulevard": "29 Boulevard" is a real tower)
}

export function classifyResult(c: GCand): Precision {
  const t = c.types ?? []
  if (t.length === 0) return 'ok'                                   // no label → as before (fail open)
  // #5 (AK, 13 Oct): a STREET ADDRESS only (house number + street, nothing else —
  // no building, no business) is Google's guess of where that number is on the
  // street. Live: "Villa 23, Street 12B, Al Safa 2" → "23 Street 12B – Umm Al
  // Sheif", the wrong district. Not exact → the customer is asked for a pin.
  // Fix 3 B1 (AK, 13 Oct): Google labelled that same guess 'street_address' + 'subpremise'
  // (AK's terminal query) — so 'subpremise' / 'premise' no longer make a street address
  // exact. Only a real building or business (its own category, establishment) stays ok.
  const _business = specificTypes(t).length > 0 || t.includes('establishment') || t.includes('point_of_interest')
  if (t.includes('street_address') && !_business) return 'street'
  // …and a NAME that is only a house number + a street ("23 Street 12B", "9 4 St") is a guess too.
  if (!_business && !t.includes('route') && streetGuessName(c.name)) return 'street'   // a road keeps its own wording
  if (t.some(x => POINT_TYPES.has(x))) return 'ok'                   // a building / an address point
  if (specificTypes(t).length > 0) return 'ok'                       // a mall, school, hotel, café…
  if (t.some(x => AREA_TYPES.has(x))) return 'area'
  if (t.some(x => ROAD_TYPES.has(x))) return 'road'
  if (t.every(x => x === 'political')) return 'area'
  // Only "establishment / point_of_interest": a community can look like this — check its size.
  const ne = c.geometry?.viewport?.northeast, sw = c.geometry?.viewport?.southwest
  if (ne && sw && metersBetween(sw.lat, sw.lng, ne.lat, ne.lng) > AREA_VIEWPORT_M) return 'area'
  return 'ok'
}

// ─── 2. Dubai only ─────────────────────────────────────────────────────

const OTHER_EMIRATE = /\b(sharjah|ajman|abu\s*dhabi|ras\s*al[\s-]*khaimah|fujairah|umm\s*al[\s-]*quwain|al\s*ain)\b|الشارقة|عجمان|أبو\s*ظبي|ابو\s*ظبي|أبوظبي|ابوظبي|رأس\s*الخيمة|راس\s*الخيمة|الفجيرة|أم\s*القيوين|ام\s*القيوين|العين/i
const DUBAI_WORD = /\bdubai\b|دبي/i
// Everything of Dubai (Jebel Ali to Hatta) is inside this box; anything outside it is not Dubai.
const BOX = { latMin: 24.60, latMax: 25.45, lngMin: 54.85, lngMax: 56.25 }
const emirateCache = new Map<string, 'in' | 'out'>()

/** Address text alone, when it is clear. null = can't tell from the text. */
export function dubaiFromText(addr?: string | null): 'in' | 'out' | null {
  const a = String(addr ?? '')
  if (!a.trim()) return null
  const d = DUBAI_WORD.test(a), o = OTHER_EMIRATE.test(a)
  if (d && !o) return 'in'
  if (o && !d) return 'out'
  if (/\b(oman|saudi|qatar|bahrain|kuwait|india|pakistan|united kingdom|iran)\b/i.test(a) && !/united arab emirates|الإمارات/i.test(a)) return 'out'
  return null
}

/**
 * Is this point in the emirate of Dubai? 'out' only when we are SURE
 * (outside the box, the address says another emirate, or Google says so).
 * When Google cannot answer → 'in' (fail open, logged).
 */
export async function dubaiCheck(lat: number, lng: number, addr?: string | null, mapsKey?: string): Promise<'in' | 'out'> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return 'in'
  if (lat < BOX.latMin || lat > BOX.latMax || lng < BOX.lngMin || lng > BOX.lngMax) return 'out'
  const byText = dubaiFromText(addr)
  if (byText) return byText
  const key = `${lat.toFixed(3)},${lng.toFixed(3)}`
  const hit = emirateCache.get(key)
  if (hit) return hit
  const k = mapsKey ?? process.env.GOOGLE_MAPS_API_KEY ?? ''
  if (!k) return 'in'
  try {
    const res = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${k}`, { signal: AbortSignal.timeout(4000) })
    const data = await res.json() as { status?: string; results?: Array<{ address_components?: Array<{ long_name?: string; types?: string[] }> }> }
    if (data.status !== 'OK' || !data.results?.length) {
      if (data.status !== 'ZERO_RESULTS') trace.event({ stage: 'net', name: 'dubai_check_failed', ok: false, payload: { status: data.status } })
      return 'in'
    }
    let emirate: string | null = null
    for (const r of data.results) {
      const c = (r.address_components ?? []).find(x => (x.types ?? []).includes('administrative_area_level_1'))
      if (c?.long_name) { emirate = c.long_name; break }
    }
    if (!emirate) return 'in'
    const v: 'in' | 'out' = DUBAI_WORD.test(emirate) ? 'in' : 'out'
    if (emirateCache.size > 2000) emirateCache.clear()
    emirateCache.set(key, v)
    return v
  } catch (e: any) {
    console.warn('[addressCheck] emirate lookup failed (treated as Dubai):', e?.message)
    trace.event({ stage: 'net', name: 'dubai_check_failed', ok: false, payload: { lat, lng } })
    return 'in'
  }
}

// ─── 3. Same name, several branches ────────────────────────────────────

export interface Branch { name: string; area: string; lat: number; lng: number; types?: string[] }

function norm(s: string): string {
  return String(s ?? '').toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^the /, '')
}

/** "Mall of the Emirates - Sheikh Zayed Rd - Al Barsha - Dubai - United Arab Emirates" → "Mall of the Emirates - Sheikh Zayed Rd - Al Barsha" */
export function branchArea(addr?: string): string {
  return String(addr ?? '')
    .replace(/\s*[-,]\s*United Arab Emirates\s*$/i, '')
    .replace(/\s*[-,]\s*Dubai\s*$/i, '')
    .replace(/^[A-Z0-9]{4}\+[A-Z0-9]{2,3}\s+/i, '')
    .trim()
}

/**
 * The customer's words name a chain ("Carrefour", "Starbucks", "City Centre")
 * and Google has several of them far apart → the branches to offer (max 3).
 * A candidate counts only when its name contains the customer's words as a
 * phrase, it is the same kind of place as the best one, it is a real place
 * (not an area or road) and it is not in another emirate. "Dubai Mall" never
 * matches "Dubai Hills Mall" (not the same phrase) or "Dubai Mall Metro
 * Station" (not the same kind of place).
 */
export function findBranches(query: string, best: GCand, cands: GCand[]): Branch[] | null {
  const mates = branchMates(query, best, cands)
  if (!mates || mates.length < 2) return null
  let far = 0
  for (let i = 0; i < mates.length; i++) for (let j = i + 1; j < mates.length; j++) {
    far = Math.max(far, metersBetween(mates[i].lat, mates[i].lng, mates[j].lat, mates[j].lng))
  }
  if (far <= 1000) return null
  return mates            // all of them — the nearest 3 are chosen later (fix 2 #7); lists still cut to 3
}

/** Every real branch in `cands` with the customer's phrase in its name, same kind as `best` (deduped 300 m). null = not a chain name. */
export function branchMates(query: string, best: GCand, cands: GCand[]): Branch[] | null {
  const phrase = norm(query.replace(/\bdubai\s*$/i, ''))
  if (phrase.length < 3) return null
  const has = (c: GCand) => (' ' + norm(c.name ?? '') + ' ').includes(' ' + phrase + ' ')
  if (!has(best)) return null
  // Broad words like "store" / "food" don't make two places the same kind.
  const BROAD = new Set(['food', 'store', 'health', 'finance', 'shopping'])
  const kinds = (t?: string[]) => specificTypes(t).filter(x => !BROAD.has(x))
  const bestSpec = kinds(best.types)
  const sameKind = (c: GCand) => {
    const s = kinds(c.types)
    return bestSpec.length === 0 ? s.length === 0 : s.some(x => bestSpec.includes(x))
  }
  const mates: GCand[] = []
  for (const c of cands) {
    const loc = c.geometry?.location
    if (!loc || !c.name || !has(c) || !sameKind(c) || classifyResult(c) !== 'ok') continue
    if (dubaiFromText(c.formatted_address) === 'out') continue
    if (mates.some(m => metersBetween(m.geometry!.location!.lat, m.geometry!.location!.lng, loc.lat, loc.lng) < 300)) continue
    mates.push(c)
  }
  return mates.map(c => ({
    name: String(c.name), area: branchArea(c.formatted_address),
    lat: c.geometry!.location!.lat, lng: c.geometry!.location!.lng, types: c.types ?? [],
  }))
}

// ─── 4. Points the customer really sent (A12 / A19) ────────────────────

export type PointSource = 'pin' | 'link' | 'choice' | 'search' | 'resolved'
export function phoneKey(p: string | null | undefined): string { return String(p ?? '').replace(/\D/g, '') }
const rowsOf = (r: any): any[] => (r?.rows ?? r ?? []) as any[]
/** A remembered point matches a typed one when it is this close. */
export const TRUST_RADIUS_M = 30

// The same points kept in memory too (this server), so a point remembered a
// moment ago is trusted even before / without the database row.
const recentPoints = new Map<string, Array<{ lat: number; lng: number; label: string | null; source: PointSource; at: number }>>()
const DAY_MS = 72 * 3600_000   // points are trusted for 3 days (the table keeps 3 days)
function memPoints(p: string) {
  const now = Date.now()
  const list = (recentPoints.get(p) ?? []).filter(x => now - x.at < DAY_MS)
  if (list.length) recentPoints.set(p, list); else recentPoints.delete(p)
  return list
}

// ── the NAME a WhatsApp pin carries (AK, 9 Nov 2026) ────────────────────────
// Live 13:58: a pin named "Gems International School - Dubai Hills" was saved as
// "Farouk Garana" (the nearest shop) because only Google's street address was kept.
// A real pin name is kept and wins over any nearby-business lookup.
const CITY_WORDS = /^(dubai|دبي|迪拜|uae|u\.a\.e\.?|united arab emirates|sharjah|abu dhabi|ajman|al ain|الإمارات|الامارات)$/i
/** The pin's own name when it is a real place name (not a bare city word, not a street / number, not the address). */
export function pinNameOf(name: unknown, address: unknown = ''): string | null {
  const n = String(name ?? '').replace(/\s+/g, ' ').trim()
  if (n.length < 3 || n.length > 120) return null
  if (CITY_WORDS.test(n)) return null
  if (/^[\d\s.,+-]+$/.test(n)) return null                                       // coordinates / a number
  if (/^(?:\d+\s+)?(?:al\s+)?[\p{L}\s]+\b(?:rd|road|st|street|ave|avenue|blvd|boulevard|exit|hwy|highway)\b\.?$/iu.test(n) && n.split(' ').length <= 4) return null   // "Al Khail Rd"
  const a = String(address ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (a && a === n.toLowerCase()) return null
  return n
}
const pinNames = new Map<string, Array<{ lat: number; lng: number; name: string; address: string | null; at: number }>>()
export function rememberPinName(phone: string | null | undefined, lat: number, lng: number, name: string, address: string | null = null): void {
  const p = phoneKey(phone)
  if (!p || !name) return
  const list = (pinNames.get(p) ?? []).filter(x => Date.now() - x.at < DAY_MS)
  list.unshift({ lat, lng, name: name.slice(0, 120), address: address ? address.slice(0, 300) : null, at: Date.now() })
  pinNames.set(p, list.slice(0, 50))
  if (pinNames.size > 5000) { const k = pinNames.keys().next().value; if (k) pinNames.delete(k) }
}
/** The customer's own pin at (about) this point: its name and (when WhatsApp sent one) its address — memory first, then the pins table (label "name, address"). */
export async function pinInfoNear(phone: string | null | undefined, lat: number, lng: number): Promise<{ name: string; address: string | null } | null> {
  const p = phoneKey(phone)
  if (!p || !Number.isFinite(lat) || !Number.isFinite(lng)) return null
  // the NEWEST pin at this spot decides (an older named pin 20 m away is not this pin's name)
  const hit = (pinNames.get(p) ?? []).find(x => metersBetween(lat, lng, x.lat, x.lng) <= TRUST_RADIUS_M)
  const newestPin = memPoints(p).find(x => x.source === 'pin' && metersBetween(lat, lng, x.lat, x.lng) <= TRUST_RADIUS_M)
  if (hit && (!newestPin || newestPin.at <= hit.at + 2000)) return { name: hit.name, address: hit.address }
  if (newestPin) return null                                                   // a newer pin here had no name
  try {
    const rows = rowsOf(await db.execute(sql`
      select lat, lng, label from customer_pins where phone = ${p} and source = 'pin' and created_at > now() - interval '72 hours'
       order by created_at desc limit 50`))
    const r = rows.find((x: any) => metersBetween(lat, lng, Number(x.lat), Number(x.lng)) <= TRUST_RADIUS_M)
    if (!r) return null
    const label = String(r.label ?? '')
    const i = label.indexOf(',')
    const first = (i > 0 ? label.slice(0, i) : '').trim()
    // only a label this code wrote ("<name>, <address>") carries a name — never a street, a coordinate text or an old plain address
    if (first && pinNameOf(first) && !/[()]/.test(first) && !/^\d/.test(first) && !/^(pinned location|street|st|villa|unit|flat|apartment|exit|al )/i.test(first) && !streetGuessName(first)) return { name: first, address: label.slice(i + 1).trim() || null }
  } catch { /* memory only */ }
  return null
}
export async function pinNameNear(phone: string | null | undefined, lat: number, lng: number): Promise<string | null> {
  return (await pinInfoNear(phone, lat, lng))?.name ?? null
}

/** Where the trusted point at (about) this spot came from — the customer (pin / link / list choice) or Google (search / resolved). null = no such point (72 h). */
export async function pointSourceNear(phone: string | null | undefined, lat: number, lng: number): Promise<PointSource | null> {
  const p = phoneKey(phone)
  if (!p || !Number.isFinite(lat) || !Number.isFinite(lng)) return null
  const OWN: PointSource[] = ['pin', 'link', 'choice']
  const found: Array<{ source: PointSource; d: number }> = []
  for (const x of memPoints(p)) found.push({ source: x.source, d: metersBetween(lat, lng, x.lat, x.lng) })
  try {
    const rows = rowsOf(await db.execute(sql`
      select lat, lng, source from customer_pins where phone = ${p} and created_at > now() - interval '72 hours' order by created_at desc limit 300`))
    for (const r of rows) found.push({ source: String(r.source) as PointSource, d: metersBetween(lat, lng, Number(r.lat), Number(r.lng)) })
  } catch { /* memory only */ }
  // the point the save snapped to = the nearest one; the customer's own point wins only at (about) the same spot (5 m)
  const near = found.filter(f => f.d <= TRUST_RADIUS_M)
    .sort((a, b) => (Math.abs(a.d - b.d) <= 5 ? Number(OWN.includes(b.source)) - Number(OWN.includes(a.source)) : 0) || a.d - b.d)
  return near.length ? near[0].source : null
}

/** Remember a point that came from the customer or from Google — never from the AI. Never throws. */
export async function rememberPoint(phone: string | null | undefined, lat: number, lng: number, label: string | null, source: PointSource): Promise<void> {
  const p = phoneKey(phone)
  if (!p || !Number.isFinite(lat) || !Number.isFinite(lng)) return
  const mem = memPoints(p)
  mem.unshift({ lat, lng, label: label ? String(label).slice(0, 300) : null, source, at: Date.now() })
  recentPoints.set(p, mem.slice(0, 100))
  if (recentPoints.size > 5000) { const k = recentPoints.keys().next().value; if (k) recentPoints.delete(k) }
  // The database copy is written in the background: the memory copy above is
  // already trusted, so a slow insert never delays the customer's reply.
  void (async () => {
    try {
      await db.execute(sql`insert into customer_pins (phone, lat, lng, label, source) values (${p}, ${lat}, ${lng}, ${label ? String(label).slice(0, 300) : null}, ${source})`)
      if (Math.random() < 0.02) await db.execute(sql`delete from customer_pins where created_at < now() - interval '3 days'`)
    } catch (e: any) {
      console.warn('[addressCheck] could not remember point:', e?.message)
    }
  })()
}

/** Map points of this customer's rides (last 30 days and upcoming) — numbers our own system wrote. */
export async function customerRidePoints(phone: string | null | undefined): Promise<Array<{ lat: number; lng: number }>> {
  const p = phoneKey(phone)
  if (!p) return []
  try {
    const rows = rowsOf(await db.execute(sql`
      select (w->>'lat') as lat, (w->>'lng') as lng
        from bookings b join subscribers s on s.id = b.subscriber_id
        cross join lateral jsonb_array_elements(case when jsonb_typeof(b.waypoints) = 'array' then b.waypoints else '[]'::jsonb end) w
       where (s.phone = ${p} or s.phone = ${'+' + p})
         and coalesce(b.scheduled_for, b.created_at) > now() - interval '30 days'
       limit 400`))
    return rows.map((r: any) => ({ lat: Number(r.lat), lng: Number(r.lng) })).filter(x => Number.isFinite(x.lat) && Number.isFinite(x.lng))
  } catch { return [] }
}

/**
 * The customer's own point near (lat, lng): a pin / link / list choice / Google
 * result from the last 24 h, or one of `extra` (his saved places). Returns the
 * stored EXACT numbers; null = none near; 'db_error' = can't tell (caller keeps
 * today's behaviour).
 */
export async function trustedPointNear(phone: string | null | undefined, lat: number, lng: number,
  extra: Array<{ lat: number; lng: number }> = []): Promise<{ lat: number; lng: number } | null | 'db_error'> {
  let best: { lat: number; lng: number; d: number } | null = null
  for (const x of extra) {
    const a = Number(x.lat), b = Number(x.lng)
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue
    const d = metersBetween(lat, lng, a, b)
    if (d <= TRUST_RADIUS_M && (!best || d < best.d)) best = { lat: a, lng: b, d }
  }
  const p = phoneKey(phone)
  if (!p) return best ? { lat: best.lat, lng: best.lng } : 'db_error'
  for (const x of memPoints(p)) {
    const d = metersBetween(lat, lng, x.lat, x.lng)
    if (d <= TRUST_RADIUS_M && (!best || d < best.d)) best = { lat: x.lat, lng: x.lng, d }
  }
  try {
    const rows = rowsOf(await db.execute(sql`
      select lat, lng from customer_pins
       where phone = ${p} and created_at > now() - interval '72 hours'
       order by created_at desc limit 300`))
    for (const r of rows) {
      const a = Number(r.lat), b = Number(r.lng)
      const d = metersBetween(lat, lng, a, b)
      if (d <= TRUST_RADIUS_M && (!best || d < best.d)) best = { lat: a, lng: b, d }
    }
  } catch (e: any) {
    console.warn('[addressCheck] trusted point lookup failed:', e?.message)
    return best ? { lat: best.lat, lng: best.lng } : 'db_error'
  }
  return best ? { lat: best.lat, lng: best.lng } : null
}

/** A map position the customer typed himself: "25.0763, 55.1406" or degrees/minutes/seconds. */
export function customerTypedPoint(text: string): { lat: number; lng: number } | null {
  const t = String(text ?? '')
  const m = /(-?\d{1,3}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/.exec(t)
  let p: { lat: number; lng: number } | null = m ? { lat: Number(m[1]), lng: Number(m[2]) } : null
  if (!p) {
    const d = /(\d{1,3})[°\s]+(\d{1,2})['′\s]+([\d.]+)["″\s]*([NS])[\s,+]+(\d{1,3})[°\s]+(\d{1,2})['′\s]+([\d.]+)["″\s]*([EW])/i.exec(t)
    if (d) p = {
      lat: (Number(d[1]) + Number(d[2]) / 60 + Number(d[3]) / 3600) * (d[4].toUpperCase() === 'S' ? -1 : 1),
      lng: (Number(d[5]) + Number(d[6]) / 60 + Number(d[7]) / 3600) * (d[8].toUpperCase() === 'W' ? -1 : 1),
    }
  }
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180 || (p.lat === 0 && p.lng === 0)) return null
  return p
}

/** The customer's newest pin / link / list choice within `minutes`. */
export async function latestCustomerPoint(phone: string | null | undefined, minutes = 15): Promise<{ lat: number; lng: number; label: string | null } | null> {
  const p = phoneKey(phone)
  if (!p) return null
  const m = memPoints(p).find(x => (x.source === 'pin' || x.source === 'link' || x.source === 'choice') && Date.now() - x.at < minutes * 60_000)
  if (m) return { lat: m.lat, lng: m.lng, label: m.label }
  try {
    const rows = rowsOf(await db.execute(sql`
      select lat, lng, label from customer_pins
       where phone = ${p} and source in ('pin', 'link', 'choice')
         and created_at > now() - make_interval(mins => ${minutes}::int)
       order by created_at desc limit 1`))
    const r = rows[0]
    return r ? { lat: Number(r.lat), lng: Number(r.lng), label: r.label ?? null } : null
  } catch { return null }
}

// ─── 5. The "Which X?" list ────────────────────────────────────────────

export const PICK_BOOKING = 'addr_pk'   // a booking / routine in the chat (the AI continues)
export const PICK_RIDE    = 'addr_rk'   // a ride change during the ride (journey.ts continues)
const OTHER = 'other'

/** Cut to n UTF-16 units (WhatsApp counts those) without splitting an emoji. */
function cut(s: string, n: number): string {
  const t = String(s ?? '').trim()
  if (t.length <= n) return t
  let out = ''
  for (const ch of Array.from(t)) { if ((out + ch).length > n - 1) break; out += ch }
  return out + '…'
}
function titleCase(s: string): string {
  const t = String(s ?? '').trim().replace(/\s+dubai\s*$/i, '')
  return /[A-Z]/.test(t) ? t : t.replace(/\b\p{L}/gu, c => c.toUpperCase())
}

export function branchListBody(words: string): string {
  return `Thank you! Which *${cut(titleCase(words), 60)}* would you like? 😊`
}

export function branchRows(prefix: string, branches: Branch[]): ListRow[] {
  const rows: ListRow[] = branches.slice(0, 3).map(b => ({
    id: `${prefix}:${b.lat.toFixed(7)}:${b.lng.toFixed(7)}`,
    title: cut(b.name, 24),
    description: cut(b.area || b.name, 72),
  }))
  rows.push({ id: `${prefix}:${OTHER}`, title: '📍 Other place', description: 'Send a location pin instead' })
  return rows
}

export async function sendBranchList(to: string, prefix: string, words: string, branches: Branch[]): Promise<void> {
  await sendList(to, branchListBody(words), 'Choose', branchRows(prefix, branches))
}

// A list waiting to go out right AFTER the AI's reply (the AI is never blocked).
const pendingLists = new Map<string, { words: string; branches: Branch[]; at: number }>()
export function queueBranchList(phone: string | null | undefined, words: string, branches: Branch[]): void {
  const p = phoneKey(phone)
  if (!p || !branches.length) return
  if (!pendingLists.has(p)) pendingLists.set(p, { words, branches, at: Date.now() })   // first unclear place of the turn wins
}
export function takeBranchList(phone: string | null | undefined): { words: string; branches: Branch[] } | null {
  const p = phoneKey(phone)
  const v = pendingLists.get(p)
  pendingLists.delete(p)
  if (!v || Date.now() - v.at > 3 * 60_000) return null
  return { words: v.words, branches: v.branches }
}
export function dropBranchList(phone: string | null | undefined): void { pendingLists.delete(phoneKey(phone)) }

/** A tap on one of our lists → what was chosen. */
export function extractPlacePick(message: any): { prefix: string; other: boolean; lat?: number; lng?: number; title: string; description: string } | null {
  if (message?.type !== 'interactive' || message?.interactive?.type !== 'list_reply') return null
  const r = message.interactive.list_reply ?? {}
  const id = String(r.id ?? '')
  const m = /^(addr_pk|addr_rk):(other|(-?\d{1,3}\.\d+):(-?\d{1,3}\.\d+))$/.exec(id)
  if (!m) return null
  const title = String(r.title ?? '').replace(/…$/, '').trim()
  const description = String(r.description ?? '').trim()
  if (m[2] === OTHER) return { prefix: m[1], other: true, title, description }
  const lat = Number(m[3]), lng = Number(m[4])
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  return { prefix: m[1], other: false, lat, lng, title, description }
}

// ─── 6. What the AI is told (it writes the words itself) ───────────────

export type PlaceIssue = 'area' | 'road' | 'street' | 'branches' | 'outside_dubai' | 'not_customer_point'

export const OUTSIDE_DUBAI_TEXT =
  'We’re sorry 🙏 Gozy currently serves rides within Dubai only.\nWe’re working on other emirates and will let you know as soon as we open there.'

/** A branch offered to the customer — real Google place, nearest first (km from the other place when known). */
export type OfferedBranch = Branch & { km?: number }

/**
 * #12 (AK, 13 Oct): the exact last words of the question, by the place's ROLE —
 * never "picks you up" for a drop-off. Role unknown → neutral.
 */
export function roleEnding(role: string): string {
  const r = String(role || '').toLowerCase()
  if (r.startsWith('pickup')) return 'so your driver picks you up at the exact spot.'
  if (r.startsWith('drop')) return 'so your driver drops you at the exact spot.'
  if (r.startsWith('stop')) return 'so your driver stops at the exact spot.'
  return 'so your driver comes to the exact spot.'
}

/** The exact text the AI passes back when the customer picks a branch (numbers with 7 decimals — never cut short). */
export function chosenText(b: Branch): string {
  return `[Place chosen] ${b.name}${b.area ? ` — ${b.area}` : ''} (lat: ${b.lat.toFixed(7)}, lng: ${b.lng.toFixed(7)})`
}

// ── #7: the branches offered to each customer ──
// Same words + same "nearest to" point → the same list for 2 minutes (one numbering
// everywhere). Only lists the customer was really SHOWN are offered back to the AI
// (20 min); a pick clears them.
type OfferedEntry = { at: number; words: string; branches: Array<Branch & { km?: number }>; ref: string | null; shown: boolean }
const offeredMemo = new Map<string, OfferedEntry>()
export function refKey(ref: { lat: number; lng: number } | null | undefined): string {
  return ref ? `${ref.lat.toFixed(3)},${ref.lng.toFixed(3)}` : '-'
}
const offerKey = (phone: string | null | undefined, words: string, rk: string) => `${phoneKey(phone)}|${String(words ?? '').toLowerCase().trim()}|${rk}`
/** The list already made for these words + this reference point in the last 2 minutes. */
export function offeredRecently(phone: string | null | undefined, words: string, rk: string): { branches: Array<Branch & { km?: number }>; ref: string | null } | null {
  const v = offeredMemo.get(offerKey(phone, words, rk))
  return v && Date.now() - v.at < 2 * 60_000 ? { branches: v.branches, ref: v.ref } : null
}
export function rememberOffered(phone: string | null | undefined, words: string, rk: string, branches: Array<Branch & { km?: number }>, ref: string | null): void {
  if (!phoneKey(phone) || !branches.length) return
  const k = offerKey(phone, words, rk)
  const old = offeredMemo.get(k)
  offeredMemo.set(k, { at: Date.now(), words, branches, ref, shown: old?.shown ?? false })
  if (offeredMemo.size > 3000) { const x = offeredMemo.keys().next().value; if (x) offeredMemo.delete(x) }
}
/** The customer was really shown this list (instruction to the AI / ride text). */
export function markOfferedShown(phone: string | null | undefined, words: string, rk: string): void {
  const v = offeredMemo.get(offerKey(phone, words, rk))
  if (v) { v.shown = true; v.at = Date.now() }
}
/** A pick was made → the lists are done. */
export function clearOffered(phone: string | null | undefined): void {
  const p = phoneKey(phone) + '|'
  for (const k of [...offeredMemo.keys()]) if (k.startsWith(p)) offeredMemo.delete(k)
}
/** Fix 3 C1b: the customer named a branch that was not in the list → it joins the shown list (exact numbers, real name). */
export function addOfferedPick(phone: string | null | undefined, words: string, b: Branch & { km?: number }): void {
  const p = phoneKey(phone) + '|' + String(words ?? '').toLowerCase().trim() + '|'
  let done = false
  for (const [k, v] of offeredMemo) {
    if (!k.startsWith(p)) continue
    if (!v.branches.some(x => metersBetween(x.lat, x.lng, b.lat, b.lng) <= TRUST_RADIUS_M)) v.branches = [...v.branches, b].slice(-6)
    v.shown = true; v.at = Date.now(); done = true
  }
  if (!done && phoneKey(phone)) offeredMemo.set(p + 'pick', { at: Date.now(), words, branches: [b], ref: null, shown: true })
  if (offeredMemo.size > 3000) { const x = offeredMemo.keys().next().value; if (x) offeredMemo.delete(x) }
}

/** Every list SHOWN to this customer in the last 20 minutes (newest first). */
export function offeredLists(phone: string | null | undefined): Array<{ words: string; branches: Array<Branch & { km?: number }> }> {
  const p = phoneKey(phone) + '|'
  const out: OfferedEntry[] = []
  for (const [k, v] of offeredMemo) if (k.startsWith(p) && v.shown && Date.now() - v.at < 20 * 60_000) out.push(v)
  return out.sort((a, b) => b.at - a.at)
}
function anyOffered(phone: string | null | undefined): OfferedEntry[] {
  const p = phoneKey(phone) + '|'
  const out: OfferedEntry[] = []
  for (const [k, v] of offeredMemo) if (k.startsWith(p) && Date.now() - v.at < 20 * 60_000) out.push(v)
  return out
}
/** The offered branch at these numbers (≤ 30 m), so its real Google NAME is used — never a name the AI changed. */
export function offeredBranchAt(phone: string | null | undefined, lat: number, lng: number): (Branch & { km?: number }) | null {
  for (const l of anyOffered(phone)) for (const b of l.branches) if (metersBetween(lat, lng, b.lat, b.lng) <= TRUST_RADIUS_M) return b
  return null
}

/** "1. Carrefour — Mall of the Emirates (4.2 km from Home)" lines — real Google places only. */
export function branchLines(branches: OfferedBranch[], ref?: string | null): string {
  return branches.slice(0, 3).map((b, i) => {
    const area = b.area && b.area.toLowerCase() !== b.name.toLowerCase() ? ` — ${b.area}` : ''
    const km = b.km != null ? ` (${b.km} km${ref ? ` from ${ref}` : ''})` : ''
    return `${i + 1}. ${b.name}${area}${km}`
  }).join('\n')
}

/** One instruction for the AI covering every unclear place of this request. */
export function issueInstruction(items: Array<{ role: string; words: string; issue: PlaceIssue; found?: string; branches?: OfferedBranch[]; ref?: string | null }>): string {
  const lines: string[] = []
  const chosen: string[] = []
  for (const it of items) {
    const w = `"${it.words}"`
    const end = ` End this part with: "…${roleEnding(it.role)}"`
    if (it.issue === 'area') lines.push(`- ${it.role} ${w}: Google only knows this as a big AREA${it.found ? ` (${it.found})` : ''} — ask for the building name, a location pin 📍 or a Google Maps link.${end}`)
    else if (it.issue === 'road') lines.push(`- ${it.role} ${w}: Google only found the ROAD${it.found ? ` (${it.found})` : ''}, not the exact spot on it — ask for the building name, a location pin 📍 or a Google Maps link.${end}`)
    else if (it.issue === 'street') lines.push(`- ${it.role} ${w}: Google could only GUESS where this street address is — it is not a confirmed spot. Do NOT name any area or street for it. Ask for a location pin 📍 (or the building name / a Google Maps link).${end}`)
    else if (it.issue === 'not_customer_point') lines.push(`- ${it.role} ${w}: these map numbers are not from a pin or link the customer sent — ask the customer to send a location pin 📍 for it. Never write map numbers yourself.${end}`)
    else if (it.issue === 'outside_dubai') lines.push(`- ${it.role} ${w}: OUTSIDE DUBAI — we serve Dubai only. Say exactly: "${OUTSIDE_DUBAI_TEXT.replace(/\n/g, ' ')}"`)
    else if (it.issue === 'branches') {
      const bs = (it.branches ?? []).slice(0, 3)
      if (bs.length) {
        lines.push(`- ${it.role} ${w}: there are several places with this name. Ask which one, offering EXACTLY these real places from Google (nearest first, keep this order and these names):\n${branchLines(bs, it.ref)}\n  …or a location pin 📍.${end}`)
        chosen.push(`If the customer picks one of these (by number, name or "the nearest"), call resolve_addresses with exactly this text for that place: ` +
          bs.map((b, i) => `option ${i + 1} → "${chosenText(b)}"`).join('; ') +
          ' — these map numbers are for resolve_addresses ONLY: never write them to the customer.')
      } else {
        lines.push(`- ${it.role} ${w}: several places have this name — ask which one (the area or the mall it is in), or a location pin 📍.${end}`)
      }
    }
  }
  const parts: string[] = []
  parts.push('NOT EXACT — no card can be made yet, the driver needs the exact spot. Do NOT guess a place and do NOT pick one yourself.')
  parts.push('NEVER name, suggest or confirm any place (branch, mall, building) that is not written in this instruction — only Google\'s places listed here.')
  if (lines.length) {
    parts.push('In ONE short, polite message (in the customer\'s language), ask about every place below together:')
    parts.push(lines.join('\n'))
    parts.push(`Tone example: "Thank you! 🙏 *Dubai Marina* is quite a big area 🗺️ Could you please share the building name, a location pin 📍 or a Google Maps link, ${roleEnding(items.length === 1 ? items[0].role : '').replace(/\.$/, '')}?" For two places: "Thank you! 🙏 To make sure your driver goes to the right place, could you please share the exact spot for these 2 places: • Pickup: … • Drop-off: … A building name, a location pin 📍 or a Google Maps link for each would be perfect." Use the ending given for each place — never "picks you up" for a drop-off.`)
  }
  if (chosen.length) parts.push(chosen.join('\n'))
  parts.push('Answer anything else the customer asked as usual.')
  return parts.join('\n')
}
