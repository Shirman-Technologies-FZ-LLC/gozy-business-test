import { db } from '@gozy/db'
import { subscribers, bookings, stops, drivers, ride_resets, subscriber_places, incidents } from '@gozy/db/schema'
import { eq, and, sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'
import { costConfirmation } from './messages'
import { previewRoutine } from './previewRoutine'
import { ensureRideCascade, cancelRideCascade } from './dispatch/reminder-queue'
import type { ScheduleSpec } from './routineCardModel'
import crypto from 'crypto'
import { trace } from './trace'   // request tracing (Build 1b)

// ─── ADDRESS RESOLUTION CACHE (Supabase-backed) ─────────────
// Survives ECS restarts and deploys. 24-hour TTL.
// resolve_addresses → resolves → stores in Supabase → returns cache_id
// create_booking   → reads from Supabase by cache_id → stores exact addresses
// AI only passes cache_id — cannot affect what gets stored.

async function getCachedResolution(
  cache_id: string
): Promise<Array<{ input: string; resolved: string; place_name?: string; lat?: number; lng?: number; unresolved?: boolean }> | null> {
  try {
    const rows = await db.execute(sql`
      SELECT resolved FROM address_resolutions
      WHERE id = ${cache_id}::uuid
        AND expires_at > NOW()
      LIMIT 1
    `)
    const row = (rows as any).rows?.[0] ?? (rows as any)[0]
    if (!row) return null
    return row.resolved as Array<{ input: string; resolved: string; place_name?: string; lat?: number; lng?: number; unresolved?: boolean }>
  } catch (_) {
    return null
  }
}

async function storeResolution(
  subscriber_id: string,
  addresses: Array<{ input: string; resolved: string; place_name?: string; lat?: number; lng?: number; unresolved?: boolean }>
): Promise<string> {
  const cache_id = crypto.randomUUID()
  try {
    await db.execute(sql`
      INSERT INTO address_resolutions (id, subscriber_id, resolved)
      VALUES (
        ${cache_id}::uuid,
        ${subscriber_id}::uuid,
        ${JSON.stringify(addresses)}::jsonb
      )
    `)
  } catch (err: any) {
    // Log but do not throw — cache_id still returned
    // create_booking will use fallback resolver if cache miss occurs
    console.error('[address_resolutions] INSERT failed:', err.message)
  }
  return cache_id
}

async function deleteResolution(cache_id: string): Promise<void> {
  try {
    await db.execute(sql`DELETE FROM address_resolutions WHERE id = ${cache_id}::uuid`)
  } catch (_) {}
}

// Duplicate-ride guard: a booking is a DUPLICATE only if it is the SAME trip —
// same subscriber, same PICKUP, same DESTINATION, and (near) the same time.
// Matching pickup AND destination is essential: an office ride at 17:00 and an
// airport ride at 16:57 are different places (not a duplicate), and two rides to
// the same place from different pickups are also different trips. (Before this,
// the time-only / dest-only checks wrongly blocked those.) Used to stop a stray
// "yes"/re-trigger from re-booking a trip that is already booked. Returns the
// existing ref + destination, or null. Fail-safe: any DB error → null (the guard
// simply does not fire; it never blocks a legitimate booking).
async function findActiveBookingAt(
  subscriberId: string,
  scheduledFor: Date,
  destAddress?: string,
  pickupAddress?: string,
  pickLat?: number | null,
  pickLng?: number | null,
  destLat?: number | null,
  destLng?: number | null,
): Promise<{ ref: string; dest: string } | null> {
  try {
    // ±3-minute window, not exact equality: an absolute time is deterministic,
    // but a "relative" time ("in 30 min") is anchored to now and shifts a few
    // seconds between two calls — an exact match would miss that duplicate. The
    // small window is safe BECAUSE we also require the same pickup AND destination
    // — the SAME trip. A different pickup (or destination) is a different ride.
    const lo = new Date(scheduledFor.getTime() - 3 * 60 * 1000).toISOString()
    const hi = new Date(scheduledFor.getTime() + 3 * 60 * 1000).toISOString()
    const dest = (destAddress ?? '').trim()
    const pick = (pickupAddress ?? '').trim()
    // Need both endpoints to safely call something a duplicate.
    if (!dest || !pick) return null
    // Coordinate tolerance (~65 m at Dubai's latitude). A booking counts as a
    // duplicate when BOTH endpoints match — matched EITHER by identical address
    // text (exactly as before) OR by map location within this tolerance. The
    // coordinate branch is purely ADDITIVE: it can only catch a duplicate the
    // text missed (e.g. the same landmark returned under two different labels).
    // It never matches FEWER duplicates than the text-only check did, and it
    // cannot wrongly block a legitimate different ride: two rides from the SAME
    // subscriber, in the SAME ±3-minute window, with BOTH pickup and dropoff
    // within ~65 m, are the same trip. When coordinates are absent (null) the
    // branch is skipped and behaviour is exactly the previous text-only match.
    const TOL = 0.0006
    const pLat = pickLat ?? null, pLng = pickLng ?? null
    const dLat = destLat ?? null, dLng = destLng ?? null
    const res = await db.execute(sql`
      SELECT booking_ref, COALESCE(waypoints -> -1 ->> 'address', '') AS dest
      FROM bookings
      WHERE subscriber_id = ${subscriberId}::uuid
        AND status NOT IN ('cancelled', 'completed')
        AND scheduled_for BETWEEN ${lo}::timestamptz AND ${hi}::timestamptz
        AND (
          lower(trim(COALESCE(waypoints ->  0 ->> 'address', ''))) = lower(${pick})
          OR (
            ${pLat}::double precision IS NOT NULL
            AND ${pLng}::double precision IS NOT NULL
            AND abs((CASE WHEN (waypoints ->  0 ->> 'lat') ~ '^-?[0-9]+([.][0-9]+)?$'
                          THEN (waypoints ->  0 ->> 'lat')::double precision END)
                    - ${pLat}::double precision) < ${TOL}
            AND abs((CASE WHEN (waypoints ->  0 ->> 'lng') ~ '^-?[0-9]+([.][0-9]+)?$'
                          THEN (waypoints ->  0 ->> 'lng')::double precision END)
                    - ${pLng}::double precision) < ${TOL}
          )
        )
        AND (
          lower(trim(COALESCE(waypoints -> -1 ->> 'address', ''))) = lower(${dest})
          OR (
            ${dLat}::double precision IS NOT NULL
            AND ${dLng}::double precision IS NOT NULL
            AND abs((CASE WHEN (waypoints -> -1 ->> 'lat') ~ '^-?[0-9]+([.][0-9]+)?$'
                          THEN (waypoints -> -1 ->> 'lat')::double precision END)
                    - ${dLat}::double precision) < ${TOL}
            AND abs((CASE WHEN (waypoints -> -1 ->> 'lng') ~ '^-?[0-9]+([.][0-9]+)?$'
                          THEN (waypoints -> -1 ->> 'lng')::double precision END)
                    - ${dLng}::double precision) < ${TOL}
          )
        )
      ORDER BY created_at DESC
      LIMIT 1`)
    const row = (res as any).rows?.[0] ?? (res as any)[0]
    return row ? { ref: String(row.booking_ref), dest: String(row.dest ?? '') } : null
  } catch (err: any) {
    // Fail-safe: never block a booking on a guard error. But LOG it — otherwise a
    // wrong column name would silently disable duplicate protection with no signal.
    console.error('[findActiveBookingAt] duplicate-guard query failed (guard disabled for this call):', err?.message)
    return null
  }
}

// ─── DUBAI TIME HELPERS ──────────────────────────────────────
// Dubai is permanently UTC+4. No DST. No locale dependency.

function getDubaiOffset(): number {
  return 4 * 60 * 60 * 1000 // 4 hours in ms
}

function getDubaiDateParts(): { year: number; month: number; day: number } {
  const dubaiMs = Date.now() + getDubaiOffset()
  const d = new Date(dubaiMs)
  return {
    year:  d.getUTCFullYear(),
    month: d.getUTCMonth() + 1, // 1-indexed
    day:   d.getUTCDate(),
  }
}

function padTwo(n: number): string {
  return String(n).padStart(2, '0')
}

function getDubaiDateString(): string {
  // Returns "YYYY-MM-DD" in Dubai local time — no locale dependency
  const { year, month, day } = getDubaiDateParts()
  return `${year}-${padTwo(month)}-${padTwo(day)}`
}

function getTomorrowDubaiDateString(): string {
  const dubaiMs = Date.now() + getDubaiOffset()
  const d = new Date(dubaiMs)
  d.setUTCDate(d.getUTCDate() + 1) // safe: JS handles month/year rollover
  return `${d.getUTCFullYear()}-${padTwo(d.getUTCMonth() + 1)}-${padTwo(d.getUTCDate())}`
}

function resolveDubaiDateTime(
  pickup_date: string,
  pickup_time: string,
  relative_minutes?: number,
): Date {
  const now = new Date()

  // "relative" mode — subscriber said "in 30 minutes", "in 2 hours" etc.
  if (pickup_date === 'relative') {
    if (!relative_minutes || relative_minutes <= 0) {
      throw new Error('relative_minutes must be a positive number when pickup_date is "relative"')
    }
    return new Date(now.getTime() + relative_minutes * 60 * 1000)
  }

  // Resolve the date string
  let dateStr: string
  if (pickup_date === 'today') {
    dateStr = getDubaiDateString()
  } else if (pickup_date === 'tomorrow') {
    dateStr = getTomorrowDubaiDateString()
  } else {
    // Explicit YYYY-MM-DD — validate format before using
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pickup_date)) {
      throw new Error(`Invalid pickup_date format: "${pickup_date}". Use "today", "tomorrow", "YYYY-MM-DD", or "relative".`)
    }
    dateStr = pickup_date
  }

  // Combine date + time with Dubai +04:00 fixed offset
  // new Date("2026-05-28T09:00:00+04:00") is correctly parsed by all JS runtimes
  const [hours, minutes] = pickup_time.split(':').map(Number)
  if (isNaN(hours) || isNaN(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error(`Invalid pickup_time: "${pickup_time}". Use HH:MM in 24-hour Dubai time, e.g. "09:00".`)
  }
  const isoString = `${dateStr}T${padTwo(hours)}:${padTwo(minutes)}:00+04:00`
  return new Date(isoString)
}

function validateBookingTime(scheduledFor: Date): string | null {
  const now = new Date()
  const minTime = new Date(now.getTime() + 29 * 60 * 1000)              // at least 29 min from now
  const maxTime = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000)  // max 365 days out

  if (isNaN(scheduledFor.getTime())) {
    return 'Could not compute a valid booking time. Ask the subscriber to confirm the pickup date and time.'
  }
  if (scheduledFor <= minTime) {
    return 'Booking time is in the past or less than 30 minutes away. Ask the subscriber for a valid future time.'
  }
  if (scheduledFor > maxTime) {
    return 'Booking time is more than 365 days in the future. Please confirm the date with the subscriber.'
  }
  return null // valid
}
// Formats a Date into a friendly Dubai-time label for the pre-booking card,
// e.g. "Today, 19:00" / "Tomorrow, 07:00" / "Mon 15 Jun, 09:00".
export function formatDubaiWhenLabel(when: Date): string {
  const DUBAI_OFFSET = 4 * 60 * 60 * 1000
  const d = new Date(when.getTime() + DUBAI_OFFSET)
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  const time = `${hh}:${mm}`

  const nowDubai = new Date(Date.now() + DUBAI_OFFSET)
  const sameDay = (a: Date, b: Date) =>
    a.getUTCFullYear() === b.getUTCFullYear() &&
    a.getUTCMonth() === b.getUTCMonth() &&
    a.getUTCDate() === b.getUTCDate()
  const tomorrowDubai = new Date(nowDubai.getTime() + 24 * 60 * 60 * 1000)

  if (sameDay(d, nowDubai)) return `Today, ${time}`
  if (sameDay(d, tomorrowDubai)) return `Tomorrow, ${time}`

  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${days[d.getUTCDay()]} ${d.getUTCDate()} ${months[d.getUTCMonth()]}, ${time}`
}

// ─── SHARED ADDRESS RESOLVER ─────────────────────────────────
// Used by BOTH resolve_addresses (display) AND create_booking (store).
// Identical logic guarantees what subscriber sees = what gets stored.

async function resolveAddress(
  raw:       string,
  saved:     Array<{ label: string | null; address_text: string | null; lat?: number | null; lng?: number | null }>,
  mapsKey:   string,
): Promise<{ resolved: string; place_name?: string; lat?: number; lng?: number }> {
  const n = raw.toLowerCase().trim()

  // ── SAVED PLACES ARE MATCHED BY THEIR **LABEL**, NEVER BY ADDRESS WORDS ──
  // The old rule accepted a saved place when 60% of the customer's words also
  // appeared anywhere in that place's ADDRESS. "Dubai Hills Mall" shares
  // "dubai" + "hills" with a school saved at "… Dubai Hills Estate" → 67% →
  // the customer was driven to the school (AK, 12 Sep). Any public place that
  // shares a district name with a saved one hit this. Address words are now
  // never used to guess; a place NAME the customer says goes to Google, which
  // is what knows about malls, schools and hotels.
  //
  // A label still matches generously: case, punctuation, emoji, a leading
  // "my/the/our" and a trailing "address/place/location" are all ignored, so
  // "my Home", "🏠 home", "home address" and "Home" are the same place.
  const clean = (s: string) => (s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, ' ')            // drop emoji/punctuation, keep any alphabet
    .replace(/\s+/g, ' ')                        // collapse first: keeps the two strips linear
    .trim()                                      // …and the anchors below see no edge space
    .replace(/^(my|the|our|his|her)\s+/u, '')
    .replace(/\s+(address|place|location|spot)$/u, '')
    .trim()
  const nClean = clean(n)

  // Exact label first, then the forgiving form — so "home" and "my home" saved
  // side by side can never resolve to each other at random.
  const byLabel =
    (n.length > 0 ? saved.find(p => p.label?.toLowerCase().trim() === n) : undefined) ??
    (nClean.length > 0 ? saved.find(p => p.label && clean(p.label) === nClean) : undefined)

  // Exact saved ADDRESS (the AI passed the stored address back verbatim) —
  // an exact string match is safe; it cannot pick the wrong place.
  const byAddress = saved.find(p => p.address_text && p.address_text.toLowerCase().trim() === n)

  // A saved place is used ONLY when it carries coordinates. Older rows (and
  // places written by the website before the coords invariant) can have none;
  // returning one of those would make the booking "unresolved" and ask the
  // customer for a pin they already gave. Instead we fall through to Google —
  // but we search the STORED ADDRESS, never the customer's word ("my home").
  const savedHit = (byLabel?.lat != null && byLabel?.lng != null) ? byLabel
                 : (byAddress?.lat != null && byAddress?.lng != null) ? byAddress
                 : undefined
  if (savedHit?.address_text) {
    return {
      resolved: savedHit.address_text,
      place_name: savedHit.label ?? undefined,
      // decimal columns arrive as strings from postgres-js — hand back numbers.
      lat: savedHit.lat != null ? Number(savedHit.lat) : undefined,
      lng: savedHit.lng != null ? Number(savedHit.lng) : undefined,
    }
  }
  const geocodeTarget = (byLabel?.address_text ?? byAddress?.address_text ?? raw)

  // ── Google resolution — BEST EFFORT (never reject a coord-bearing result) ──
  // The invariant: return COORDINATES whenever Google gives us any, and only
  // give up after exhausting every method. A result that starts with a road
  // name ("Sheikh Zayed Rd - Dubai Marina - …") is a REAL place — we must NOT
  // discard it (that was the old bug that broke Marina Mall). We RANK instead:
  // prefer a name-match + real place, then any real place, then anything with
  // coords — but always take coords over "unresolved".
  if (!mapsKey) return { resolved: geocodeTarget }
  const queryWithDubai = geocodeTarget.toLowerCase().includes('dubai') ? geocodeTarget : `${geocodeTarget} Dubai`
  const nameTokens = geocodeTarget.toLowerCase().split(/\s+/).filter(Boolean)

  interface Cand { formatted_address?: string; name?: string; types?: string[]; geometry?: { location?: { lat: number; lng: number } } }
  const isPlusCode  = (a?: string) => /^[0-9A-Z]{4}\+/i.test((a ?? '').trim())
  // A "route-only" result is one Google typed purely as a road/geocode with no
  // establishment/POI — de-prioritised, but still usable if nothing better exists.
  const isRouteOnly = (types?: string[]) => {
    const t = types ?? []
    return t.length > 0 && t.every(x => ['route', 'street_address', 'geocode', 'political', 'plus_code'].includes(x))
  }
  const score = (r: Cand) => {
    let s = 0
    const nm = (r.name ?? '').toLowerCase()
    if (nameTokens.some(t => t && nm.includes(t))) s += 4   // name matches what the customer said
    if (!isRouteOnly(r.types))                     s += 2   // a real place, not just a road
    if (!isPlusCode(r.formatted_address))          s += 1   // a readable address, not a Plus Code
    return s
  }
  // Pick the best candidate that HAS coordinates. Returns null if none has coords.
  const pickBest = (cands?: Cand[]): { resolved: string; place_name?: string; lat?: number; lng?: number } | null => {
    const usable = (cands ?? []).filter(r => r.formatted_address && r.geometry?.location)
    if (!usable.length) return null
    usable.sort((a, b) => score(b) - score(a))
    const best = usable[0]
    const gname = (best.name ?? '').trim()
    const isJustAddress = !gname || gname.toLowerCase() === (best.formatted_address ?? '').toLowerCase()
    return {
      resolved: best.formatted_address as string,
      place_name: isJustAddress ? undefined : gname,
      lat: best.geometry?.location?.lat,
      lng: best.geometry?.location?.lng,
    }
  }

  // Step 3 — Places TEXT SEARCH (best for named landmarks/malls), ranked.
  try {
    const q   = encodeURIComponent(queryWithDubai)
    const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${q}&location=25.2048,55.2708&radius=40000&key=${mapsKey}`
    const res = await fetch(url)
    const data = await res.json() as { results?: Cand[]; status: string }
    const hit = pickBest(data.results)
    if (hit) return hit
  } catch (_) {}

  // Step 4 — FIND PLACE FROM TEXT fallback (the exact method search_place uses;
  // catches places textsearch misses — e.g. "Marina Mall Dubai"). Returns coords.
  try {
    const q   = encodeURIComponent(queryWithDubai)
    const url = `https://maps.googleapis.com/maps/api/place/findplacefromtext/json?input=${q}&inputtype=textquery&fields=name,formatted_address,geometry&locationbias=circle:40000@25.2048,55.2708&key=${mapsKey}`
    const res = await fetch(url)
    const data = await res.json() as { candidates?: Cand[]; status: string }
    const hit = pickBest(data.candidates)
    if (hit) return hit
  } catch (_) {}

  // Step 5 — genuinely unresolved: raw text, NO coords. The caller sees no
  // coords → asks the customer for a WhatsApp location pin (never a null booking).
  return { resolved: raw }
}

// ─── SAVED-PLACE ADDRESS ENRICHMENT (reverse-geocode) ──────────────────────
// A place saved from a PIN or a Google-Maps LINK arrives with a short NAME only
// ("Eleganz 5 by Danube") — no street / area / city — because it skips the
// Google address lookup that a typed/search save gets. This upgrades that text:
// it asks Google for the full address AT THE SAVED COORDINATES and returns
// "name — full address", so every saved place reads consistently for every
// customer. Guarantees:
//   • Coordinates are INPUT ONLY and are never changed — the caller stores the
//     pin's exact lat/lng; this builds text alone.
//   • Runs ONLY when the text is short (name-only). Text that is already a full
//     address is returned untouched (search-based saves are unaffected).
//   • Any failure (no key, Google error, nothing usable) returns the ORIGINAL
//     text — the result is never worse than what we started with.
function _placeTextIsShort(text: string): boolean {
  const t = (text || '').trim()
  if (!t) return true
  if (t.includes(',')) return false
  if (/United Arab Emirates|Emirates|إمارات/i.test(t)) return false
  if ((t.match(/ - /g) || []).length >= 2) return false
  return true
}

async function enrichPlaceAddress(text: string, lat: number, lng: number, mapsKey: string): Promise<string> {
  const original = (text || '').trim()
  if (!mapsKey) return original
  if (!_placeTextIsShort(original)) return original          // already full — leave it
  if (!isFinite(lat) || !isFinite(lng)) return original
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${mapsKey}`
    // 4-second timeout — a slow/unreachable Google can NEVER hang a save; on
    // timeout we abort and fall through to the original short text below.
    const _ctrl = new AbortController()
    const _timer = setTimeout(() => _ctrl.abort(), 4000)
    let data: { status: string; results?: Array<{ formatted_address?: string; types?: string[] }> }
    try {
      const res = await fetch(url, { signal: _ctrl.signal })
      data = await res.json() as typeof data
    } finally {
      clearTimeout(_timer)
    }
    if (data.status !== 'OK' || !Array.isArray(data.results) || data.results.length === 0) return original
    // Prefer a building / place / street — never a plus-code, postal code,
    // country, or a vague political region.
    const PRIORITY = ['premise','subpremise','establishment','point_of_interest','street_address','route','neighborhood','sublocality']
    const usable = (r: { types?: string[] }) => {
      const t = r.types ?? []
      return t.length > 0 && !t.includes('plus_code') && !t.includes('postal_code')
        && !t.includes('country') && !t.every(x => x === 'political')
    }
    let best: string | undefined
    for (const want of PRIORITY) {
      const hit = data.results.find(r => usable(r) && (r.types ?? []).includes(want))
      if (hit?.formatted_address) { best = hit.formatted_address; break }
    }
    if (!best) best = data.results.find(r => usable(r) && r.formatted_address)?.formatted_address
    if (!best) return original
    const addr = best.replace(/^[A-Z0-9]{4}\+[A-Z0-9]{2,3}\s+/i, '').trim()   // strip a leading plus-code token if present
    if (!addr) return original
    const nameInAddr = addr.toLowerCase().includes(original.toLowerCase())
    return nameInAddr ? addr : `${original} — ${addr}`      // keep the friendly name, add the full location
  } catch (_) {
    return original
  }
}

// ─── TOOL DEFINITIONS ────────────────────────────────────────

export const toolDefinitions = [
  {
    name: 'check_subscriber_balance',
    description: 'Check a subscriber ride and km balance',
    input_schema: { type: 'object', properties: { subscriber_id: { type: 'string' } }, required: ['subscriber_id'] },
  },
  {
    name: 'create_booking',
    description: 'Create a new booking for a subscriber. Only call this AFTER the subscriber has explicitly confirmed with YES. The server computes the real scheduled time — never pass a raw ISO timestamp. MANDATORY: waypoints must be full street addresses — never just place names. Always call search_place first to resolve any place name (e.g. "Dubai Mall", "home", "JBR") into a full address with coordinates before calling this tool.',
    input_schema: {
      type: 'object',
      properties: {
        subscriber_id: { type: 'string' },
        waypoints: { type: 'array', items: { type: 'string' }, description: 'Full street addresses only — e.g. "Dubai Hills Mall, Al Marabea Street, Dubai". Never pass place names without resolving via search_place first.' },
        slot_code: { type: 'string' },
        pickup_date: {
          type: 'string',
          description: 'The pickup date. Use "today" or "tomorrow" for relative dates. Use "YYYY-MM-DD" for a specific future date (e.g. "2026-06-15"). Use "relative" when subscriber said "in X minutes" — must pair with relative_minutes.',
        },
        pickup_time: {
          type: 'string',
          description: '24-hour Dubai local time, format HH:MM. E.g. "09:00", "14:30". Required unless pickup_date is "relative".',
        },
        relative_minutes: {
          type: 'number',
          description: 'Only when pickup_date is "relative". Minutes from now. E.g. 30 for "in 30 minutes", 120 for "in 2 hours".',
        },
        scheduled_for: {
          type: 'string',
          description: 'Legacy field — use pickup_date + pickup_time instead. Accepted for backward compatibility only.',
        },
        cache_id: {
          type: 'string',
          description: 'REQUIRED when available. The cache_id returned by resolve_addresses. Guarantees the stored addresses match exactly what the subscriber confirmed. Always pass this instead of waypoints when you have it.',
        },
      },
      required: ['subscriber_id', 'pickup_date'],
    },
  },
  {
    name: 'cancel_booking',
    description: 'Cancel an existing booking',
    input_schema: { type: 'object', properties: { booking_id: { type: 'string' } }, required: ['booking_id'] },
  },
  {
    name: 'check_km_pool',
    description: 'Check if subscriber has enough km for a trip',
    input_schema: {
      type: 'object',
      properties: { subscriber_id: { type: 'string' }, estimated_km: { type: 'number' } },
      required: ['subscriber_id', 'estimated_km'],
    },
  },
  {
    name: 'trigger_topup_prompt',
    description:
      'Get the link where the subscriber buys their next gozy package, when they ask to top up or have run out of trips. ' +
      'This does NOT send any message and does NOT add anything to their package — it only returns the link for you to put in your own reply. ' +
      'Never tell the subscriber that a link was sent to them or that the top-up is done.',
    input_schema: { type: 'object', properties: { subscriber_id: { type: 'string' } }, required: ['subscriber_id'] },
  },
  {
    name: 'send_whatsapp_message',
    description: 'Send a WhatsApp message to any phone number',
    input_schema: {
      type: 'object',
      properties: { phone: { type: 'string' }, message: { type: 'string' } },
      required: ['phone', 'message'],
    },
  },
  {
    name: 'assign_driver',
    description: 'Assign a driver to a booking',
    input_schema: {
      type: 'object',
      properties: { booking_id: { type: 'string' }, driver_id: { type: 'string' } },
      required: ['booking_id', 'driver_id'],
    },
  },
  {
    name: 'get_driver_rating',
    description: 'Get a driver Gozy rating',
    input_schema: { type: 'object', properties: { driver_id: { type: 'string' } }, required: ['driver_id'] },
  },
  {
    name: 'log_stop_event',
    description: 'Log an event for a stop (proximity_detected, stop_confirmed)',
    input_schema: {
      type: 'object',
      properties: { stop_id: { type: 'string' }, event_type: { type: 'string' } },
      required: ['stop_id', 'event_type'],
    },
  },
  {
    name: 'trigger_ride_reset',
    description: 'Trigger a ride reset due to stop breach',
    input_schema: {
      type: 'object',
      properties: { booking_id: { type: 'string' }, stop_id: { type: 'string' } },
      required: ['booking_id', 'stop_id'],
    },
  },
  {
    name: 'generate_tracking_link',
    description: 'Generate a live tracking link for a booking',
    input_schema: { type: 'object', properties: { booking_id: { type: 'string' } }, required: ['booking_id'] },
  },
  {
    name: 'read_calendar',
    description: 'Read subscriber calendar events',
    input_schema: {
      type: 'object',
      properties: { subscriber_id: { type: 'string' }, time_window_hours: { type: 'number' } },
      required: ['subscriber_id', 'time_window_hours'],
    },
  },
  {
    name: 'trigger_moove_dispatch',
    description: 'Trigger Moove driver dispatch for a booking',
    input_schema: { type: 'object', properties: { booking_id: { type: 'string' } }, required: ['booking_id'] },
  },
  {
    name: 'get_subscriber_places',
    description: 'Get all saved places for a subscriber — home, office, gym, etc. Call this before every booking to resolve labels like "home" or "office" into real addresses.',
    input_schema: {
      type: 'object',
      properties: { subscriber_id: { type: 'string' } },
      required: ['subscriber_id'],
    },
  },
  {
    name: 'get_my_bookings',
    description: "Look up the subscriber's UPCOMING rides from the database. Call this whenever the customer asks whether a ride is booked (\"is it booked?\", \"did you book it?\", \"is my ride confirmed?\"), what they have coming up, or when their next ride is — ANSWER FROM THIS TOOL, never guess and never re-book. Returns each upcoming booking: reference, scheduled time (Dubai local), pickup, drop-off, and status. An empty list means nothing is booked.",
    input_schema: {
      type: 'object',
      properties: { subscriber_id: { type: 'string' } },
      required: ['subscriber_id'],
    },
  },
  {
    name: 'escalate_to_ops',
    description: 'Escalate an incident to the ops team. Creates an incident record visible instantly on the Ops Command Center dashboard at gozy.pro. Call this for any Tier 2 or Tier 3 situation, or when subscriber uses escalation language.',
    input_schema: {
      type: 'object',
      properties: {
        subscriber_id: { type: 'string' },
        booking_id: { type: 'string', description: 'Optional — include if related to a specific booking' },
        type: { type: 'string', description: 'subscriber / driver / system / capacity' },
        level: { type: 'number', description: '1=critical (L1), 2=urgent (L2), 3=warning (L3), 4=monitor (L4)' },
        title: { type: 'string', description: 'One clear line describing the issue e.g. "Driver no-show — Marina 07:30"' },
      },
      required: ['subscriber_id', 'type', 'level', 'title'],
    },
  },
  {
    name: 'search_place',
    description: 'Search for a place by name using Google Places API. Call this when a subscriber mentions a place name without a full address — e.g. "Dubai Mall", "JBR", "Dubai Airport", "Burj Khalifa". Returns full address and coordinates. Always confirm the result with the subscriber before using it for a booking.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Place name to search for, e.g. "Dubai Mall", "Marina Walk", "DXB airport"' },
      },
      required: ['query'],
    },
  },
  {
    name: 'save_subscriber_place',
    description: 'Save a new place for a subscriber. Only call this after the subscriber confirms they want to save it. MANDATORY: always call search_place first to get the full address and coordinates — never save a place with just a name. lat and lng are required.',
    input_schema: {
      type: 'object',
      properties: {
        subscriber_id: { type: 'string' },
        label: { type: 'string', description: 'Short name the subscriber will use to refer to this place, e.g. home, office, gym' },
        place_type: { type: 'string', description: 'Category: home / office / gym / mall / restaurant / kids_school / other' },
        address_text: { type: 'string', description: 'Full address text' },
        lat: { type: 'number', description: 'Latitude coordinate' },
        lng: { type: 'number', description: 'Longitude coordinate' },
      },
      required: ['subscriber_id', 'label', 'address_text', 'lat', 'lng'],
    },
  },
  {
    name: 'resolve_addresses',
    description: `Resolve a list of place names or labels into full verified addresses. ALWAYS call this during Step 4 (confirm details) BEFORE asking the subscriber to reply YES. Pass exactly what the subscriber said — labels like "home", "office" or place names like "Dubai Mall", "JBR". For restaurants or venues, always include the area if the subscriber mentioned it (e.g. "Zouzou JBR" not just "Zouzou", "Nobu Dubai Marina" not just "Nobu"). The server checks saved places first, then Google Places. Returns full verified addresses — always show these to the subscriber and ask them to verify the address is correct before confirming YES.`,
    input_schema: {
      type: 'object',
      properties: {
        subscriber_id: { type: 'string' },
        places: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of place names or labels to resolve, in order: [pickup, ...stops, destination]. E.g. ["home", "Dubai Mall"] or ["JBR Beach", "DIFC"]',
        },
      },
      required: ['subscriber_id', 'places'],
    },
  },
  {
    name: 'preview_booking',
    description: 'Send the subscriber a pre-booking confirmation card (branded image + Confirm / Edit / Cancel buttons) INSTEAD of a plain text confirmation. ONLY call this once the pickup, the drop-off, AND the time are all clearly known. If any is vague or missing, keep chatting normally to clarify — do NOT call this tool yet. ALWAYS call resolve_addresses FIRST and pass the cache_id it returns. If resolve_addresses could not resolve everything, do NOT call this tool; ask the subscriber for a clearer address instead. Do NOT write your own confirmation text; this tool builds the card for you. The server computes the real scheduled time from pickup_date + pickup_time. After you call this, do NOT ask the subscriber to reply YES — they will tap the Confirm button on the card.',
    input_schema: {
      type: 'object',
      properties: {
        subscriber_id: { type: 'string' },
        cache_id: { type: 'string', description: 'REQUIRED. The cache_id returned by resolve_addresses.' },
        pickup_date: { type: 'string', description: 'Use "today", "tomorrow", "YYYY-MM-DD", or "relative".' },
        pickup_time: { type: 'string', description: '24-hour Dubai local time HH:MM, e.g. "09:00".' },
        relative_minutes: { type: 'number', description: 'Only when pickup_date is "relative". Minutes from now.' },
      },
      required: ['subscriber_id', 'cache_id', 'pickup_date'],
    },
  },
  {
    name: 'preview_routine',
    description: 'Send the subscriber a yellow CONFIRM card for a ROUTINE (repeats weekly) or a one-day SCHEDULE (a single day with several trips). Use this ONCE all trips, times, and days/date are clearly known. For EACH leg you must FIRST call resolve_addresses (pickup + drop-off + any stops) and pass the cache_id it returns for that leg. Do NOT write your own confirmation text — this tool sends the card with Confirm / Edit / Cancel buttons. After calling it, do NOT ask the subscriber to reply YES; they tap Confirm on the card. Use "routine" when the subscriber wants the same trips every week ("every weekday", "Mon Wed Fri"). Use "schedule" for a single named day ("tomorrow", "this Friday").',
    input_schema: {
      type: 'object',
      properties: {
        subscriber_id: { type: 'string' },
        kind: { type: 'string', description: '"routine" (repeats weekly) or "schedule" (one day only)' },
        days_of_week: { type: 'array', items: { type: 'number' }, description: 'ROUTINE only. Weekdays it runs: 0=Sun,1=Mon,…,6=Sat. e.g. [1,2,3,4,5] for Mon–Fri.' },
        start_date: { type: 'string', description: 'ROUTINE only, optional. The first day it should start, "YYYY-MM-DD" (resolve "Monday"/"tomorrow"/"Sep 1" to a date). Omit only if the customer has NOT said when to start — then ASK them first.' },
        date: { type: 'string', description: 'SCHEDULE only. The single day, "YYYY-MM-DD" (resolve "tomorrow"/"Friday" to a date first).' },
        legs: {
          type: 'array',
          description: 'The trips, in order. Each leg is one pickup→drop-off (with optional stops).',
          items: {
            type: 'object',
            properties: {
              time: { type: 'string', description: '24-hour Dubai time HH:MM, e.g. "08:00".' },
              cache_id: { type: 'string', description: 'The cache_id from resolve_addresses for THIS leg (pickup, stops, drop-off).' },
            },
            required: ['time', 'cache_id'],
          },
        },
      },
      required: ['subscriber_id', 'kind', 'legs'],
    },
  }
]


// ─── PLAN GATE — one place, used before every card and every booking ─────────
// A booking may only be created when the member's plan actually allows it.
// Until now nothing checked: a member with 0 trips left, an expired plan or a
// suspended account got a normal card and a real ride (AK, 12 Sep).
//
// Order matters: the reason the customer is told is the FIRST thing that is
// wrong, so "your plan ended" is never hidden behind "no trips left".
// Returns null when the ride may proceed.
function dubaiTodayYMD(): string {
  const d = new Date(Date.now() + 4 * 3600 * 1000)   // Dubai = UTC+4, no DST
  return `${d.getUTCFullYear()}-${padTwo(d.getUTCMonth() + 1)}-${padTwo(d.getUTCDate())}`
}
function prettyYMD(ymd: string): string {
  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || '')
  if (!m) return ymd
  return `${Number(m[3])} ${MON[Number(m[2]) - 1]} ${m[1]}`
}
// Where a member buys their next package. Overridable per environment; the
// default is the live buy page so a blocked member always gets somewhere to go.
const TOPUP_URL = process.env.GOZY_TOPUP_URL || 'https://gozy.ai/start'
function topUpLine(): string {
  return TOPUP_URL
    ? `You can pick up a new package here: ${TOPUP_URL}, then just message me and I'll get it sorted.`
    : `Message us and we'll top you up right away.`
}
export interface PlanBlock { reason: string; message: string }
type PlanSubscriber = Pick<typeof subscribers.$inferSelect, 'id' | 'status' | 'rides_remaining' | 'package_expiry' | 'name'>
export async function checkPlanAllows(
  sub: PlanSubscriber,
  ridesNeeded: number,
): Promise<PlanBlock | null> {
  const name = (sub.name ?? '').split(' ')[0] || 'there'
  const status = (sub.status ?? '').toLowerCase()

  if (status === 'suspended') {
    return { reason: 'suspended', message: `${name}, your gozy account is on hold at the moment, so I can't book this ride. Message us and we'll sort it out for you right away. 🙏` }
  }
  if (status === 'active_pending_setup') {
    return { reason: 'not_activated', message: `Almost there, ${name} — your package just needs connecting. Tap the button on your gozy welcome page to finish, and I'll book your ride straight away. 🙏` }
  }
  if (status !== 'active') {
    return { reason: `status:${status || 'unknown'}`, message: `${name}, your gozy package isn't active right now, so I can't book this ride yet. ${TOPUP_URL ? `You can get one here: ${TOPUP_URL} and I'll be ready when you are.` : "Message us and we'll get you going again."} 🙏` }
  }

  // EXPIRY — only when there is no PAID package waiting to start. A member who
  // renewed while still active has a verified checkout that has not been applied
  // yet (the queued-plan job); refusing them would be refusing someone who paid.
  if (sub.package_expiry && sub.package_expiry < dubaiTodayYMD()) {
    let paidWaiting = false
    try {
      const q = await db.execute(sql`
        select 1 from checkout_sessions
        where subscriber_id = ${sub.id}::uuid
          and status = 'verified'
          and valid_until >= ${dubaiTodayYMD()}::date
        limit 1`)
      paidWaiting = ((q as any).rows ?? q as any).length > 0
    } catch (e: any) {
      // Cannot tell → do NOT refuse a paying member on a failed read.
      console.warn('[plan] expiry check could not read checkout_sessions:', e?.message)
      paidWaiting = true
    }
    if (!paidWaiting) {
      return { reason: 'expired', message: `${name}, your gozy package ended on ${prettyYMD(sub.package_expiry)}, so I can't book this one just yet. ${TOPUP_URL ? `You can renew here: ${TOPUP_URL} and I'll take care of the ride as soon as it's active.` : "Message us and we'll get you going again."} 🙏` }
    }
    console.warn(`[plan] ${sub.id} is past expiry but has a paid package waiting — allowing the ride`)
  }

  const left = Number(sub.rides_remaining ?? 0)
  if (!isFinite(left) || left < ridesNeeded) {
    const need = ridesNeeded === 1 ? '1 trip' : `${ridesNeeded} trips`
    const have = left === 1 ? '1 trip' : `${left} trips`
    return {
      reason: 'no_trips',
      message: `${name}, I'd book this for you right away, but your package is out of trips — this ride needs ${need} and you have ${have} left. ${topUpLine()} 🚗`,
    }
  }
  // NOTE: km is deliberately NOT a gate. Nothing tops km back up and rows created
  // outside the website carry 0, so a km gate would refuse members who have trips.
  return null
}

// ─── TOOL EXECUTOR ───────────────────────────────────────────

// TRACE wrapper — records every tool call and its result (input/result trimmed),
// then delegates to the real executor below. Never changes the result.
export async function executeTool(name: string, input: Record<string, any>, phone?: string): Promise<string> {
  const t0 = Date.now()
  // Never persist media or oversized fields from the input.
  const inputPrev = (() => { try {
    const o: Record<string, any> = {}
    for (const [k, v] of Object.entries(input || {})) o[k] = typeof v === 'string' && v.length > 500 ? v.slice(0, 500) + '…' : v
    return o
  } catch { return null } })()
  trace.event({ stage: 'tool_call', name, payload: inputPrev })
  try {
    const out = await executeToolInner(name, input, phone)
    let ok: boolean | undefined, parsed: any = undefined
    try { parsed = JSON.parse(out); ok = !(parsed && (parsed.error || parsed.success === false)) } catch { ok = undefined }
    trace.event({ stage: 'tool_result', name, ok, duration_ms: Date.now() - t0, payload: parsed ?? out })
    return out
  } catch (err: any) {
    trace.event({ stage: 'tool_result', name, ok: false, duration_ms: Date.now() - t0, error: err?.message ?? String(err) })
    throw err
  }
}

async function executeToolInner(name: string, input: Record<string, any>, phone?: string): Promise<string> {
  try {
    switch (name) {
      case 'check_subscriber_balance': {
        const [sub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!sub) return JSON.stringify({ error: 'Subscriber not found' })
        return JSON.stringify({ rides_remaining: sub.rides_remaining, km_remaining: sub.km_remaining, package_id: sub.package_id })
      }

      case 'create_booking': {
        const [sub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!sub) return JSON.stringify({ error: 'Subscriber not found' })

        // PLAN GATE — the last line before a real ride is written. The card path
        // is already gated in preview_booking; this catches the typed-"yes" path,
        // the Confirm button, and anything else that reaches create_booking.
        // Rides needed is recomputed below from the waypoints; 1.0 is the floor,
        // so a member with nothing left is stopped here regardless of stops.
        const planBlockEarly = await checkPlanAllows(sub, 1.0)
        if (planBlockEarly) {
          console.warn(`🚫 Plan gate (booking): ${planBlockEarly.reason} for ${input.subscriber_id}`)
          return JSON.stringify({
            error: `NOT_BOOKED — ${planBlockEarly.reason}`,
            blocked: true,
            customer_message: planBlockEarly.message,
            instruction: `The ride was NOT booked. Tell the subscriber EXACTLY this, in their language, and nothing more: "${planBlockEarly.message}"`,
          })
        }

        // Server computes the real UTC timestamp.
        // Accepts EITHER pickup_date+pickup_time (preferred) OR legacy scheduled_for ISO string.
        let scheduledFor: Date
        try {
          if (input.scheduled_for && !input.pickup_date) {
            // Legacy format — parse ISO string directly
            scheduledFor = new Date(input.scheduled_for)
            if (isNaN(scheduledFor.getTime())) throw new Error('Invalid scheduled_for value')
          } else {
            if (input.pickup_date !== 'relative' && !input.pickup_time) {
              return JSON.stringify({
                error: 'pickup_time is required. Provide pickup_time in HH:MM 24-hour Dubai time, e.g. "14:00".',
              })
            }
            scheduledFor = resolveDubaiDateTime(
              input.pickup_date,
              input.pickup_time ?? '00:00',
              input.relative_minutes,
            )
          }
        } catch (err: any) {
          return JSON.stringify({ error: err.message })
        }

        // Validate: must be in the future, within 365 days
        const validationError = validateBookingTime(scheduledFor)
        if (validationError) {
          return JSON.stringify({ error: validationError })
        }

        // ── STORE WAYPOINTS — server-side, zero AI dependency ──────
        // Priority 1: cache_id from resolve_addresses (100% accurate — Google called once)
        // Priority 2: re-resolve from scratch (fallback if cache expired or missing)

        let structuredWaypoints: Array<{ type: string; address: string; lat?: number; lng?: number }>
        // Card-only copy (RETURNED to the caller, never stored): includes place_name
        // + seq so a green confirmed card built from a typed-"yes" booking matches
        // the button (tap-Confirm) card exactly. Does NOT change what is stored in
        // bookings.waypoints — purely an extra field on the JSON result.
        let cardWaypoints: Array<{ seq: number; type: string; address: string; place_name?: string; lat?: number; lng?: number }> = []

        if (input.cache_id) {
          // Read from cache — exact same addresses subscriber confirmed in WhatsApp
          const cached = await getCachedResolution(input.cache_id)
          if (cached) {
            // ── COORDS INVARIANT ─────────────────────────────────────
            // NEVER create a booking for an address we could not pin to
            // coordinates — the driver app can't route a null-coordinate
            // destination (this is what produced the broken Marina Mall
            // booking). Reject if any waypoint is unresolved or has no
            // lat/lng. Do NOT consume the cache, so a retry can reuse it.
            const bad = cached.find(e => e.unresolved || e.lat == null || e.lng == null)
            if (bad) {
              return JSON.stringify({
                error: `NOT_BOOKED — the address "${bad.input}" has no map location, so this ride cannot be booked or routed. Ask the subscriber to share a WhatsApp location pin (📍), a Google Maps link, or a screenshot for it, then resolve_addresses again. Do NOT tell the subscriber it is booked.`,
              })
            }

            // Duplicate guard (hard) — never create a SECOND active ride to the
            // SAME destination at (near) the same time. Now that we've read the
            // cache we know the destination, so a different-destination ride at a
            // similar time is correctly allowed. Cache is NOT consumed on a dup.
            const destAddr = cached[cached.length - 1]?.resolved ?? ''
            const pickAddr = cached[0]?.resolved ?? ''
            const dup = await findActiveBookingAt(
              input.subscriber_id, scheduledFor, destAddr, pickAddr,
              cached[0]?.lat, cached[0]?.lng,
              cached[cached.length - 1]?.lat, cached[cached.length - 1]?.lng,
            )
            if (dup) {
              return JSON.stringify({
                already_booked: true,
                booking_ref: dup.ref,
                error: `ALREADY_BOOKED — this exact ride is already booked (${dup.ref}). Do NOT create a duplicate. Tell the subscriber it is already booked.`,
              })
            }

            structuredWaypoints = cached.map((entry, i) => ({
              type:    i === 0 ? 'pickup' : i === cached.length - 1 ? 'destination' : 'stop',
              address: entry.resolved,
              lat:     entry.lat,
              lng:     entry.lng,
            }))
            cardWaypoints = cached.map((entry, i) => ({
              seq:        i,
              type:       i === 0 ? 'pickup' : i === cached.length - 1 ? 'destination' : 'stop',
              address:    entry.resolved,
              place_name: entry.place_name,
              lat:        entry.lat,
              lng:        entry.lng,
            }))
            await deleteResolution(input.cache_id) // consume — prevents replay
          } else {
            return JSON.stringify({ error: 'Address confirmation expired. Please ask the subscriber to confirm the booking details again to get a fresh cache_id.' })
          }
        } else {
          // No cache_id — require resolve_addresses to be called first
          return JSON.stringify({
            error: 'cache_id is required. Call resolve_addresses first with the pickup and destination to get a cache_id, then call create_booking with it.',
          })
        }

        const tracking_token = crypto.randomUUID()
        // Compute ride cost in CODE (never AI math):
        // base 1.0 + 0.5 per intermediate stop. Destination is NOT a stop.
        const stopCount = structuredWaypoints.filter(w => w.type === 'stop').length
        const ridesDeclared = 1.0 + (stopCount * 0.5)
        // Exact cost known now (stops included) — re-check before writing.
        const planBlock = await checkPlanAllows(sub, ridesDeclared)
        if (planBlock) {
          console.warn(`🚫 Plan gate (booking, ${ridesDeclared} rides): ${planBlock.reason} for ${input.subscriber_id}`)
          return JSON.stringify({
            error: `NOT_BOOKED — ${planBlock.reason}`,
            blocked: true,
            customer_message: planBlock.message,
            instruction: `The ride was NOT booked. Tell the subscriber EXACTLY this, in their language, and nothing more: "${planBlock.message}"`,
          })
        }
        const [booking] = await db.insert(bookings).values({
          subscriber_id: input.subscriber_id,
          waypoints: structuredWaypoints,
          slot_code: input.slot_code ?? null,
          scheduled_for: scheduledFor,
          status: 'scheduled',
          tracking_token,
          rides_declared: ridesDeclared.toString(),
        }).returning()

        // Create stops table rows from the waypoints (type === 'stop').
        // The driver app reads stops from this table to drive the ride flow
        // (show each stop, confirm arrival/departure). Billing does NOT use
        // this table — it counts stops from waypoints at completion.
        const stopWaypoints = structuredWaypoints.filter(w => w.type === 'stop')
        if (stopWaypoints.length > 0) {
          await db.insert(stops).values(
            stopWaypoints.map((w, i) => ({
              booking_id: booking.id,
              sequence:   i + 1,
              address:    w.address,
            }))
          )
        }

        // Queue the customer's reminders NOW — they belong to the booking, not to
        // the driver (T-15 heads-up + tracking link fires with or without a driver;
        // the card follows when a driver is attached). Best-effort: a queue
        // problem can never fail the booking.
        // Bounded to 5 s so a slow/unreachable Redis can never stall the customer's
        // confirmation; the queueing keeps running in the background and rolls
        // back its claim itself if it ultimately fails.
        try {
          const _q = ensureRideCascade(booking.id)
          _q.catch((e: any) => console.warn('[create_booking] reminders failed in background (non-fatal):', e?.message))
          const q = await Promise.race([
            _q,
            new Promise<{ skipped: string }>((resolve) => setTimeout(() => resolve({ skipped: 'timeout_5s_still_running' }), 5000)),
          ])
          console.log(`[create_booking] reminders: ${JSON.stringify(q)}`)
        } catch (e: any) {
          console.warn('[create_booking] could not queue reminders (non-fatal):', e?.message)
        }

        // Return Dubai-local time so AI can confirm it back to subscriber correctly
        const dubaiMs = scheduledFor.getTime() + getDubaiOffset()
        const dubaiD  = new Date(dubaiMs)
        const dubaiReadable = `${dubaiD.getUTCFullYear()}-${padTwo(dubaiD.getUTCMonth()+1)}-${padTwo(dubaiD.getUTCDate())} ${padTwo(dubaiD.getUTCHours())}:${padTwo(dubaiD.getUTCMinutes())} Dubai time`

        return JSON.stringify({
          booking_id:           booking.id,
          status:               booking.status,
          tracking_token,
          scheduled_for_dubai:  dubaiReadable,
          scheduled_for_utc:    scheduledFor.toISOString(),
          stop_count:           stopCount,
          rides_declared:       ridesDeclared,
          card_waypoints:       cardWaypoints,
        })
      }

      case 'cancel_booking': {
        await db.update(bookings).set({ status: 'cancelled' }).where(eq(bookings.id, input.booking_id))
        // Drop the pending reminders too (the worker also skips cancelled rides).
        try { await cancelRideCascade(input.booking_id) } catch (e: any) { console.warn('[cancel_booking] cascade cancel failed (non-fatal):', e?.message) }
        return JSON.stringify({ success: true, booking_id: input.booking_id })
      }

      case 'check_km_pool': {
        const [sub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!sub) return JSON.stringify({ error: 'Subscriber not found' })
        const sufficient = (sub.km_remaining ?? 0) >= input.estimated_km
        return JSON.stringify({ sufficient, km_remaining: sub.km_remaining, estimated_km: input.estimated_km })
      }

      case 'trigger_topup_prompt': {
        // This tool sends NOTHING. It returns the top-up link as data so the
        // assistant says one clear line itself. (It used to send its own
        // hard-coded "reply TOPUP" message about km — nothing handled TOPUP,
        // and the assistant then also claimed a link had been sent.)
        const [sub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!sub) return JSON.stringify({ error: 'Subscriber not found' })
        console.warn(`[topup] requested by subscriber=${sub.id} phone=${sub.phone} trips_left=${sub.rides_remaining ?? 0}`)
        trace.event({ stage: 'net', name: 'topup_requested', payload: { subscriber_id: sub.id, trips_left: sub.rides_remaining ?? 0 } })
        return JSON.stringify({
          message_sent: false,
          topup_url: TOPUP_URL,
          trips_remaining: sub.rides_remaining ?? 0,
          package_expiry: sub.package_expiry ?? null,
          instruction:
            `Nothing has been sent to the subscriber. Do NOT say a link was sent, and do NOT say the top-up is done. ` +
            `Reply with ONE short message, in their language, telling them they can get their next package here: ${TOPUP_URL} ` +
            `and that you'll book their ride as soon as it's added.`,
        })
      }

      case 'send_whatsapp_message': {
        await sendWhatsAppMessage(input.phone, input.message)
        return JSON.stringify({ success: true })
      }

      case 'assign_driver': {
        await db.update(bookings).set({ driver_id: input.driver_id }).where(eq(bookings.id, input.booking_id))
        return JSON.stringify({ success: true })
      }

      case 'get_driver_rating': {
        const [driver] = await db.select().from(drivers).where(eq(drivers.id, input.driver_id))
        if (!driver) return JSON.stringify({ error: 'Driver not found' })
        return JSON.stringify({ driver_id: driver.id, gozy_rating: driver.gozy_rating, moove_rating: driver.moove_rating })
      }

      case 'log_stop_event': {
        const update: Record<string, any> = {}
        if (input.event_type === 'proximity_detected') update.proximity_detected_at = new Date()
        if (input.event_type === 'stop_confirmed') update.stop_confirmed_at = new Date()
        if (Object.keys(update).length > 0) {
          await db.update(stops).set(update).where(eq(stops.id, input.stop_id))
        }
        return JSON.stringify({ success: true, event_type: input.event_type })
      }

      case 'trigger_ride_reset': {
        await db.update(bookings).set({ status: 'reset' }).where(eq(bookings.id, input.booking_id))
        await db.update(stops).set({ reset_triggered: true }).where(eq(stops.id, input.stop_id))
        await db.insert(ride_resets).values({
          original_booking_id: input.booking_id,
          trigger_type: 'stop_breach',
        })
        return JSON.stringify({ success: true })
      }

      case 'generate_tracking_link': {
        const [booking] = await db.select().from(bookings).where(eq(bookings.id, input.booking_id))
        if (!booking) return JSON.stringify({ error: 'Booking not found' })
        return JSON.stringify({ link: `https://gozy.ai/track/${booking.tracking_token}` })
      }

      case 'read_calendar': {
        return JSON.stringify({ message: 'Calendar integration coming in Phase 7' })
      }

      case 'get_my_bookings': {
        // "Is it booked?" — answer from the DATABASE, never the model's memory.
        // Returns the subscriber's upcoming rides (not cancelled/completed),
        // soonest first. Includes rides from 1h ago forward so an in-progress or
        // just-started ride still shows. Pickup = first waypoint, drop = last.
        try {
          // Trust the PHONE we are talking to over the model-supplied id: when the
          // sender is a known subscriber, only their own rides can ever be returned.
          let _sid: string = String(input.subscriber_id ?? '')
          if (phone) {
            try {
              const [_me] = await db.select({ id: subscribers.id }).from(subscribers).where(eq(subscribers.phone, phone))
              if (_me?.id) _sid = _me.id
            } catch (_) { /* fall back to the supplied id */ }
          }
          // scheduled_for is timestamp WITHOUT time zone, stored as UTC — the query
          // labels it with a trailing Z so new Date() parses it as UTC on any machine.
          const res = await db.execute(sql`
            SELECT booking_ref, status,
                   to_char(scheduled_for, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS scheduled_for,
                   COALESCE(waypoints ->  0 ->> 'address', '') AS pickup,
                   COALESCE(waypoints -> -1 ->> 'address', '') AS dropoff
            FROM bookings
            WHERE subscriber_id = ${_sid}::uuid
              AND status NOT IN ('cancelled', 'completed', 'reset', 'no_show', 'expired', 'failed')
              AND scheduled_for >= ${new Date(Date.now() - 60 * 60 * 1000).toISOString()}::timestamptz
            ORDER BY bookings.scheduled_for ASC
            LIMIT 10`)
          const _raw = (res as any).rows ?? res
          const rows = (Array.isArray(_raw) ? _raw : []) as Array<{
            booking_ref: string; status: string; scheduled_for: string | Date; pickup: string; dropoff: string
          }>
          // Friendly Dubai-local label so the AI never has to compute the time.
          const fmt = (raw: string | Date): string => {
            const d = new Date(raw)
            if (isNaN(d.getTime())) return String(raw ?? '')   // never blank — give the AI the raw value
            const dubai = new Date(d.getTime() + 4 * 3600 * 1000)   // UTC+4, no DST in Dubai
            const DOW = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']
            const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
            let h = dubai.getUTCHours(); const m = dubai.getUTCMinutes()
            const ampm = h >= 12 ? 'pm' : 'am'; h = h % 12; if (h === 0) h = 12
            const hm = `${h}:${String(m).padStart(2, '0')}${ampm}`
            const nowDubai = new Date(Date.now() + 4 * 3600 * 1000)
            const sameDay = (a: Date, b: Date) => a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() === b.getUTCDate()
            const tomorrow = new Date(nowDubai.getTime() + 24 * 3600 * 1000)
            if (sameDay(dubai, nowDubai)) return `today ${hm}`
            if (sameDay(dubai, tomorrow)) return `tomorrow ${hm}`
            return `${DOW[dubai.getUTCDay()]} ${dubai.getUTCDate()} ${MON[dubai.getUTCMonth()]}, ${hm}`
          }
          const bookings_out = rows.map(r => ({
            ref:    r.booking_ref,
            when:   fmt(r.scheduled_for),
            pickup: r.pickup,
            dropoff: r.dropoff,
            status: r.status,
          }))
          return JSON.stringify({
            count: bookings_out.length,
            bookings: bookings_out,
            instruction: bookings_out.length === 0
              ? 'The subscriber has NO upcoming rides booked. Tell them nothing is booked and offer to book one. Do NOT invent a ride.'
              : 'These are the subscriber\'s real upcoming rides. Answer their question using ONLY this list — do not create or re-book anything.',
          })
        } catch (err: any) {
          console.error('[get_my_bookings] query failed:', err?.message)
          return JSON.stringify({ error: 'LOOKUP_FAILED — could not read bookings just now. Ask the subscriber to try again in a moment; do NOT guess or re-book.' })
        }
      }

      case 'trigger_moove_dispatch': {
        await db.update(bookings).set({ status: 'confirmed', dispatched_at: new Date() }).where(eq(bookings.id, input.booking_id))
        return JSON.stringify({ success: true, message: 'Dispatch logged — ops will assign driver manually in Phase 1' })
      }

      case 'search_place': {
        const mapsKey = process.env.GOOGLE_MAPS_API_KEY
        if (!mapsKey) return JSON.stringify({ error: 'Google Maps API key not set' })

        const query = encodeURIComponent(input.query)
        // locationbias: 40km circle around Dubai city centre (25.2048, 55.2708)
        const url   = `https://maps.googleapis.com/maps/api/place/findplacefromtext/json?input=${query}&inputtype=textquery&fields=name,formatted_address,geometry&locationbias=circle:40000@25.2048,55.2708&key=${mapsKey}`

        const res  = await fetch(url)
        const data = await res.json() as {
          candidates?: Array<{
            name: string
            formatted_address: string
            geometry: { location: { lat: number; lng: number } }
          }>
          status: string
        }

        if (!data.candidates || data.candidates.length === 0) {
          return JSON.stringify({ found: false, message: 'Place not found — ask subscriber to type the full address' })
        }

        const place = data.candidates[0]
        return JSON.stringify({
          found:    true,
          address:  place.formatted_address,  // always use this full address in bookings — never use a short name
          lat:      place.geometry.location.lat,
          lng:      place.geometry.location.lng,
        })
      }

      case 'get_subscriber_places': {
        const places = await db
          .select()
          .from(subscriber_places)
          .where(eq(subscriber_places.subscriber_id, input.subscriber_id))
        if (!places.length) return JSON.stringify({ places: [], message: 'No saved places yet' })
        return JSON.stringify({ places: places.map(p => ({
          label: p.label,
          place_type: p.place_type,
          address_text: p.address_text,
          lat: p.lat,
          lng: p.lng,
          last_used_at: p.last_used_at,
        }))})
      }

      case 'escalate_to_ops': {
        const [incident] = await db.insert(incidents).values({
          type: input.type,
          level: input.level,
          title: input.title,
          subscriber_id: input.subscriber_id,
          driver_id: input.driver_id ?? null,
          booking_id: input.booking_id ?? null,
          status: 'open',
        }).returning()
        return JSON.stringify({ success: true, incident_id: incident.id, message: 'Incident created — ops team notified on dashboard' })
      }

      case 'save_subscriber_place': {
        // COORDS INVARIANT — a saved place is useless (and later un-bookable) without
        // REAL coordinates. Reject null, non-numeric, out-of-range, and the 0,0
        // "null island" point so nothing bad ever lands, no matter who calls it
        // (model path included). The caller must search_place / use a pin first.
        {
          const _la = Number(input.lat), _ln = Number(input.lng)
          if (input.lat == null || input.lng == null || !isFinite(_la) || !isFinite(_ln)
              || Math.abs(_la) > 90 || Math.abs(_ln) > 180 || (_la === 0 && _ln === 0)) {
            return JSON.stringify({ error: 'NOT_SAVED — a saved place needs a valid map location. Call search_place first to get lat/lng (or use a location pin), then save.' })
          }
        }
        // REVERSE-GEOCODE ENRICHMENT — upgrade a short pin/link name ("in5 Media")
        // to the full address at those exact coordinates. Coordinates are NOT
        // touched; only the stored text is improved. Full addresses pass through
        // unchanged; any failure keeps the original text. One place = every save
        // path (net, AI, onboarding) gets a consistent full address.
        const addressToSave = await enrichPlaceAddress(
          String(input.address_text ?? ''),
          Number(input.lat), Number(input.lng),
          process.env.GOOGLE_MAPS_API_KEY ?? '',
        )
        const existing = await db
          .select()
          .from(subscriber_places)
          .where(
            and(
              eq(subscriber_places.subscriber_id, input.subscriber_id),
              eq(subscriber_places.label, input.label.toLowerCase())
            )
          )
        if (existing.length > 0) {
          await db
            .update(subscriber_places)
            .set({
              address_text: addressToSave,
              place_type: input.place_type ?? null,
              lat: input.lat?.toString() ?? null,
              lng: input.lng?.toString() ?? null,
              last_used_at: new Date(),
            })
            .where(
              and(
                eq(subscriber_places.subscriber_id, input.subscriber_id),
                eq(subscriber_places.label, input.label.toLowerCase())
              )
            )
          return JSON.stringify({ success: true, action: 'updated', label: input.label, saved_as: addressToSave })
        }
        await db.insert(subscriber_places).values({
          subscriber_id: input.subscriber_id,
          label: input.label.toLowerCase(),
          place_type: input.place_type ?? null,
          address_text: addressToSave,
          lat: input.lat?.toString() ?? null,
          lng: input.lng?.toString() ?? null,
          last_used_at: new Date(),
        })
        return JSON.stringify({ success: true, action: 'created', label: input.label, saved_as: addressToSave })
      }

      case 'resolve_addresses': {
        // ── SERVER-SIDE ADDRESS RESOLUTION ───────────────────────
        // AI passes raw labels/names. Server resolves everything.
        // Priority: 1) subscriber saved places  2) Google Places API

        const places: string[] = input.places
        // Guard: never crash on a missing/empty places array.
        if (!Array.isArray(places) || places.length === 0) {
          return JSON.stringify({
            error: 'places is required — provide an array of address strings (pickup, optional stops, destination).',
          })
        }
        const mapsApiKey = process.env.GOOGLE_MAPS_API_KEY ?? ''

        // Load subscriber's saved places once
        const saved = await db
          .select()
          .from(subscriber_places)
          .where(eq(subscriber_places.subscriber_id, input.subscriber_id))
          .orderBy(sql`${subscriber_places.last_used_at} DESC NULLS LAST`)   // most recently used wins any tie

        async function resolveOne(raw: string): Promise<{
          input:            string
          resolved_address: string
          source:           'saved_place' | 'google_places' | 'unresolved'
          place_name?:      string
          lat?:             number
          lng?:             number
        }> {
          // Uses shared resolveAddress — identical logic to create_booking.
          // Returns { resolved, place_name, lat, lng } — coords come from Google
          // (or the saved place), stored so every downstream feature (tracking
          // pin, ETA, future GPS matching) reads them without re-geocoding.
          const { resolved, place_name, lat, lng } = await resolveAddress(raw, saved as any, mapsApiKey)
          const savedMatch = saved.some(p => p.address_text === resolved)
          const source: 'saved_place' | 'google_places' | 'unresolved' =
            savedMatch ? 'saved_place' :                    // a saved address is ALWAYS resolved,
            resolved === raw ? 'unresolved' :               // even when the AI passed it verbatim
            'google_places'
          return { input: raw, resolved_address: resolved, source, place_name, lat, lng }
        }

        const results = await Promise.all(places.map(resolveOne))
        const allResolved = results.every(r => r.source !== 'unresolved')

        // Store in Supabase — survives ECS restarts, 24hr TTL
        // AI passes cache_id to create_booking — cannot affect addresses
        const cache_id = await storeResolution(
          input.subscriber_id,
          results.map(r => ({ input: r.input, resolved: r.resolved_address, place_name: r.place_name, lat: r.lat, lng: r.lng, unresolved: r.source === 'unresolved' }))
        )

        // Build a ready-to-send confirmation message for the subscriber
        const pickup = results[0]?.resolved_address ?? '?'
        const destination = results[results.length - 1]?.resolved_address ?? '?'
        const stops = results.slice(1, -1).map(r => r.resolved_address)
        const stopLines = stops.length > 0 ? stops.map((s,i) => `Stop ${i+1}: ${s}`).join('\n') + '\n' : ''
        // Ride cost computed in CODE (never AI math):
        // base 1.0 + 0.5 per intermediate stop. Destination is NOT a stop.
        const stopCount = stops.length
        const rideCost  = 1.0 + (stopCount * 0.5)
        const costLine  = `\nRide cost: ${rideCost} ${rideCost === 1 ? 'ride' : 'rides'} (base 1.0 + ${stopCount} ${stopCount === 1 ? 'stop' : 'stops'} \u00d7 0.5)`
        // Code sends the confirmation template directly (zero AI math).
        // DISABLED — template send broke booking creation (AI looped on
        // resolve_addresses, never called create_booking; suppression
        // blinded the safety net). Re-enable only after proper redesign.
        if (false && phone && allResolved) {
          try {
            await sendWhatsAppMessage(phone as string, costConfirmation(pickup, stops, destination))
            return JSON.stringify({
              cache_id,
              __template_sent: true,
              instruction: `The confirmation (with ride cost) was already sent to the subscriber by the system. Do NOT send any message now. When the subscriber replies YES, call create_booking with cache_id="${cache_id}".`,
            })
          } catch (_) { /* send failed — fall through to AI fallback */ }
        }
        return JSON.stringify({
          cache_id,
          resolved: results,
          all_resolved: allResolved,
          display_confirmation: allResolved
            ? `Pickup: ${pickup}\n${stopLines}Drop-off: ${destination}\n${costLine}\n\nPlease verify these addresses are correct. Reply YES to confirm.`
            : null,
          instruction: allResolved
            ? `IMPORTANT: Show display_confirmation EXACTLY as written above — do not shorten, paraphrase, or recalculate. The ride cost is already computed; do not change it. Then call create_booking with cache_id="${cache_id}" after YES.`
            : 'Some addresses could not be resolved. Ask the subscriber to share a WhatsApp location pin (📍), a Google Maps link, or a screenshot for the place we could not find — that gives us exact coordinates. Do NOT create a booking until every address resolves.',
        })
      }

      case 'preview_booking': {
        const cached = await getCachedResolution(input.cache_id)
        if (!cached || cached.length < 2) {
          return JSON.stringify({ error: 'cache_id missing or expired, or fewer than 2 addresses. Call resolve_addresses again, then retry preview_booking.' })
        }
        if (cached.length > 5) {
          return JSON.stringify({ error: 'Too many stops for a single card (max 3 intermediate stops). Ask the subscriber to split the trip.' })
        }
        if (input.pickup_date !== 'relative' && !input.pickup_time) {
          return JSON.stringify({ error: 'pickup_time is required (HH:MM, 24-hour Dubai time) unless pickup_date is "relative".' })
        }
        let scheduledFor: Date
        try {
          scheduledFor = resolveDubaiDateTime(input.pickup_date, input.pickup_time, input.relative_minutes)
        } catch (e: any) {
          return JSON.stringify({ error: e.message })
        }
        const timeError = validateBookingTime(scheduledFor)
        if (timeError) return JSON.stringify({ error: timeError })

        // COORDS INVARIANT (same rule as create_booking) — never send a confirm
        // card for an address with no map location; the Confirm button would turn
        // it into a null-coordinate booking the driver app can't route.
        const badPre = cached.find(e => e.unresolved || e.lat == null || e.lng == null)
        if (badPre) {
          return JSON.stringify({
            error: `NOT_BOOKED — the address "${badPre.input}" has no map location, so no card can be sent. Ask the subscriber to share a WhatsApp location pin (📍), a Google Maps link, or a screenshot for it, then resolve_addresses again. Do NOT tell the subscriber it is booked.`,
          })
        }

        // Duplicate guard — do NOT send another confirm card for a ride the
        // subscriber already has booked to the SAME destination at (near) this
        // time (stops a stray "yes"/re-trigger from a repeat card). A different
        // destination at a similar time is a different trip and is allowed.
        const dupPreDest = cached[cached.length - 1]?.resolved ?? ''
        const dupPrePick = cached[0]?.resolved ?? ''
        const dupPre = await findActiveBookingAt(
          input.subscriber_id, scheduledFor, dupPreDest, dupPrePick,
          cached[0]?.lat, cached[0]?.lng,
          cached[cached.length - 1]?.lat, cached[cached.length - 1]?.lng,
        )
        if (dupPre) {
          return JSON.stringify({
            already_booked: true,
            booking_ref: dupPre.ref,
            instruction: `The subscriber ALREADY has a ride booked at this time (${dupPre.ref}${dupPre.dest ? ` to ${dupPre.dest}` : ''}). Do NOT send another card. Tell them that ride is already booked and ask if they want a DIFFERENT ride (different time or place) instead.`,
          })
        }

        const waypoints = cached.map((c, i) => {
         const type = (i === 0 ? 'origin' : i === cached.length - 1 ? 'destination' : 'stop') as 'origin' | 'stop' | 'destination'
          return { seq: i, address: c.resolved, lat: c.lat ?? 0, lng: c.lng ?? 0, type, place_name: c.place_name }
        })
        const stopCount = Math.max(0, cached.length - 2)
        const ridesDeclared = 1.0 + stopCount * 0.5

        // PLAN GATE — before the card. A card the member cannot pay for must
        // never be shown; the honest answer comes instead.
        const [preSub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!preSub) return JSON.stringify({ error: 'Subscriber not found' })
        const preBlock = await checkPlanAllows(preSub, ridesDeclared)
        if (preBlock) {
          console.warn(`🚫 Plan gate (card): ${preBlock.reason} for ${input.subscriber_id}`)
          return JSON.stringify({
            blocked: true,
            reason: preBlock.reason,
            customer_message: preBlock.message,
            instruction: `Do NOT send a card and do NOT book. Tell the subscriber EXACTLY this, in their language, and nothing more: "${preBlock.message}"`,
          })
        }

        const whenLabel = formatDubaiWhenLabel(scheduledFor)
        const { renderPreBookingCard } = await import('./templates/preBookingCard')
        let model
        try {
          model = renderPreBookingCard({ when_label: whenLabel, waypoints })
        } catch (e: any) {
          return JSON.stringify({ error: `Could not build card: ${e.message}` })
        }

        const [sub] = await db.select({ phone: subscribers.phone }).from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!sub?.phone) return JSON.stringify({ error: 'Subscriber phone not found' })

        const minutesOut = (scheduledFor.getTime() - Date.now()) / 60000
        const bookingType = minutesOut <= 90 ? 'on_demand' : 'day_before'

        const { pending_bookings } = await import('@gozy/db/schema')
        await db.update(pending_bookings)
          .set({ status: 'superseded' })
          .where(and(eq(pending_bookings.subscriber_id, input.subscriber_id), eq(pending_bookings.status, 'awaiting_confirmation')))

        const expiresAt = new Date(Date.now() + 10 * 60 * 1000)
        const [pending] = await db.insert(pending_bookings).values({
          subscriber_id:  input.subscriber_id,
          waypoints,
          scheduled_for:  scheduledFor,
          when_label:     whenLabel,
          is_multi_stop:  stopCount > 0,
          rides_declared: ridesDeclared.toFixed(1),
          booking_type:   bookingType,
          cache_id:       input.cache_id,
          status:         'awaiting_confirmation',
          expires_at:     expiresAt,
        }).returning({ id: pending_bookings.id })

        const { renderAndSendPreBookingCard } = await import('./sendPreBookingCard')
        let messageId: string
        try {
          messageId = await renderAndSendPreBookingCard(sub.phone, model)
        } catch (e: any) {
          await db.update(pending_bookings).set({ status: 'cancelled' }).where(eq(pending_bookings.id, pending.id))
          return JSON.stringify({ error: `Could not send card: ${e.message}` })
        }

        await db.update(pending_bookings).set({ whatsapp_message_id: messageId }).where(eq(pending_bookings.id, pending.id))

        return JSON.stringify({
          success: true,
          pending_id: pending.id,
          __card_sent: true,
          instruction: 'The pre-booking card was sent with Confirm / Edit / Cancel buttons. Do NOT send any confirmation text now and do NOT ask them to reply YES. Wait for the button tap, which the system handles automatically.',
        })
      }

      case 'preview_routine': {
        if (!phone) return JSON.stringify({ error: 'phone unavailable — cannot send the card' })
        const kind = input.kind === 'schedule' ? 'schedule' : 'routine'
        const legsIn: Array<{ time: string; cache_id: string }> = Array.isArray(input.legs) ? input.legs : []
        if (!legsIn.length) return JSON.stringify({ error: 'need at least one leg (time + cache_id).' })

        // Build each leg's waypoints from its resolve_addresses cache (server-side,
        // exactly like create_booking — the AI never hand-copies addresses).
        const legs: Array<{ timeHHMM: string; waypoints: any[] }> = []
        for (const leg of legsIn) {
          const cached = await getCachedResolution(leg.cache_id)
          if (!cached || cached.length < 2) {
            return JSON.stringify({ error: `A leg's addresses expired or were incomplete. Re-run resolve_addresses for the "${leg.time}" trip, then call preview_routine again.` })
          }
          const waypoints = cached.map((entry, i) => ({
            type: i === 0 ? 'pickup' : i === cached.length - 1 ? 'destination' : 'stop',
            address: entry.resolved, place_name: entry.place_name, lat: entry.lat, lng: entry.lng,
          }))
          legs.push({ timeHHMM: leg.time, waypoints })
        }

        const spec: ScheduleSpec = {
          kind,
          daysOfWeek: kind === 'routine' ? (Array.isArray(input.days_of_week) ? input.days_of_week : []) : undefined,
          dateYMD: kind === 'schedule' ? input.date : undefined,
          startYMD: kind === 'routine' && typeof input.start_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.start_date) ? input.start_date : undefined,
          legs,
        }
        // PLAN CHECK for a routine/schedule — a warning, never a block: the
        // member should hear "that's more than your plan covers" BEFORE they
        // confirm a whole week, but they may still want the days they can afford.
        // PLAN GATE for a routine/schedule. A hard block when the package does
        // not allow ANY ride (no card at all); a spoken warning — sent by us,
        // right after the card — when the week costs more than what is left.
        let planNote: string | undefined
        try {
          const [rSub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
          if (rSub) {
            const rBlock = await checkPlanAllows(rSub, 1.0)
            if (rBlock) {
              console.warn(`🚫 Plan gate (routine): ${rBlock.reason} for ${input.subscriber_id}`)
              return JSON.stringify({
                blocked: true,
                reason: rBlock.reason,
                customer_message: rBlock.message,
                instruction: `Do NOT send a card and do NOT set anything up. Tell the subscriber EXACTLY this, in their language, and nothing more: "${rBlock.message}"`,
              })
            }
            // Cost of one full week (or the single day for a schedule), stops included.
            const perLeg = legs.map(l => 1.0 + 0.5 * Math.max(0, l.waypoints.length - 2))
            const days = kind === 'routine' ? Math.max(1, Array.isArray(input.days_of_week) ? input.days_of_week.length : 5) : 1
            const total = perLeg.reduce((a, b) => a + b, 0) * days
            const left = Number(rSub.rides_remaining ?? 0)
            if (total > left) {
              planNote = kind === 'routine'
                ? `Heads up: that's about ${total} trips a week and you have ${left} left. I can still set it — or we can do fewer days.`
                : `Heads up: that day comes to ${total} trips and you have ${left} left.`
            }
          }
        } catch (_) { /* never block a card on the plan read */ }

        const res = await previewRoutine(input.subscriber_id, phone, spec)
        if (!res.ok) return JSON.stringify({ error: res.error })
        // The card speaks for itself (the AI's text is suppressed), so the warning
        // has to be sent from here or the customer never sees it.
        if (planNote) { try { await sendWhatsAppMessage(phone, planNote) } catch (_) {} }
        return JSON.stringify({
          success: true,
          pending_id: res.pending_id,
          ...(planNote ? { plan_note: planNote } : {}),
          __card_sent: true,
          instruction: 'The routine/schedule CONFIRM card was sent with Confirm / Edit / Cancel buttons. Do NOT send any confirmation text now and do NOT ask them to reply YES. The Confirm button sets it up automatically.',
        })
      }

      default:
        return JSON.stringify({ error: `Unknown tool: ${name}` })
    }
  } catch (err: any) {
    console.error(`❌ executeTool[${name}] crashed:`, err?.stack ?? err)
    return JSON.stringify({ error: err.message })
  }
}
