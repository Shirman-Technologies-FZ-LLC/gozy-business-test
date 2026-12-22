import { isAsap, ASAP_LABEL } from './business/tripTexts'
import { db } from '@gozy/db'
import { isCompanyUser } from './business/engineRecord'                 // Gozy Business 0.2
import { businessAccessBlock } from './business/accessGate'               // Gozy Business 0.3
import { subscribers, bookings, stops, drivers, ride_resets, subscriber_places, incidents } from '@gozy/db/schema'
import { eq, and, sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'
import { costConfirmation } from './messages'
import { previewRoutine } from './previewRoutine'
import { ridesDropped, describeCard } from './openScheduleCard'   // T1: never silently drop a ride (2 Nov 2026)
import { ensureRideCascade, cancelRideCascade } from './dispatch/reminder-queue'
import { onBookingCancelled } from './push/events'   // Build 26: push to the driver on cancel
import type { ScheduleSpec } from './routineCardModel'
import crypto from 'crypto'
import { trace } from './trace'   // request tracing (Build 1b)
import { loadCatalog, matchPlace, chooseDoor, doorLabel, doorsFor, useForIndex, lastDoorFor, logDoorChoice } from './accessPoints'   // Build 6 (+ fix 2 #9)
import { sendOpsAlert } from './opsAlert'   // Build 5b
import { connectToDriver } from './tripChat/connect'   // 11 Oct: Gozy opens the driver chat when asked
import { callName } from './callName'   // title + first name (11 Oct)
import { debitTokens, tokenLabel, tokenNumber, tokensOf, TOKENS_URL, tokensLine, PACKS_LIVE, TOPUP_BUTTON, RENEW_URL } from './tokens'   // Commute B1 (28 Oct): tokens
import { planCommute, changeStartDate, loadState as loadCommuteState } from './commute/plan'   // B2: commute plan setup
import { remember as rememberCommute } from './commute/send'   // 11 Nov: "[Saved: …]" memo after a place is saved
import { commuteDayBlock, commuteRoutineBlock, commuteRulesFor } from './commute/rules'   // B3: weekdays are for the commute (Commute Flex) · T12
import { metersBetween as metersBetweenPts, classifyResult, findBranches, branchMates, dubaiCheck, dubaiFromText, trustedPointNear, rememberPoint, dropBranchList, customerRidePoints, issueInstruction, roleEnding, offeredRecently, rememberOffered, offeredBranchAt, markOfferedShown, clearOffered, refKey, latestCustomerPoint, pinInfoNear, pointSourceNear, OUTSIDE_DUBAI_TEXT, type GCand, type Branch, type OfferedBranch, type PlaceIssue } from './addressCheck'   // address fix (13 Oct) + fix 2 · pin name + pin gate (9 Nov)

// ─── ADDRESS RESOLUTION CACHE (Supabase-backed) ─────────────
// Survives ECS restarts and deploys. 24-hour TTL.
// resolve_addresses → resolves → stores in Supabase → returns cache_id
// create_booking   → reads from Supabase by cache_id → stores exact addresses
// AI only passes cache_id — cannot affect what gets stored.

// One resolved waypoint, as cached between resolve_addresses and the card /
// booking. Build 6 adds: the customer's tag (saved label), the catalog place
// and the chosen door — so the card can print "door, place" on line 1 and
// "door, place, address" on line 2, and the booking stores the door.
export interface ResolvedEntry {
  input: string
  resolved: string
  place_name?: string          // Google / catalog place name (never the tag)
  tag?: string                 // the customer's saved label ("Home", "Mymall")
  lat?: number
  lng?: number
  unresolved?: boolean
  place_id?: string            // catalog place (places.id) when it has doors
  place_code?: string
  access_point_id?: string     // chosen door (access_points.id)
  access_point_name?: string   // printed on the card; absent for single-door places
  access_point_how?: string    // saved | phrase | last_time | default
  access_point_use?: 'pickup' | 'dropoff'
  door_count?: number          // how many doors this direction has (1 = nothing printed on the card)
  door_example?: string        // fix 2 #9: another door's name, for the card hint ("Other entrance? …")
}

async function getCachedResolution(
  cache_id: string
): Promise<ResolvedEntry[] | null> {
  try {
    const rows = await db.execute(sql`
      SELECT resolved FROM address_resolutions
      WHERE id = ${cache_id}::uuid
        AND expires_at > NOW()
      LIMIT 1
    `)
    const row = (rows as any).rows?.[0] ?? (rows as any)[0]
    if (!row) return null
    return row.resolved as ResolvedEntry[]
  } catch (_) {
    return null
  }
}

async function storeResolution(
  subscriber_id: string,
  addresses: ResolvedEntry[]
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

// Minimum notice for a ride today (AK, 11 Oct 2026: 60 → 20 min for testing; 8 Nov 2026 T9: back to 1 hour).
// Change this one number to move it; the AI prompt says the same in ai/systemPrompt.ts.
export const MIN_NOTICE_MIN: number = 0    // Gozy Business 0.4 (PRD BK-02): no minimum notice — any pickup time, including now
/** The notice in words for customer texts: "1 hour" / "20 minutes". */
export const MIN_NOTICE_TEXT = MIN_NOTICE_MIN % 60 === 0 ? `${MIN_NOTICE_MIN / 60} hour${MIN_NOTICE_MIN === 60 ? '' : 's'}` : `${MIN_NOTICE_MIN} minutes`

/** The clock for "a ride today needs 1 hour notice": the time now and the earliest pickup, Dubai, AM/PM ("8:10 PM"). */
export function noticeClock(now: Date = new Date()): { now: string; earliest: string } {
  const f = (d: Date) => { const x = new Date(d.getTime() + 4 * 3600_000); const h = x.getUTCHours(); return `${h % 12 === 0 ? 12 : h % 12}:${String(x.getUTCMinutes()).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}` }
  return { now: f(now), earliest: f(new Date(now.getTime() + MIN_NOTICE_MIN * 60 * 1000)) }
}

/** D11a (AK 20 Nov): a Confirm tapped within 5 minutes of the booking card is booked, even if the ride is now less than 1 hour away. */
export const CONFIRM_GRACE_MIN = 5
function validateBookingTime(scheduledFor: Date, opts: { cardAt?: Date | null } = {}): string | null {
  const now = new Date()
  const inGrace = !!opts.cardAt && !isNaN(opts.cardAt.getTime()) && now.getTime() - opts.cardAt.getTime() <= CONFIRM_GRACE_MIN * 60 * 1000
  const minTime = new Date(now.getTime() + (MIN_NOTICE_MIN - 1) * 60 * 1000)   // at least MIN_NOTICE_MIN from now (1 min grace)
  const maxTime = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000)  // max 365 days out

  if (isNaN(scheduledFor.getTime())) {
    return 'Could not compute a valid booking time. Ask the subscriber to confirm the pickup date and time.'
  }
  if (scheduledFor <= now) {
    return 'Booking time is in the past. Ask whether they meant tomorrow (then it is a schedule — use preview_routine) or another time today.'
  }
  if (scheduledFor <= minTime && !inGrace) {
    // AK 8 Nov: the AI has no clock — live it offered 20:52 at 20:10. The exact earliest time is given here.
    // AK 20 Nov (review 5.2): the AI writes the answer itself from this rule — code only gives it the clock (AM/PM).
    const c = noticeClock(now)
    return `Booking time is less than ${MIN_NOTICE_MIN} minutes away. Nothing is booked and no card was sent. The rule: a trip today needs ${MIN_NOTICE_TEXT} notice. It is now ${c.now} Dubai time, so the EARLIEST pickup is ${c.earliest}. Tell the customer this politely in your own words and their language, offer exactly "${c.earliest}" (never another time) and end with a question asking whether to book it. When they accept, call again with pickup_date="relative", relative_minutes=${MIN_NOTICE_MIN}.`
  }
  if (scheduledFor > maxTime) {
    return 'Booking time is more than 365 days in the future. Please confirm the date with the subscriber.'
  }
  return null // valid
}
// Formats a Date into a friendly Dubai-time label for the pre-booking card,
// e.g. "Today, 7:00 PM" / "Tomorrow, 7:00 AM" / "Mon 15 Jun, 9:00 AM" (AM/PM everywhere — AK, 20 Nov; same form as the green card).
export function formatDubaiWhenLabel(when: Date): string {
  const DUBAI_OFFSET = 4 * 60 * 60 * 1000
  const d = new Date(when.getTime() + DUBAI_OFFSET)
  const h24 = d.getUTCHours()
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  const time = `${h24 % 12 === 0 ? 12 : h24 % 12}:${mm} ${h24 >= 12 ? 'PM' : 'AM'}`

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

// ─── EXACT COORDINATES CARRIED IN TEXT ───────────────────────
// A WhatsApp location pin and a Google Maps link both reach the AI as a
// SENTENCE — "[Location pin] Tasjeel Al Barsha (lat: 25.1223036, lng:
// 55.202524)" — and that sentence used to be thrown straight into a Google
// NAME search. Google answered with whatever matched the name: on 14 Sep 2026
// a pinned Tasjeel came back 250 m away, in a different district. The customer
// had handed us the exact spot and we asked Google to guess it.
//
// This reader is deliberately NARROW. It accepts only an explicit lat/lng pair
// with at least three decimal places, so "Villa 25, Street 55" can never be
// mistaken for a position. Anything it is not certain about returns null and
// falls through to the existing Google search, exactly as today.
function parsePinnedCoords(raw: string): { lat: number; lng: number; name: string } | null {
  const s = String(raw ?? '')
  let m = /lat\s*[:=]?\s*(-?\d{1,3}\.\d{3,})\s*[, ]\s*lng\s*[:=]?\s*(-?\d{1,3}\.\d{3,})/i.exec(s)

  // The model does not always pass the text through as gozy wrote it. On
  // 14 Sep 2026 a pin that arrived as "(lat: 25.214466, lng: 55.276649)" was
  // handed to resolve_addresses as the bare pair "25.214466,55.276649" — the
  // labels stripped — so the reader above missed it and the customer's exact
  // pin went to a NAME search and came back unresolved.
  //
  // So a bare pair is accepted too, but ONLY when it is the WHOLE input:
  // nothing but two decimal numbers and a comma. A real address always carries
  // letters, so "Villa 25, Street 55" and "Sheikh Zayed Rd" can never match.
  if (!m) m = /^\s*(-?\d{1,3}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})\s*$/.exec(s)

  if (!m) return null
  const lat = Number(m[1])
  const lng = Number(m[2])
  // Must be a real position on Earth. 0,0 is the Atlantic — always a bug.
  if (!isFinite(lat) || !isFinite(lng)) return null
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null
  if (lat === 0 && lng === 0) return null
  // Whatever is left after removing the marker and the numbers is the name.
  let name = s
    .replace(/^\s*\[(location pin|google maps link|place chosen)\]\s*/i, '')
    .replace(/\(?\s*lat\s*[:=]?\s*-?\d{1,3}\.\d+\s*[, ]\s*lng\s*[:=]?\s*-?\d{1,3}\.\d+\s*\)?/i, '')
    .replace(/\s+—\s+.*$/, '')   // words sent with a link ("— save as gym") are a command, not part of the name
    .replace(/[\s,;:–—-]+$/u, '')
    .trim()
  // When the input was nothing but the numbers there is no name — and the
  // numbers must NEVER become one, or "25.214466,55.276649" ends up printed on
  // the card as the address. Blank here means the address is built purely from
  // the reverse geocode, which is what we want for an unnamed pin.
  if (/^-?\d{1,3}\.\d+\s*,\s*-?\d{1,3}\.\d+$/.test(name)) name = ''
  return { lat, lng, name }
}

// ─── SHARED ADDRESS RESOLVER ─────────────────────────────────
// Used by BOTH resolve_addresses (display) AND create_booking (store).
// Identical logic guarantees what subscriber sees = what gets stored.

// ── FIX 4 (30 Sep 2026) — A BARE GENERIC WORD IS NEVER SENT TO GOOGLE ──
// "school", "the airport", "my office" with NO saved place of that label:
// Google always finds *some* school, so the card went out for a random
// "Citizens School" (29 Sep). A generic word alone is a question, not a
// place. A saved label always wins first (checked above this net), and any
// real name ("Citizens School", "DXB terminal 3") is not on the list.
export const GENERIC_PLACE_WORDS = new Set([
  'home', 'house', 'flat', 'apartment', 'villa',
  'office', 'work', 'workplace', 'company',
  'school', 'nursery', 'kindergarten', 'university', 'uni', 'college', 'campus',
  'gym', 'club', 'pool', 'salon', 'spa', 'barber',
  'clinic', 'hospital', 'doctor', 'dentist', 'pharmacy',
  'mosque', 'masjid', 'church', 'temple',
  'mall', 'supermarket', 'market', 'shop', 'restaurant', 'cafe', 'hotel', 'airport', 'metro', 'station', 'beach', 'park',
])
// The one fixed reply (locked by AK 29 Sep): code sends it, the AI never rewrites it.
export function genericAskText(word: string): string {
  const what = word === 'airport' ? 'airport and terminal'          // AK 29 Sep: an airport needs the terminal too
    : word === 'work' ? 'workplace' : word                            // "Which *work*?" reads wrong
  return `Which *${what}*? Send me the name, the address or a location pin 📍`
}

// ─── SAVED-PLACE LABELS (A20, AK 13 Oct 2026) ─────────────────
// One name = one place. Emoji, punctuation, a leading my/the/our and a trailing
// address/place/location are ignored, and a few everyday words mean the same
// label: "home address", "my home", "house" → home; "work", "workplace" → office.
const LABEL_SYNONYMS: Record<string, string> = {
  house: 'home', 'my house': 'home', 'home house': 'home',
  work: 'office', workplace: 'office', 'work place': 'office', 'my work': 'office',
}
/** The label without my/the, emoji, or a trailing "address" — but no synonyms ("work" stays "work"). */
export function plainLabel(s: string): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(my|the|our|his|her)\s+/u, '')
    .replace(/\s+(address|place|location|spot)$/u, '')
    .trim()
}
export function canonicalLabel(s: string): string {
  const c = String(s ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(my|the|our|his|her)\s+/u, '')
    .replace(/\s+(address|place|location|spot)$/u, '')
    .trim()
  return LABEL_SYNONYMS[c] ?? c
}

// ─── A23 — does a routine / schedule still use this spot? ─────
async function routineUsesPoint(subscriberId: string, lat: number, lng: number): Promise<boolean> {
  const r: any = await db.execute(sql`
    select 1 from (
      select b.waypoints from bookings b
       where b.subscriber_id = ${subscriberId}::uuid and b.group_ref is not null
         and b.scheduled_for > now() and coalesce(b.status, '') not in ('cancelled', 'completed')
      union all
      select rb.waypoints from recurring_bookings rb
       where rb.subscriber_id = ${subscriberId}::uuid and rb.status = 'active'
    ) x
    cross join lateral jsonb_array_elements(case when jsonb_typeof(x.waypoints) = 'array' then x.waypoints else '[]'::jsonb end) w
    where abs(case when (w->>'lat') ~ '^-?[0-9]+([.][0-9]+)?$' then (w->>'lat')::float8 end - ${lat}) < 0.0009
      and abs(case when (w->>'lng') ~ '^-?[0-9]+([.][0-9]+)?$' then (w->>'lng')::float8 end - ${lng}) < 0.0009
    limit 1`)
  const rows = r?.rows ?? r ?? []
  return rows.length > 0
}
/** 11 Nov (live 13:57 "Did u save my school?" → "Not yet", though it was saved): a memo line the AI sees next turn. */
async function rememberSaved(phone: string | undefined, label: string, savedAs: string): Promise<void> {
  if (!phone) return
  try { await rememberCommute(phone, `[Saved: ${String(label || 'place').trim().toLowerCase()} = ${String(savedAs || '').slice(0, 140)}]`, true) } catch { /* never block a save */ }
}
export function routineNoticeText(label: string, commutePlan = false): string {
  const l = String(label || 'place').trim()
  // 11 Nov: rides already planned keep the old spot; a commute plan takes the new place from the next card (T12 re-saved places)
  return commutePlan
    ? `✅ ${l.charAt(0).toUpperCase() + l.slice(1)} updated. Trips already planned keep the old spot. To use the new ${l} in your plan, just tell gozy to update your plan.`
    : `✅ ${l.charAt(0).toUpperCase() + l.slice(1)} updated. Trips already planned keep the old spot — tell gozy if you want them moved.`
}

// Address fix (AK, 13 Oct 2026): besides the place, the resolver may answer
// "not exact" with a reason (issue). Such a result carries NO coordinates, so
// every existing guard (resolve_addresses, preview_booking, create_booking,
// preview_routine) treats it as unresolved — no card, no booking.
export interface ResolvedPlace {
  resolved: string; place_name?: string; tag?: string; lat?: number; lng?: number; generic?: string
  issue?: PlaceIssue; issue_found?: string; branches?: Branch[]
  /** Internal only (never shown to the AI): where Google's not-exact answer is. */
  issue_lat?: number; issue_lng?: number
}

async function resolveAddress(
  raw:       string,
  saved:     Array<{ label: string | null; address_text: string | null; lat?: number | null; lng?: number | null; place_name?: string | null }>,
  mapsKey:   string,
  phone?:    string,
): Promise<ResolvedPlace> {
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
  const clean = (s: string) => plainLabel(s)
  const nClean = clean(n)

  // Exact label first, then the forgiving form — so "home" and "my home" saved
  // side by side can never resolve to each other at random.
  // A20 (13 Oct): then the same everyday words as saving — "house" finds home,
  // "work" finds office — only when nothing matched on the words themselves.
  const nCanon = canonicalLabel(n)
  const byLabel =
    (n.length > 0 ? saved.find(p => p.label?.toLowerCase().trim() === n) : undefined) ??
    (nClean.length > 0 ? saved.find(p => p.label && clean(p.label) === nClean) : undefined) ??
    (nCanon.length > 0 ? saved.find(p => p.label && canonicalLabel(p.label) === nCanon) : undefined)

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
    // Dubai only (AK, 13 Oct). A saved place says "Dubai" in its address, so this
    // is a text check in practice; Google is asked only when the text can't tell.
    if (await dubaiCheck(Number(savedHit.lat), Number(savedHit.lng), savedHit.address_text, mapsKey) === 'out') {
      return { resolved: raw, issue: 'outside_dubai', issue_found: savedHit.address_text }
    }
    // Build 6: the label is the customer's TAG (line 1 of the card); the
    // Google name lives in place_name (line 2 starts with it). Older rows
    // have no place_name — the card then starts line 2 with the address.
    return {
      resolved: savedHit.address_text,
      place_name: (savedHit.place_name && String(savedHit.place_name).trim()) ? String(savedHit.place_name).trim() : undefined,
      tag: savedHit.label ?? undefined,
      // decimal columns arrive as strings from postgres-js — hand back numbers.
      lat: savedHit.lat != null ? Number(savedHit.lat) : undefined,
      lng: savedHit.lng != null ? Number(savedHit.lng) : undefined,
    }
  }
  // Fix 4 — generic word, nothing saved under it → unresolved, never Google.
  if (!byLabel && GENERIC_PLACE_WORDS.has(nClean)) {   // a saved label (even without coords) still wins → Google on the stored address, as before
    console.log(`📍 resolveAddress: generic word "${nClean}" with no saved place — asking, not guessing`)
    return { resolved: raw, generic: nClean }
  }
  // ── A POINT WE WERE GIVEN IS USED AS A POINT ────────────────
  // Placed AFTER the saved-place block on purpose: saved places are matched by
  // LABEL, and coordinates never look like a label, so nothing that resolves
  // today changes its path. This only catches input that would otherwise have
  // become a name search — a pin or a map link.
  //
  // The coordinates are returned EXACTLY as given. Only the display text is
  // looked up, by enrichPlaceAddress, which reverse-geocodes at those
  // coordinates and is documented never to move them. If that lookup fails for
  // any reason it returns what it was given, so the result can never be blank
  // and can never be the raw "[Location pin] …" marker.
  const pinned0 = parsePinnedCoords(raw)
  let pinned = pinned0
  if (pinned0 && phone) {
    // A12 (AK, 13 Oct) — the numbers reach us through the AI's words. Use the
    // customer's OWN point (a pin / link / list choice he sent, a Google result,
    // or one of his saved places) that is within 30 m — its exact numbers, never
    // the AI's. No such point → not trusted → ask for a pin. DB unreachable →
    // as before (the AI's numbers).
    const savedPts = saved
      .filter(p => p.lat != null && p.lng != null)
      .map(p => ({ lat: Number(p.lat), lng: Number(p.lng) }))
    let t = await trustedPointNear(phone, pinned0.lat, pinned0.lng, savedPts)
    // Not a recent pin → maybe a point of one of his own rides (an edit of a ride booked earlier).
    if (t === null) t = await trustedPointNear(phone, pinned0.lat, pinned0.lng, [...savedPts, ...await customerRidePoints(phone)])
    if (t === null) {
      console.warn(`📍 A12: point ${pinned0.lat}, ${pinned0.lng} is not one the customer sent — asking for a pin`)
      trace.event({ stage: 'net', name: 'point_not_from_customer', ok: false, payload: { lat: pinned0.lat, lng: pinned0.lng } })
      return { resolved: raw, issue: 'not_customer_point' }
    }
    if (t !== 'db_error' && (t.lat !== pinned0.lat || t.lng !== pinned0.lng)) {
      trace.event({ stage: 'net', name: 'point_from_customer', payload: { ai: [pinned0.lat, pinned0.lng], used: [t.lat, t.lng] } })
      pinned = { ...pinned0, lat: t.lat, lng: t.lng }
    }
  }
  // #7 (fix 2): a branch the customer picked from our offer keeps its REAL Google
  // name — the AI cannot rename it ("[Place chosen] Carrefour Dubai Hills …").
  if (pinned && phone && /^\s*\[place chosen\]/i.test(raw)) {
    const ob = offeredBranchAt(phone, pinned.lat, pinned.lng)
    if (ob) pinned = { ...pinned, name: ob.name }
  }
  if (pinned) {
    // ALWAYS ask what is at these coordinates. enrichPlaceAddress is called
    // with an EMPTY name on purpose: given a name it skips the lookup whenever
    // that name already "looks like an address", and a WhatsApp pin label such
    // as "迪拜, 迪拜" contains a comma and looks exactly like one — which would
    // print that label on the card as the drop-off address. With an empty name
    // it returns the real address at the point, or '' if Google cannot answer.
    let addr = ''
    if (mapsKey) {
      try { addr = (await enrichPlaceAddress('', pinned.lat, pinned.lng, mapsKey)) || '' }
      catch (_) { addr = '' }
    }
    addr = addr.trim()
    const nm = pinned.name.trim()
    // Keep the pin's own name in front when it adds something the address does
    // not already say. Never blank, never just the numbers.
    const safe = addr
      ? (nm && !addr.toLowerCase().includes(nm.toLowerCase()) ? `${nm} — ${addr}` : addr)
      : (nm || 'Pinned location')
    if (await dubaiCheck(pinned.lat, pinned.lng, addr || null, mapsKey) === 'out') {
      console.log(`📍 Point outside Dubai (${pinned.lat}, ${pinned.lng}) → refused`)
      return { resolved: raw, issue: 'outside_dubai', issue_found: addr || undefined }
    }
    console.log(`📍 Using the exact point given (${pinned.lat}, ${pinned.lng}) → ${safe}`)
    return {
      resolved:   safe,
      place_name: pinned.name.trim() || undefined,
      lat:        pinned.lat,
      lng:        pinned.lng,
    }
  }

  const geocodeTarget = (byLabel?.address_text ?? byAddress?.address_text ?? raw)
  return googlePlaceLookup(geocodeTarget, raw, mapsKey, phone)
}

/**
 * The booking resolver for ONE place said during a ride (✏️ Change address /
 * ➕ Add stop) — saved labels, the "which school?" guard, pins and links, Google
 * with the exactness rules: exactly the booking rules (AK, 13 Oct 2026).
 */
export async function resolvePlaceForRide(text: string, subscriberId: string | null, phone: string): Promise<ResolvedPlace> {
  let saved: any[] = []
  if (subscriberId) {
    try {
      saved = await db.select().from(subscriber_places)
        .where(eq(subscriber_places.subscriber_id, subscriberId))
        .orderBy(sql`${subscriber_places.last_used_at} DESC NULLS LAST`)
    } catch (_) { saved = [] }
  }
  return resolveAddress(text, saved as any, process.env.GOOGLE_MAPS_API_KEY ?? '', phone)
}

// ─── GOOGLE LOOKUP OF A TYPED PLACE (shared: booking, routines, saving, ride changes) ──
// Unchanged from before: Text Search then Find Place, Dubai bias, same ranking.
// Added (AK, 13 Oct 2026) — the result must be EXACT before it is used:
//   • places outside Dubai are dropped; nothing left → "outside Dubai"
//   • the chosen result is an AREA or only a ROAD → not exact (ask)
//   • several branches of the same name, far apart → not exact ("Which X?" list)
// A not-exact answer carries no coordinates → no card, the AI asks.
// Fix 2 (13 Oct): the same words are checked before the AI answers (#7) and again
// when the AI resolves them a moment later — one Google answer serves both
// (2 minutes, this server only). Only real answers are kept, never a timeout.
const _lookupMemo = new Map<string, { at: number; r: ResolvedPlace }>()
const _lookupInflight = new Map<string, Promise<ResolvedPlace>>()
export async function googlePlaceLookup(target: string, words: string, mapsKey: string, phone?: string): Promise<ResolvedPlace> {
  const key = `${String(target).toLowerCase().trim()}|${String(words).toLowerCase().trim()}`
  const hit = _lookupMemo.get(key)
  if (hit && Date.now() - hit.at < 120_000) {
    if (hit.r.lat != null && hit.r.lng != null) await rememberPoint(phone, hit.r.lat, hit.r.lng, hit.r.resolved ?? null, 'search')
    return { ...hit.r, resolved: hit.r.lat != null ? hit.r.resolved : words }
  }
  // The same words already being asked (the check before the answer is still waiting
  // on Google) → wait for that one answer instead of asking Google a second time.
  const flying = _lookupInflight.get(key)
  if (flying) {
    const fr = await flying
    if (fr.lat != null && fr.lng != null) await rememberPoint(phone, fr.lat, fr.lng, fr.resolved ?? null, 'search')
    return { ...fr, resolved: fr.lat != null ? fr.resolved : words }
  }
  const p = googlePlaceLookupFresh(target, words, mapsKey, phone)
  _lookupInflight.set(key, p)
  let r: ResolvedPlace
  try { r = await p } finally { _lookupInflight.delete(key) }
  if (r.lat != null || r.issue || r.resolved === words) {
    // "Nothing found" (or Google not answering) is kept only 30 s — the check before the
    // answer and the AI's check right after never wait for Google twice.
    _lookupMemo.set(key, { at: r.lat != null || r.issue ? Date.now() : Date.now() - 90_000, r })
    if (_lookupMemo.size > 2000) { const k = _lookupMemo.keys().next().value; if (k) _lookupMemo.delete(k) }
  }
  return r
}

/**
 * #7 (AK, 13 Oct) — "Which Carrefour?": the real Google branches NEAREST the
 * other place of the trip (max 3, with km). Asks Google once more around that
 * point so the closest branches are found even when they were not in the
 * first, Dubai-wide answer — only places of the SAME kind as the first answer.
 * No other place → Google's own order. The same list is reused for 2 minutes
 * (the numbers the customer sees never change between the check before the
 * answer and the AI's own check). Every offered branch is remembered (A12), so
 * the customer's pick keeps its exact numbers and its real name.
 */
export async function nearestBranches(words: string, given: Branch[], ref: { lat: number; lng: number } | null, mapsKey: string, phone?: string, refLabel: string | null = null): Promise<OfferedBranch[]> {
  const rk = refKey(ref)
  const again = offeredRecently(phone, words, rk)
  if (again) return again.branches
  let pool: Branch[] = [...given]
  if (ref && mapsKey && given.length) {
    try {
      const q = encodeURIComponent(/dubai/i.test(words) ? words : `${words} Dubai`)
      const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${q}&location=${ref.lat},${ref.lng}&radius=8000&key=${mapsKey}`
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
      const data = await res.json() as { results?: GCand[] }
      const cands = (data.results ?? []).filter(c => c.geometry?.location && c.name)
      // The KIND comes from the first answer's best branch, never from this second search.
      const g0 = given[0]
      const best: GCand = { name: g0.name, types: g0.types ?? [], formatted_address: g0.area, geometry: { location: { lat: g0.lat, lng: g0.lng } } }
      const near = branchMates(words, best, cands) ?? []
      for (const b of near) if (!pool.some(p => metersBetweenPts(p.lat, p.lng, b.lat, b.lng) < 300)) pool.push(b)
    } catch (_) { /* the first answer is still good */ }
  }
  const out: OfferedBranch[] = pool.map(b => ({ ...b, ...(ref ? { km: Math.round(metersBetweenPts(ref.lat, ref.lng, b.lat, b.lng) / 100) / 10 } : {}) }))
  if (ref) out.sort((a, b) => (a.km ?? 0) - (b.km ?? 0))
  const top = out.slice(0, 3)
  for (const b of top) await rememberPoint(phone, b.lat, b.lng, `${b.name}${b.area ? ` — ${b.area}` : ''}`, 'search')
  rememberOffered(phone, words, rk, top, refLabel)
  return top
}

/**
 * "Carrefour nearest to my home" / "the closest Carrefour" / "Carrefour near my office"
 * → { base: "Carrefour", near: true, ref: "home" | null }. A bare "nearest" (no
 * place left) is NOT a place → near = false (the words go on as they are).
 */
export function parseNearest(raw: string): { base: string; near: boolean; ref: string | null } {
  const FILL = /\s*\b(please|pls|plz|thanks?|thank you)\b\s*/gi
  const t = String(raw ?? '').replace(FILL, ' ').replace(/[.!?]+\s*$/g, '').replace(/\s+/g, ' ').trim()
  const clean = (x: string) => x.replace(/\b(one|branch)\b/gi, ' ').replace(/[.,!?]+$/g, '').replace(/^[,\s]+|[,\s]+$/g, '').replace(/\s+/g, ' ').trim()
  const m = t.match(/^(.*?)\s*,?\s*\b(?:the\s+)?(?:nearest|closest)\b(?:\s+(?:one|branch))?(?:\s+(?:to|from)\s+(?:my\s+|the\s+)?([\p{L}\p{N} ]{2,30}))?\s*[.!?]?\s*$/iu)
    ?? t.match(/^(?:the\s+)?(?:nearest|closest)\s+(.+?)(?:\s+(?:to|from)\s+(?:my\s+|the\s+)?([\p{L}\p{N} ]{2,30}))?\s*[.!?]?\s*$/iu)
    ?? t.match(/^(.+?)\s+(?:near|close\s+to|next\s+to|by)\s+my\s+([\p{L}\p{N} ]{2,30})\s*[.!?]?\s*$/iu)   // "near MY office" — Google can't know it; "near Dubai Mall" Google does
  if (!m) return { base: String(raw ?? '').trim(), near: false, ref: null }
  const base = clean(String(m[1] ?? ''))
  if (!base || /^(the|a|it|one)$/i.test(base)) return { base: String(raw ?? '').trim(), near: false, ref: null }
  const ref = clean(String(m[2] ?? '')).toLowerCase()
  // "nearest to me / here" → the customer's own recent pin, or no pick by code.
  return { base, near: true, ref: !ref ? null : (ref === 'me' || ref === 'here' || ref === 'my location') ? '__me__' : ref }
}

/** #9: the door the customer NAMED — its full name ("Fashion Avenue") or its gate / P / terminal number. */
export function doorNamedBy<T extends { name: string }>(doors: T[], words: string): T | undefined {
  const nz = (x: string) => String(x ?? '').toLowerCase().replace(/[‘’'`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim()
  const compact = (x: string) => nz(x).replace(/\b(?:terminal|t)\s*(\d)\b/g, 't$1').replace(/\b(p|gate)\s+(\d{1,2})\b/g, '$1$2')
  const w = ' ' + compact(words) + ' '
  let best: { d: T; len: number } | undefined
  for (const d of doors) {
    const n = compact(d.name)
    if (n.length >= 3 && w.includes(' ' + n + ' ') && (!best || n.length > best.len)) best = { d, len: n.length }
    for (const tok of n.match(/\b(?:p|gate|t)\d{1,2}\b/g) ?? []) {
      if (w.includes(' ' + tok + ' ') && (!best || tok.length > best.len)) best = { d, len: tok.length }
    }
  }
  if (best) return best.d
  // Fix 3 F3: the name without its P / gate number ("cinema parking" = "Cinema Parking P5"),
  // only when exactly ONE door has it.
  const core = (n: string) => compact(n).replace(/\b(?:p|gate|t|level|l)\d{1,2}\b/g, ' ').replace(/\s+/g, ' ').trim()
  const hits = doors.filter(d => { const c = core(d.name); return c.split(' ').length >= 2 && c.length >= 6 && w.includes(' ' + c + ' ') })
  return hits.length === 1 ? hits[0] : undefined
}

/**
 * Fix 3 F3: a new copy of a card's address cache with ONE entrance changed — so the new
 * card goes through preview_booking exactly like any other (every check runs as today).
 */
export async function cacheWithDoor(subscriberId: string, cacheId: string, index: number, door: { id: string; name: string }, otherName?: string): Promise<string | null> {
  const entries = await getCachedResolution(cacheId)
  if (!entries || !entries[index]) return null
  const copy: ResolvedEntry[] = entries.map(e => ({ ...e }))
  copy[index] = { ...copy[index], access_point_id: door.id, access_point_name: door.name, access_point_how: 'change', ...(otherName ? { door_example: otherName } : {}) }
  return storeResolution(subscriberId, copy)
}

/**
 * Fix 3 C1b (AK, 13 Oct): the customer answers our "Which Carrefour?" with a NAME
 * ("at mall of emirates", "the one in Al Barsha") → code joins it with the place
 * ("Carrefour" + "mall of emirates") and checks Google with every safety check.
 * Accepted ONLY when Google's answer is that same chain AND the customer's own words
 * are in Google's name / address — so "make it 7pm" can never pick a branch.
 * null = code can't decide → the normal flow (the AI) carries on.
 */
export async function pickBranchByWords(phone: string, chainWords: string, answer: string): Promise<OfferedBranch | null> {
  try {
    const key = process.env.GOOGLE_MAPS_API_KEY ?? ''
    if (!key) return null
    const nz = (x: string) => String(x ?? '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim()
    const chain = nz(chainWords)
    if (!chain) return null
    const SMALL = new Set(['at', 'in', 'the', 'one', 'branch', 'near', 'by', 'please', 'pls', 'on', 'from', 'of', 'ok', 'okay', 'yes', 'that', 'this', 'i', 'want', 'would', 'like', 'which', 'is', 'it', 'a', 'an', 'to', 'go', 'take', 'me', 'there', 'thanks', 'thank', 'you', 'inside', 'located'])
    const chainSet = new Set(chain.split(' '))
    const mine = nz(answer).split(' ').filter(w => w && !SMALL.has(w) && !chainSet.has(w))
    if (!mine.length || mine.length > 6) return null
    const q = `${chainWords} ${mine.join(' ')}`
    const r = await googlePlaceLookup(q, q, key, phone)
    if (r.lat == null || r.lng == null || r.issue) return null
    const nameN = nz(r.place_name ?? ''), allN = nz(`${r.place_name ?? ''} ${r.resolved ?? ''}`)
    if (!(` ${nameN} `).includes(` ${chain} `)) return null                       // same chain, by name
    const words = allN.split(' ')
    const near1 = (a: string, b: string) => {
      if (a === b) return true
      if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false
      let i = 0, j = 0, e = 0
      while (i < a.length && j < b.length) { if (a[i] === b[j]) { i++; j++; continue } if (++e > 1) return false; if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++ } }
      return e + (a.length - i) + (b.length - j) <= 1
    }
    if (!mine.every(t => words.some(w => near1(w, t)))) return null               // the customer's own words are in Google's answer
    const area = String(r.resolved ?? '').replace(/\s*[-,]\s*United Arab Emirates\s*$/i, '').replace(/\s*[-,]\s*Dubai\s*$/i, '').trim()
    trace.event({ stage: 'net', name: 'branch_picked_by_words', payload: { chain: chainWords.slice(0, 40), answer: answer.slice(0, 60), branch: r.place_name ?? null } })
    return { name: String(r.place_name || chainWords), area: area && area !== r.place_name ? area : '', lat: r.lat, lng: r.lng }
  } catch (e: any) {
    console.warn('[C1b] branch by words skipped:', e?.message)
    return null
  }
}

/** The customer's words for a place, without our "[Location pin]" marker or numbers. */
export function placeWords(input: string): string {
  return String(input ?? '').replace(/^\s*\[(location pin|google maps link|place chosen)\]\s*/i, '').replace(/\s*\(?\s*lat\s*[:=].*$/i, '').trim() || String(input ?? '')
}

type SavedRow = { label: string | null; address_text: string | null; lat?: any; lng?: any; place_name?: string | null }
export type CheckedPlace = { input: string; base: string; near: boolean; r: ResolvedPlace; offered?: OfferedBranch[]; ref?: string | null; nearRef?: string | null; refKey?: string }

/**
 * Fix 2 (13 Oct) — the one place check used by resolve_addresses AND by the
 * check before the AI answers (#7). Each place: saved label → pin / link →
 * Google with the exactness rules. A chain name ("Carrefour") → the real
 * branches nearest the trip's other place (`pairOf[i]` = index of that place;
 * default: pickup ↔ drop-off); "… nearest to my home" → that branch, picked by
 * code — only when the named place (home) is really known.
 */
export async function checkPlaces(raws: string[], saved: SavedRow[], mapsKey: string, phone?: string, pairOf?: number[]): Promise<CheckedPlace[]> {
  const items: CheckedPlace[] = await Promise.all(raws.map(async raw => {
    const np = parseNearest(String(raw ?? ''))
    const base = np.near ? np.base : String(raw ?? '')
    return { input: String(raw ?? ''), base, near: np.near, nearRef: np.ref, r: await resolveAddress(base, saved as any, mapsKey, phone) }
  }))
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.r.issue !== 'branches' || !it.r.branches?.length) continue
    let ref: { lat: number; lng: number } | null = null
    let refLabel: string | null = null
    let refFound = !it.nearRef                       // "nearest to X": X must really be known before code picks
    if (it.nearRef === '__me__') {
      const me = await latestCustomerPoint(phone, 30)  // "nearest to me" → only with a pin the customer just sent
      if (me) { ref = { lat: me.lat, lng: me.lng }; refLabel = 'your pin'; refFound = true }
    } else if (it.nearRef) {
      const sv = saved.find(p => p.label && canonicalLabel(p.label) === canonicalLabel(it.nearRef as string) && p.lat != null && p.lng != null)
      if (sv) { ref = { lat: Number(sv.lat), lng: Number(sv.lng) }; refLabel = String(sv.label); refFound = true }
    }
    if (!ref) {
      const j = pairOf ? pairOf[i] : (items.length > 1 ? (i === items.length - 1 ? 0 : items.length - 1) : -1)
      const other = j != null && j >= 0 && j !== i ? items[j] : null
      if (other && other.r.lat != null && other.r.lng != null) {
        ref = { lat: other.r.lat, lng: other.r.lng }
        refLabel = other.r.tag || other.r.place_name || placeWords(other.base)
      }
    }
    const nice = refLabel ? refLabel.charAt(0).toUpperCase() + refLabel.slice(1) : null
    const offered = await nearestBranches(placeWords(it.base), it.r.branches, ref, mapsKey, phone, nice)
    it.refKey = refKey(ref)
    if (it.near && ref && refFound && offered.length && offered[0].km != null) {
      // "the nearest one" → code picks it (real Google place, exact numbers).
      const b = offered[0]
      trace.event({ stage: 'net', name: 'nearest_branch_chosen', payload: { words: it.base.slice(0, 80), branch: b.name, km: b.km } })
      it.r = { resolved: b.area || b.name, place_name: b.name, lat: b.lat, lng: b.lng }
    } else {
      it.offered = offered
      it.ref = offeredRecently(phone, placeWords(it.base), refKey(ref))?.ref ?? nice
    }
  }
  return items
}

/**
 * #7 (AK, 13 Oct) — BEFORE the AI answers: the places of the customer's message
 * are checked with Google; the trip's other places (also from earlier messages)
 * only serve as the "nearest to" point. Nothing to say when all reported places
 * are fine (the normal flow goes on). Otherwise the AI gets the truth — real
 * branches, area, road, street, outside Dubai — and words its question from it.
 * Never throws.
 */
export async function precheckTripPlaces(subscriberId: string, phone: string, legs: Array<{ pickup?: string; dropoff?: string; reportPickup: boolean; reportDropoff: boolean }>, isLate: () => boolean = () => false): Promise<{ instruction: string; allFound?: boolean } | null> {
  try {
    const raws: string[] = [], pairOf: number[] = [], report: Array<{ role: string } | null> = []
    for (const l of legs) {
      const pi = l.pickup ? raws.push(l.pickup) - 1 : -1
      const di = l.dropoff ? raws.push(l.dropoff) - 1 : -1
      if (pi >= 0) { pairOf[pi] = di; report[pi] = l.reportPickup ? { role: 'Pickup' } : null }
      if (di >= 0) { pairOf[di] = pi; report[di] = l.reportDropoff ? { role: 'Drop-off' } : null }
    }
    if (!report.some(Boolean)) return null
    const saved: SavedRow[] = await db.select().from(subscriber_places).where(eq(subscriber_places.subscriber_id, subscriberId))
      .orderBy(sql`${subscriber_places.last_used_at} DESC NULLS LAST`) as any
    const checked = await checkPlaces(raws, saved, process.env.GOOGLE_MAPS_API_KEY ?? '', phone, pairOf)
    const seen = new Set<string>()
    const items = checked
      .map((c, i) => ({ c, rep: report[i] }))
      .filter(x => x.rep && x.c.r.issue && !seen.has(x.c.input.toLowerCase()) && seen.add(x.c.input.toLowerCase()))
      .map(x => ({ role: x.rep!.role, words: placeWords(x.c.input), issue: x.c.r.issue as PlaceIssue, found: x.c.r.issue_found, branches: x.c.offered, ref: x.c.ref }))
    if (!items.length) {
      // Fix 3b (AK, 14 Oct): every place the customer wrote in THIS message was found on
      // Google (exact point, no question left) → say so, so the AI never invents
      // "couldn't be confirmed" from an older message (live: Villa 56 after the Villa 23 test).
      const allFound = checked.every((c, i) => !report[i] || (!c.r.issue && c.r.lat != null && c.r.lng != null))
      return allFound ? { instruction: '', allFound: true } : null
    }
    // Too late (the AI already answered without it) → the customer never saw this list.
    if (!isLate()) checked.forEach((c, i) => { if (report[i] && c.offered?.length) markOfferedShown(phone, placeWords(c.base), c.refKey ?? '-') })
    trace.event({ stage: 'net', name: 'precheck_not_exact', payload: { items: items.map(i => ({ role: i.role, words: i.words.slice(0, 60), issue: i.issue, branches: i.branches?.length ?? 0 })) } })
    return { instruction: issueInstruction(items) }
  } catch (e: any) {
    console.warn('[precheck] skipped:', e?.message)
    return null
  }
}

/**
 * C (fix 2, AK 13 Oct 2026): an iPhone Google link (…?g_st=ic) often carries only
 * the place NAME and address, no map numbers (live 10:29: "DIFC Conference
 * Centre, DIFC Gate Village" → nothing could be saved). That exact name + address
 * is looked up on Google with the same exactness rules (area / road / street /
 * branches / outside Dubai). Exact → the link becomes that exact point. Not exact
 * or not found → the name, exactly as before. Never throws.
 */
export async function exactPointForNameLink<T extends { kind: string; name?: string | null }>(read: T, phone: string): Promise<T | { kind: 'point'; name: string; lat: number; lng: number; fromName: true }> {
  const key = process.env.GOOGLE_MAPS_API_KEY ?? ''
  const name = String(read?.name ?? '').trim()
  if (read?.kind !== 'name' || !name || !key) return read
  try {
    const g = await googlePlaceLookup(name, name, key, phone)
    if (g.lat != null && g.lng != null && !g.issue) {
      trace.event({ stage: 'net', name: 'link_name_found', payload: { name: name.slice(0, 100), place: g.place_name ?? null, lat: g.lat, lng: g.lng } })
      return { kind: 'point', name: g.place_name || name, lat: g.lat, lng: g.lng, fromName: true }   // a Google answer, not the customer's own pin
    }
    trace.event({ stage: 'net', name: 'link_name_not_exact', payload: { name: name.slice(0, 100), issue: g.issue ?? 'not_found' } })
  } catch (e: any) { console.warn('[link] name lookup failed, name kept:', e?.message) }
  return read
}

async function googlePlaceLookupFresh(target: string, words: string, mapsKey: string, phone?: string): Promise<ResolvedPlace> {
  // ── Google resolution — BEST EFFORT (never reject a coord-bearing result) ──
  // The invariant: return COORDINATES whenever Google gives us any, and only
  // give up after exhausting every method. A result that starts with a road
  // name ("Sheikh Zayed Rd - Dubai Marina - …") is a REAL place — we must NOT
  // discard it (that was the old bug that broke Marina Mall). We RANK instead:
  // prefer a name-match + real place, then any real place, then anything with
  // coords — but always take coords over "unresolved".
  if (!mapsKey) return { resolved: words }
  const queryWithDubai = target.toLowerCase().includes('dubai') ? target : `${target} Dubai`
  const nameTokens = target.toLowerCase().split(/\s+/).filter(Boolean)

  type Cand = GCand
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
  const notExact = (issue: PlaceIssue, found: string | undefined, branches?: Branch[], at?: Cand): ResolvedPlace => {
    console.log(`📍 Not exact (${issue}): "${words}" → ${found ?? ''}`)
    trace.event({ stage: 'net', name: 'address_not_exact', payload: { words: words.slice(0, 120), issue, found: (found ?? '').slice(0, 160), branches: branches?.length } })
    const loc = at?.geometry?.location
    return { resolved: words, issue, issue_found: found, branches, ...(loc ? { issue_lat: loc.lat, issue_lng: loc.lng } : {}) }
  }
  // Pick the best candidate that HAS coordinates (same ranking as before), then check it.
  // Returns null if none has coords.
  const pickBest = async (cands?: Cand[]): Promise<ResolvedPlace | null> => {
    const usable = (cands ?? []).filter(r => r.formatted_address && r.geometry?.location)
    if (!usable.length) return null
    // Google's OWN first answer is an area or a road ("Dubai Marina", "Sheikh Zayed
    // Road", "JBR") → not exact, even if our ranking would pick a shop or hotel
    // whose name contains the same words (rules 1–4, AK 13 Oct).
    const g1 = usable[0], g1p = classifyResult(g1)
    if (g1p !== 'ok' && dubaiFromText(g1.formatted_address) !== 'out') return notExact(g1p, (g1.name ?? '').trim() || g1.formatted_address, undefined, g1)
    const ranked = [...usable].sort((a, b) => score(b) - score(a))   // same ranking as before
    const best = ranked[0]
    // Dubai only — Google's own address names the emirate. Never swapped for another place.
    if (dubaiFromText(best.formatted_address) === 'out') return notExact('outside_dubai', (best.name ?? '').trim() || best.formatted_address)
    const gname = (best.name ?? '').trim()
    const precision = classifyResult(best)
    if (precision !== 'ok') return notExact(precision, gname || best.formatted_address, undefined, best)
    const inDubai = usable.filter(r => dubaiFromText(r.formatted_address) !== 'out')
    const branches = findBranches(words, best, inDubai)
    if (branches) return notExact('branches', gname || best.formatted_address, branches)
    const lat = best.geometry!.location!.lat, lng = best.geometry!.location!.lng
    if (await dubaiCheck(lat, lng, best.formatted_address, mapsKey) === 'out') return notExact('outside_dubai', gname || best.formatted_address)
    const isJustAddress = !gname || gname.toLowerCase() === (best.formatted_address ?? '').toLowerCase()
    await rememberPoint(phone, lat, lng, best.formatted_address ?? null, 'search')
    return {
      resolved: best.formatted_address as string,
      place_name: isJustAddress ? undefined : gname,
      lat,
      lng,
    }
  }

  // Step 3 — Places TEXT SEARCH (best for named landmarks/malls), ranked.
  try {
    const q   = encodeURIComponent(queryWithDubai)
    const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${q}&location=25.2048,55.2708&radius=40000&key=${mapsKey}`
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    const data = await res.json() as { results?: Cand[]; status: string }
    const hit = await pickBest(data.results)
    if (hit) return hit
  } catch (_) {}

  // Step 4 — FIND PLACE FROM TEXT fallback (catches places textsearch misses —
  // e.g. "Marina Mall Dubai"). Returns coords. `types` is asked for so the same
  // exactness check applies.
  try {
    const q   = encodeURIComponent(queryWithDubai)
    const url = `https://maps.googleapis.com/maps/api/place/findplacefromtext/json?input=${q}&inputtype=textquery&fields=name,formatted_address,geometry,types&locationbias=circle:40000@25.2048,55.2708&key=${mapsKey}`
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    const data = await res.json() as { candidates?: Cand[]; status: string }
    const hit = await pickBest(data.candidates)
    if (hit) return hit
  } catch (_) {}

  // Step 5 — genuinely unresolved: raw text, NO coords. The caller sees no
  // coords → asks the customer for a WhatsApp location pin (never a null booking).
  return { resolved: words }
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

// Exported so index.ts can look up a location pin's REAL address the moment it
// arrives, before the AI sees it (see the pin handler there). Behaviour is
// unchanged — only the visibility of the function.
export async function enrichPlaceAddress(text: string, lat: number, lng: number, mapsKey: string): Promise<string> {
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

// ─── PLACE NAME + ADDRESS CLEANING AT SAVE TIME (28 Sep 2026) ──────────────
// Rule: an address starts with the place name ("in5 Tech, King Salman …").
// The name lives in subscriber_places.place_name; cards print it first. When
// the save call brings no name, the CODE asks Google for the establishment at
// those exact coordinates — never the AI's memory. Best-effort, 4 s timeout,
// never throws; null means "no name known", and the card falls back to the
// address exactly as before.
export async function lookupPlaceNameAt(lat: number, lng: number, addressText: string, mapsKey: string): Promise<string | null> {
  if (!mapsKey || !isFinite(lat) || !isFinite(lng)) return null
  try {
    // radius search (no rankby: Google requires keyword/name/type with rankby=distance)
    const url = `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${lat},${lng}&radius=60&key=${mapsKey}`
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 4000)
    let data: { status: string; results?: Array<{ name?: string; types?: string[]; geometry?: { location?: { lat: number; lng: number } } }> }
    try { const res = await fetch(url, { signal: ctrl.signal }); data = await res.json() as typeof data } finally { clearTimeout(timer) }
    if (data.status !== 'OK' || !Array.isArray(data.results)) return null
    return pickNearbyName(data.results, lat, lng)
  } catch (_) {
    return null
  }
}

/** The name for a point from Google's nearby places (pure). AK 9 Nov 2026 (A13): a REAL building — school, mall,
 *  hotel, hospital, tower … — within 40 m; anything else (a clinic, an office listing, a shop) only when the pin is
 *  right on it (8 m). Nothing solid → null: no name is better than a wrong one ("Farouk Garana" for a school). */
export function pickNearbyName(results: Array<{ name?: string; types?: string[]; geometry?: { location?: { lat: number; lng: number } } }>, lat: number, lng: number): string | null {
  // Not a place: streets, areas, admin regions.
  const SKIP  = ['route', 'street_address', 'locality', 'sublocality', 'neighborhood', 'political', 'postal_code', 'plus_code', 'country', 'administrative_area_level_1', 'administrative_area_level_2']
  const BUILDING = ['premise', 'subpremise', 'shopping_mall', 'lodging', 'airport', 'hospital', 'school', 'primary_school', 'secondary_school', 'university', 'stadium', 'embassy', 'city_hall', 'courthouse', 'local_government_office', 'museum', 'library', 'mosque', 'church', 'hindu_temple', 'tourist_attraction', 'amusement_park', 'zoo', 'aquarium']
  const SHOP  = ['cafe', 'restaurant', 'bar', 'bakery', 'meal_takeaway', 'meal_delivery', 'food', 'convenience_store', 'atm', 'bank', 'pharmacy', 'store', 'supermarket', 'laundry', 'beauty_salon', 'hair_care',
                 'doctor', 'dentist', 'health', 'physiotherapist', 'lawyer', 'accounting', 'insurance_agency', 'real_estate_agency', 'travel_agency', 'transit_station', 'bus_station', 'subway_station', 'parking']
  // 3 tiers: a building within 40 m · another establishment (a tower listed only as point_of_interest) within 25 m · a shop / clinic / office listing only when the pin is right on it (8 m)
  let bestBuilding: { name: string; d: number } | null = null, bestOther: { name: string; d: number } | null = null, bestShop: { name: string; d: number } | null = null
  for (const r of results) {
    const t = r.types ?? []
    if (!String(r.name ?? '').trim() || !r.geometry?.location) continue
    if (t.some(x => SKIP.includes(x)) && !t.includes('establishment') && !t.includes('premise')) continue
    const dLat = (r.geometry.location.lat - lat) * 111_320
    const dLng = (r.geometry.location.lng - lng) * 111_320 * Math.cos(lat * Math.PI / 180)
    const d = Math.sqrt(dLat * dLat + dLng * dLng)
    const isBuilding = t.some(x => BUILDING.includes(x))
    const isShop = !isBuilding && t.some(x => SHOP.includes(x))
    if (isBuilding)   { if (d <= 40 && (!bestBuilding || d < bestBuilding.d)) bestBuilding = { name: String(r.name).trim(), d } }
    else if (isShop)  { if (d <= 8 && (!bestShop || d < bestShop.d)) bestShop = { name: String(r.name).trim(), d } }
    else              { if (d <= 25 && (!bestOther || d < bestOther.d)) bestOther = { name: String(r.name).trim(), d } }
  }
  return bestBuilding?.name || bestOther?.name || bestShop?.name || null
}

// Google's formatted address often ends with Arabic segments and the country
// ("… - الصفوح 2 - قرية المعرفة - دبي - United Arab Emirates"). Cards only need
// the Latin part; drop segments that contain Arabic letters and the country.
// Arabic city names Google sometimes gives ONLY in Arabic (Office: "… - دبي - United Arab Emirates").
// When the Arabic is removed and no English city remains, the city is added back in English.
const ARABIC_CITIES: Array<[RegExp, string]> = [
  [/دبي/, 'Dubai'], [/أبو\s*ظبي|ابو\s*ظبي/, 'Abu Dhabi'], [/الشارقة/, 'Sharjah'], [/عجمان/, 'Ajman'],
  [/رأس\s*الخيمة|راس\s*الخيمة/, 'Ras Al Khaimah'], [/الفجيرة/, 'Fujairah'], [/أم\s*القيوين|ام\s*القيوين/, 'Umm Al Quwain'],
]
function cityFromArabic(src: string, cleaned: string): string {
  // The emirate is always the LAST Arabic city in Google's address, so the match furthest right wins.
  let best = '', bestAt = -1
  for (const [re, en] of ARABIC_CITIES) {
    const at = src.search(re)
    if (at > bestAt && !new RegExp(`\\b${en}\\b`, 'i').test(cleaned)) { best = en; bestAt = at }
  }
  return best
}

export function cleanAddressText(text: string): string {
  const src = String(text ?? '')
  // Split into segments but KEEP the separators, so "A, B - C" stays "A, B - C".
  const tokens = src.split(/(\s+[-–—]\s+|,\s+)/)
  let out = ''
  for (let i = 0; i < tokens.length; i += 2) {
    const seg = tokens[i], sep = tokens[i + 1] ?? ''
    const latin = seg.replace(/[\u0600-\u06FF]+/g, ' ').replace(/\s+/g, ' ').trim()   // a mixed segment keeps its Latin part
    if (!/[A-Za-z]/.test(latin) || /^united arab emirates$/i.test(latin)) continue   // nothing readable left (e.g. a lone "2")
    out += latin + sep
  }
  out = out.replace(/(\s+[-–—]\s+|,\s+)$/, '').replace(/\s+/g, ' ').trim()
  const city = out ? cityFromArabic(src, out) : ''
  if (city) out = `${out} - ${city}`
  return out || src.trim()
}

// ─── BUILD 6 — YELLOW CARD SENDER (shared) ─────────────────────────────────
// Renders the pre-booking card from cached waypoints, supersedes any older
// card, stores the pending row and sends it (one place for preview_booking).
export function waypointsFromCache(cached: ResolvedEntry[]) {
  return cached.map((c, i) => {
    const type = (i === 0 ? 'origin' : i === cached.length - 1 ? 'destination' : 'stop') as 'origin' | 'stop' | 'destination'
    return {
      seq: i, address: c.resolved, lat: c.lat ?? 0, lng: c.lng ?? 0, type, v: 6,   // v:6 = Build 6 shape (tag ≠ Google name)
      place_name: c.place_name, tag: c.tag,
      place_id: c.place_id, access_point_id: c.access_point_id, access_point_name: c.access_point_name,
    }
  })
}

export async function sendYellowCard(x: {
  subscriberId: string; phone: string; cacheId: string;
  waypoints: ReturnType<typeof waypointsFromCache>; scheduledFor: Date; ridesDeclared: number; stopCount: number;
  bodyHint?: string;
}): Promise<{ pendingId: string; whenLabel: string } | { error: string }> {
  // Gozy Business (AK 21 Dec): a car "now" shows NOW · ASAP on the yellow card, not a clock time.
  const whenLabel = isAsap(x.scheduledFor) ? ASAP_LABEL : formatDubaiWhenLabel(x.scheduledFor)
  const { renderPreBookingCard } = await import('./templates/preBookingCard')
  let model
  try {
    model = renderPreBookingCard({ when_label: whenLabel, waypoints: x.waypoints })
    if (x.bodyHint) model = { ...model, bodyHint: x.bodyHint }
  } catch (e: any) {
    return { error: `Could not build card: ${e.message}` }
  }

  const minutesOut = (x.scheduledFor.getTime() - Date.now()) / 60000
  const bookingType = minutesOut <= 90 ? 'on_demand' : 'day_before'

  const { pending_bookings } = await import('@gozy/db/schema')
  await db.update(pending_bookings)
    .set({ status: 'superseded' })
    .where(and(eq(pending_bookings.subscriber_id, x.subscriberId), eq(pending_bookings.status, 'awaiting_confirmation')))

  const expiresAt = new Date(Date.now() + 10 * 60 * 1000)
  const [pending] = await db.insert(pending_bookings).values({
    subscriber_id:  x.subscriberId,
    waypoints:      x.waypoints,
    scheduled_for:  x.scheduledFor,
    when_label:     whenLabel,
    is_multi_stop:  x.stopCount > 0,
    rides_declared: x.ridesDeclared.toFixed(1),
    booking_type:   bookingType,
    cache_id:       x.cacheId,
    status:         'awaiting_confirmation',
    expires_at:     expiresAt,
  }).returning({ id: pending_bookings.id })

  const { renderAndSendPreBookingCard } = await import('./sendPreBookingCard')
  let messageId: string
  try {
    messageId = await renderAndSendPreBookingCard(x.phone, model)
  } catch (e: any) {
    await db.update(pending_bookings).set({ status: 'cancelled' }).where(eq(pending_bookings.id, pending.id))
    return { error: `Could not send card: ${e.message}` }
  }
  await db.update(pending_bookings).set({ whatsapp_message_id: messageId }).where(eq(pending_bookings.id, pending.id))
  return { pendingId: pending.id, whenLabel }
}

// The assistant only ever sees a ride's REF (A6889) — get_my_bookings returns
// refs, not ids — so every tool that takes a booking accepts either. A ref is
// looked up within the subscriber's own rides when the subscriber is known.
// AK, 11 Oct — the fixed answer to "where is my car / driver?" (generate_tracking_link).
const whereSentAt = new Map<string, number>()
export const WHERE_IS_MY_CAR = '15 minutes before your trip, Gozy sends you a message. Please tap 📍 Driver location to see Driver, or 💬 Write to driver to chat with him. And Gozy is always here to support you 🙏'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export async function resolveBookingId(idOrRef: unknown, subscriberId?: string | null): Promise<string | null> {
  const v = String(idOrRef ?? '').trim()
  if (!v) return null
  if (UUID_RE.test(v)) return v
  const ref = v.replace(/[*\s]/g, '').toUpperCase()
  if (!/^[A-Z]{1,3}\d{2,6}(-\d{1,3})?$/.test(ref)) return null
  try {
    const r = await db.execute(subscriberId
      ? sql`select id from bookings where booking_ref = ${ref} and subscriber_id = ${subscriberId}::uuid order by created_at desc limit 1`
      : sql`select id from bookings where booking_ref = ${ref} order by created_at desc limit 1`)
    const row = (r as any).rows?.[0] ?? (r as any)[0]
    return row?.id ? String(row.id) : null
  } catch { return null }
}

// ─── BUILD 6 — CANCEL RULES (AK, 16 + 22 Sep 2026) ────────────────────────
// ONE rule for every green card, judged at the MOMENT of cancelling:
//   • no green card sent yet (a schedule ride before its 1-hour card)  → free
//   • within 5 minutes of the green card being sent                    → free
//   • after that, before the 15-minutes-before message (T-15)          → ½ ride
//   • after T-15, through the free wait at pickup (T+10)               → 1 ride
//   • later than that the no-show rules already charge 1 ride          → 1 ride
// The green card's send time is bookings.green_card_at (stamped by
// confirmedCard.ts). Rides booked before this build have no stamp: for a
// normal ride the card went out at booking time, so created_at stands in;
// a schedule ride without a stamp is free (it never had a card).
// P1 (AK, 30 Oct 2026) — COMMUTE rides (routine, RS####) have their own rule:
//   • until 1 hour before pickup                → free
//   • inside the last hour, or driver on the way → 1 token
// AK 20 Nov (review 5.4b) — SCHEDULE rides (S####) follow the commute rule too: free until 1 hour before
// each ride, then 1 token. AK 20 Nov (Dc): the card sent 1 hour before keeps its text "Free to cancel for the
// next 5 minutes", so those 5 minutes are free too. On-demand rides keep the green-card rule above.
export function cancelChargeFor(
  b: { created_at: Date | string | null; scheduled_for: Date | string | null; green_card_at?: Date | string | null; group_ref?: string | null; en_route_at?: Date | string | null },
  now: number = Date.now(),
): { charge: 0 | 0.5 | 1; band: 'free' | 'half' | 'full' | 'late' } {
  if (b.group_ref && String(b.group_ref).toUpperCase().startsWith('RS')) {
    const t = b.scheduled_for ? new Date(b.scheduled_for as any).getTime() : now
    if (b.en_route_at) return { charge: 1, band: now <= t + 10 * 60 * 1000 ? 'full' : 'late' }
    if (now < t - 60 * 60 * 1000) return { charge: 0, band: 'free' }
    return { charge: 1, band: now <= t + 10 * 60 * 1000 ? 'full' : 'late' }
  }
  if (b.group_ref && String(b.group_ref).trim()) {
    // a schedule ride (S####)
    const t = b.scheduled_for ? new Date(b.scheduled_for as any).getTime() : now
    if (b.en_route_at) return { charge: 1, band: now <= t + 10 * 60 * 1000 ? 'full' : 'late' }
    if (now < t - 60 * 60 * 1000) return { charge: 0, band: 'free' }
    if (b.green_card_at && now - new Date(b.green_card_at as any).getTime() <= 5 * 60 * 1000) return { charge: 0, band: 'free' }   // Dc
    return { charge: 1, band: now <= t + 10 * 60 * 1000 ? 'full' : 'late' }
  }
  const cardAtRaw = b.green_card_at ?? (b.group_ref ? null : b.created_at)
  if (!cardAtRaw) return { charge: 0, band: 'free' }
  const cardAt = new Date(cardAtRaw as any).getTime()
  const t = b.scheduled_for ? new Date(b.scheduled_for as any).getTime() : now
  if (now - cardAt <= 5 * 60 * 1000) return { charge: 0, band: 'free' }
  if (now < t - 15 * 60 * 1000) return { charge: 0.5, band: 'half' }
  if (now <= t + 10 * 60 * 1000) return { charge: 1, band: 'full' }
  return { charge: 1, band: 'late' }
}

const NOT_CANCELLABLE = new Set(['active', 'completed', 'cancelled', 'reset', 'no_show'])

// Cancels one ride and applies the charge — the ONLY place a ride is
// cancelled with a charge, used by the cancel_booking tool (chat) and the
// green card's Cancel button. quoteOnly returns the charge and changes
// nothing. Idempotent: a ride that is already cancelled is reported, not
// charged twice.
/** "\nBalance: 20.5 tokens + 283 km" for a member, '' when unknown. */
export async function balanceLine(subscriberId: string | null): Promise<string> {
  if (!subscriberId) return ''
  try {
    const r = await db.execute(sql`select coalesce(tokens_remaining, 0) as t, coalesce(km_remaining, 0) as k from subscribers where id = ${subscriberId}::uuid limit 1`)
    const row = ((r as any).rows ?? (r as any))[0]
    return row ? `\nBalance: ${tokenLabel(Number(row.t))} + ${Number(row.k)} km` : ''
  } catch { return '' }
}

export async function cancelRideWithCharge(
  bookingId: string,
  opts: { quoteOnly?: boolean; now?: number; forceCharge?: 0 | 0.5 | 1; notifyDriver?: boolean } = {},   // P1: forceCharge (ops decide), notifyDriver:false (far-ahead skips: no push storm)
): Promise<{ ok: true; charge: 0 | 0.5 | 1; band: string; already?: boolean } | { ok: false; reason: string }> {
  const [b] = await db.select().from(bookings).where(eq(bookings.id, bookingId))
  if (!b) return { ok: false, reason: 'Booking not found' }
  const status = String(b.status ?? '')
  if (status === 'cancelled') return { ok: true, charge: (Number(b.rides_deducted ?? 0) as 0 | 0.5 | 1), band: 'already', already: true }
  if (NOT_CANCELLABLE.has(status)) return { ok: false, reason: `This trip is ${status} and can no longer be cancelled here.` }
  // en_route_at is not in the drizzle schema → read it directly (commute rule: driver on the way = 1 token).
  let enRouteAt: Date | null = null
  try {
    const er = await db.execute(sql`select en_route_at from bookings where id = ${bookingId}::uuid limit 1`)
    const v = ((er as any).rows ?? (er as any))[0]?.en_route_at
    enRouteAt = v ? new Date(v) : null
  } catch (e: any) { console.warn('[cancel] en_route_at read failed:', e?.message) }
  const rule = cancelChargeFor({
    created_at: b.created_at, scheduled_for: b.scheduled_for,
    green_card_at: b.green_card_at ?? null, group_ref: b.group_ref ?? null,
    en_route_at: enRouteAt,
  }, opts.now)
  const forced = opts.forceCharge === 0 || opts.forceCharge === 0.5 || opts.forceCharge === 1
  const charge: 0 | 0.5 | 1 = forced ? opts.forceCharge as 0 | 0.5 | 1 : rule.charge
  const band = forced ? 'set' : rule.band
  if (opts.quoteOnly) return { ok: true, charge, band }

  // Claim the cancel first (status guard = no double charge on a double tap).
  const claimed = await db.update(bookings)
    .set({ status: 'cancelled', rides_deducted: charge.toFixed(1), ...(charge > 0 ? { balance_deducted_at: new Date() } : {}) })
    .where(and(eq(bookings.id, bookingId), eq(bookings.status, status)))
    .returning({ id: bookings.id })
  if (claimed.length === 0) {
    // Someone changed the status between our read and our write (a second
    // tap, or the driver starting the ride). Report the truth, never a fake
    // "already cancelled" for a ride that is in fact live.
    const [now] = await db.select().from(bookings).where(eq(bookings.id, bookingId))
    const st = String(now?.status ?? '')
    if (st === 'cancelled') return { ok: true, charge: (Number(now?.rides_deducted ?? 0) as 0 | 0.5 | 1), band: 'already', already: true }
    return { ok: false, reason: `This trip is ${st || 'changing'} and can no longer be cancelled here.` }
  }

  if (charge > 0) {
    try {
      // B1: tokens + ledger row (rides_remaining follows through the DB trigger)
      await debitTokens(String(b.subscriber_id), charge, 'cancel', { bookingId, note: `late cancel (${band})` })
    } catch (e: any) { console.error('[cancel] charge failed:', e?.message) }
  }
  // Drop the pending reminders too (the worker also skips cancelled rides).
  try { await cancelRideCascade(bookingId) } catch (e: any) { console.warn('[cancel] cascade cancel failed (non-fatal):', e?.message) }
  // Build 26: tell the driver's phone. Fire-and-forget; reads the row itself.
  if (b.driver_id && opts.notifyDriver !== false) onBookingCancelled(bookingId)
  trace.event({ stage: 'net', name: 'ride_cancelled', payload: { booking_id: bookingId, charge, band } })
  console.log(`🚫 Trip ${bookingId} cancelled — ${charge} trip(s), ${band}`)
  return { ok: true, charge, band }
}

// ─── TOOL DEFINITIONS ────────────────────────────────────────

// AK, 30 Sep 2026 — the AI has NO booking right. create_booking stays defined
// below (its executeTool case is used by the yellow card's Confirm button in
// preBookingButtons.ts and by the schedule engine) but it is filtered OUT of the
// list the model sees, so the model can never call it — by choice or by force.
// Build 28 — assign_driver is hidden too. Drivers are placed by the live
// offer cascade (dispatch/assignment-engine.ts) or by ops in the Command
// Center; the model must never put a driver on a trip directly. The tool
// stays implemented below for any non-AI caller.
// P1 (30 Oct 2026) — trigger_ride_reset (sets ANY ride to 'reset') and
// send_whatsapp_message (any text to any number, past every guard) are hidden
// too: the AI must never end a ride or send a "cancelled" line by itself.
const AI_HIDDEN_TOOLS = new Set(['create_booking', 'assign_driver', 'trigger_ride_reset', 'send_whatsapp_message'])

const allToolDefinitions = [
  {
    name: 'check_subscriber_balance',
    description: 'Check a subscriber trip and km balance',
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
          description: 'Only when pickup_date is "relative". Minutes from now. E.g. 90 for "in 90 minutes", 120 for "in 2 hours". A trip today needs at least 60.',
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
    description:
      'The customer wants to cancel ONE trip (on-demand or a schedule trip, or "cancel my next trip"). ' +
      'This tool CANCELS NOTHING. Code sends the customer a card with the charge and [Yes, cancel] / [Keep my trip]; ' +
      'the trip is cancelled only when the customer taps Yes (or types yes). Call it ONCE, then write nothing. ' +
      'For commute plan trips (RS), skipping days, several trips, or cancelling the whole plan use plan_request instead (ONE call).',
    input_schema: {
      type: 'object',
      properties: {
        booking_id: { type: 'string', description: 'The trip ref from get_my_bookings (e.g. "A6889") or the booking id.' },
        subscriber_id: { type: 'string' },
      },
      required: ['booking_id'],
    },
  },
  {
    name: 'plan_request',
    description:
      'The customer asks about their COMMUTE PLAN (routine RS####): skip a trip / a day / several days / mornings or evenings only ' +
      '(holiday, sick, working from home, "no trip tomorrow"), cancel the whole plan, "when is my next trip", ' +
      'change a trip this week, or change the plan from next week. ' +
      'This tool CHANGES NOTHING. Code sends the right question with buttons; trips are skipped or cancelled only when the customer taps Yes. ' +
      'Call it ONCE, then write nothing — the reply was already sent.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['skip', 'cancel_plan', 'next_ride', 'change_ride', 'change_plan', 'day_rides', 'my_plan'],
          description: 'skip = skip trips; cancel_plan = stop the whole commute plan; next_ride = when is my next trip; change_ride = change a time/place of a trip this week; change_plan = change days/times from next week (Commute Flex: use plan_commute instead); day_rides = "my trips tomorrow" / trips of one day (date_from, default tomorrow); my_plan = "my plan" / "show my plan" (the plan card).' },
        date_from: { type: 'string', description: 'First Dubai date YYYY-MM-DD (skip / change_ride / day_rides). Leave empty when the customer did not say a day — code then sends the list of trips (day_rides: tomorrow).' },
        date_to: { type: 'string', description: 'Last Dubai date YYYY-MM-DD for several days (e.g. "next week", "until Thursday"). Same as date_from for one day.' },
        part: { type: 'string', enum: ['both', 'morning', 'evening'], description: 'morning = only the to-work trips, evening = only the home trips, both = all trips of those days (default).' },
        ride_ref: { type: 'string', description: 'A trip ref (e.g. "A6889") when the customer named one trip.' },
        request_text: { type: 'string', description: 'change_plan only: the customer\'s request in their words.' },
      },
      required: ['action'],
    },
  },
  {
    // AK 20 Nov (review 3.7): a commute ride that is under way. The AI decides, code answers with the ONE fixed line.
    name: 'ride_in_progress',
    description:
      'ONLY when your context says COMMUTE TRIP IN PROGRESS and the customer asks to CHANGE or CANCEL THAT trip — in any words, any language: ' +
      'another drop-off or address, a stop on the way, "drop me at …", "take me to …", another route or entrance, "stop the trip", "end the trip here", "cancel this trip". ' +
      'Code checks the trip is really under way and sends the fixed answer. Call it ONCE, then write nothing. ' +
      'NEVER for anything else: a question (where are we, how long, who is the driver, a price), another ride or another day, the plan from next week, ' +
      'a problem with the driver or the car, something forgotten, thanks or small talk — answer those as usual.',
    input_schema: {
      type: 'object',
      properties: { request_text: { type: 'string', description: 'What the customer asked, in their own words.' } },
      required: [],
    },
  },
  {
    name: 'trigger_topup_prompt',
    description:
      'Get the link where the subscriber buys their next gozy package or a 5 / 10 token pack, when they ask to top up or have run out of tokens. ' +
      'This does NOT send any message and does NOT add anything to their package — it only returns the link for you to put in your own reply. ' +
      'Never tell the subscriber that a link was sent to them or that the top-up is done.',
    input_schema: { type: 'object', properties: { subscriber_id: { type: 'string' } }, required: ['subscriber_id'] },
  },
  {
    name: 'connect_to_driver',
    description: 'Use ONLY when the customer wants to talk to, write to or send a message to their driver (e.g. "I want to talk to my driver", "tell the driver I am waiting", "can I message the driver"). ' +
      'Do NOT use for questions ABOUT the driver or the ride (where is he, how long, who is my driver) — answer those yourself. ' +
      'Opens the chat with the driver of their current trip; code decides if that is possible and sends the customer the right message itself. ' +
      'Never pass messages to the driver yourself and never claim a message was sent to the driver.',
    input_schema: { type: 'object', properties: {}, required: [] },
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
    description: 'Trigger a trip reset due to stop breach',
    input_schema: {
      type: 'object',
      properties: { booking_id: { type: 'string' }, stop_id: { type: 'string' } },
      required: ['booking_id', 'stop_id'],
    },
  },
  {
    name: 'generate_tracking_link',
    description: 'Call this when the customer asks where their driver / car is, or for the tracking / live location link. It sends the standard reply itself; then write nothing.',
    input_schema: { type: 'object', properties: { booking_id: { type: 'string' } } },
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
    description: "Look up the subscriber's UPCOMING trips from the database. Call this whenever the customer asks whether a trip is booked (\"is it booked?\", \"did you book it?\", \"is my trip confirmed?\"), what they have coming up, or when their next trip is — ANSWER FROM THIS TOOL, never guess and never re-book. Returns each upcoming booking: reference, scheduled time (Dubai local), pickup, drop-off, and status. An empty list means nothing is booked.",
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
        place_name: { type: 'string', description: 'The Google place name from search_place (e.g. "Dubai Hills Mall"). Never the label.' },
        access_point: { type: 'string', description: 'Optional. The entrance / door the subscriber wants for this place, in their words (e.g. "gate 3", "Carrefour entrance", "cinema parking"). Only for big places with several entrances.' },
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
    description: 'Send the subscriber a pre-booking confirmation card (branded image + Confirm / Change / Cancel buttons) INSTEAD of a plain text confirmation. ONLY call this once the pickup, the drop-off, AND the time are all clearly known. If any is vague or missing, keep chatting normally to clarify — do NOT call this tool yet. ALWAYS call resolve_addresses FIRST and pass the cache_id it returns. If resolve_addresses could not resolve everything, do NOT call this tool; ask the subscriber for a clearer address instead. Do NOT write your own confirmation text; this tool builds the card for you. The server computes the real scheduled time from pickup_date + pickup_time. After you call this, do NOT ask the subscriber to reply YES — they will tap the Confirm button on the card.',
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
    // B2 (AK 29–30 Oct 2026): the COMMUTE plan (Commute Flex). Code picks the pickup slots
    // from the work times, builds the plan from the saved Home + Office and sends the
    // yellow COMMUTE card with ✅ Confirm / ✏️ Edit. The AI never writes the plan itself.
    name: 'plan_commute',
    description: 'Commute Flex customers: the weekly plan. ONE FORM: the plan is a LIST OF TRIPS — every trip = pickup time, from, stops, to (SAVED place names: home, office, school, gym …) and its days. ' +
      'First plan from WORK times ("I start at 9 and finish at 6") → work_start / work_finish only: code picks the pickup times and builds home → office / office → home. ' +
      'Everything else — a new plan written as trips, or ANY change (a time, a day, a stop, a new place, one more trip, one trip less) → "trips" = the WHOLE plan after the change, every trip, not only the changed one (the CURRENT TRIPS are in your context; copy the unchanged ones exactly). ' +
      'Trips may differ by day: "school stop Mon–Thu, not Friday" = two trips at the same time, one Mon–Thu with the stop, one Fri without. ' +
      'A place that is not saved → ask for it and save it first (save_subscriber_place), then call again. A school can only be a STOP, never the start or the end of a trip (code refuses). ' +
      'A customer who ALREADY has a plan: the change starts NEXT week (this week never changes) and it is FOR GOOD — ONE PLAN. ' +
      'NOT for days the customer is simply not coming ("no Wednesday next week", "cancel my trip tomorrow", away, sick, a holiday): that is plan_request action "skip" with the dates; the plan stays as it is. ' +
      'A trip or a day left out of the list without the customer asking → code refuses (RIDE_DROPPED); if they clearly asked to remove it, repeat with confirm_removal: true. ' +
      'Code sends the card and every message; write NOTHING after a successful call. Never use preview_routine for the commute.',
    input_schema: {
      type: 'object',
      properties: {
        subscriber_id: { type: 'string' },
        work_start: { type: 'string', description: 'First plan only: when they START work, 24-hour HH:MM ("9 AM" → "09:00"). Not the pickup time.' },
        work_finish: { type: 'string', description: 'First plan only: when they FINISH work, 24-hour HH:MM ("6 PM" → "18:00").' },
        rides: { type: 'array', description: 'The WHOLE plan after the change — every trip. Replaces the current trips.', items: { type: 'object', properties: {
          time: { type: 'string', description: 'Pickup time HH:MM, 24-hour — one of the pickup times in your context (code moves any other time to the nearest one).' },
          from: { type: 'string', description: 'Saved place name: "home", "office", "school", "gym" …' },
          to: { type: 'string', description: 'Saved place name (never a school).' },
          stops: { type: 'array', items: { type: 'string' }, description: 'Saved place names on the way (a school goes here).' },
          days: { type: 'array', items: { type: 'number' }, description: '1=Mon … 5=Fri. Default Mon–Fri.' } }, required: ['time', 'from', 'to'] } },
        confirm_removal: { type: 'boolean', description: 'true only when the customer clearly asked to remove a trip or a day that the list leaves out.' },
        permanent: { type: 'boolean', description: 'true when the customer says the days in the list are their days from now on ("from now on", "every week", "I now work Mon–Thu"): then a day that was only off next week (its trips were cancelled) leaves the plan too. A day taken off the list now always leaves the plan for good.' },
      },
      required: ['subscriber_id'],
    },
  },
  {
    // B2 (A5): the customer moves the start of a package that has not started yet.
    name: 'change_start_date',
    description: 'The customer wants their package to START on another day ("change my start date to Wednesday"). Only before the package starts; the 30 days move with it. Code checks, changes and replies; write NOTHING after calling it.',
    input_schema: {
      type: 'object',
      properties: {
        subscriber_id: { type: 'string' },
        start_date: { type: 'string', description: 'The new first day, "YYYY-MM-DD" — use the exact dates from the DATE REFERENCE.' },
      },
      required: ['subscriber_id', 'start_date'],
    },
  },
  {
    name: 'preview_routine',
    description: 'Send the subscriber a yellow CONFIRM card for a ROUTINE (repeats weekly) or a one-day SCHEDULE (a single day with several trips). Use this ONCE all trips, times, and days/date are clearly known. For EACH leg you must FIRST call resolve_addresses (pickup + drop-off + any stops) and pass the cache_id it returns for that leg. Do NOT write your own confirmation text — this tool sends the card with Confirm / Change / Cancel buttons. After calling it, do NOT ask the subscriber to reply YES; they tap Confirm on the card. Use "routine" when the subscriber wants the same trips every week ("every weekday", "Mon Wed Fri"). Use "schedule" for a single named day ("tomorrow", "this Friday").',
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
        remove_rides: { type: 'boolean', description: 'true ONLY when the customer explicitly asked to REMOVE a trip from the schedule card they are changing. Never to shorten a card on your own.' },
      },
      required: ['subscriber_id', 'kind', 'legs'],
    },
  }
]

export const toolDefinitions = allToolDefinitions.filter(t => !AI_HIDDEN_TOOLS.has(t.name))


// ─── PLAN GATE — one place, used before every card and every booking ─────────
// A booking may only be created when the member's plan actually allows it.
// Until now nothing checked: a member with 0 trips left, an expired plan or a
// suspended account got a normal card and a real ride (AK, 12 Sep).
//
// Order matters: the reason the customer is told is the FIRST thing that is
// wrong, so "your plan ended" is never hidden behind "no trips left".
// Returns null when the ride may proceed.
/** B2: the subscriber the AI named must be the one writing (phone), plus whether the package is Commute Flex. */
async function commuteOwner(subscriberId: unknown, phone: string): Promise<{ isCommute: boolean } | null> {
  try {
    if (typeof subscriberId !== 'string' || !/^[0-9a-f-]{36}$/i.test(subscriberId)) return null
    const bare = String(phone).replace(/\D/g, '')
    const r: any = await db.execute(sql`
      select coalesce(p.plan_key, '') as plan_key from subscribers s left join packages p on p.id = s.package_id
       where s.id = ${subscriberId}::uuid and (s.phone = ${bare} or s.phone = ${'+' + bare}) limit 1`)
    const row = (r?.rows ?? r)?.[0]
    return row ? { isCommute: String(row.plan_key) === 'commute_flex' } : null
  } catch { return null }
}

function dubaiTodayYMD(): string {
  const d = new Date(Date.now() + 4 * 3600 * 1000)   // Dubai = UTC+4, no DST
  return `${d.getUTCFullYear()}-${padTwo(d.getUTCMonth() + 1)}-${padTwo(d.getUTCDate())}`
}
/** The Dubai CALENDAR date of a moment (UTC+4, no daylight saving). */
function dubaiYMD(when: Date): string {
  const d = new Date(when.getTime() + 4 * 3600 * 1000)
  return `${d.getUTCFullYear()}-${padTwo(d.getUTCMonth() + 1)}-${padTwo(d.getUTCDate())}`
}
/** The Dubai hour of a moment, 0-23. */
function dubaiHour(when: Date): number {
  return new Date(when.getTime() + 4 * 3600 * 1000).getUTCHours()
}

/**
 * Is this pickup part of TODAY — a ride (A) rather than a schedule (S)?
 *
 * Today means (AK, 14 Sep 2026): the same Dubai calendar date at any hour,
 * or tonight's small hours — before 06:00 on the next date — so at 23:00 a
 * ride at 01:00 is still tonight's ride. That second arm only applies while
 * it is still today: at 00:30, a pickup at 03:00 "tomorrow" is 27 hours
 * away and is a schedule, not a ride.
 */
function isTodayRide(pickup: Date, now: Date = new Date()): boolean {
  if (dubaiYMD(pickup) === dubaiYMD(now)) return true
  if (dubaiHour(now) < 6) return false
  const tomorrow = dubaiYMD(new Date(now.getTime() + 24 * 3600 * 1000))
  return dubaiYMD(pickup) === tomorrow && dubaiHour(pickup) < 6
}

function prettyYMD(ymd: string): string {
  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || '')
  if (!m) return ymd
  return `${Number(m[3])} ${MON[Number(m[2]) - 1]} ${m[1]}`
}
// Where a member buys their next package. Overridable per environment; the
// default is the live buy page so a blocked member always gets somewhere to go.
export const TOPUP_URL = process.env.GOZY_TOPUP_URL || 'https://gozy.ai/start'
function topUpLine(): string {
  return TOPUP_URL
    ? `${tokensLine()}, then just message me and I'll get it sorted.`
    : `Message us and we'll top you up right away.`
}
// ─── SAME-PLACE GUARD ────────────────────────────────────────
// A two-point ride that starts and ends at the same place is never a real
// trip — it is what a GUESS looks like. On 14 Sep 2026 a forced re-resolve
// could not find a Google Maps short link, substituted the member's saved
// "home" for BOTH ends, and sent a Home → Home card that looked perfectly
// normal; tapping Confirm would have sent a driver to the wrong address.
// This guard is the last line: whatever produced the waypoints, a ride from
// X to X never reaches a card or a booking.
//
// A round trip WITH a stop (home → mall → home) is a real trip and is
// deliberately untouched — only the bare 2-point case is refused.
const SAME_PLACE_DEGREES = 0.0005          // ≈ 55 m at Dubai's latitude

function isSamePlaceRide(
  points: Array<{ resolved?: string; lat?: number | null; lng?: number | null }>,
): boolean {
  if (!Array.isArray(points) || points.length !== 2) return false
  const a = points[0], b = points[1]
  if (a?.lat != null && a?.lng != null && b?.lat != null && b?.lng != null) {
    return Math.abs(Number(a.lat) - Number(b.lat)) < SAME_PLACE_DEGREES &&
           Math.abs(Number(a.lng) - Number(b.lng)) < SAME_PLACE_DEGREES
  }
  // No coords to compare — fall back to the resolved text.
  const norm = (s?: string) => String(s ?? '').trim().toLowerCase()
  return norm(a?.resolved).length > 0 && norm(a?.resolved) === norm(b?.resolved)
}

const SAME_PLACE_MESSAGE =
  'I’ve got the same place for both pickup and drop-off, so let me check before I send anything. ' +
  'Where would you like me to pick you up from? 🚗'

// ─── TRIP DISTANCE (for the km check) ────────────────────────
// How many km a ride is ALLOWED to exceed the remaining pool by. Google's
// estimate and the driver's real route are never identical, so we give the
// member the benefit of the doubt (AK, 13 Sep 2026: 5 km; kept 28 Oct).
const KM_TOLERANCE = 5

/**
 * Estimated driving distance through all the points, in km.
 * Returns null whenever we cannot be sure — no key, no coords, a Google
 * error. A null NEVER refuses anybody: unknown always means yes.
 */
export async function estimateTripKm(
  points: Array<{ lat?: number | null; lng?: number | null }>,
): Promise<number | null> {
  const key = process.env.GOOGLE_MAPS_API_KEY
  if (!key) return null
  const pts = (points || []).filter(p => p?.lat != null && p?.lng != null) as Array<{ lat: number; lng: number }>
  if (pts.length < 2) return null
  try {
    const origin = pts[0]
    const destination = pts[pts.length - 1]
    const mid = pts.slice(1, -1)
    const wp = mid.length ? `&waypoints=${mid.map(w => `${w.lat},${w.lng}`).join('|')}` : ''
    const url =
      `https://maps.googleapis.com/maps/api/directions/json` +
      `?origin=${origin.lat},${origin.lng}` +
      `&destination=${destination.lat},${destination.lng}` +
      wp + `&key=${key}`
    // Hard timeout: a hung Google connection must never hold up a reply.
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) })
    const data = await res.json() as {
      status?: string
      routes?: Array<{ legs?: Array<{ distance?: { value?: number } }> }>
    }
    const legs = data.routes?.[0]?.legs
    if (!legs?.length) { console.warn('[km] no route from Google:', data.status); return null }
    let metres = 0
    for (const leg of legs) metres += leg.distance?.value ?? 0
    if (!metres) return null
    const km = Math.round((metres / 1000) * 10) / 10
    trace.event({ stage: 'net', name: 'trip_km_estimate', payload: { km, points: pts.length } })
    return km
  } catch (e: any) {
    console.warn('[km] distance estimate failed:', e?.message)
    return null
  }
}

/**
 * Should the km pool be enforced for this member?
 *
 * The danger here is refusing somebody who never had a km pool in the first
 * place — an account created by hand carries km_remaining = 0 from the column
 * default, and would otherwise be refused every ride over 5 km while still
 * holding trips. So we only enforce when we can see a real pool: either there
 * is km left, or their plan defines km and they have no paid package waiting
 * to be applied.
 */
async function planHasKmPool(sub: {
  id?: string; package_id?: string | null; km_remaining?: number | null; package_expiry?: string | null
}): Promise<boolean> {
  if (Number(sub.km_remaining ?? 0) > 0) return true      // obviously has one
  if (!sub.package_id) return false                        // no plan → no pool to enforce

  // Renewal in flight? Their NEXT package has been paid for but not applied
  // yet, so their km has not been topped up — refusing them would be refusing
  // someone who paid. The test is a paid period that runs BEYOND the one they
  // are on; every member has a verified session covering their current period,
  // and treating that as a renewal would switch this check off for everybody.
  if (sub.id && sub.package_expiry) {
    try {
      const q = await db.execute(sql`
        select 1 from checkout_sessions
        where subscriber_id = ${sub.id}::uuid
          and status = 'verified'
          and valid_until > ${sub.package_expiry}::date
        limit 1`)
      if (((q as any).rows ?? q as any).length > 0) return false
    } catch (e: any) {
      console.warn('[km] could not check for a paid package:', e?.message)
      return false                                         // cannot tell → do not refuse
    }
  }

  try {
    const rows = await db.execute(sql`
      select coalesce(nullif(km_per_month, 0), coalesce(tokens, 0) * 20) as km_per_month from packages where id = ${sub.package_id}::uuid limit 1`)
    const row = ((rows as any).rows ?? rows as any)[0]
    return Number(row?.km_per_month ?? 0) > 0              // 0 km left ON a km plan = used up (token packages: 20 km per token)
  } catch (e: any) {
    console.warn('[km] could not read the package:', e?.message)
    return false
  }
}

export interface PlanBlock { reason: string; message: string; button?: boolean }   // button = send with [Top up tokens]
type PlanSubscriber = Pick<typeof subscribers.$inferSelect,
  'id' | 'status' | 'rides_remaining' | 'package_expiry' | 'name' | 'km_remaining' | 'package_id'> & { title?: string | null }
export async function checkPlanAllows(
  sub: PlanSubscriber,
  ridesNeeded: number,
  kmNeeded?: number | null,
): Promise<PlanBlock | null> {
  const name = callName(sub.name, sub.title)   // 'Mr Alishir' (AK, 11 Oct)
  const status = (sub.status ?? '').toLowerCase()
  // Gozy Business (B5 TB-04): a company user is never refused for tokens, km or package — access rules apply instead.
  if (await isCompanyUser(sub.id)) return null

  if (status === 'suspended') {
    return { reason: 'suspended', message: `${name}, your gozy account is on hold at the moment, so I can't book this trip. Message us and we'll sort it out for you right away. 🙏` }
  }
  if (status === 'active_pending_setup') {
    return { reason: 'not_activated', message: `Almost there, ${name} — your package just needs connecting. Tap the button on your gozy welcome page to finish, and I'll book your trip straight away. 🙏` }
  }
  if (status !== 'active') {
    return { reason: `status:${status || 'unknown'}`, message: `${name}, your gozy package isn't active right now, so I can't book this trip yet. ${TOPUP_URL ? `You can get one here: ${TOPUP_URL} and I'll be ready when you are.` : "Message us and we'll get you going again."} 🙏` }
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
      return { reason: 'expired', message: `${name}, your gozy package ended on ${prettyYMD(sub.package_expiry)}, so I can't book this one just yet. ${TOPUP_URL ? `You can renew here: ${TOPUP_URL} and I'll take care of the trip as soon as it's active.` : "Message us and we'll get you going again."} 🙏` }
    }
    console.warn(`[plan] ${sub.id} is past expiry but has a paid package waiting — allowing the trip`)
  }

  // TOKENS (B1): 1 ride = 1 token, each stop on the way = 0.5 token. rides_remaining mirrors
  // tokens_remaining (DB trigger). Confirmed text (AK, 28 Oct) + [Top up tokens].
  const left = Number((sub as any).tokens_remaining ?? sub.rides_remaining ?? 0)
  if (!isFinite(left) || left < ridesNeeded) {
    return {
      reason: 'no_tokens', button: true,
      message: `${name}, I'd book this for you right away, but this trip needs ${tokenLabel(ridesNeeded)} and you have ${tokenLabel(left)} left.\nYou can top up anytime here.`,
    }
  }
  // KM — refused when the ride is longer than the km left (AK, 28 Oct: option A,
  // the old rule with its 5 km allowance, because the distance is an estimate).
  // Only applied when we know the distance AND the member's package carries km.
  if (kmNeeded != null && isFinite(kmNeeded) && kmNeeded > 0) {
    const kmLeft = Math.max(0, Number(sub.km_remaining ?? 0))
    if (kmNeeded > kmLeft + KM_TOLERANCE && await planHasKmPool(sub)) {
      return {
        reason: 'no_km', button: true,
        message: `${name}, this trip is about ${Math.round(kmNeeded)} km and you have ${kmLeft} km left.\nYou can top up anytime here.`,
      }
    }
  }
  return null
}


// B3 (AK, 1 Nov): Commute Flex — weekdays are for the commute; the refusal is CODE's, never the AI's.
const dubaiYmdOf = (d: Date): string => new Date(d.getTime() + 4 * 3600_000).toISOString().slice(0, 10)
function dayBlockResult(b: { reason: string; message: string }, booking: boolean): string {
  return JSON.stringify({
    ...(booking ? { error: `NOT_BOOKED — ${b.reason}` } : {}),
    blocked: true, reason: b.reason, customer_message: b.message,
    instruction: `${booking ? 'The trip was NOT booked.' : 'Do NOT send a card and do NOT book.'} Tell the subscriber EXACTLY this, in their language, and nothing more: "${b.message}"`,
  })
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
        // B1: tokens. rides_remaining is kept equal to tokens_remaining by the DB trigger.
        const tokNow = tokenNumber(Number((sub as any).tokens_remaining ?? sub.rides_remaining ?? 0))
        return JSON.stringify({ tokens_remaining: tokNow, km_remaining: sub.km_remaining, package_id: sub.package_id, say_it_as: `${tokNow} tokens + ${sub.km_remaining ?? 0} km`, note: '1 trip = 1 token, each stop on the way = 0.5 token; each token comes with 20 km; a trip longer than the km left is declined by the code' })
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
            customer_button: planBlockEarly.button ? TOPUP_BUTTON : undefined,
            instruction: `The trip was NOT booked. Tell the subscriber EXACTLY this, in their language, and nothing more: "${planBlockEarly.message}"`,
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

        // B3: Commute Flex — no on-demand ride on a weekday (or before the package starts)
        {
          const dayBlock = await commuteDayBlock(input.subscriber_id, [dubaiYmdOf(scheduledFor)])
          if (dayBlock) { console.warn(`🚫 Commute day rule (booking): ${dayBlock.reason} for ${input.subscriber_id}`); return dayBlockResult(dayBlock, true) }
        }
        // Validate: must be in the future, within 365 days (D11a: the card's Confirm within 5 min keeps the card's time)
        const validationError = validateBookingTime(scheduledFor, { cardAt: input.card_created_at ? new Date(input.card_created_at) : null })
        if (validationError) {
          return JSON.stringify({ error: validationError })
        }

        // ── STORE WAYPOINTS — server-side, zero AI dependency ──────
        // Priority 1: cache_id from resolve_addresses (100% accurate — Google called once)
        // Priority 2: re-resolve from scratch (fallback if cache expired or missing)

        let structuredWaypoints: Array<{ type: string; address: string; lat?: number; lng?: number; v?: number;
          place_name?: string; tag?: string; place_id?: string; access_point_id?: string; access_point_name?: string }>
        // Card-only copy (RETURNED to the caller, never stored): includes place_name
        // + seq so a green confirmed card built from a typed-"yes" booking matches
        // the button (tap-Confirm) card exactly. Does NOT change what is stored in
        // bookings.waypoints — purely an extra field on the JSON result.
        let cardWaypoints: Array<{ seq: number; type: string; address: string; v?: number; place_name?: string; tag?: string; access_point_name?: string; lat?: number; lng?: number }> = []
        let preEstimatedKm: number | null = null   // distance measured before the address cache is consumed
        let cacheToConsume: string | null = null   // deleted only once the ride is allowed
        let cachedEntries: ResolvedEntry[] = []    // Build 6: kept for the door log below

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
                error: `NOT_BOOKED — the address "${bad.input}" has no map location, so this trip cannot be booked or routed. Ask the subscriber to share a WhatsApp location pin (📍), a Google Maps link, or a screenshot for it, then resolve_addresses again. Do NOT tell the subscriber it is booked.`,
              })
            }

            // SAME-PLACE GUARD — same rule as preview_booking, applied to the
            // path that writes a REAL ride (typed "yes", Confirm button, any
            // other caller). Cache is NOT consumed, so a corrected retry works.
            if (isSamePlaceRide(cached)) {
              console.warn(`🚫 Same-place trip refused (booking): "${cached[0]?.resolved}" for ${input.subscriber_id}`)
              trace.event({ stage: 'net', name: 'same_place_refused', payload: { where: 'create_booking', address: cached[0]?.resolved ?? null } })
              return JSON.stringify({
                error: 'NOT_BOOKED — same_place',
                blocked: true,
                customer_message: SAME_PLACE_MESSAGE,
                instruction: `The trip was NOT booked: the pickup and the drop-off are the same place, so one of them is wrong. Ask the subscriber EXACTLY this, in their language, and nothing more: "${SAME_PLACE_MESSAGE}"`,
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
                error: `ALREADY_BOOKED — this exact trip is already booked (${dup.ref}). Do NOT create a duplicate. Tell the subscriber it is already booked.`,
              })
            }

            // Build 6: the stored waypoint also carries the Google name, the
            // customer's tag and the chosen door (id + printed name), so the
            // green card, the driver app and the tracking page all read the
            // same door. Extra JSON keys; nothing that reads waypoints breaks.
            structuredWaypoints = cached.map((entry, i) => ({
              type:    i === 0 ? 'pickup' : i === cached.length - 1 ? 'destination' : 'stop',
              address: entry.resolved,
              lat:     entry.lat,
              lng:     entry.lng,
              v:       6,
              place_name:        entry.place_name,
              tag:               entry.tag,
              place_id:          entry.place_id,
              access_point_id:   entry.access_point_id,
              access_point_name: entry.access_point_name,
            }))
            cardWaypoints = cached.map((entry, i) => ({
              seq:        i,
              type:       i === 0 ? 'pickup' : i === cached.length - 1 ? 'destination' : 'stop',
              address:    entry.resolved,
              v:          6,
              place_name: entry.place_name,
              tag:        entry.tag,
              access_point_name: entry.access_point_name,
              lat:        entry.lat,
              lng:        entry.lng,
            }))
            cachedEntries = cached
            // Distance for the km arm of the gate.
            preEstimatedKm = await estimateTripKm(cached)
            // The cache is consumed only once the ride is actually allowed —
            // see below. A refusal must not also destroy the addresses, or a
            // second tap on the card would say "addresses expired".
            cacheToConsume = input.cache_id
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
        // Exact cost known now (stops AND distance) — re-check before writing.
        const estimatedKm = preEstimatedKm ?? await estimateTripKm(structuredWaypoints)
        const planBlock = await checkPlanAllows(sub, ridesDeclared, estimatedKm)
        if (planBlock) {
          console.warn(`🚫 Plan gate (booking, ${ridesDeclared} trips): ${planBlock.reason} for ${input.subscriber_id}`)
          return JSON.stringify({
            error: `NOT_BOOKED — ${planBlock.reason}`,
            blocked: true,
            customer_message: planBlock.message,
            customer_button: planBlock.button ? TOPUP_BUTTON : undefined,
            instruction: `The trip was NOT booked. Tell the subscriber EXACTLY this, in their language, and nothing more: "${planBlock.message}"`,
          })
        }
        // Gozy Business 0.3 — access checked again right before the trip is written (card may be old)
        {
          const pk = structuredWaypoints.find(w => w.type === 'pickup') as any
          const dr = structuredWaypoints.find(w => w.type === 'destination') as any
          const accessBk = await businessAccessBlock(input.subscriber_id, {
            pickupAt: scheduledFor,
            pickup: pk ? { lat: pk.lat, lng: pk.lng, address: pk.address } : undefined,
            dropoff: dr ? { lat: dr.lat, lng: dr.lng, address: dr.address } : undefined,
          })
          if (accessBk) {
            return JSON.stringify({
              error: `NOT_BOOKED — ${accessBk.reason}`, blocked: true, customer_message: accessBk.message,
              instruction: `The trip was NOT booked. Tell the user EXACTLY this, in their language, and nothing more: "${accessBk.message}"`,
            })
          }
        }

        // Allowed — now consume the one-use address cache (prevents replay).
        if (cacheToConsume) await deleteResolution(cacheToConsume)
        const [booking] = await db.insert(bookings).values({
          subscriber_id: input.subscriber_id,
          waypoints: structuredWaypoints,
          slot_code: input.slot_code ?? null,
          scheduled_for: scheduledFor,
          status: 'scheduled',
          tracking_token,
          rides_declared: ridesDeclared.toString(),
        }).returning()

        // Record what we thought the ride would be, so the estimate can be
        // compared with the real driven km at completion (ride_km). Written
        // separately and defensively: a missing column must never cost a booking.
        if (estimatedKm != null) {
          try {
            await db.execute(sql`
              update bookings set estimated_km = ${estimatedKm} where id = ${booking.id}::uuid`)
          } catch (e: any) {
            console.warn('[km] could not store the estimate:', e?.message)
          }
        }

        // Build 6 — remember which door was used, so next time at this place
        // the same door comes first ("last time"). Best-effort.
        for (const w of structuredWaypoints) {
          if (!w.place_id) continue
          const cachedEntry = cachedEntries.find(e => e.place_id === w.place_id && e.access_point_id === w.access_point_id)
          await logDoorChoice({
            bookingId: booking.id, subscriberId: input.subscriber_id, placeId: w.place_id,
            accessPointId: w.access_point_id ?? null, use: cachedEntry?.access_point_use ?? (w.type === 'destination' ? 'dropoff' : 'pickup'),
            how: cachedEntry?.access_point_how ?? 'default', customerText: cachedEntry?.input ?? null,
          })
        }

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

        // Build 28 — ring the main driver NOW instead of waiting for the
        // engine's 10-second poll. Fire-and-forget: not awaited, every error
        // swallowed, so the customer's WhatsApp reply is never slowed or
        // broken by dispatch. Every booking made here is on-demand (A): no
        // group_ref, no booking_type — S/RS rows are inserted by the
        // reconciler with their main driver already set. startAdhocOffer
        // re-reads the trip and does nothing if it already has a driver.
        void import('./dispatch/assignment-engine')
          .then(m => m.startAdhocOffer(booking.id))
          .catch(() => {})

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
        // P1 (AK, 30 Oct 2026) — the AI can NEVER cancel. This only sends the
        // quote card (code decides the charge); the ride is cancelled by the
        // customer's [Yes, cancel] tap or a typed yes, handled by code.
        // A ref is looked up ONLY among the rides of the customer we are
        // talking to (the phone wins over any model-supplied id).
        let ownerId: string | null = null
        if (phone) {
          try {
            const digits = phone.replace(/\+/g, '').replace(/\s/g, '')
            const [me] = await db.select({ id: subscribers.id }).from(subscribers).where(eq(subscribers.phone, digits))
            const [me2] = me ? [me] : await db.select({ id: subscribers.id }).from(subscribers).where(eq(subscribers.phone, `+${digits}`))
            if (me2?.id) ownerId = me2.id
          } catch { /* no owner → refused below */ }
        }
        if (!ownerId || !phone) return JSON.stringify({ success: false, error: 'Only the customer can cancel their own trip.', booking_id: input.booking_id })
        const bid = await resolveBookingId(input.booking_id, ownerId)
        if (!bid) return JSON.stringify({ success: false, error: `Trip "${input.booking_id}" not found. Use the ref from get_my_bookings (e.g. A6889).`, booking_id: input.booking_id })
        const [bk] = await db.select({ group_ref: bookings.group_ref }).from(bookings).where(eq(bookings.id, bid))
        if (bk?.group_ref && String(bk.group_ref).toUpperCase().startsWith('RS')) {
          // A commute ride → the plan question (skip wording, commute rule).
          const { handlePlanRequest } = await import('./planActions')
          await handlePlanRequest(phone, { action: 'skip', ride_ref: bid })
        } else {
          const { sendCancelQuote } = await import('./preBookingButtons')
          await sendCancelQuote(ownerId, phone, bid)
        }
        return JSON.stringify({ sent: true, __card_sent: true, cancelled: false,
          instruction: 'NOTHING is cancelled. The customer got a card with the charge and Yes / Keep buttons. Write nothing.' })
      }

      case 'plan_request': {
        if (!phone) return JSON.stringify({ success: false, error: 'No customer on this chat.' })
        const { handlePlanRequest } = await import('./planActions')
        const r = await handlePlanRequest(phone, {
          action: input.action, date_from: input.date_from, date_to: input.date_to,
          part: input.part, ride_ref: input.ride_ref, request_text: input.request_text,
        })
        if (!r.sent) return JSON.stringify({ success: false, error: r.note, changed: false })
        return JSON.stringify({ sent: true, __card_sent: true, changed: false, note: r.note,
          instruction: 'The reply was already sent by code. NOTHING is skipped or cancelled until the customer taps Yes. Write nothing.' })
      }

      case 'ride_in_progress': {
        if (!phone) return JSON.stringify({ success: false, error: 'No customer on this chat.' })
        const { refuseRunningCommuteRide } = await import('./tripChat/journey')
        const r = await refuseRunningCommuteRide(phone, String(input.request_text ?? ''))
        if (!r.sent) return JSON.stringify({ success: false, sent: false, error: 'NO_COMMUTE_RIDE_IN_PROGRESS — no commute trip of this customer is under way right now, so NOTHING was sent. Answer the customer yourself as usual (cancel_booking / plan_request for a trip that has not started).' })
        return JSON.stringify({ sent: true, __card_sent: true, changed: false,
          instruction: 'The fixed answer was already sent by code. Nothing was changed or cancelled. Write nothing.' })
      }

      case 'trigger_topup_prompt': {
        // This tool sends NOTHING. It returns the top-up link as data so the
        // assistant says one clear line itself. (It used to send its own
        // hard-coded "reply TOPUP" message about km — nothing handled TOPUP,
        // and the assistant then also claimed a link had been sent.)
        const [sub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!sub) return JSON.stringify({ error: 'Subscriber not found' })
        console.warn(`[topup] requested by subscriber=${sub.id} phone=${sub.phone} tokens_left=${sub.rides_remaining ?? 0}`)
        trace.event({ stage: 'net', name: 'topup_requested', payload: { subscriber_id: sub.id, tokens_left: sub.rides_remaining ?? 0 } })
        // B4: token packs (gozy.ai/topup) only top up a RUNNING package; an ended one is renewed on gozy.ai/start
        const dubaiYmd = new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10)
        const expYmd = sub.package_expiry ? String(sub.package_expiry).slice(0, 10) : ''
        const running = sub.status === 'active' && !!expYmd && expYmd >= dubaiYmd
        return JSON.stringify({
          message_sent: false,
          topup_url: running ? TOKENS_URL : RENEW_URL,
          tokens_url: TOKENS_URL,
          tokens_remaining: sub.rides_remaining ?? 0,
          package_expiry: sub.package_expiry ?? null,
          instruction:
            `Nothing has been sent to the subscriber. Do NOT say a link was sent, and do NOT say the top-up is done. ` +
            `Reply with ONE short message, in their language: ${PACKS_LIVE && running ? `a 5 or 10 token pack is here: ${TOKENS_URL}` : `their package has ended — they can renew here with their gozy ID: ${RENEW_URL}`} ` +
            `and you'll book their trip as soon as it's ${running ? 'added' : 'active'}.`,
        })
      }

      case 'connect_to_driver': {
        return await connectToDriver(phone)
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
        // "Where is my car?" (AK, 11 Oct): ONE fixed reply, sent by code — the AI
        // never writes its own answer here, so it can never claim a link "will
        // come" after the 15-minute message already went out.
        if (phone) {
          // Called twice in one turn (or a quick repeat) → sent once.
          const k = phone.replace(/\D/g, ''), now = Date.now()
          if (now - (whereSentAt.get(k) ?? 0) < 20_000) {
            return JSON.stringify({ sent: true, __card_sent: true, instruction: 'The reply was already sent. Write nothing.' })
          }
          try {
            whereSentAt.set(k, now)
            if (whereSentAt.size > 5000) whereSentAt.clear()
            await sendWhatsAppMessage(phone, WHERE_IS_MY_CAR)
            return JSON.stringify({ sent: true, __card_sent: true, instruction: 'The reply was already sent. Write nothing.' })
          } catch (e: any) {
            whereSentAt.delete(k)
            console.warn('[generate_tracking_link] send failed, AI will send the text:', e?.message)
          }
        }
        return JSON.stringify({ sent: false, instruction: `Reply with exactly this text and nothing else: ${WHERE_IS_MY_CAR}` })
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
            SELECT id, booking_ref, status,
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
          // a commute ride the customer cancelled a moment ago on the check-in card (inside the 5-minute Undo) is already cancelled for them
          let _held: string[] = []
          try { const { heldRideIds } = await import('./planActions'); _held = await heldRideIds(_sid) } catch { /* nothing hidden */ }
          const rows = ((Array.isArray(_raw) ? _raw : []) as Array<{
            id?: string; booking_ref: string; status: string; scheduled_for: string | Date; pickup: string; dropoff: string
          }>).filter(x => !_held.includes(String(x.id ?? '')))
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
              ? 'The subscriber has NO upcoming trips booked. Tell them nothing is booked and offer to book one. Do NOT invent a trip.'
              : 'These are the subscriber\'s real upcoming trips. Answer their question using ONLY this list — do not create or re-book anything.',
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
        const query = String(input.query ?? '').trim()
        if (!query) return JSON.stringify({ found: false, message: 'Place not found — ask subscriber to type the full address' })
        // Same search and the same exactness rules as booking (AK, 13 Oct 2026):
        // an area, a road, several branches or a place outside Dubai is NOT found.
        const r = await googlePlaceLookup(query, query, mapsKey, phone)
        if (r.issue) {
          return JSON.stringify({
            found: false, reason: r.issue, google_found: r.issue_found,
            message: r.issue === 'outside_dubai'
              ? `Outside Dubai — we serve Dubai only. Tell the customer: "${OUTSIDE_DUBAI_TEXT.replace(/\n/g, ' ')}"`
              : r.issue === 'branches'
                ? `Several places are called "${query}" — ask which one (the area or the mall it is in), or ask for a location pin 📍. Do not pick one yourself and never name a branch Google did not give.`
                : r.issue === 'street'
                  ? `Not exact — Google could only GUESS this street address; do not repeat the guess. Ask the customer for a location pin 📍 (or the building name / a Google Maps link), ${roleEnding('')}`
                  : `Not exact — Google only knows "${r.issue_found ?? query}" as a big ${r.issue === 'road' ? 'road' : 'area'}. Ask the customer for the building name, a location pin 📍 or a Google Maps link, ${roleEnding('')}`,
          })
        }
        if (r.lat == null || r.lng == null) {
          return JSON.stringify({ found: false, message: 'Place not found — ask subscriber to type the full address' })
        }
        return JSON.stringify({
          found:    true,
          ...(r.place_name ? { name: r.place_name } : {}),   // Google's place name — pass it as place_name when saving
          address:  r.resolved,                  // always use this full address in bookings — never use a short name
          lat:      r.lat,
          lng:      r.lng,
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
          place_name: (p as any).place_name ?? undefined,
          address_text: p.address_text,
          lat: p.lat,
          lng: p.lng,
          last_used_at: p.last_used_at,
        }))})
      }

      case 'escalate_to_ops': {
        // A ride ref (A6889) is accepted as booking_id; unknown → no booking link, never a failed escalation.
        const escBid = input.booking_id ? await resolveBookingId(input.booking_id, input.subscriber_id ?? null) : null
        const [incident] = await db.insert(incidents).values({
          type: input.type,
          level: input.level,
          title: input.title,
          subscriber_id: input.subscriber_id,
          driver_id: input.driver_id ?? null,
          booking_id: escBid,
          status: 'open',
        }).returning()
        // Build 5b — the dashboard row alone reached nobody (23 Sep: the customer
        // was told "our team will sort it" and no human knew). Message ops too.
        try {
          const [who] = input.subscriber_id
            ? await db.select({ name: subscribers.name }).from(subscribers).where(eq(subscribers.id, input.subscriber_id))
            : [undefined]
          let ref = 'no trip'
          if (escBid) {
            const res = await db.execute(sql`select booking_ref from bookings where id = ${escBid}::uuid limit 1`)
            const r = (res as any).rows?.[0] ?? (res as any)[0]
            ref = r?.booking_ref ? String(r.booking_ref) : escBid.slice(0, 8)
          } else if (input.booking_id) {
            ref = String(input.booking_id).slice(0, 20)   // unknown ref as the model typed it
          }
          void sendOpsAlert(`Customer needs help (level ${input.level ?? '-'})`, ref, `${who?.name ?? 'customer'}: ${String(input.title ?? '').slice(0, 120)}`)
        } catch (e: any) { console.warn('[escalate_to_ops] alert failed:', e?.message) }
        return JSON.stringify({ success: true, incident_id: incident.id, message: 'Incident created — ops team notified' })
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
        // A20 (AK, 13 Oct) — one name = one place: "home address", "my home", "house" → home.
        const _rawLabel = String(input.label ?? '').toLowerCase().trim()
        const _plain = plainLabel(_rawLabel) || _rawLabel
        // A new row keeps the customer's own spelling ("mom's house"); only "my/the"
        // and a trailing "address" go, and everyday synonyms become one label.
        const _asTyped = _rawLabel.replace(/^(my|the|our|his|her)\s+/, '').replace(/\s+(address|place|location|spot)$/, '').trim() || _rawLabel
        input.label = LABEL_SYNONYMS[_plain] ?? _asTyped
        // A19 (AK, 13 Oct) — the map numbers must be the customer's own pin / link /
        // list choice or a Google result (customer_pins), or one of his saved places —
        // never numbers the AI typed. The stored EXACT numbers are used.
        let _oldPlaces: Array<{ label: string | null; lat: any; lng: any }> = []
        try {
          _oldPlaces = await db.select({ label: subscriber_places.label, lat: subscriber_places.lat, lng: subscriber_places.lng })
            .from(subscriber_places).where(eq(subscriber_places.subscriber_id, input.subscriber_id))
        } catch (_) { _oldPlaces = [] }
        if (phone) {
          const _t = await trustedPointNear(phone, Number(input.lat), Number(input.lng),
            _oldPlaces.filter(p => p.lat != null && p.lng != null).map(p => ({ lat: Number(p.lat), lng: Number(p.lng) })))
          if (_t === null) {
            trace.event({ stage: 'net', name: 'save_point_not_from_customer', ok: false, payload: { lat: input.lat, lng: input.lng } })
            return JSON.stringify({ error: 'NOT_SAVED — these map numbers are not from a pin, a link or a search result. Call search_place for the place (or ask the customer for a location pin 📍), then save with exactly the lat/lng it returns. Never write map numbers yourself.' })
          }
          if (_t !== 'db_error') { input.lat = _t.lat; input.lng = _t.lng }
        }
        // AK 9 Nov 2026 — PIN GATE. Where the point came from: the customer (pin / link / list choice) or Google (search).
        const _srcNew = phone ? await pointSourceNear(phone, Number(input.lat), Number(input.lng)) : null
        const _fromCustomer = (src: string | null) => src === 'pin' || src === 'link' || src === 'choice'
        const _pinInfo = phone && _srcNew === 'pin' ? await pinInfoNear(phone, Number(input.lat), Number(input.lng)) : null
        // Dubai only (AK, 13 Oct).
        if (await dubaiCheck(Number(input.lat), Number(input.lng), String(input.address_text ?? ''), process.env.GOOGLE_MAPS_API_KEY ?? '') === 'out') {
          return JSON.stringify({ error: `NOT_SAVED — this place is outside Dubai; we serve Dubai only. Tell the customer: "${OUTSIDE_DUBAI_TEXT.replace(/\n/g, ' ')}"` })
        }
        // REVERSE-GEOCODE ENRICHMENT — upgrade a short pin/link name ("in5 Media")
        // to the full address at those exact coordinates. Coordinates are NOT
        // touched; only the stored text is improved. Full addresses pass through
        // unchanged; any failure keeps the original text. One place = every save
        // path (net, AI, onboarding) gets a consistent full address.
        // AK 9 Nov: a place saved from the customer's PIN takes its address from the pin (WhatsApp's) or from Google at
        // that exact point — never from the AI's words (live: "- Al Khail Rd - Hadaeq …" typed by the AI).
        // Pinned save: the pin's own address → the customer's typed house detail ("Villa 23, Street 5") → Google at the point.
        const _houseDetail = /^\s*\d|\b(villa|flat|apartment|apt|unit|office|floor|bldg|building|tower|house)\s*(?:no\.?|number|#)?\s*[\dA-Z]/i.test(String(input.address_text ?? ''))   // "Villa 23", "Flat 402", "Tower B" — not "Exit 18" / "Al Safa 2"
        // 11 Nov (live 19:53): the pin's stored address was only "AE - Dubai" (a city) and it won over Google's full address →
        // home saved as "AE - Dubai" again. A city-only pin address counts as no address.
        const _cityOnly = (a: string) => a.replace(/\b(dubai|uae|u\.a\.e\.?|ae|united arab emirates|دبي|الإمارات|迪拜)\b|[\s,.–-]/gi, '').length <= 3
        const _pinAddr = _pinInfo?.address && !_cityOnly(String(_pinInfo.address)) ? String(_pinInfo.address) : ''
        let addressToSave = cleanAddressText(await enrichPlaceAddress(
          _srcNew === 'pin' ? (_pinAddr || (_houseDetail ? String(input.address_text ?? '') : '')) : String(input.address_text ?? ''),
          Number(input.lat), Number(input.lng),
          process.env.GOOGLE_MAPS_API_KEY ?? '',
        ))
        // a pin with no address of its own and no Google answer → the AI's text, else the coordinates (never an empty address)
        if (!addressToSave.trim()) addressToSave = cleanAddressText(String(input.address_text ?? '')).trim() || `Pinned location (${Number(input.lat).toFixed(6)}, ${Number(input.lng).toFixed(6)})`
        // Build 6 — the Google name is kept apart from the tag, and when the
        // place has doors the customer's door is saved for each direction
        // (the one they named, else the place default). Best-effort.
        // 28 Sep: when the call brings no name, the code looks it up at the coordinates (rule: address starts with the place name).
        // AK 9 Nov: for a pinned place the name is the pin's own name (else a real building at the point) — never the AI's guess.
        let placeName: string | null = _srcNew === 'pin'
          ? (_pinInfo?.name ?? null)
          : (input.place_name && String(input.place_name).trim()) ? String(input.place_name).trim() : null
        if (!placeName) placeName = await lookupPlaceNameAt(Number(input.lat), Number(input.lng), addressToSave, process.env.GOOGLE_MAPS_API_KEY ?? '')
        // What the reply shows (code net or the AI both copy saved_as): the address starts with the place name, like the cards.
        const savedAs = (placeName && !addressToSave.toLowerCase().startsWith(placeName.toLowerCase())) ? `${placeName}, ${addressToSave}` : addressToSave
        let placeId: string | null = null, pickupApId: string | null = null, dropoffApId: string | null = null
        let catOk = false   // 11 Nov: links are rewritten only when the catalog was really read (never cleared on a DB hiccup)
        try {
          const cat = await loadCatalog()
          catOk = cat.places.length > 0
          const place = matchPlace(cat, { place_name: placeName ?? undefined, resolved: addressToSave, strict: true })
          if (place) {
            placeId = place.id
            // A door is stored only when the customer NAMED one; otherwise the
            // booking-time chain (phrase → last time → default) stays in charge.
            const said = String(input.access_point ?? '')
            const pk = chooseDoor(cat, place, 'pickup',  { raw: said })
            const dr = chooseDoor(cat, place, 'dropoff', { raw: said })
            pickupApId  = pk.how === 'phrase' ? pk.ap?.id ?? null : null
            dropoffApId = dr.how === 'phrase' ? dr.ap?.id ?? null : null
          }
        } catch (e: any) { console.warn('[save_subscriber_place] door step failed (non-fatal):', e?.message) }
        // A20 — the row for this place: the exact label first, else a row whose
        // label means the same ("home address" for home). It is updated, never doubled.
        const allRows = await db.select().from(subscriber_places).where(eq(subscriber_places.subscriber_id, input.subscriber_id))
        // Which row: the plain label ("home address" → "home"), then the exact words,
        // then an everyday synonym ("house" → home) — so a separate "work" and
        // "office" never overwrite each other. An existing row keeps its own label.
        const lbl = (p: any) => String(p.label ?? '').toLowerCase().trim()
        const existingRow: any = allRows.find((p: any) => lbl(p) === _plain)
          ?? allRows.find((p: any) => lbl(p) === _rawLabel)
          ?? allRows.find((p: any) => canonicalLabel(lbl(p)) === canonicalLabel(_rawLabel))
        if (existingRow) input.label = lbl(existingRow)
        if (existingRow && phone) {
          const oLat = Number(existingRow.lat), oLng = Number(existingRow.lng)
          const moved = Number.isFinite(oLat) && Number.isFinite(oLng) && metersBetweenPts(oLat, oLng, Number(input.lat), Number(input.lng)) > 30
          if (moved && !_fromCustomer(_srcNew)) {
            const srcOld = await pointSourceNear(phone, oLat, oLng)
            if (_fromCustomer(srcOld)) {
              // PIN GATE (AK 9 Nov 2026): this place was set by the customer's own pin / link / choice (72 h). A Google
              // search result or the AI's words can't move it (live 14:00: a different school 250 m away was offered).
              trace.event({ stage: 'net', name: 'save_pin_protected', payload: { label: input.label, from: srcOld, attempted: _srcNew ?? 'ai', meters: Math.round(metersBetweenPts(oLat, oLng, Number(input.lat), Number(input.lng))) } })
              return JSON.stringify({ error: `PIN_PROTECTED — the customer's "${input.label}" was set from their own location pin (lat ${oLat}, lng ${oLng}). A search result can't move it. Keep it as it is; if the customer wants another spot, ask them for a new location pin 📍 (or a Google Maps link). Never save a searched place over a pinned one.` })
            }
          }
        }
        if (existingRow) {
          await db
            .update(subscriber_places)
            .set({
              address_text: addressToSave,
              place_type: input.place_type ?? null,
              lat: input.lat?.toString() ?? null,
              lng: input.lng?.toString() ?? null,
              last_used_at: new Date(),
              // Re-saving the same label never wipes what was learned before:
              // a value is written only when this save brings one — except a pinned place that MOVED (> 30 m):
              // its old name is wrong now, so the new name (or none) replaces it.
              ...(placeName ? { place_name: placeName } : (_srcNew === 'pin' && Number.isFinite(Number(existingRow.lat)) && metersBetweenPts(Number(existingRow.lat), Number(existingRow.lng), Number(input.lat), Number(input.lng)) > 30 ? { place_name: null } : {})),
              // 11 Nov: the catalog link and doors are what THIS save finds (strict match) — a stale link from the old
              // loose word match (home → "Dubai Marina Mall", live 11 Nov) is cleared by any re-save.
              // (a link made by the old loose word match is not trusted: no strict match now → the link goes)
              ...(placeId || catOk ? { place_id: placeId, pickup_ap_id: pickupApId, dropoff_ap_id: dropoffApId } : {}),
            })
            .where(eq(subscriber_places.id, existingRow.id))
          // A23 (AK, 13 Oct) — the place moved and a routine / schedule still uses the
          // OLD spot → tell the customer (no ride is changed automatically).
          let routineNotice: string | undefined
          try {
            const oLat = Number(existingRow.lat), oLng = Number(existingRow.lng)
            if (Number.isFinite(oLat) && Number.isFinite(oLng)
                && metersBetweenPts(oLat, oLng, Number(input.lat), Number(input.lng)) > 100
                && await routineUsesPoint(input.subscriber_id, oLat, oLng)) {
              routineNotice = routineNoticeText(input.label, !!(await loadCommuteState(input.subscriber_id))?.planRef)
              trace.event({ stage: 'net', name: 'routine_old_place_notice', payload: { label: input.label } })
            }
          } catch (e: any) { console.warn('[save_subscriber_place] routine check failed (non-fatal):', e?.message) }
          await rememberSaved(phone, input.label, savedAs)
          return JSON.stringify({ success: true, action: 'updated', label: input.label, saved_as: savedAs, place_name: placeName ?? undefined,
            ...(routineNotice ? { routine_notice: routineNotice, instruction: `Also tell the customer exactly: "${routineNotice}"` } : {}) })
        }
        await db.insert(subscriber_places).values({
          subscriber_id: input.subscriber_id,
          label: input.label,
          place_type: input.place_type ?? null,
          address_text: addressToSave,
          lat: input.lat?.toString() ?? null,
          lng: input.lng?.toString() ?? null,
          last_used_at: new Date(),
          place_name: placeName,
          place_id: placeId,
          pickup_ap_id: pickupApId,
          dropoff_ap_id: dropoffApId,
        })
        await rememberSaved(phone, input.label, savedAs)
        return JSON.stringify({ success: true, action: 'created', label: input.label, saved_as: savedAs, place_name: placeName ?? undefined })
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

        // Fix 2 (13 Oct): the shared check — saved places, pins, Google with the
        // exactness rules, and for a chain name the real branches nearest the
        // other place (#7). "Carrefour nearest to my home" → that branch.
        const checked = await checkPlaces(places, saved as any, mapsApiKey, phone)
        const results = checked.map(it => {
          const { resolved, place_name, tag, lat, lng, generic, issue, issue_found } = it.r
          const savedMatch = saved.some(p => p.address_text === resolved)
          const source: 'saved_place' | 'google_places' | 'unresolved' =
            savedMatch ? 'saved_place' :                    // a saved address is ALWAYS resolved,
            resolved === it.base || resolved === it.input ? 'unresolved' :   // even when the AI passed it verbatim
            'google_places'
          // A not-exact answer never counts as resolved, even if its text matched a saved row.
          if (issue) {
            if (it.offered?.length) markOfferedShown(phone, placeWords(it.base), it.refKey ?? '-')
            return { input: it.input, resolved_address: resolved, source: 'unresolved' as const, generic, issue, issue_found, offered: it.offered, ref: it.ref }
          }
          return { input: it.input, resolved_address: resolved, source, place_name, tag, lat, lng, generic, issue: undefined as PlaceIssue | undefined, issue_found: undefined as string | undefined, offered: undefined as OfferedBranch[] | undefined, ref: undefined as string | null | undefined }
        })
        const allResolved0 = results.every(r => r.source !== 'unresolved')
        // #7: every place is known now → the branch lists offered before are done.
        if (allResolved0) clearOffered(phone)
        // Fix 4 — generic words with no saved place (first one drives the fixed reply).
        const genericUnsaved = results.filter(r => r.generic).map(r => r.generic as string)
        // Address fix (13 Oct) — places that are not exact enough (area / road / street /
        // branches / outside Dubai / numbers the customer never sent).
        // #12: one place alone has no known role → neutral words, never "picks you up".
        const roleOf = (i: number) => results.length === 1 ? 'Place' : i === 0 ? 'Pickup' : i === results.length - 1 ? 'Drop-off' : `Stop ${i}`
        const notExact = results
          .map((r, i) => ({ r, i }))
          .filter(x => x.r.issue)
          .map(x => ({ role: roleOf(x.i), words: placeWords(x.r.input), issue: x.r.issue as PlaceIssue, found: x.r.issue_found, branches: x.r.offered, ref: x.r.ref }))
        // #7: no WhatsApp list any more — the AI asks with Google's real branches.
        dropBranchList(phone)

        // ── BUILD 6 — WHICH DOOR ──────────────────────────────────────
        // For every resolved waypoint that is a place with doors (places /
        // access_points tables), pick the door now, in code: the customer's
        // saved door → a door they named → the one they used last time → the
        // place's default. The card prints it in front of the place name and
        // the booking stores it. Never asks; to use another door the customer
        // taps Change and types it ("gate 3"). Any failure here leaves
        // the waypoint door-less — it never blocks a booking.
        const entries: ResolvedEntry[] = results.map(r => ({
          input: r.input, resolved: r.resolved_address, place_name: r.place_name, tag: r.tag,
          lat: r.lat, lng: r.lng, unresolved: r.source === 'unresolved',
        }))
        // #9 (AK, 13 Oct): the customer's OWN words of this message (passed by code,
        // never by the AI) name the entrance too — "Grand Parking" works even when
        // the AI wrote only "Dubai Mall". Exactly like the in-ride change (switchDoor).
        const customerWords = String(input._customer_words ?? '').slice(0, 600)
        const wantsOtherDoor = (/\b(?:another|other|different)\s+(?:entrance|entry|door|gate|parking)\b|\bchange\s+(?:the\s+)?(?:entrance|entry|door|gate|parking)\b/i.test(customerWords))
          && !/\b(same|keep|usual)\b/i.test(customerWords)
        const askEntrance: Array<{ place: string; options: string[] }> = []
        try {
          const cat = await loadCatalog()
          if (cat.places.length) {
            for (let i = 0; i < entries.length; i++) {
              const e = entries[i]
              if (e.unresolved) continue
              const use = useForIndex(i, entries.length)
              const savedRow: any = saved.find(p => p.address_text === e.resolved)
              // A saved place is matched by its stored place_id, else by its Google
              // name / address — never by its label (a label is the customer's
              // word for a home, not a clue about a landmark).
              const place = (savedRow?.place_id ? cat.places.find(p => p.id === savedRow.place_id) : undefined)
                         ?? matchPlace(cat, { raw: savedRow ? undefined : e.input, place_name: e.place_name, resolved: e.resolved, strict: !!savedRow })
              if (!place) continue
              const savedApId: string | null = savedRow ? (use === 'pickup' ? savedRow.pickup_ap_id : savedRow.dropoff_ap_id) ?? null : null
              const lastApId = savedApId ? null : await lastDoorFor(input.subscriber_id, place.id, use)
              const doors = doorsFor(cat, place, use)
              // Only the door's own NAME (or its gate / P / terminal number) counts here, and the
              // words of the trip's OTHER places are taken out first ("from Grand Hyatt to Dubai
              // Mall" never picks "Grand Drive").
              const _ownWords = customerWords && doors.length > 1
                ? entries.reduce((acc, o, k) => {
                    if (k === i) return acc
                    let out = acc
                    // every word of the other place (and its Google name), whole words only
                    for (const w of `${placeWords(o.input)} ${o.place_name ?? ''}`.split(/[^\p{L}\p{N}]+/u).filter(x => x.length >= 2)) {
                      out = out.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^\\p{L}\\p{N}])`, 'giu'), '$1 ')
                    }
                    return out
                  }, customerWords)
                : ''
              const named = _ownWords ? doorNamedBy(doors, _ownWords) : undefined
              const c = named
                ? { place, ap: named, how: 'phrase' as const, options: doors }      // the customer named it → beats the saved / last door
                : chooseDoor(cat, place, use, { raw: e.input, savedApId, lastApId })
              const other = c.options.find(a => a.id !== c.ap?.id)
              if (other && c.options.length > 1) e.door_example = other.name
              // "another entrance" without a name → ask which, with OUR door names only.
              if (!named && wantsOtherDoor && c.options.length > 1) {
                askEntrance.push({ place: e.place_name || place.name, options: c.options.filter(a => a.id !== c.ap?.id).map(a => a.name) })
              }
              e.place_id = place.id
              e.place_code = place.code
              e.access_point_use = use
              e.door_count = c.options.length
              if (!e.place_name) e.place_name = place.name
              if (c.ap) {
                e.access_point_id = c.ap.id
                e.access_point_name = doorLabel(c)      // undefined for a single-door place
                e.access_point_how = c.how
              }
            }
          }
        } catch (e: any) {
          console.warn('[resolve_addresses] door step failed (non-fatal):', e?.message)
        }

        // #9: an entrance question is open → no card from this answer (no cache_id).
        const allResolved = allResolved0 && askEntrance.length === 0
        if (askEntrance.length) trace.event({ stage: 'net', name: 'entrance_ask', payload: { places: askEntrance.map(a => a.place) } })

        // Store in Supabase — survives ECS restarts, 24hr TTL
        // AI passes cache_id to create_booking — cannot affect addresses
        const cache_id = askEntrance.length ? null : await storeResolution(input.subscriber_id, entries)

        // Build a ready-to-send confirmation message for the subscriber
        const withDoor = (e: ResolvedEntry | undefined) => e ? (e.access_point_name ? `${e.access_point_name}, ${e.resolved}` : e.resolved) : '?'
        const pickup = withDoor(entries[0])
        const destination = withDoor(entries[entries.length - 1])
        const stops = entries.slice(1, -1).map(withDoor)
        const stopLines = stops.length > 0 ? stops.map((s,i) => `Stop ${i+1}: ${s}`).join('\n') + '\n' : ''
        // Ride cost computed in CODE (never AI math):
        // base 1.0 + 0.5 per intermediate stop. Destination is NOT a stop.
        const stopCount = stops.length
        const rideCost  = 1.0 + (stopCount * 0.5)
        const costLine  = `\nRide cost: ${rideCost} ${rideCost === 1 ? 'trip' : 'trips'} (base 1.0 + ${stopCount} ${stopCount === 1 ? 'stop' : 'stops'} \u00d7 0.5)`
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
              instruction: `The confirmation (with trip cost) was already sent to the subscriber by the system. Do NOT send any message now. The member confirms on the card — code creates the trip. You have no booking tool.`,
            })
          } catch (_) { /* send failed — fall through to AI fallback */ }
        }
        return JSON.stringify({
          cache_id,
          resolved: entries.map(e => ({
            input: e.input, resolved_address: e.resolved, place_name: e.place_name, tag: e.tag,
            source: e.unresolved ? 'unresolved' : (e.tag ? 'saved_place' : 'google_places'),
            lat: e.lat, lng: e.lng,
            // Build 6 — the door the card will print (only when the place has several).
            access_point: e.access_point_name, door_count: e.door_count,
          })),
          all_resolved: allResolved,
          generic_unsaved: genericUnsaved,
          ...(notExact.length ? { not_exact: notExact.map(x => ({ role: x.role, place: x.words, reason: x.issue, google_found: x.found })) } : {}),
          display_confirmation: allResolved
            ? `Pickup: ${pickup}\n${stopLines}Drop-off: ${destination}\n${costLine}\n\nPlease check these addresses — shall I send you the booking card?`
            : null,
          instruction: askEntrance.length
            ? `The customer asked for ANOTHER ENTRANCE. No card yet. Ask in one short, polite message which entrance they want, offering ONLY these names exactly as written — ${askEntrance.map(a => `${a.place}: ${a.options.join(' · ')}`).join(' — ')}. Never name any other entrance. When they answer, call resolve_addresses again with the same places.`
            : allResolved
            ? `IMPORTANT: Show display_confirmation EXACTLY as written above — do not shorten, paraphrase, or recalculate. The trip cost is already computed; do not change it. The system sends the booking card and the member confirms ON THE CARD — code creates the trip. You have no booking tool; never say the trip is booked.`
            : genericUnsaved.length
              ? `"${genericUnsaved[0]}" is a generic word and the subscriber has no saved place with that name. Reply with EXACTLY this text and nothing else: "${genericAskText(genericUnsaved[0])}". Do NOT guess a place. Do NOT create a booking.`
              : notExact.length
                ? issueInstruction(notExact) + (results.some(r => r.source === 'unresolved' && !r.issue) ? '\nAlso: some other address could not be found at all — ask for a location pin (📍) or a Google Maps link for it in the same message.' : '')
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
        // B3: Commute Flex — no on-demand ride on a weekday (or before the package starts)
        {
          const dayBlock = await commuteDayBlock(input.subscriber_id, [dubaiYmdOf(scheduledFor)])
          if (dayBlock) { console.warn(`🚫 Commute day rule (card): ${dayBlock.reason} for ${input.subscriber_id}`); return dayBlockResult(dayBlock, false) }
        }

        // COORDS INVARIANT (same rule as create_booking) — never send a confirm
        // card for an address with no map location; the Confirm button would turn
        // it into a null-coordinate booking the driver app can't route.
        const badPre = cached.find(e => e.unresolved || e.lat == null || e.lng == null)
        if (badPre) {
          return JSON.stringify({
            error: `NOT_BOOKED — the address "${badPre.input}" has no map location, so no card can be sent. Ask the subscriber to share a WhatsApp location pin (📍), a Google Maps link, or a screenshot for it, then resolve_addresses again. Do NOT tell the subscriber it is booked.`,
          })
        }

        // SAME-PLACE GUARD — pickup and drop-off are the same spot with no stop
        // in between. That is never a real ride; it is what a substituted or
        // guessed address looks like. blocked:true so the caller replaces its
        // draft text with the question below instead of confirming anything.
        if (isSamePlaceRide(cached)) {
          console.warn(`🚫 Same-place trip refused (card): "${cached[0]?.resolved}" for ${input.subscriber_id}`)
          trace.event({ stage: 'net', name: 'same_place_refused', payload: { where: 'preview_booking', address: cached[0]?.resolved ?? null } })
          return JSON.stringify({
            blocked: true,
            reason: 'same_place',
            customer_message: SAME_PLACE_MESSAGE,
            instruction: `Do NOT send a card and do NOT book. The pickup and the drop-off are the same place, which means one of them is wrong. Ask the subscriber EXACTLY this, in their language, and nothing more: "${SAME_PLACE_MESSAGE}"`,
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
            instruction: `The subscriber ALREADY has a trip booked at this time (${dupPre.ref}${dupPre.dest ? ` to ${dupPre.dest}` : ''}). Do NOT send another card. Tell them that trip is already booked and ask if they want a DIFFERENT trip (different time or place) instead.`,
          })
        }

        const waypoints = waypointsFromCache(cached)
        const stopCount = Math.max(0, cached.length - 2)
        const ridesDeclared = 1.0 + stopCount * 0.5

        // Distance of this ride, for the km arm of the gate. null = unknown,
        // which never refuses anyone.
        const preKm = await estimateTripKm(cached)

        // PLAN GATE — before the card. A card the member cannot pay for must
        // never be shown; the honest answer comes instead.
        const [preSub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!preSub) return JSON.stringify({ error: 'Subscriber not found' })
        const preBlock = await checkPlanAllows(preSub, ridesDeclared, preKm)
        if (preBlock) {
          console.warn(`🚫 Plan gate (card): ${preBlock.reason} for ${input.subscriber_id}`)
          return JSON.stringify({
            blocked: true,
            reason: preBlock.reason,
            customer_message: preBlock.message,
            customer_button: preBlock.button ? TOPUP_BUTTON : undefined,
            instruction: `Do NOT send a card and do NOT book. Tell the subscriber EXACTLY this, in their language, and nothing more: "${preBlock.message}"`,
          })
        }
        // Gozy Business 0.3 — the Admin's access settings, checked by code before any card (PA-06)
        const accessPre = await businessAccessBlock(input.subscriber_id, {
          pickupAt: scheduledFor,
          pickup: { lat: cached[0]?.lat, lng: cached[0]?.lng, address: cached[0]?.resolved },
          dropoff: { lat: cached[cached.length - 1]?.lat, lng: cached[cached.length - 1]?.lng, address: cached[cached.length - 1]?.resolved },
        })
        if (accessPre) {
          return JSON.stringify({
            blocked: true, reason: accessPre.reason, customer_message: accessPre.message,
            instruction: `Do NOT send a card and do NOT book. Tell the user EXACTLY this, in their language, and nothing more: "${accessPre.message}"`,
          })
        }

        // TRIP TYPE RULE (AK, 14 Sep 2026) — the DATE decides the type, never
        // the customer's wording. Today is a ride (A); any other day is a
        // schedule (S), even for a single trip. Enforced in CODE because the
        // exact pickup moment is known by now, so the model cannot get it
        // wrong. Deliberately placed AFTER the plan and km checks: the
        // schedule path does not check km, so a future ride is fully checked
        // here before being redirected.
        if (!isTodayRide(scheduledFor)) {
          const schedDate = dubaiYMD(scheduledFor)   // real calendar date, never a day label
          // Take the time from the RESOLVED pickup, not the raw input: that way
          // "in 20 hours" also yields a clock time, and preview_routine needs
          // HH:MM while preview_booking accepts "9:00".
          const d = new Date(scheduledFor.getTime() + 4 * 3600 * 1000)
          const hhmm = `${padTwo(d.getUTCHours())}:${padTwo(d.getUTCMinutes())}`
          console.warn(`📅 Trip type: pickup on ${schedDate} is not today → schedule, not a booking card`)
          return JSON.stringify({
            error: 'NOT_A_TODAY_RIDE',
            use_schedule: true,
            schedule_date: schedDate,
            leg_time: hhmm,
            cache_id: input.cache_id,
            instruction:
              'This pickup is NOT today, so it is a SCHEDULE, not a trip. Do NOT call preview_booking. ' +
              `Call preview_routine instead with kind:"schedule", date:"${schedDate}", and ONE leg ` +
              `{ time: "${hhmm}", cache_id: "${input.cache_id}" }. ` +
              'Do not tell the subscriber anything about this — just send the schedule card.',
          })
        }

        const [sub] = await db.select({ phone: subscribers.phone }).from(subscribers).where(eq(subscribers.id, input.subscriber_id))
        if (!sub?.phone) return JSON.stringify({ error: 'Subscriber phone not found' })

        // Build 6: the card is rendered, stored and sent by one shared function,
        // (one function for the card, shared with any later re-send).
        // #9 (AK, 13 Oct): a place on the card has more than one entrance → the same
        // hint as the in-ride card, under the yellow card.
        const _doorEx = cached.find(c => Number(c.door_count ?? 0) > 1 && c.door_example)
        const bodyHint = _doorEx ? `Other entrance? Tap Change and type it (e.g. "${String(_doorEx.door_example).slice(0, 60)}").` : undefined
        const sent = await sendYellowCard({
          subscriberId: input.subscriber_id, phone: sub.phone, cacheId: input.cache_id,
          waypoints, scheduledFor, ridesDeclared, stopCount, bodyHint,
        })
        if ('error' in sent) return JSON.stringify({ error: sent.error })
        const pending = { id: sent.pendingId }

        return JSON.stringify({
          success: true,
          pending_id: pending.id,
          __card_sent: true,
          instruction: 'The pre-booking card was sent with Confirm / Change / Cancel buttons. Do NOT send any confirmation text now and do NOT ask them to reply YES. Wait for the button tap, which the system handles automatically.',
        })
      }

      case 'plan_commute': {
        if (!phone) return JSON.stringify({ error: 'phone unavailable — cannot send the card' })
        // the subscriber must be the one writing (never trust an id the AI passed) and on Commute Flex
        {
          const own = await commuteOwner(input.subscriber_id, phone)
          if (!own) return JSON.stringify({ error: 'subscriber_id does not belong to this customer — use the CURRENT SUBSCRIBER id.' })
          if (!own.isCommute) return JSON.stringify({ error: 'NOT_COMMUTE — this package has no commute plan. For repeating trips use preview_routine as usual.' })
        }
        // PLAN GATE first (same as every card): a package that allows no ride gets the refusal, no card.
        try {
          const [cSub] = await db.select().from(subscribers).where(eq(subscribers.id, input.subscriber_id))
          const cBlock = cSub ? await checkPlanAllows(cSub, 1.0) : null
          if (cBlock) {
            return JSON.stringify({ blocked: true, reason: cBlock.reason, customer_message: cBlock.message,
              customer_button: cBlock.button ? TOPUP_BUTTON : undefined,
              instruction: `Do NOT set anything up. Tell the subscriber EXACTLY this, in their language, and nothing more: "${cBlock.message}"` })
          }
        } catch (_) { /* never block on a failed read */ }
        // a stop: the ride WITH the stop, from resolve_addresses (read here — code, never the AI, carries addresses)
        const route = async (id: unknown) => (typeof id === 'string' && id.trim()) ? (await getCachedResolution(id.trim()) ?? null) : undefined
        // ONE FORM (AK 10 Nov 2026): the AI sends work hours (first plan) or the whole rides list. The older
        // one-change fields (remove / restore / morning_time / add_ride …) are kept for code and tests only
        // (`_legacy: true`) — the AI's schema no longer has them.
        const legacy = input._legacy === true
        const res = await planCommute({
          subscriber_id: input.subscriber_id,
          work_start: input.work_start, work_finish: input.work_finish,
          rides: Array.isArray(input.rides) ? input.rides : undefined,                       // T12 / one form
          confirm_removal: input.confirm_removal === true,
          permanent: input.permanent === true,
          _customer_words: String(input._customer_words ?? '').slice(0, 900),
          ...(legacy ? {
            days: Array.isArray(input.days) ? input.days : undefined,
            remove: Array.isArray(input.remove) ? input.remove : undefined,
            restore: Array.isArray(input.restore) ? input.restore : undefined,
            morning_time: input.morning_time, evening_time: input.evening_time,
            morning_route: await route(input.morning_route_cache_id), evening_route: await route(input.evening_route_cache_id),
            remove_stop: ['morning', 'evening', 'both'].includes(input.remove_stop) ? input.remove_stop : undefined,
            add_ride: input.add_ride && typeof input.add_ride === 'object' ? input.add_ride : undefined,
            remove_ride: input.remove_ride != null && Number.isFinite(Number(input.remove_ride)) ? Number(input.remove_ride) : undefined,
            ride_time: input.ride_time && typeof input.ride_time === 'object' ? input.ride_time : undefined,
          } : {}),
        }, phone)
        if (res.ok) return JSON.stringify({ success: true, __card_sent: true, note: 'The yellow COMMUTE card is sent with ✅ Confirm / ✏️ Edit. Write NOTHING.' })
        // code already wrote to the customer (a missing place / work times) → the AI stays silent
        if ((res as any).sent) return JSON.stringify({ __template_sent: true, note: res.error })
        return JSON.stringify({ error: res.error })
      }

      case 'change_start_date': {
        if (!phone) return JSON.stringify({ error: 'phone unavailable' })
        if (!(await commuteOwner(input.subscriber_id, phone))) return JSON.stringify({ error: 'subscriber_id does not belong to this customer — use the CURRENT SUBSCRIBER id.' })
        const r = await changeStartDate(input.subscriber_id, phone, String(input.start_date ?? ''))
        return r.sent
          ? JSON.stringify({ __template_sent: true, ok: r.ok, note: `${r.note} — code already replied. Write NOTHING.` })
          : JSON.stringify({ error: r.note })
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
          // Same rule as a single ride (AK, 13 Oct): every place must be exact —
          // a routine with a guessed place repeats the mistake every day.
          const badLeg = cached.find(e => e.unresolved || e.lat == null || e.lng == null)
          if (badLeg) {
            return JSON.stringify({ error: `NOT_EXACT — the place "${badLeg.input}" in the "${leg.time}" trip has no exact map location yet, so no routine card can be made. Ask the customer for the building name, a location pin (📍) or a Google Maps link for it, then resolve_addresses again. Do NOT say the routine is set.` })
          }
          const waypoints = cached.map((entry, i) => ({
            type: i === 0 ? 'pickup' : i === cached.length - 1 ? 'destination' : 'stop',
            address: entry.resolved, place_name: entry.place_name, lat: entry.lat, lng: entry.lng,
            v: 6, tag: entry.tag, place_id: entry.place_id,                             // Build 6
            access_point_id: entry.access_point_id, access_point_name: entry.access_point_name,
          }))
          legs.push({ timeHHMM: leg.time, waypoints })
        }

        // T12 school rule (AK 8 Nov 2026, every package): a weekly ride never starts or ends at a school — a stop only.
        if (kind === 'routine') {
          const { schoolEndLeg } = await import('./commute/plan')
          if (schoolEndLeg(legs)) {
            const { SCHOOL_REFUSAL } = await import('./commute/texts')
            try { const { say } = await import('./commute/send'); await say(phone, SCHOOL_REFUSAL) }
            catch { return JSON.stringify({ error: `SCHOOL_END — a weekly trip can’t start or end at a school (an adult must be in the car). Tell the customer exactly: "${SCHOOL_REFUSAL}"` }) }
            return JSON.stringify({ __template_sent: true, error: 'SCHOOL_END — a weekly trip can’t start or end at a school (an adult must be in the car). Code told the customer. Write nothing.' })
          }
        }
        // B2 + T12: a Commute Flex customer's WEEKDAY rides all live in the one plan (plan_commute) — home ↔ office
        // from the work times, or any rides between saved places ("rides"). Never a separate weekly card.
        if (kind === 'routine') {
          try {
            const weekday = (Array.isArray(input.days_of_week) ? input.days_of_week : []).some((d: any) => Number(d) >= 1 && Number(d) <= 5)
            const cst = weekday ? await loadCommuteState(input.subscriber_id) : null
            const anyDay = cst?.isCommute ? (await commuteRulesFor(input.subscriber_id))?.anyDay === true : false
            if (cst?.isCommute && !anyDay && !cst.planRef) {
              return JSON.stringify({ error: 'COMMUTE_SETUP — a Commute Flex customer\'s weekday trips are their PLAN: use plan_commute (work start / finish times for home ↔ office, or "trips" with saved place names for other trips), not preview_routine.' })
            }
            if (cst?.isCommute && !anyDay && cst.planRef) {
              return JSON.stringify({ error: 'COMMUTE_CHANGE — this customer HAS a weekly plan. Any weekday trip is a change of that plan for NEXT week: use plan_commute with "trips" = the whole plan including this trip (the CURRENT TRIPS are in your context). Not preview_routine.' })
            }
          } catch (_) { /* never block on a failed read */ }
        }
        // B3: Commute Flex — weekdays are for the commute (a one-day schedule on a weekday, or a weekly plan with a weekday)
        {
          const dayBlock = kind === 'schedule'
            ? (typeof input.date === 'string' ? await commuteDayBlock(input.subscriber_id, [input.date]) : null)
            : await commuteRoutineBlock(input.subscriber_id, Array.isArray(input.days_of_week) ? input.days_of_week : [])
          if (dayBlock) { console.warn(`🚫 Commute day rule (${kind}): ${dayBlock.reason} for ${input.subscriber_id}`); return dayBlockResult(dayBlock, false) }
        }

        const spec: ScheduleSpec = {
          kind,
          daysOfWeek: kind === 'routine' ? (Array.isArray(input.days_of_week) ? input.days_of_week : []) : undefined,
          dateYMD: kind === 'schedule' ? input.date : undefined,
          startYMD: kind === 'routine' && typeof input.start_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.start_date) ? input.start_date : undefined,
          legs,
        }
        // T1 (2 Nov 2026): never silently drop a ride. The customer is working on an open
        // card with MORE rides (e.g. 09:00 + 12:00) and did not ask to remove one → refuse
        // and hand the AI the open card's rides, so it sends the card again with ALL of them.
        {
          const dropped = await ridesDropped(input.subscriber_id, spec, String(input._customer_words ?? ''), input.remove_rides === true)
          if (dropped) {
            console.warn(`🧷 T1 keep-all-trips: new ${kind} card has ${spec.legs.length} trip(s), the open card has ${dropped.open.legs.length} — refused`)
            trace.event({ stage: 'net', name: 'keep_all_rides', payload: { open: dropped.open.legs.length, next: spec.legs.length } })
            return JSON.stringify({
              error: 'KEEP_ALL_RIDES',
              open_card: describeCard(dropped.open),
              instruction: `This card would DROP a trip. The customer is changing the open card below and did NOT ask to remove a trip. Call preview_routine again with ALL ${dropped.open.legs.length} trips at their times, changing ONLY what the customer asked (e.g. one entrance or one stop): resolve_addresses once PER TRIP (each trip its own cache_id). Never merge two trips into one. Only if the customer really asked to remove a trip, pass remove_rides: true. Write nothing else.`,
            })
          }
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
            customer_button: rBlock.button ? TOPUP_BUTTON : undefined,
                instruction: `Do NOT send a card and do NOT set anything up. Tell the subscriber EXACTLY this, in their language, and nothing more: "${rBlock.message}"`,
              })
            }
            // Cost of one full week (or the single day for a schedule), stops included.
            const perLeg = legs.map(l => 1.0 + 0.5 * Math.max(0, l.waypoints.length - 2))
            const days = kind === 'routine' ? Math.max(1, Array.isArray(input.days_of_week) ? input.days_of_week.length : 5) : 1
            const total = perLeg.reduce((a, b) => a + b, 0) * days
            const left = Number((rSub as any).tokens_remaining ?? rSub.rides_remaining ?? 0)
            if (total > left) {
              planNote = kind === 'routine'
                ? `Heads up: that's about ${tokenLabel(total)} a week and you have ${tokenLabel(left)} left. I can still set it — or we can do fewer days.`
                : `Heads up: that day comes to ${tokenLabel(total)} and you have ${tokenLabel(left)} left.`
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
          instruction: 'The routine/schedule CONFIRM card was sent with Confirm / Change / Cancel buttons. Do NOT send any confirmation text now and do NOT ask them to reply YES. The Confirm button sets it up automatically.',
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
