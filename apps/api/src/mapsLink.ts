// ============================================================
// GOZY — Google Maps links → place (moved out of index.ts, 11 Oct 2026)
// File: apps/api/src/mapsLink.ts
// 13 Oct 2026 (address fix Group 2): the place's own pin is read first, never
// the map screen centre; directions links / map views → "not one place";
// Apple Maps and Waze links are read too.
//
// The booking chat (index.ts) and the in-ride changes (tripChat/journey.ts)
// now read Google Maps links with the SAME code. Only placeFromMapsText()
// is new: it returns the name + pin as data instead of a sentence.
// ============================================================

// ─── GOOGLE MAPS LINK RESOLVER ───────────────────────────────
// Resolves Google Maps short links and full links to address text.
// Handles: maps.app.goo.gl, goo.gl/maps, maps.google.com, google.com/maps

// ─── COORDINATES OUT OF A GOOGLE MAPS URL (fallback reader) ──
// The three patterns below in resolveGoogleMapsLink handle the common web
// address shapes. A link that points at a BARE POSITION rather than a named
// place — the kind WhatsApp previews as 25°07'36.5"N 55°18'50.9"E — matches
// none of them, so nothing was read at all and gozy had to ask for a pin.
// (That is the link that produced the wrong card on 14 Sep 2026.)
//
// These extra readers run ONLY when the existing ones produced no
// coordinates, so every link that works today takes exactly the same path.
// Every number is checked before it is trusted: a real latitude, a real
// longitude, never 0,0 — a wrong number here would send a driver to the
// wrong continent, so anything doubtful is discarded and we ask for a pin.
function _validCoords(lat: number, lng: number): boolean {
  if (!isFinite(lat) || !isFinite(lng)) return false
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false
  if (lat === 0 && lng === 0) return false
  return true
}

/** 25°07'36.5"N 55°18'50.9"E → { lat, lng } */
function _dmsToDecimal(text: string): { lat: number; lng: number } | null {
  const m = /(\d{1,3})[°\s]+(\d{1,2})['′\s]+([\d.]+)["″\s]*([NS])[\s,+]+(\d{1,3})[°\s]+(\d{1,2})['′\s]+([\d.]+)["″\s]*([EW])/i.exec(text)
  if (!m) return null
  const lat = (Number(m[1]) + Number(m[2]) / 60 + Number(m[3]) / 3600) * (m[4].toUpperCase() === 'S' ? -1 : 1)
  const lng = (Number(m[5]) + Number(m[6]) / 60 + Number(m[7]) / 3600) * (m[8].toUpperCase() === 'W' ? -1 : 1)
  return _validCoords(lat, lng) ? { lat, lng } : null
}


// ─── READING A MAP LINK (address fix, AK 13 Oct 2026) ─────────────────
// Order matters. A Google place link carries TWO points:
//   /@25.19,55.27,15z   — where the map SCREEN was centred (can be far off)
//   !3d25.1975!4d55.2796 — the PLACE's own pin            ← always used
// The screen centre is never used for a place. Directions links (A → B) and a
// bare map view are not one place → the customer is asked. Apple Maps and Waze
// links carry their pin in ll= / coordinate= / a geohash.
export type MapRead =
  | { kind: 'point'; name: string | null; lat: number; lng: number }
  | { kind: 'name'; name: string }
  | { kind: 'not_one_place'; why: string }

function _dec(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')) } catch (_) { return s.replace(/\+/g, ' ') }
}
/** "25.19,55.27", "loc:25.19,55.27", "25.19,55.27 (Home)" → the point (the label is read by _pairLabel). */
function _pair(s: string | null | undefined): { lat: number; lng: number } | null {
  const m = /^\s*(?:loc:\s*)?(-?\d{1,3}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\s*(?:\([^)]*\))?\s*$/i.exec(String(s ?? ''))
  if (!m) return null
  const lat = Number(m[1]), lng = Number(m[2])
  return _validCoords(lat, lng) ? { lat, lng } : null
}
function _pairLabel(s: string | null | undefined): string | null {
  const m = /\(([^)]+)\)\s*$/.exec(String(s ?? ''))
  return m ? m[1].trim() || null : null
}
/** Apple / Google placeholder names are not place names. */
function _realName(n: string | null | undefined): string | null {
  const t = String(n ?? '').trim()
  if (!t || /^(dropped pin|marked location|my location|current location|pinned location)$/i.test(t)) return null
  return t
}
function _param(u: URL, ...names: string[]): string | null {
  for (const n of names) { const v = u.searchParams.get(n); if (v != null && v.trim()) return v }
  return null
}
const _B32 = '0123456789bcdefghjkmnpqrstuvwxyz'
/** Waze short links: waze.com/ul/h<geohash> → the centre of the geohash cell. */
function _geohash(h: string): { lat: number; lng: number } | null {
  let even = true, lat = [-90, 90], lng = [-180, 180]
  for (const ch of h.toLowerCase()) {
    const cd = _B32.indexOf(ch)
    if (cd < 0) return null
    for (let mask = 16; mask >= 1; mask >>= 1) {
      const r = even ? lng : lat
      const mid = (r[0] + r[1]) / 2
      if (cd & mask) r[0] = mid; else r[1] = mid
      even = !even
    }
  }
  if (h.length < 7) return null                                   // too coarse to be a pickup point
  const p = { lat: (lat[0] + lat[1]) / 2, lng: (lng[0] + lng[1]) / 2 }
  return _validCoords(p.lat, p.lng) ? p : null
}

export function readMapUrl(finalUrl: string, depth = 0): MapRead | null {
  let u: URL
  try { u = new URL(finalUrl) } catch (_) { return null }
  const host = u.hostname.toLowerCase()
  // Google sometimes lands on a consent / "sorry" page that carries the real link in ?continue=
  if ((host.startsWith('consent.') || /^\/sorry/i.test(u.pathname)) && depth < 2) {
    const cont = u.searchParams.get('continue')
    if (cont) return readMapUrl(cont, depth + 1)
  }
  const path = _dec(u.pathname)
  const decoded = _dec(finalUrl)

  // ── Apple Maps ──
  if (host.endsWith('maps.apple.com')) {
    const name = _realName(_param(u, 'name', 'q') ?? _param(u, 'address'))
    const pt = _pair(_param(u, 'coordinate', 'll'))          // never sll / center (the map view)
    if (pt) return { kind: 'point', name: name && !_pair(name) ? name : null, ...pt }
    if (_param(u, 'daddr', 'saddr') && !name) return { kind: 'not_one_place', why: 'directions' }
    if (name) { const p2 = _pair(name); return p2 ? { kind: 'point', name: null, ...p2 } : { kind: 'name', name } }
    return null
  }
  // ── Waze ──
  if (host.endsWith('waze.com')) {
    const ll = _param(u, 'll') ?? (_param(u, 'to') ?? '').replace(/^ll\./i, '')
    const pt = _pair(ll)
    const name = _param(u, 'q')
    if (pt) return { kind: 'point', name: name && !_pair(name) ? name : null, ...pt }
    const gh = /\/ul\/h([0-9a-z]+)/i.exec(u.pathname)
    if (gh) { const p = _geohash(gh[1]); if (p) return { kind: 'point', name: null, ...p } }
    if (name) return { kind: 'name', name }
    return null
  }

  // ── Google Maps ──
  // Directions (A → B) is not one place.
  if (/\/maps\/dir\//i.test(path) || _param(u, 'daddr', 'destination')) {
    // A "get directions" link with only a DESTINATION is one place (hotels and
    // invitations send these); with a start AND an end it is a route → ask.
    const segs = path.replace(/^.*?\/maps\/dir\//i, '').split('/').filter(x => !/^(@|data=)/.test(x))
    const origin = _param(u, 'origin', 'saddr') ?? (/\/maps\/dir\//i.test(path) ? (segs[0] ?? '') : '')
    const dest = _param(u, 'destination', 'daddr') ?? (segs.length >= 2 ? segs[1] : '')
    if (origin.trim() || !dest.trim()) return { kind: 'not_one_place', why: 'directions' }
    const dp = _pair(dest) ?? _dmsToDecimal(dest)
    if (dp) return { kind: 'point', name: _realName(_pairLabel(dest)), ...dp }
    return { kind: 'name', name: dest.trim() }
  }

  const placeName = (() => {
    const m = /\/maps\/place\/([^/]+)/i.exec(path)
    return m ? m[1].trim() : null
  })()
  const usableName = (n: string | null) => (n && !_pair(n) && !_dmsToDecimal(n) ? n : null)

  // 1. The place's own pin.
  const bangs = [...decoded.matchAll(/!3d(-?\d{1,3}\.\d+)!4d(-?\d{1,3}\.\d+)/g)]
  if (bangs.length) {
    const b = bangs[bangs.length - 1]
    const lat = Number(b[1]), lng = Number(b[2])
    if (_validCoords(lat, lng)) return { kind: 'point', name: usableName(placeName), lat, lng }
  }
  // 2. A pair in the query: ?q= / query= / ll= / destination= / daddr= / center=
  const qText = _param(u, 'q', 'query')
  // ll= is the map view unless a place (q=) comes with it; center= / sll= are always the view.
  const qpt = _pair(qText) ?? (qText ? _pair(_param(u, 'll')) : null)
  if (qpt) return { kind: 'point', name: _realName(_pairLabel(qText)) ?? (_pair(qText) ? null : usableName(qText)), ...qpt }
  // 3. /maps/search/<text or pair>/ and /maps/place/<pair or DMS>/
  const searchM = /\/maps\/search\/([^/@]+)/i.exec(path)
  const seg = (searchM?.[1] ?? placeName ?? '').trim()
  if (seg) {
    const p = _pair(seg) ?? _dmsToDecimal(seg)
    if (p) return { kind: 'point', name: null, ...p }
    return { kind: 'name', name: seg }
  }
  // 4. A name in ?q= with no pin → searched like typed words (same exactness rules).
  if (qText) { const p = _dmsToDecimal(qText); return p ? { kind: 'point', name: null, ...p } : { kind: 'name', name: qText } }
  // 5. Only a map view (/@lat,lng) → not one place.
  if (/@-?\d{1,3}\.\d+,-?\d{1,3}\.\d+/.test(path)) return { kind: 'not_one_place', why: 'a map view' }
  // 6. Degrees/minutes/seconds anywhere.
  const dms = _dmsToDecimal(decoded)
  return dms ? { kind: 'point', name: null, ...dms } : null
}

/** The text the AI sees for a link (same shape as before). */
export function mapReadText(r: MapRead): string {
  if (r.kind === 'point') return r.name
    ? `[Google Maps link] ${r.name} (lat: ${r.lat}, lng: ${r.lng})`
    : `[Google Maps link] Location at lat: ${r.lat}, lng: ${r.lng}`
  if (r.kind === 'name') return `[Google Maps link] ${r.name}`
  return `[Google Maps link] (NOT ONE EXACT PLACE — this link shows ${r.why}, not one place. Ask the customer for the building name, a location pin 📍 or a link to one place.)`
}

export async function resolveGoogleMapsLink(url: string): Promise<string | null> {
  const r = await readMapLink(url)
  return r ? mapReadText(r) : null
}

/** Follow the link (short links redirect) and read it. null = can't be read. */
export async function readMapLink(url: string): Promise<MapRead | null> {
  try {
    // Follow redirects to get the final URL
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)',
      },
      signal: AbortSignal.timeout(10_000),
    })
    const finalUrl = res.url || url
    const r = readMapUrl(finalUrl) ?? (finalUrl !== url ? readMapUrl(url) : null)
    if (r?.kind === 'point') console.log(`🗺️  Pin read from the link: ${r.lat}, ${r.lng}`)
    return r
  } catch (err: any) {
    console.error('[Maps] Failed to resolve link:', err.message)
    // A full link can still be read without opening it.
    try { return readMapUrl(url) } catch (_) { return null }
  }
}

export function isGoogleMapsLink(text: string): boolean {
  return !!extractMapsLink(text)
}

/** The link inside a message (Google Maps, Apple Maps, Waze), with a scheme, without trailing punctuation. */
export function extractMapsLink(text: string): string | null {
  const m = String(text ?? '').match(/(?:https?:\/\/)?(?:www\.)?(?:maps\.app\.goo\.gl|goo\.gl\/maps|maps\.google\.com|google\.com\/maps|maps\.google\.ae|google\.ae\/maps|maps\.apple\.com|(?:ul\.)?waze\.com\/(?:ul|live-map))\S*/i)
  if (!m) return null
  return (/^https?:\/\//i.test(m[0]) ? m[0] : `https://${m[0]}`).replace(/[.,;:!?)\]"']+$/, '')
}

/**
 * A Google Maps link in a message → { name, lat, lng } when the link carries a
 * pin, { name } when it only carries a name, null when it can't be read.
 */
export async function placeFromMapsText(text: string): Promise<{ name: string | null; lat?: number; lng?: number } | null> {
  const link = extractMapsLink(text)
  if (!link) return null
  const r = await readMapLink(link)
  if (!r || r.kind === 'not_one_place') return null       // directions / a map view → "couldn't find that place"
  if (r.kind === 'point') return { name: r.name, lat: r.lat, lng: r.lng }
  return { name: r.name }
}
