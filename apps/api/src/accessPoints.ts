// ============================================================
// GOZY — PLACES & ACCESS POINTS (Build 6)
// File: apps/api/src/accessPoints.ts   (NEW)
//
// Reads the `places` / `access_points` tables (deployed 21 Sep 2026) and
// decides WHICH DOOR a waypoint uses. The card then prints the door in
// front of the place name ("Lower Ground near du, The Dubai Mall").
//
// Door choice, in this order (AK, 17–20 Sep):
//   1. saved   — the customer's own door on their saved place (per direction)
//   2. phrase  — the customer named a door or something it serves
//                ("gate 3", "cinema", "carrefour entrance", "ski dubai")
//   3. last    — the door they used last time at this place (access_point_choices)
//   4. default — the place's default door for that direction
// Never asks a question here. To use another door the customer taps Change
// on the card and types it ("gate 3"), which comes back through the phrase step.
//
// Direction: the first waypoint is a PICKUP (the car must be able to wait),
// the last is a DROP-OFF (any entrance). A STOP uses the PICKUP list — the
// car waits there for the customer to come back.
//
// Everything except loadCatalog() is pure and unit-tested.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

export type Use = 'pickup' | 'dropoff'

export interface PlaceRow {
  id: string
  code: string
  name: string
  category: string | null
  area: string | null
  address: string | null
  aliases: string[]
  default_pickup_ap_id: string | null
  default_dropoff_ap_id: string | null
}

export interface AccessPointRow {
  id: string
  code: string
  place_id: string
  use: Use
  name: string
  level: string | null
  serves: string | null
  driver_note: string | null
  sort_order: number
}

export interface Catalog { places: PlaceRow[]; aps: AccessPointRow[] }

export interface DoorChoice {
  place: PlaceRow
  ap: AccessPointRow | null           // null = single-door place (nothing printed)
  how: 'saved' | 'phrase' | 'last_time' | 'default' | 'none'
  options: AccessPointRow[]           // every active door for this direction (for the Change list)
}

// ---------------- text helpers ----------------
export function norm(s: unknown): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[‘’'`]/g, '')          // it's → its
    .replace(/[^\p{L}\p{N}]+/gu, ' ')           // punctuation → space
    .replace(/\s+/g, ' ')
    .trim()
}
// Word-bounded "needle inside haystack" on normalised text.
function hasPhrase(hay: string, needle: string): boolean {
  if (!needle || !hay) return false
  return (' ' + hay + ' ').includes(' ' + needle + ' ')
}
// "P3 - Zabeel" / "Gate 3" / "Lower Ground near du" → short tokens worth matching.
function levelTokens(ap: AccessPointRow): string[] {
  const out: string[] = []
  const n = norm(ap.name)
  const m = n.match(/\b(p\s?\d{1,2}|gate\s?\d{1,2}|terminal\s?\d|t\s?\d)\b/g)
  if (m) for (const x of m) out.push(x.replace(/\s+/g, ''))
  if (ap.level) {
    const l = norm(ap.level)
    if (l && l !== 'ground' && l !== 'lower ground') out.push(l.replace(/\s+/g, ''))
  }
  return out
}

// ---------------- catalog ----------------
let _cache: { at: number; cat: Catalog } | null = null
const CATALOG_TTL_MS = 10 * 60 * 1000

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

// Loads every active place + door. Cached 10 minutes in memory; any DB
// error returns the last good copy (or an empty catalog) — a catalog
// problem must never break a booking.
export async function loadCatalog(): Promise<Catalog> {
  if (_cache && Date.now() - _cache.at < CATALOG_TTL_MS) return _cache.cat
  try {
    const p: any = await db.execute(sql`
      select id, code, name, category, area, address, aliases, default_pickup_ap_id, default_dropoff_ap_id
      from places where active = true`)
    const a: any = await db.execute(sql`
      select id, code, place_id, use, name, level, serves, driver_note, sort_order
      from access_points where active = true order by place_id, use, sort_order`)
    const cat: Catalog = {
      places: rowsOf(p).map((r: any) => ({ ...r, aliases: Array.isArray(r.aliases) ? r.aliases : [] })),
      aps: rowsOf(a),
    }
    _cache = { at: Date.now(), cat }
    return cat
  } catch (e: any) {
    console.warn('[accessPoints] catalog load failed:', e?.message)
    return _cache?.cat ?? { places: [], aps: [] }
  }
}
export function _resetCatalogCache(): void { _cache = null }

// ---------------- place matching ----------------
// Finds the catalog place for one waypoint. Inputs: what the customer typed
// (raw), Google's place name and the resolved address. Exact Google name
// wins; then the longest alias found in the customer's words or in Google's
// name; then the place name inside the resolved address. Nothing → undefined.
// Guards against the wrong kind of match (a home is not a mall):
//   • Google's name must BE the place (exact, or the alias at its start or
//     end — "Terminal 3 - Dubai International Airport") and must not be a
//     neighbour that merely carries the name (a metro station, a hotel, a
//     tower, a street);
//   • the customer's own words count only when there is no Google name and
//     they are SHORT (≤ 5 words) — a typed street address is not a request
//     for a landmark;
//   • the resolved ADDRESS counts only when a whole comma-segment IS the
//     place ("The Dubai Mall, Financial Centre Rd") — never "Rashid Hospital
//     Street" — and only for a building with doors (mall, airport, hospital,
//     school, hotel, venue, attraction);
//   • a DISTRICT (JBR, City Walk, Bluewaters) or a residential tower is
//     matched only when Google's name is exactly that place — living there
//     must never put a valet door on the card.
// The caller passes raw = the customer's words only for a place that is NOT
// one of their saved places (a saved label is a name for a home, never a
// clue about a landmark).
const ADDRESS_MATCH_CATEGORIES = new Set(['mall', 'airport', 'healthcare', 'school', 'hotel', 'venue', 'attraction'])
const NOT_THE_PLACE = /\b(metro|station|hotel|residence|residences|tower|towers|apartment|apartments|street|road|st|rd|bus|address|clinic|pharmacy|parking|bridge|interchange)\b/
function segmentsOf(addr: string): string[] {
  return String(addr ?? '').split(/,| - |–|—/).map(norm).filter(Boolean)
}
export function matchPlace(cat: Catalog, w: { raw?: string; place_name?: string; resolved?: string; strict?: boolean }): PlaceRow | undefined {
  const raw = norm(w.raw), gname = norm(w.place_name)
  const segs = segmentsOf(w.resolved ?? '')
  if (!cat.places.length) return undefined

  // 1. Google name == place name
  if (gname) {
    const exact = cat.places.find(p => norm(p.name) === gname)
    if (exact) return exact
  }
  // 11 Nov (live): a customer's SAVED place (home "Eleganz 5" → "Dubai Marina Mall", school "GEMS Wellington Academy Al
  // Khail" → "GEMS Wellington International School") was linked by a loose word / address match → the wrong place's doors
  // on every card. A saved place links only by its exact Google name (above) or an exact alias — never by a word or an
  // address line. (The places table has no coordinates yet, so distance cannot be checked.)
  if (w.strict) return gname ? cat.places.find(p => p.aliases.some(a => norm(a) === gname)) : undefined
  // 2. Longest alias (or the name itself) that identifies the place through
  //    Google's name, the customer's short words, or an address segment.
  //    Aliases are ≥ 3 chars; a 2-letter alias would match everything.
  const rawShort = !gname && raw.split(' ').filter(Boolean).length <= 5
  const gnameClean = !!gname && !NOT_THE_PLACE.test(gname)
  let best: { p: PlaceRow; len: number } | undefined
  for (const p of cat.places) {
    const category = norm(p.category).split(' ')[0] ?? ''
    const building = ADDRESS_MATCH_CATEGORIES.has(category)
    const keys = [norm(p.name), ...p.aliases.map(norm)].filter(k => k.length >= 3)
    for (const k of keys) {
      let hit = gname === k                                 // exactly this place, by Google's name
      if (building) {
        hit = hit
          || (gnameClean && (gname.startsWith(k + ' ') || gname.endsWith(' ' + k)))   // "Terminal 3 - Dubai International Airport"
          || (rawShort && hasPhrase(raw, k))                                          // "dubai mall cinema" (no Google name)
          || segs.some(sg => sg === k || sg === 'the ' + k)                           // a shop whose address IS the mall
      }
      if (hit && (!best || k.length > best.len)) best = { p, len: k.length }
    }
  }
  return best?.p
}

export function doorsFor(cat: Catalog, place: PlaceRow, use: Use): AccessPointRow[] {
  return cat.aps.filter(a => a.place_id === place.id && a.use === use).sort((x, y) => x.sort_order - y.sort_order)
}

// Words that name a KIND of door, not a particular one.
const GENERIC = new Set([
  'the', 'and', 'of', 'at', 'to', 'by', 'via', 'near', 'next', 'all', 'any', 'main', 'side', 'zone', 'area',
  'parking', 'park', 'car', 'entrance', 'entry', 'exit', 'door', 'gate', 'gates', 'lobby', 'level', 'floor',
  'ground', 'lower', 'upper', 'first', 'second', 'third', 'basement', 'taxi', 'stand', 'drop', 'off', 'dropoff',
  'pick', 'pickup', 'valet', 'building', 'block', 'tower', 'wing', 'north', 'south', 'east', 'west',
  'terminal', 'arrivals', 'departures', 'road', 'street', 'mall', 'dubai', 'hospital', 'school', 'shops', 'shop',
  'restaurants', 'restaurant', 'food', 'court', 'hypermarket', 'supermarket', 'flagships', 'luxury', 'expansion',
])
// The customer said which door — by its name, by a level/gate token, or by
// something it serves ("carrefour", "ski dubai", "emirates airline").
export function matchDoorByPhrase(doors: AccessPointRow[], raw: string, placeName = ''): AccessPointRow | undefined {
  const r = norm(raw)
  if (!r) return undefined
  // Words of the place's own name never identify a door ("hills" in "Dubai
  // Hills Estate side" must not pick Gate 1 for "geant dubai hills mall").
  const placeWords = new Set(norm(placeName).split(' ').filter(Boolean))
  // "gate 3" / "p 3" / "terminal 1" → "gate3" / "p3" / "terminal1" so they
  // compare with the tokens levelTokens() produces.
  const rCompact = r.replace(/\b(p|gate|terminal|t)\s+(\d{1,2})\b/g, '$1$2')
  // Score = phrase length, +100 when the phrase comes from the door's NAME
  // (a name always beats a shop it serves).
  let best: { ap: AccessPointRow; len: number } | undefined
  for (const ap of doors) {
    const cands: Array<[string, number]> = []
    const n = norm(ap.name)
    if (n) cands.push([n, 100])
    // Distinctive words of the door name: "cinema", "fashion", "zabeel",
    // "geant", "carrefour", "du" — never "parking", "entrance", "gate", "p5".
    for (const w of n.split(' ')) {
      if ((w.length >= 3 || w === 'du') && !GENERIC.has(w) && !placeWords.has(w) && !/^p\d{1,2}$/.test(w)) cands.push([w, 100])
    }
    // What the door serves: whole segments ("ski dubai", "emirates airline")
    // and distinctive single words ("waitrose", "kidzania", "chinatown").
    for (const seg of String(ap.serves ?? '').split(/[,;/·|:=()]/)) {
      const s = norm(seg)
      if (s.length >= 4 && !GENERIC.has(s)) cands.push([s, 0])
      for (const w of s.split(' ')) if (w.length >= 5 && !GENERIC.has(w) && !placeWords.has(w)) cands.push([w, 0])
    }
    for (const [c, bonus] of cands) {
      const score = c.length + bonus
      if (hasPhrase(r, c) && (!best || score > best.len)) best = { ap, len: score }
    }
    // level / gate tokens: "p3", "gate3", "t1"
    for (const t of levelTokens(ap)) {
      if (t.length >= 2 && hasPhrase(rCompact, t) && (!best || t.length + 100 > best.len)) best = { ap, len: t.length + 100 }
    }
  }
  return best?.ap
}

// ---------------- the decision ----------------
export function chooseDoor(
  cat: Catalog,
  place: PlaceRow,
  use: Use,
  opts: { raw?: string; savedApId?: string | null; lastApId?: string | null } = {},
): DoorChoice {
  const options = doorsFor(cat, place, use)
  if (options.length === 0) return { place, ap: null, how: 'none', options }
  const byId = (id?: string | null) => (id ? options.find(a => a.id === id) : undefined)

  const saved = byId(opts.savedApId)
  if (saved) return { place, ap: saved, how: 'saved', options }

  const phrase = matchDoorByPhrase(options, opts.raw ?? '', place.name)
  if (phrase) return { place, ap: phrase, how: 'phrase', options }

  const last = byId(opts.lastApId)
  if (last) return { place, ap: last, how: 'last_time', options }

  const def = byId(use === 'pickup' ? place.default_pickup_ap_id : place.default_dropoff_ap_id) ?? options[0]
  // A single-door place prints nothing on the card (AK): keep the id for the
  // driver, but only name the door when there is a choice to be made.
  return { place, ap: def, how: 'default', options }
}

// What the card prints before the place name. Single-door places → nothing.
export function doorLabel(choice: DoorChoice | undefined): string | undefined {
  if (!choice?.ap) return undefined
  if (choice.options.length <= 1) return undefined
  return choice.ap.name
}

// Which list a waypoint uses, by its position in the trip.
export function useForIndex(i: number, count: number): Use {
  return i === count - 1 ? 'dropoff' : 'pickup'
}

// ---------------- last-time lookup (DB) ----------------
export async function lastDoorFor(subscriberId: string, placeId: string, use: Use): Promise<string | null> {
  try {
    const r: any = await db.execute(sql`
      select access_point_id from access_point_choices
      where subscriber_id = ${subscriberId}::uuid and place_id = ${placeId}::uuid and use = ${use}
        and access_point_id is not null
      order by created_at desc limit 1`)
    return rowsOf(r)[0]?.access_point_id ?? null
  } catch { return null }
}

export async function logDoorChoice(x: {
  bookingId?: string | null; subscriberId: string; placeId: string; accessPointId: string | null;
  use: Use; how: string; customerText?: string | null;
}): Promise<void> {
  try {
    await db.execute(sql`
      insert into access_point_choices (booking_id, subscriber_id, place_id, access_point_id, use, how, customer_text)
      values (${x.bookingId ?? null}::uuid, ${x.subscriberId}::uuid, ${x.placeId}::uuid, ${x.accessPointId}::uuid,
              ${x.use}, ${x.how}, ${x.customerText ?? null})`)
  } catch (e: any) { console.warn('[accessPoints] choice log failed (non-fatal):', e?.message) }
}
