// ============================================================
// GOZY BUSINESS — PLACES   (plan 1.11 "places by name")
// File: apps/api/src/business/geo.ts
//
// A place the user names is found in this order — code, never AI:
//   1 company office  ("office", "HQ", "warehouse", "DC950-O02")   → base office for plain "office"
//   2 company shared place ("T3 arrivals", "Dubai Mall")
//   3 the user's own saved place ("home", "gym")
//   4 Google (UAE), with the emirate read from Google's address
// Coordinates found by Google for an office / saved place are stored back (asked once).
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { Emirate, emirateAt, emirateFromText, haversineKm, isAirportText } from './rules'

export interface Place {
  label: string                 // what the user sees: "ACME HQ", "Dubai Mall", "Home"
  address: string
  lat: number | null
  lng: number | null
  emirate: Emirate | null
  kind: 'office' | 'shared' | 'saved' | 'google' | 'pin'
  officeId?: string | null
  airport?: boolean
}

export interface GeoHit { name: string; address: string; lat: number; lng: number }

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9؀-ۿ ]+/g, ' ').replace(/\s+/g, ' ').trim()

// ── Google (replaceable in tests) ────────────────────────────
export const geo = {
  async search(q: string): Promise<GeoHit[]> {
    const key = process.env.GOOGLE_MAPS_API_KEY
    if (!key) return []
    try {
      const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(q)}&region=ae&location=25.2048,55.2708&radius=50000&key=${key}`
      const j: any = await (await fetch(url, { signal: AbortSignal.timeout(4000) })).json()
      return (j.results ?? []).slice(0, 5).map((r: any) => ({
        name: String(r.name ?? q), address: String(r.formatted_address ?? ''),
        lat: Number(r.geometry?.location?.lat), lng: Number(r.geometry?.location?.lng),
      })).filter((h: GeoHit) => Number.isFinite(h.lat) && Number.isFinite(h.lng))
    } catch { return [] }
  },
  async reverse(lat: number, lng: number): Promise<string | null> {
    const key = process.env.GOOGLE_MAPS_API_KEY
    if (!key) return null
    try {
      const j: any = await (await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${key}`, { signal: AbortSignal.timeout(4000) })).json()
      return j.results?.[0]?.formatted_address ?? null
    } catch { return null }
  },
  /** road km through the points; null when unknown */
  async routeKm(pts: Array<{ lat: number | null; lng: number | null }>): Promise<number | null> {
    const p = pts.filter(x => x.lat != null && x.lng != null) as Array<{ lat: number; lng: number }>
    if (p.length < 2 || p.length !== pts.length) return null
    const key = process.env.GOOGLE_MAPS_API_KEY
    if (key) {
      try {
        const mid = p.slice(1, -1)
        const wp = mid.length ? `&waypoints=${mid.map(w => `${w.lat},${w.lng}`).join('|')}` : ''
        const j: any = await (await fetch(`https://maps.googleapis.com/maps/api/directions/json?origin=${p[0].lat},${p[0].lng}&destination=${p[p.length - 1].lat},${p[p.length - 1].lng}${wp}&key=${key}`, { signal: AbortSignal.timeout(4000) })).json()
        const legs = j.routes?.[0]?.legs
        if (legs?.length) return Math.round(legs.reduce((s: number, l: any) => s + (l.distance?.value ?? 0), 0) / 100) / 10
      } catch { /* fall back */ }
    }
    let km = 0
    for (let i = 1; i < p.length; i++) km += haversineKm(p[i - 1], p[i])
    return Math.round(km * 1.3 * 10) / 10          // straight line × 1.3 ≈ road
  },
}

export function emirateOf(address: string | null, lat: number | null, lng: number | null): Emirate | null {
  return emirateFromText(address) ?? (lat != null && lng != null ? emirateAt(lat, lng) : null)
}

const OFFICE_WORDS = /^(the\s+)?(office|work|my office|our office|company|hq|head office|headquarters)$/

/** Find a place by the words the user wrote. */
export async function findPlace(words: string, ctx: { userId: string; companyId: string; baseOfficeId: string | null }): Promise<Place | null> {
  const w = norm(words)
  if (!w) return null

  const offices = rowsOf(await db.execute(sql`
    select id, code, kind, label, address_text, lat, lng from company_places
     where company_id = ${ctx.companyId}::uuid and status = 'active'`))
  const toPlace = async (r: any, kind: Place['kind'], table: 'company_places' | 'user_places'): Promise<Place> => {
    let lat = r.lat != null ? Number(r.lat) : null, lng = r.lng != null ? Number(r.lng) : null
    if (lat == null) {                                  // ask Google once, keep the answer
      const hit = (await geo.search(r.address_text))[0]
      if (hit) {
        lat = hit.lat; lng = hit.lng
        await db.execute(table === 'company_places'
          ? sql`update company_places set lat = ${lat}, lng = ${lng} where id = ${r.id}::uuid and lat is null`
          : sql`update user_places set lat = ${lat}, lng = ${lng} where id = ${r.id}::uuid and lat is null`)
      }
    }
    return { label: r.label, address: r.address_text, lat, lng, emirate: emirateOf(r.address_text, lat, lng), kind,
             officeId: kind === 'office' ? r.id : null, airport: isAirportText(`${r.label} ${r.address_text}`) }
  }

  // 1 offices
  const officeRows = offices.filter(o => o.kind === 'office')
  if (OFFICE_WORDS.test(w)) {
    const base = officeRows.find(o => o.id === ctx.baseOfficeId) ?? officeRows[0]
    if (base) return toPlace(base, 'office', 'company_places')
  }
  const byCode = officeRows.find(o => o.code && norm(o.code) === w)
  if (byCode) return toPlace(byCode, 'office', 'company_places')
  const STOP = new Set(['the', 'office', 'our', 'my', 'to', 'from', 'at', 'of', 'and'])
  const labelHit = (rows: any[]) => {
    const exact = rows.find(o => norm(o.label) === w) ?? rows.find(o => norm(o.label).includes(w) || w.includes(norm(o.label)))
    if (exact) return exact
    // one distinctive word is enough ("warehouse" → "ACME Warehouse"); words every label shares ("acme") don't count
    const words = rows.map(o => new Set(norm(o.label).split(' ')))
    const shared = rows.length > 1 ? [...words[0]].filter(x => words.every(s => s.has(x))) : []
    const mine = w.split(' ').filter(x => x.length > 1 && !STOP.has(x) && !shared.includes(x))
    // every word the user wrote must be in the label ("Mall of the Emirates" is NOT "Dubai Mall")
    const hits = mine.length ? rows.filter((_, i) => mine.every(x => words[i].has(x))) : []
    return hits.length === 1 ? hits[0] : undefined
  }
  const off = labelHit(officeRows)
  if (off) return toPlace(off, 'office', 'company_places')

  // 2 shared company places
  const sh = labelHit(offices.filter(o => o.kind === 'shared'))
  if (sh) return toPlace(sh, 'shared', 'company_places')

  // 3 the user's saved places
  const mine = rowsOf(await db.execute(sql`
    select id, label, address_text, lat, lng from user_places where user_id = ${ctx.userId}::uuid and status = 'active'`))
  const my = mine.find(p => norm(p.label) === w) ?? mine.find(p => norm(p.label) === w.replace(/^my /, ''))
  if (my) return toPlace(my, 'saved', 'user_places')

  // 4 Google
  const hit = (await geo.search(words))[0]
  if (!hit) return null
  return { label: hit.name, address: hit.address, lat: hit.lat, lng: hit.lng, emirate: emirateOf(hit.address, hit.lat, hit.lng),
           kind: 'google', airport: isAirportText(`${hit.name} ${hit.address}`) }
}

/** A WhatsApp location pin. */
export async function placeFromPin(lat: number, lng: number, name?: string | null, address?: string | null): Promise<Place> {
  const addr = address || (await geo.reverse(lat, lng)) || `${lat.toFixed(5)}, ${lng.toFixed(5)}`
  return { label: name || addr.split(',')[0], address: addr, lat, lng, emirate: emirateOf(addr, lat, lng), kind: 'pin', airport: isAirportText(`${name ?? ''} ${addr}`) }
}
