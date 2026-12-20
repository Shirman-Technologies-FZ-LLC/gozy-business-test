import Anthropic from '@anthropic-ai/sdk'
import { db } from '@gozy/db'
import { subscribers, pending_bookings, subscriber_places, prospects, packages } from '@gozy/db/schema'   // prospects: fix 6 · packages: prompt update 30 Sep
import { eq, and, sql } from 'drizzle-orm'
import { sendTopUp, tokenNumber } from '../tokens'   // Commute B1: refusals with [Top up tokens]
import { toolDefinitions, executeTool, genericAskText, GENERIC_PLACE_WORDS, googlePlaceLookup, precheckTripPlaces, placeWords, canonicalLabel, pickBranchByWords, MIN_NOTICE_TEXT, noticeClock } from '../tools'   // fix 4 / 4c · fix 2
import { loadConversation, saveToConversation, isMemoLine } from '../conversation'
import { placeNamedIn, NON_LATIN_SCRIPT, _pnorm } from './placeMatch'   // 14 Oct: moved out of this file (shared with bookingThread)
import { bookingThread, simpleTripPlaces, codeTime } from './bookingThread'   // 14 Oct: the booking conversation
export { placeNamedIn } from './placeMatch'
import { getSystemPromptParts } from './systemPrompt'
import { trace } from '../trace'   // request tracing (Build 1b)
import { withModelSwitch } from './model'   // AK 7 Nov: Sonnet 5 switch
import { cardOpenRecently, openCardIsCommute, openScheduleCard, describeCard, resendOpenCard, KEPT_TEXT } from '../openScheduleCard'   // T1 (2 Nov 2026) · D11b
import { sendConfirmedCard } from '../confirmedCard'
import type { AIAdapter } from './types'
import { callName } from '../callName'   // title + first name (11 Oct)
import { businessContextFor } from '../business/brainContext'   // Gozy Business 0.3
import { entranceTurn } from '../entranceChoice'   // fix 3 F3
import { latestCustomerPoint, metersBetween, offeredLists, chosenText, addOfferedPick } from '../addressCheck'   // address fix A12 guard (13 Oct) · fix 2 #7
import { loadState as loadCommuteState, missingPlaces as commuteMissing, currentRidesText as commuteRidesText } from '../commute/plan'   // B2 commute setup · ONE FORM
import { commuteRulesFor, COMMUTE_RULES, ANY_DAY_RULES } from '../commute/rules'   // T2: Commute Flex rules from day one
import { PLACE_SAVED as COMMUTE_PLACE_SAVED, placeAsk as commutePlaceAsk, WORK_TIMES_ASK as COMMUTE_TIMES_ASK, SETUP_ASK_RE as COMMUTE_ASK_RE, EDIT_WRITE as COMMUTE_EDIT_WRITE } from '../commute/texts'   // T9
import { say as commuteSay } from '../commute/send'   // T9: "Home saved ✅" as its own message

// ── A12 GUARD (AK, 13 Oct 2026) ─────────────────────────────────────────
// 14 Sep: the customer sent a pin, the AI passed "DIFC Dubai" instead, and the
// card went 900 m away. If the customer sent a pin / link / list choice in the
// last 15 min and the AI's places don't use it, the ONE place the AI made up
// (no coordinates, not a saved label, not in anything the customer wrote) is
// replaced by that pin. Anything the customer typed is never touched.
const _GUARD_GENERIC = new Set(['dubai','uae','road','street','area','the','and','near','from','mall','city','beach','tower','building','hotel','park','centre','center','old','new',
  'jumeirah','marina','downtown','deira','business','creek','international','silicon','oasis','village','circle','hills','lake','lakes','palm','home','office','pickup','drop','off','dropoff'])
export async function pinGuardPlaces(places: unknown, phone: string, customerText: string, savedLabels: string[],
  opts: { lastCustomerTurns?: string[]; savedPoints?: Array<{ lat: number; lng: number }>; lookup?: (q: string) => Promise<{ lat?: number; lng?: number } | null> } = {}): Promise<string[] | null> {
  if (!Array.isArray(places) || !places.length || places.some(p => typeof p !== 'string')) return null
  // Only the customer's OWN words — not the pin / link lines our code wrote for the AI.
  const ownWords = customerText.split('\n').filter(l => !/^\s*\[(location pin|google maps link|place chosen)\]/i.test(l)).join(' ')
  // Another script (Arabic, Hindi…): the AI translates names — the chat can't vouch word by word. Never guess.
  if (/(?!\p{Script=Latin})\p{L}/u.test(ownWords)) return null
  const pin = await latestCustomerPoint(phone, 15)
  if (!pin) return null
  const near = (a: { lat: number; lng: number }, b: { lat: number; lng: number }, m: number) => metersBetween(a.lat, a.lng, b.lat, b.lng) <= m
  const coordsIn = (p: string) => {
    const m = /(-?\d{1,3}\.\d{3,})\s*[, ]\s*(?:lng\s*[:=]?\s*)?(-?\d{1,3}\.\d{3,})/i.exec(p)
    return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null
  }
  // Only a pin sent in the customer's LAST message(s) — never one from an earlier ride.
  const recent = opts.lastCustomerTurns ?? [customerText]
  if (!recent.some(t => { const c = coordsIn(t); return !!c && near(c, pin, 30) })) return null
  // A pin that is one of his saved places ("save this as home") is not a lost place.
  if ((opts.savedPoints ?? []).some(sp => near(sp, pin, 30))) return null
  // The pin is already used → nothing to do.
  for (const p of places as string[]) {
    const c = coordsIn(p)
    if (c && near(c, pin, 30)) return null
    if (pin.label && p.toLowerCase().includes(pin.label.toLowerCase().slice(0, 25))) return null
  }
  const pn = (v: string) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim()
  const chat = pn(ownWords)
  const labels = new Set(savedLabels.map(l => pn(l).replace(/^(my|the|our) /, '')))
  const madeUp = (places as string[]).filter(p => {
    if (coordsIn(p)) return false
    const n = pn(p).replace(/^(my|the|our) /, '')
    if (!n || labels.has(n) || GENERIC_PLACE_WORDS.has(n)) return false
    if (chat.includes(n)) return false
    const toks = n.split(' ').filter(w => w.length >= 4 && !_GUARD_GENERIC.has(w))
    return !toks.some(w => chat.includes(w))
  })
  if (madeUp.length !== 1) return null
  // Only when the AI's place is right next to the pin (the 14 Sep pattern: 900 m) —
  // a far place ("Mall of the Emirates" for "moe") is a real destination, left alone.
  if (opts.lookup) {
    const g = await opts.lookup(madeUp[0])
    if (!g || g.lat == null || g.lng == null || !near({ lat: g.lat, lng: g.lng }, pin, 3000)) return null
  }
  const out = (places as string[]).map(p => p === madeUp[0]
    ? `[Location pin] ${pin.label || 'Pinned location'} (lat: ${pin.lat}, lng: ${pin.lng})`
    : p)
  trace.event({ stage: 'net', name: 'pin_guard_used', payload: { replaced: madeUp[0].slice(0, 80), pin: [pin.lat, pin.lng] } })
  console.warn(`📍 A12 guard: the AI wrote "${madeUp[0]}" but the customer sent a pin — using the pin`)
  return out
}

// Every messages.create is recorded (tokens, cost, duration) — the call itself is untouched.
const client = withModelSwitch(trace.wrapAnthropic(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })))   // Sonnet 5 switch (ai/model.ts)

// Fix 6 — non-members (texts locked by AK, 30 Sep 2026). Code sends these; the model never sees a non-member.
// First contact → WELCOME, and the number is saved to `prospects` (the waitlist table) with
// source 'whatsapp' / state 'contacted'. Every later message before activation → NOT_YET.
export const NON_MEMBER_WELCOME =
  'Hi 👋 Welcome to gozy — go easy, habibi. So glad you found us.\n' +
  'Your personal driver, on subscription — driver and car included, but headache no have.\n' +
  'Have an invitation code? You\'re welcome to join at gozy.ai. If not, please join the waitlist there and our team will happily reach out 🚗\n' +
  'Already a member? Just send the activation message from your welcome page and I\'ll take it from there.'
export const NON_MEMBER_NOT_YET =
  'Thank you for writing 🙏 I start working for you the moment your membership is active. ' +
  'With an invitation code, please join at gozy.ai — without one, join the waitlist there and our team will be in touch soon 🚗'

// ── T8 (AK, 8 Nov 2026): understanding the customer's words ─────────────────
/** "work" / "workplace" / "my work" / "job" = office · "house" = home (canonicalLabel + job). */
export function placeWordKey(s: string): string {
  const c = canonicalLabel(s)
  return c === 'job' || c === 'my job' ? 'office' : c
}
/** "I don't go to work", "don't need a ride", "not working Friday" — not a ride request (the AI answers). */
export const NOT_A_RIDE_RE = /\b(?:don'?t|dont|do not|doesn'?t|does not|didn'?t|did not|won'?t|will not|not|never|no longer)\s+(?:go|going|goes|need|needing|work|working|commute|commuting|come|coming)\b/i
// Words that never name ONE place on their own ("Marina", "Dubai", "Business Bay").
const AREA_WORDS = new Set(['dubai', 'uae', 'marina', 'downtown', 'business', 'bay', 'jumeirah', 'palm', 'city', 'mall', 'tower', 'towers',
  'hills', 'park', 'village', 'the', 'al', 'el', 'street', 'st', 'road', 'rd', 'area', 'centre', 'center', 'district', 'jlt', 'jbr', 'jvc',
  'barsha', 'deira', 'silicon', 'oasis', 'creek', 'international', 'sports', 'motor', 'media', 'internet', 'knowledge', 'production',
  'my', 'our', 'to', 'from', 'near', 'building', 'office', 'home', 'house', 'work', 'school', 'gym'])
const nameWords = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
/**
 * "in5" → the saved place whose NAME (or address) starts with those words — "office = in5 Tech".
 * Only a distinctive word counts (never "Marina" / "Dubai" alone), and only when exactly ONE saved place fits.
 */
export function savedPlaceByName(words: string, saved: Array<{ label: string | null; place_name?: string | null; address_text?: string | null }>): string | null {
  const w = nameWords(words).filter((t, i) => !(i === 0 && (t === 'my' || t === 'the')))
  if (!w.length || !w.some(t => t.length >= 2 && !AREA_WORDS.has(t))) return null
  const fits = saved.filter(p => p.label && [p.place_name, String(p.address_text ?? '').split(/\s[-–—]\s|,/)[0]].some(c => {
    const cw = nameWords(c)
    return cw.length >= w.length && w.every((t, i) => cw[i] === t)
  }))
  return fits.length === 1 ? String(fits[0].label) : null
}

async function savedLabelSet(subscriberId: string): Promise<Set<string>> {
  return (await savedPlaceInfo(subscriberId)).labels
}
async function savedPlaceInfo(subscriberId: string): Promise<{ labels: Set<string>; addr: Map<string, string> }> {
  const labels = new Set<string>(), addr = new Map<string, string>()
  try {
    const rows = await db.select({ label: subscriber_places.label, address_text: subscriber_places.address_text }).from(subscriber_places).where(eq(subscriber_places.subscriber_id, subscriberId))
    for (const r of rows as Array<{ label: string | null; address_text: string | null }>) {
      const l = canonicalLabel(String(r.label ?? ''))
      if (l) { labels.add(l); if (r.address_text) addr.set(l, String(r.address_text)) }
    }
  } catch (_) { /* no labels → only the words */ }
  return { labels, addr }
}


// ── DETERMINISTIC BOOKING-INTENT CLASSIFIER ──────────────────────────────
// The "understanding" step (Option 1): a small, focused call whose ONLY job is
// to turn the customer's words into a clean structured plan. It CANNOT chat —
// tool_choice forces it to return the plan. Code (not the AI) then decides what
// to do with it. This replaces the fragile keyword guard (looksLikeGroupSetup)
// that missed "make a schedule" because it wasn't spelled "setting up a schedule".
//
// Returns { kind, date?, days_of_week?, start_date?, legs:[{time,pickup,dropoff}],
//           complete } or null (call skipped / failed → caller falls back to the
// old keyword guard, so a classifier hiccup never blocks a message).
type BookingIntent = {
  kind: 'single' | 'schedule' | 'routine' | 'other'
  date?: string
  days_of_week?: number[]
  start_date?: string
  legs?: Array<{ time: string; pickup: string; dropoff: string }>
  stops?: string[]   // fix 3b (14 Oct): single only — places BETWEEN pickup and drop-off
  complete?: boolean
}

function buildDateReference(): string {
  const DOW = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
  const dubaiNow = new Date(Date.now() + 4 * 3600 * 1000)
  let ref = 'DATE REFERENCE (Dubai — resolve "this Sunday"/"tomorrow"/weekday to one of these EXACT dates; never calculate yourself):'
  for (let i = 0; i < 10; i++) {
    const d = new Date(dubaiNow.getTime() + i * 24 * 3600 * 1000)
    const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`
    const tag = i === 0 ? '  (today)' : i === 1 ? '  (tomorrow)' : ''
    ref += `\n- ${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} -> ${ymd}${tag}`
  }
  return ref
}

async function classifyBookingIntent(text: string, history: any[]): Promise<BookingIntent | null> {
  try {
    const convo = history.slice(-12).map((m: any) => {   // 14 Oct: memo lines already removed from this view
      const who = m.role === 'assistant' ? 'Gozy' : 'Customer'
      const content = typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) ? m.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join(' ')
        : ''
      const t = content.trim()
      return t ? `${who}: ${t}` : ''
    }).filter(Boolean).join('\n')

    const CLASSIFY_TOOL = {
      name: 'submit_intent',
      description: 'Return the structured booking intent for the LATEST customer request.',
      input_schema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['single','schedule','routine','other'],
            description: 'single = ONE trip on one day — INCLUDING a multi-stop trip that visits several places in one outing ("go to A then B then C then home"). schedule = SEPARATE trips at DIFFERENT times on one named day. routine = trips that REPEAT (every day / weekday / Mon-Fri / etc). other = not a booking request.' },
          date: { type: 'string', description: 'schedule only. The single day as YYYY-MM-DD resolved from the DATE REFERENCE. Empty if unknown.' },
          days_of_week: { type: 'array', items: { type: 'number' }, description: 'routine only. Weekdays it repeats: 0=Sun..6=Sat. Weekdays/workdays = [1,2,3,4,5].' },
          start_date: { type: 'string', description: 'routine only. Start day as YYYY-MM-DD if the customer said one, else empty.' },
          legs: { type: 'array', description: 'Every trip, in order.', items: { type: 'object', properties: {
            time: { type: 'string', description: '24-hour HH:MM. If a time is ambiguous (no am/pm and you truly cannot tell 4am vs 4pm), still give your best guess but set complete=false.' },
            pickup: { type: 'string', description: 'Exactly as the customer refers to it. Keep saved-place words like "home" and "office" VERBATIM — do not expand them. Never expand abbreviations (T3, DXB, MOE, JBR) — copy them exactly. NEVER invent a place the customer did not name.' },
            dropoff: { type: 'string', description: 'Exactly as the customer refers to it. Keep "home"/"office" verbatim. Never expand abbreviations; never invent a place the customer did not name.' },
          }, required: ['time','pickup','dropoff'] } },
          stops: { type: 'array', items: { type: 'string' }, description: 'single only. The places visited BETWEEN the pickup and the drop-off of a multi-stop trip, in order, exactly as the customer wrote them. [] when the trip goes straight from pickup to drop-off.' },
          complete: { type: 'boolean', description: 'true ONLY if every leg has a clear time + pickup + dropoff, the day (schedule) or days (routine) are known, and no place still needs the customer to clarify/confirm. Otherwise false.' },
        },
        required: ['kind','legs','complete'],
      },
    }

    const sys = `You classify a Gozy (Dubai ride service) customer's LATEST message about booking. Return ONLY via submit_intent — never write prose.
Judge by MEANING, not keywords: "make a schedule", "plan my Sunday", "8am home to office, 12 office to X..." = schedule; "every weekday", "each morning" = routine; a single one-off trip = single.
MULTI-STOP IS SINGLE. One outing that leaves at ONE time and visits several places in a row — "pick me up at 8, go to A then B then C then home" — is a SINGLE multi-stop ride (kind:"single"), NOT a schedule. Return ONE leg: pickup = the FIRST place, dropoff = the LAST place. The tell: a SCHEDULE gives a DIFFERENT time for each trip ("8am home→office, 12pm office→mall"); a MULTI-STOP trip has ONE pickup time and chains the places with "then".
"Book the same again" / "the same booking I just told you" / "same as before" = the customer wants the trip discussed just above booked again: kind:"single" with that trip's places and time (from the conversation). That IS a request, not an acknowledgement.
CRITICAL — SCOPE TO THE LATEST MESSAGE. Only classify what the LATEST customer message is asking for. If the latest message is NOT itself making or changing a trip request — a greeting, "thanks", "ok", "cool", "yes"/"no" on its own, an acknowledgement, or a reply that does not add a new trip — return kind:"other", legs:[], complete:false. Do NOT restate or re-emit a plan that was already discussed earlier in the conversation just because it appears in the history. A plan already turned into a card is DONE — do not return it again.
${buildDateReference()}`

    const resp = await client.messages.create({
      model:       'claude-sonnet-4-6',
      max_tokens:  700,
      system:      sys,
      tools:       [CLASSIFY_TOOL] as any,
      tool_choice: { type: 'tool', name: 'submit_intent' } as any,
      messages:    [{ role: 'user' as const, content: `Conversation so far:\n${convo || '(none)'}\n\nLatest customer message: ${text || '(none)'}\n\nClassify the latest booking intent.` }],
    })
    const use = resp.content.find((b: any) => b.type === 'tool_use' && b.name === 'submit_intent') as any
    if (!use?.input) return null
    console.log('🧭 Intent classifier:', JSON.stringify(use.input))
    trace.event({ stage: 'classifier', name: String(use.input?.kind ?? 'other'), payload: use.input })
    return use.input as BookingIntent
  } catch (e: any) {
    console.error('[classifyBookingIntent] failed (fallback to keyword guard):', e?.message)
    return null
  }
}

// ── DUPLICATE-SCHEDULE GUARD ─────────────────────────────────────────────
// Prevents the code-builder from sending a SECOND identical schedule/routine
// card — the loop risk (a stray "thanks"/"yes" re-firing the plan) and, worse,
// stacking a new card on an already-confirmed routine (which, if confirmed
// again, would DOUBLE-book the whole routine every week). A plan is "the same"
// if its kind + day(s) + set of trip times match one already pending or just
// confirmed for this subscriber. A genuine modification (different time/day/leg
// count) has a different signature, so it still gets a fresh card.
// Fail-open: any DB error returns false (never blocks a legitimate first card).
function planSignature(kind: string, whenKey: string, times: string[]): string {
  return `${kind}|${whenKey}|${[...times].sort().join(',')}`
}

async function scheduleAlreadyLive(
  subscriberId: string,
  kind: string,
  whenKey: string,
  times: string[],
): Promise<boolean> {
  try {
    const sig = planSignature(kind, whenKey, times)
    const res = await db.execute(sql`
      SELECT spec FROM pending_schedules
      WHERE subscriber_id = ${subscriberId}::uuid
        AND status NOT IN ('cancelled', 'superseded')
        AND created_at > NOW() - INTERVAL '30 minutes'
      ORDER BY created_at DESC
      LIMIT 20`)
    const rows = (res as any).rows ?? (Array.isArray(res) ? res : [])
    for (const r of rows) {
      let spec: any = r.spec
      if (typeof spec === 'string') { try { spec = JSON.parse(spec) } catch { spec = null } }
      if (!spec) continue
      const sTimes: string[] = Array.isArray(spec.legs) ? spec.legs.map((l: any) => l.timeHHMM) : []
      const sWhen = spec.kind === 'schedule'
        ? (spec.dateYMD ?? '')
        : [...(spec.daysOfWeek ?? [])].sort((a: number, b: number) => a - b).join('-')
      if (planSignature(spec.kind, sWhen, sTimes) === sig) return true
    }
    return false
  } catch (_) {
    return false
  }
}

// Does this subscriber have a card WAITING to be confirmed right now? Used by
// the stray-affirmation guard: a bare "yes"/"ok" AFTER a ride is already
// confirmed (no card waiting) must NOT re-book. If a card IS waiting, "yes"
// legitimately confirms it. Fail-safe: on any DB error return TRUE (never block
// a possibly-legitimate confirmation — the duplicate guard still stops doubles).
async function hasAwaitingConfirmation(subscriberId: string): Promise<boolean> {
  try {
    const a = await db.execute(sql`
      SELECT 1 FROM pending_bookings
      WHERE subscriber_id = ${subscriberId}::uuid AND status = 'awaiting_confirmation' LIMIT 1`)
    if (((a as any).rows ?? (Array.isArray(a) ? a : [])).length) return true
    const b = await db.execute(sql`
      SELECT 1 FROM pending_schedules
      WHERE subscriber_id = ${subscriberId}::uuid AND status = 'awaiting_confirmation' LIMIT 1`)
    return ((b as any).rows ?? (Array.isArray(b) ? b : [])).length > 0
  } catch (_) {
    return true
  }
}

export class ClaudeAdapter implements AIAdapter {
  async handleMessage(
    phone:     string,
    text:      string,
    image?:    { base64: string; mimeType: string },
    document?: { base64: string; mimeType: string },
  ): Promise<string> {
    const { conversationId, history } = await loadConversation(phone)
    const [sub] = await db.select().from(subscribers).where(eq(subscribers.phone, phone))
    trace.setSubscriber(sub?.id, phone)

    // ── FIX 6 (30 Sep 2026) — NON-MEMBERS GET A FIXED REPLY, THE MODEL NEVER RUNS ──
    // Live 30 Sep: a stranger's "hi" got a long sales pitch with out-of-date prices.
    // Activation messages never reach here (index.ts routes them first), so a new
    // member who activates is unaffected. Nothing is booked, no AI call, no cost.
    if (!sub) {
      let known = true
      try {
        const bare = phone.replace(/\D/g, '')
        const [row] = await db.select({ id: prospects.id }).from(prospects)
          .where(sql`${prospects.phone} = ${bare} or ${prospects.phone} = ${'+' + bare}`).limit(1)
        known = !!row
        if (!known) {
          await db.insert(prospects).values({
            phone: bare, source: 'whatsapp', state: 'contacted',
            notes: `Wrote on WhatsApp: ${String(text ?? '').slice(0, 120)}`,
          } as any)
        }
      } catch (e: any) {
        console.warn('[non-member] prospects read/insert failed:', e?.message)
        known = true   // on any DB trouble send the short line, never a second welcome
      }
      const reply = known ? NON_MEMBER_NOT_YET : NON_MEMBER_WELCOME
      trace.event({ stage: 'net', name: 'non_member', payload: { reply: known ? 'not_yet' : 'welcome' } })
      try { await saveToConversation(phone, conversationId, 'user', text, 'inbound') } catch (_) {}
      try { await saveToConversation(phone, conversationId, 'assistant', reply, 'outbound') } catch (_) {}
      return reply
    }

    // PROMPT CACHING — the system prompt is sent as TWO blocks:
    //   1. the static rules (SYSTEM_PROMPT_BASE) — identical on every call →
    //      marked cache_control so Anthropic serves it from cache (~10% of the
    //      input price, faster). Cached ~5 min, refreshed on every hit.
    //   2. everything that changes per call — live Dubai date/time, the current
    //      subscriber, saved places, date reference, tool rules — uncached.
    // Content is unchanged; only the ORDER differs from before (static rules
    // first, live context second). See sysBlocks() below.
    const { staticText: sysStatic, dynamicText: sysDynamic } = getSystemPromptParts()
    let systemWithContext = sysDynamic
    let _commuteSetup = false      // B2: Commute Flex member without a plan → the routine routers stay off
    let _commuteHadBoth = false    // B2: home AND office were already saved before this message
    let _commuteCardWaiting = false  // B2: a commute card is waiting for ✅ Confirm
    let _commuteMissing: string[] = []
    let _commutePlan = false       // B3: Commute Flex member WITH a commute plan → changes go to plan_commute (next week)
    let _ridesText: string | null = null   // ONE FORM: the customer's current rides, as the AI sees them (null = none / not readable)
    const sysBlocks = () => ([
      { type: 'text', text: sysStatic, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: systemWithContext },
    ])
    // Gozy Business 0.3: a company user gets the Business context instead of the B2C subscriber blocks
    const _bizContext = sub ? await businessContextFor(sub.id) : null
    if (sub && _bizContext) {
      systemWithContext += _bizContext
    }
    if (sub && !_bizContext) {
      systemWithContext += `\n\nCURRENT SUBSCRIBER:
- Name: ${sub.name}
- Call them: ${callName(sub.name, sub.title)}   ← always address the customer exactly like this (title + first name). Never the title alone.
- Status: ${sub.status}
- Package ID: ${sub.package_id ?? 'not set'}
- Balance: ${tokenNumber(Number((sub as any).tokens_remaining ?? sub.rides_remaining ?? 0))} tokens + ${sub.km_remaining ?? 0} km   ← say it exactly like this ("21 tokens + 283 km"). 1 ride = 1 token, each stop on the way = 0.5 token; each token comes with 20 km.
- Gozy ID: ${(sub as any).member_ref ? String((sub as any).member_ref) : 'not assigned'}   ← the customer's gozy ID. When they ask for their ID, give THIS one.
- Subscriber ID: ${sub.id}   ← internal database id for tool calls ONLY. NEVER show it to the customer.`

      // SAVED PLACES — read the customer's saved places from the DB on EVERY
      // message, label AND address. The address is here so the model can always
      // RECOGNISE the place and never claim it is missing; it still passes the
      // LABEL to resolve_addresses, which returns the stored address with its
      // coordinates. The card is always built from resolve_addresses, never
      // from this list. Best-effort; never blocks.
      try {
        // Labels AND addresses. Handing over only the labels meant the model had
        // to call resolve_addresses to learn anything; when it skipped that step
        // it had nothing in front of it and told the customer "I don't have your
        // home" — with home sitting in the database (AK, 12 Sep). The address is
        // here so the place is always RECOGNISED; resolve_addresses still runs
        // before any card, so the card is still built from verified data.
        const places = await db.select({ label: subscriber_places.label, address_text: subscriber_places.address_text, place_name: subscriber_places.place_name })
          .from(subscriber_places)
          .where(eq(subscriber_places.subscriber_id, sub.id))
        const rows = places.filter(p => p.label)
        if (rows.length) {
          const short = (a: string | null) => {
            const t = (a ?? '').trim()
            return t.length > 90 ? t.slice(0, 90) + '…' : t
          }
          systemWithContext += `\n\nSAVED PLACES — this customer has these saved, with the address already known:\n`
            + rows.map(p => {
                // T8: the place NAME too ("office = in5 Tech — …"), so "in5" is recognised as the office
                const nm = String(p.place_name ?? '').trim()
                const addr = short(p.address_text)
                return `- ${p.label} = ${nm && !addr.toLowerCase().startsWith(nm.toLowerCase()) ? `${nm} — ${addr || '(address on file)'}` : (addr || '(address on file)')}`
              }).join('\n')
            + `\n\nRULES FOR SAVED PLACES:\n`
            + `1. The addresses above are shown so you RECOGNISE each place. They may be shortened. ALWAYS pass the LABEL (the part before "="), never the address text, to resolve_addresses.\n`
            + `2. When the customer refers to one of these — in ANY language, and in their own shorter words ("school" for "ferzin school", "go home", "خذني إلى البيت", "домой") — it IS that place. Pass its label, spelled EXACTLY as listed.\n`
            + `3. NEVER say a place is not saved, and NEVER ask for its address again, when its label is in this list. You still call resolve_addresses with the label — this list is for recognising the place, never for answering with an address or building a card.\n`
            + `4. Only ask for an address when they name a place that is NOT in this list.\n`
            + `5. A public place (a mall, hotel, school, clinic, airport, restaurant, tower) that is NOT in this list is NOT one of these saved places, even if it sits in the same district — pass the name the customer said and let the search find it.\n`
            + `6. A saved place's NAME (the words right after "=") means that place too: when the list says "office = in5 Tech — …", "in5" or "in5 tech" IS the office — pass "office", never a search for in5. "work", "my work", "workplace" and "job" mean the office; "house" means home.`   // T8
        } else {
          systemWithContext += `\n\nSAVED PLACES: none on file — ask for the address when the customer names a place, then offer to save it.`
        }
      } catch (e: any) {
        // The read failed — say NOTHING about places rather than claiming none
        // exist. Silence lets the model ask naturally; a false "nothing saved"
        // makes it tell a member with a saved home that it has no home.
        console.warn('[claude] saved-places context load failed:', e?.message)
        systemWithContext += `\n\nSAVED PLACES: could not be read just now. Do NOT tell the customer they have nothing saved — if they name a place, pass it to resolve_addresses and let the lookup decide.`
      }

      // OPEN SCHEDULE CARD (T1, 2 Nov 2026) — the card the customer is working on right now
      // (sent or changed in the last 30 min, not confirmed/cancelled), ride by ride, so a
      // change touches only what the customer asked and no ride is merged or lost.
      try {
        const _open = await openScheduleCard(sub.id)
        if (_open) {
          systemWithContext += `\n\nOPEN SCHEDULE CARD — the customer is working on this card right now. Nothing is booked until they tap Confirm.\n`
            + describeCard(_open.spec)
            + `\n\nRULES FOR THE OPEN CARD:\n`
            + `1. A change (an entrance, a time, a stop, a place) changes ONLY that part of THAT ride. Every other ride keeps its time and places.\n`
            + `2. To show the change, call preview_routine with ALL the rides above (resolve_addresses once PER RIDE, each ride its own cache_id). Never merge two rides into one. Never leave a ride out unless the customer asked to remove it (then remove_rides: true).\n`
            + `3. A question about the card (which entrances, what time, which ride) is ANSWERED in words first. Send the new card only after the customer has chosen.\n`
            + `4. If the customer says the card is wrong, read it back from this list and ask what to change.`
        }
      } catch (e: any) { console.warn('[claude] open schedule card context failed:', e?.message) }

      // CURRENT PACKAGES (Commute B1, 28 Oct 2026) — name · tokens · seats, read
      // live from the `packages` table (the same source as the website). Only
      // token packages are listed (the old rides/km rows stay in the table until
      // the website moves, B4). NO PRICE, ever: the prompt says prices are at gozy.ai.
      try {
        const pres: any = await db.execute(sql`
          select name, tokens, seats, price_aed from packages
           where is_active = true and tokens is not null and tokens > 0
           order by price_aed, tokens`)
        const rows: any[] = pres?.rows ?? (Array.isArray(pres) ? pres : [])   // postgres-js returns an array
        const lines = (rows as any[])
          .map(r => `- ${String(r.name)}: ${Number(r.tokens)} tokens + ${(Number(r.tokens) * 20).toLocaleString('en-US')} km a month${Number(r.seats ?? 1) > 1 ? ` · up to ${Number(r.seats)} people on one account` : ''}`)
        systemWithContext += lines.length
          ? `\n\nCURRENT PACKAGES (live; quote ONLY these, NEVER a price — prices are at gozy.ai). 1 ride = 1 token, each stop on the way = 0.5 token; each token comes with 20 km. Extra tokens come in packs of 5 and 10 at gozy.ai:\n${lines.join('\n')}`
          : `\n\nCURRENT PACKAGES: none listed right now — say the current packages are at gozy.ai. Never invent tokens or a price.`
      } catch (e: any) {
        console.warn('[claude] packages context load failed:', e?.message)
        systemWithContext += `\n\nCURRENT PACKAGES: could not be read just now — say the current packages are at gozy.ai. Never invent tokens or a price.`
      }

      // T2 (AK, 2 Nov 2026): the Commute Flex rules — EVERY Commute Flex member, from day one
      // (with or without a commute plan), same source as the code that enforces them (commute/rules.ts).
      // An "any ride, any day" account (subscribers.any_day_rides) gets ANY_DAY_RULES instead.
      const _cfRules = await commuteRulesFor(sub.id)
      if (_cfRules) systemWithContext += `\n\n${_cfRules.anyDay ? ANY_DAY_RULES : COMMUTE_RULES}`

      // B2 COMMUTE SETUP (AK 29–30 Oct 2026): a Commute Flex member with no commute plan yet.
      // The commute plan is made ONLY by plan_commute (code picks the slots and sends the card).
      try {
        const cst = await loadCommuteState(sub.id)
        if (cst?.isCommute && (cst.planRef || cst.pending)) { try { _ridesText = await commuteRidesText(cst) } catch (e: any) { console.warn('[claude] current rides not read:', e?.message) } }
        if (cst?.isCommute && !cst.planRef) {
          _commuteSetup = true
          _commuteHadBoth = !!cst.home && !!cst.office
          _commuteCardWaiting = !!cst.pending
          const miss = commuteMissing(cst)
          _commuteMissing = miss
          systemWithContext += `\n\nCOMMUTE SETUP (Commute Flex, no commute plan yet):
- Home: ${cst.home ? 'saved' : 'MISSING'} · Office: ${cst.office ? 'saved' : 'MISSING'} · commute card waiting for Confirm: ${cst.pending ? 'YES' : 'no'}
- EVERY weekday ride of this member is part of ONE weekly plan, set ONLY with plan_commute. NEVER preview_routine for a weekday ride.
- Work times ("I start at 9 and finish at 6", "9 to 6", a voice note) → plan_commute with work_start / work_finish (24-hour HH:MM). These are WORK times, not pickup times: code picks the pickup slots (home → office, office → home).
- ONE FORM: the plan is a LIST OF RIDES — every ride = pickup time · from → stops → to (SAVED place names: home, office, school, gym …) · its days. The customer writes their rides ("7:45 home to school then office, 3:45 office to school then home", "7:30 PM home to gym Mon and Wed") → plan_commute with "rides" = the whole list. Rides may differ by day ("school stop Mon–Thu, Friday no school" = one ride Mon–Thu with the stop + one ride Fri without, same time). Any places, any number of rides. A place that is not saved → ask for it (a place name, an address or a location pin), save it with save_subscriber_place, then call plan_commute again with the same rides. A school is only ever a STOP (never from / to): code refuses and tells the customer.
- "You choose", "up to you", "whatever works", "your choice" about the times → NEVER say you can't pick: if their work start and finish times are already in this chat → plan_commute with them (code picks the best pickup times); if not → ask exactly: "Sure 😊 Just tell me when you start and finish work, and I'll pick the best pickup times for you."   ← T8
${miss.length ? `- ${miss.join(' and ')} missing → ONLY when the customer talks about the commute / work times ("set up my commute plan"): call plan_commute — code asks for ONE place at a time (${miss[0]} first). When they send it, save it with save_subscriber_place (label "${miss[0]}") as usual, then write NOTHING: code says it is saved and asks the next step. Call plan_commute again only when they give their work times. Other requests (a ride, a question) follow the ${_cfRules?.anyDay ? 'ANY-DAY ACCOUNT' : 'COMMUTE FLEX RULES'} above.` : ''}
${cst.pending ? `- A commute card is waiting. CURRENT RIDES (the card):
${_ridesText ?? '(none)'}
- Any change ("no Wednesdays", "no Friday evening", "pick me up at 7:30", "earlier", a stop, a new home/office, "add a ride …", "remove the gym ride") → plan_commute with "rides" = the WHOLE list after the change: copy every unchanged ride exactly, change only what they asked (after save_subscriber_place for a new place). Never send only the changed ride. "Confirm" → tell them to tap ✅ Confirm on the card.` : ''}
- "Change my start date to …" → change_start_date. After plan_commute / change_start_date write NOTHING: code replies.`
        } else if (cst?.isCommute && cst.planRef) {
          // B3 (AK, 1 Nov): the weekly cycle
          _commutePlan = true
          _commuteCardWaiting = !!cst.pending
          systemWithContext += `\n\nCOMMUTE PLAN (Commute Flex, plan ${cst.planRef}):
${_cfRules?.anyDay ? '- ANY-DAY ACCOUNT: other rides on any day, booked as usual (see above). A ride with a place and a time ("pick me up from school at 3 PM") is a NEW on-demand ride → resolve_addresses + preview_booking. plan_request "change_ride" only when they speak of their commute ride / their plan.' : '- Mon–Fri are for the commute. Another ride on a weekday is refused by CODE: use the booking tools as usual and code answers. Saturday, Sunday and public holidays: book as usual.'}
- CURRENT RIDES (the plan; ONE FORM — the plan is this list, every ride = time · from → stops → to · days):
${_ridesText ?? '(could not be read — use plan_request action "my_plan")'}
- ONE PLAN (AK 20 Nov) — there are two different requests; decide from the customer's words which one it is:
  1. NOT COMING on some days or dates ("no Wednesday next week", "cancel my ride tomorrow", "I'm away 8–12 Dec", working from home on Friday, sick, a holiday) → the plan does NOT change: plan_request action "skip" with the dates (part "morning" / "evening" when it is only one ride). Code asks and cancels those rides. NEVER plan_commute for this — no yellow card.
  2. A REAL change of the plan, for good ("from now on", "every week", "I no longer work Wednesdays", a new pickup time, a stop, a new home / office, one more ride, a ride removed) → plan_commute (next line). It starts next week and stays until they change it again.
  Not clear whether it is for some dates only or for good (just "no Wednesday") → ask ONE short question first, e.g. "Only this coming Wednesday, or every Wednesday from now on?"
- A real change of the plan (a pickup time, "earlier"/"later", days, a stop, a new home/office, one more ride, a ride removed, a stop on some days only) starts NEXT week — this week never changes: call plan_commute with "rides" = the WHOLE list after the change — copy every unchanged ride exactly (same time, places, days), change only what they asked. Never send only the changed ride. Rides may differ by day: "school stop Mon–Thu, not Friday" = the morning ride Mon–Thu with the stop + a second ride Fri without the stop, same time. A new place → ask + save_subscriber_place first, then the list. A school is only a STOP, never from / to (code refuses). Code sends the yellow card for next week.
- "Earlier" / "later" for a ride = the earlier / later time shown next to that ride → send the list with that time at once. Never ask "what time?" when they said earlier or later; ask only when no time fits.
- A day off with no ride named ("no Wednesday", "Friday off") = that day off EVERY ride of the plan, not one ride.
- A ride or a day the customer did NOT ask to remove must stay in the list; code refuses a list that drops one (RIDE_DROPPED) — then resend the full list, or confirm_removal: true only when they clearly asked. A day taken off the list is off FOR GOOD (ONE PLAN). A day shown as "off next week only" in the CURRENT RIDES is a day whose rides they cancelled: keep the list's days as shown and it comes back by itself the week after — only when they say these are their days from now on ("I now work Mon–Thu", "every week") add permanent: true. A ride marked OFF next week stays out of the list unless they want it back.
- "You choose", "up to you", "whatever works", "your choice" about the times → NEVER say you can't pick: if their work start and finish times are already in this chat → plan_commute with them (code picks the best pickup times); if not → ask exactly: "Sure 😊 Just tell me when you start and finish work, and I'll pick the best pickup times for you."   ← T8
${cst.pending ? `- A commute card is waiting for ✅ Confirm (the CURRENT RIDES above are that card). Each change → plan_commute with the whole list again. "Confirm" → tell them to tap ✅ Confirm on the card.` : ''}
- Skip or cancel COMMUTE rides, "when is my next ride" → plan_request. "My rides tomorrow" → plan_request action "day_rides"; "my plan" → plan_request action "my_plan". A single weekend / holiday on-demand ride is cancelled with cancel_booking as usual.
- After plan_commute / plan_request write NOTHING: code replies. Never say the plan is changed or set: only the ✅ Confirm tap (or Sunday 6 PM) sets it.`
        }
      } catch (e: any) { console.warn('[claude] commute state read failed:', e?.message) }

      // AK 20 Nov (review 3.7): a COMMUTE ride that is under way. The AI decides, code answers: no word patterns.
      // The fact is read on every message; the tool re-checks it before the fixed line goes out.
      try {
        const { runningCommuteRide } = await import('../tripChat/journey')
        const _run = await runningCommuteRide(phone)
        if (_run) {
          systemWithContext += `\n\nCOMMUTE RIDE IN PROGRESS — the customer is in commute ride ${_run.ref || '(no ref)'} RIGHT NOW: started ${_run.started || 'a moment ago'}${_run.route ? `, ${_run.route}` : ''}.
- A commute ride that has started cannot be changed or cancelled. When the customer asks — in ANY words, any language, typed or by voice — to change or cancel THIS ride (another drop-off or address, a stop on the way, "drop me at …", "take me to … instead", another route or entrance, "stop the ride", "end the ride here", "cancel this ride", "cancel") → call ride_in_progress ONCE and write NOTHING: code sends the fixed answer. Never use cancel_booking, plan_request, resolve_addresses or preview_booking for THIS ride.
- Everything else is answered as usual, NEVER with that tool: a question (where are we, how long, who is the driver, the price), another ride or another day ("cancel tomorrow", "no ride on Friday", "book a ride on Saturday"), a change of the plan from next week, a problem with the driver or the car, something forgotten in the car, thanks or small talk.
- Not sure whether they mean THIS ride or another one → ask one short question first.`
        }
      } catch (e: any) { console.warn('[claude] running commute ride not read:', e?.message) }
    }
    // (Non-members never reach the model — see FIX 6 above.)

    // 11 Nov (live 13:52): gozy asked "Which *gym*?", the customer sent the link, the AI asked "Shall I save this as Gym?".
    // The last gozy line was that ask → what comes now IS that place: save it at once, no question.
    {
      const lastGozy = [...history].reverse().find((m: any) => m?.role === 'assistant' && typeof m?.content === 'string' && !isMemoLine(m))
      const mAsk = /^Which \*([^*]+)\*\? Send me the name, the address or a location pin/.exec(String(lastGozy?.content ?? ''))
      // not when the reply is a question, a "never mind" or a cancel — then it is not the place
      const _notPlace = /^\s*(?:no|nope|never ?mind|forget|wait|hold|cancel|how|what|why|where|when|do you|can you|is it)\b|\?\s*$/i.test((text || '').trim())
      if (mAsk && sub && !_notPlace && !image) {
        const what = mAsk[1] === 'airport and terminal' ? 'airport' : mAsk[1] === 'workplace' ? 'office' : mAsk[1]
        systemWithContext += `\n\nLAST ASK: gozy asked for the customer's ${what}. What they send now (a name, an address, a Google Maps link or a pin) IS their ${what}: save it with save_subscriber_place (label "${what}") right away — never ask "shall I save this?" — then continue what they asked for before (the plan change / the ride). A chain with several branches ("Fitness First") → the branch question as usual, then save the branch. A different request instead of a place → not the ${what}; answer it.`
      }
    }

    // DATE REFERENCE — exact upcoming Dubai dates so the AI never miscalculates
    // a weekday ("Monday" → the wrong date). Dubai = UTC+4, no DST. The AI must
    // use these EXACT dates for start_date / schedule date, never its own math.
    {
      const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
      const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
      const dubaiNow = new Date(Date.now() + 4 * 3600 * 1000)
      let dateRef = `\n\nDATE REFERENCE (Dubai — use these EXACT dates for any weekday, "tomorrow", or "next <day>"; do NOT calculate dates yourself):`
      for (let i = 0; i < 10; i++) {
        const d = new Date(dubaiNow.getTime() + i * 24 * 3600 * 1000)
        const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
        const tag = i === 0 ? '  (today)' : i === 1 ? '  (tomorrow)' : ''
        dateRef += `\n- ${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} → ${ymd}${tag}`
      }
      systemWithContext += dateRef
    }

    await saveToConversation(phone, conversationId, 'user', text, 'inbound')

    // Tool reminder — injected into system context on every call
    // Ensures Claude always calls tools rather than simulating them
    systemWithContext += `

TOOL USAGE RULES — MANDATORY:
You have access to tools. You MUST call them — never simulate their results.
You have NO booking tool. A ride is created only by code, when the member confirms the yellow card (Confirm button or a typed yes). Resolve the addresses; the system sends the card. NEVER write "Booked" or claim a ride is booked — the green card is the confirmation.
When checking balance: call check_subscriber_balance tool.
When saving a place: call save_subscriber_place tool.
When escalating: call escalate_to_ops tool.
Subscriber ID for all tool calls: ${sub?.id ?? 'unknown'}`

    // #7 (fix 2): the branches offered to this customer in the last 20 minutes —
    // so "1" / "the second one" / "the nearest" picks that EXACT branch.
    const _offered = offeredLists(phone)
    if (_offered.length) {
      systemWithContext += `\n\nBRANCHES YOU OFFERED THIS CUSTOMER (real Google places, in the order you showed them):\n` +
        _offered.slice(0, 2).map(l => `"${l.words}": ` + l.branches.map((b, i) => `${i + 1}. ${b.name}${b.area ? ` — ${b.area}` : ''} → pass "${chosenText(b)}"`).join(' | ')).join('\n') +
        `\nIf the customer picks one of these (number, name, "the nearest" = 1), call resolve_addresses with that exact "[Place chosen] …" text in place of that place, with the other places of the trip. Never write the map numbers to the customer, never name any other branch.`
    }

    // Build user message — include image or document if provided
    let userContent: any = image
      ? [
          { type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.base64 } },
          { type: 'text', text: text || 'What address or location is shown in this image?' },
        ]
      : document
      ? [
          { type: 'document', source: { type: 'base64', media_type: document.mimeType, data: document.base64 } },
          { type: 'text', text: text || 'Please extract any event, location, date, time, or address from this document relevant to planning a ride.' },
        ]
      : text

    // ── HISTORY MUST BE VALID FOR THE API ────────────────────
    // Anthropic requires the first message to be from the user and the roles
    // to alternate. Until now only the webhook wrote history (always user,
    // then assistant), so it was valid by construction. Messages sent on a
    // timer — the 8pm routine list, which invites a reply of "1" or "3" — are
    // now saved too, and those can leave a run of assistant turns with no user
    // turn between them, or an assistant turn at the very front. Left alone
    // that makes the whole call fail with a 400 and the customer's reply gets
    // NO answer at all. So: drop any leading assistant turns, and merge a run
    // of same-role turns into one. Nothing is lost — the text is kept.
    // ── WHAT THE AI SEES (14 Oct 2026, AK: "Gozy is getting stupid") ──────────────
    // `history` is the whole 72-hour window — hundreds of lines for a busy number, and
    // code's own memory lines ("That ride request is cancelled — nothing is pending") piled
    // up after every Cancel tap. The AI copied them. The AI now gets: the last 30 lines,
    // with only the LATEST memo line kept (so it still knows how the last request ended).
    // `history` itself is unchanged for the code below (last Gozy line, pins, answers).
    const AI_HISTORY_LINES = 30
    const _lastMemoIdx = (() => { for (let i = history.length - 1; i >= 0; i--) if (isMemoLine(history[i])) return i; return -1 })()
    const aiHistory = history.filter((m: any, i: number) => !isMemoLine(m) || i === _lastMemoIdx).slice(-AI_HISTORY_LINES)
    const safeHistory: any[] = []
    for (const m of aiHistory) {
      if (!safeHistory.length && m.role !== 'user') continue            // never start on assistant
      const prev = safeHistory[safeHistory.length - 1]
      if (prev && prev.role === m.role && typeof prev.content === 'string' && typeof m.content === 'string') {
        prev.content = `${prev.content}\n\n${m.content}`               // merge a repeated role
      } else {
        safeHistory.push({ role: m.role, content: m.content })
      }
    }
    // We are about to append a user turn, so history must not END on one
    // either. That happens when a previous reply failed to save. Merge the
    // stranded text into the message we are sending when both are plain text;
    // otherwise drop that one old turn rather than fail the whole call.
    while (safeHistory.length && safeHistory[safeHistory.length - 1].role === 'user') {
      const stranded = safeHistory.pop()
      if (typeof stranded?.content === 'string' && typeof userContent === 'string') {
        userContent = `${stranded.content}\n\n${userContent}` as any
      } else {
        console.warn('[history] dropped a stranded user turn to keep the roles alternating')
      }
    }

    const messages: any[] = [
      ...safeHistory,
      { role: 'user' as const, content: userContent },
    ]

    // ── Fix 3 F3 (AK, 13 Oct 2026) — ANOTHER ENTRANCE: OUR LIST, CHOSEN IN CODE ──
    // "another entrance please" → code sends OUR entrances for the card's place
    // (numbered); "2" / "cinema parking" → code makes the new card (preview_booking,
    // every check as today). The AI never names an entrance itself. Any error → normal flow.
    if (sub && !image && !document) {
      const _ent = await entranceTurn(sub.id, phone, text || '')
      if (_ent.handled) {
        if (_ent.reply) await saveToConversation(phone, conversationId, 'assistant', _ent.reply, 'outbound')
        else if (_ent.memo) await saveToConversation(phone, conversationId, 'assistant', _ent.memo, 'outbound')
        return _ent.reply
      }
      if (_ent.contextNote) systemWithContext += _ent.contextNote
    }

    // ── FIX 4c (29 Sep 2026) — A GENERIC PLACE WORD IN THE CUSTOMER'S OWN WORDS ──
    // Fix 4 catches "school"/"airport" only when the model passes that bare word to
    // resolve_addresses. Live test 19:03: the model asked about the time instead,
    // then passed its own guess "DXB airport" → Google → Terminal 3, never asked.
    // So the check is done here, on the customer's text, BEFORE the model runs:
    // a ride request that names a generic place ("to the airport", "from school",
    // "my office") with nothing saved under that label gets the fixed question and
    // the model does not run this turn. "to dubai airport" / "from citizens school"
    // (a name before the word) are left to the normal flow. Never fires on pins,
    // links, save/cancel messages, or images. Any error → normal flow.
    try {
      const raw = (text || '').trim()
      const isRideAsk = raw.length <= 240 && !image && !document
        && !/\[Location pin\]|\[Google Maps link\]|\[Flight lookup result\]|https?:\/\/|\bsave\b|\b(cancel|cancle|cacel|cacenl|cansel|call\s*off)/i.test(raw)
        && !/^\s*(how|what|when|where|why|which|who|is|are|do|does|did|will|would|should|can i|could i|may i)\b/i.test(raw)   // "how much is a ride to the airport?" is a question — answer it
        && /\b(pick|take|drop|bring|go|going|ride|book|trip|from)\b/i.test(raw)
        && !NOT_A_RIDE_RE.test(raw)   // T8: "I don't go to work on Friday" is not a ride request
      if (isRideAsk && sub) {
        const norm = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim()
        // Punctuation ends a phrase ("to the airport, my flight is at 9") — kept as a break token here only.
        const toks = raw.toLowerCase().replace(/[,.;!?]/g, ' | ').replace(/[^\p{L}\p{N} |]/gu, ' ').replace(/\s+/g, ' ').trim().split(' ')
        const LEAD = new Set(['to', 'from', 'at', 'near', 'up', 'in', 'via'])
        const OWN  = new Set(['the', 'my', 'our'])
        const hits: string[] = []
        for (let i = 0; i < toks.length; i++) {
          if (!GENERIC_PLACE_WORDS.has(toks[i])) continue
          let j = i - 1
          if (j >= 0 && OWN.has(toks[j])) j--
          if (!(j < 0 || LEAD.has(toks[j]))) continue        // a name before the word ("dubai airport") → normal flow
          // …and the word must END its phrase: "mall of the emirates", "airport terminal 3",
          // "hotel Address Downtown", "school in Al Barsha" all carry the name AFTER the word.
          const STOP = new Set(['|', 'to', 'from', 'and', 'then', 'now', 'today', 'tomorrow', 'tonight', 'tmrw', 'tmr', 'please', 'pls', 'by', 'around', 'before', 'after', 'asap', 'am', 'pm', 'this', 'next', 'on', 'for', 'with', 'instead', 'early', 'late', 'later', 'again', 'first', 'right', 'immediately', 'urgently', 'thanks', 'thx', 'i', 'my', 'via', 'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'])
          const ADDRESSY = new Set(['villa', 'flat', 'apartment', 'house', 'office', 'hotel', 'building'])   // "villa 45", "flat 402" — a typed address, not a bare word
          const TIMEISH = /^(\d|noon|midday|midnight|morning|afternoon|evening|night|sharp|about|around|seven|eight|nine|eleven|twelve)/
          const COUNT = new Set(['a', 'an', 'one', 'two', 'three', 'four', 'five', 'six', 'ten', 'fifteen', 'twenty', 'thirty', 'half', 'few', 'quarter', 'couple'])   // "in an hour", "in 10 min"
          const nx = toks[i + 1], nx2 = toks[i + 2]
          const PRON = new Set(['i', 'my', 'we', 'our', 'it', 'he', 'she', 'they', 'you'])
          // A break ends the phrase only when what follows is not a name: "to the airport, I have a flight" ends; "to the gym, fitness first jbr" does not.
          const ends = nx === undefined
            || (nx === '|' ? (nx2 === undefined || STOP.has(nx2) || PRON.has(nx2) || TIMEISH.test(nx2)) : STOP.has(nx))
            || (/^\d/.test(nx) && !(ADDRESSY.has(toks[i]) && !/^\d{1,2}(am|pm)$/.test(nx)))   // "villa 45" is an address; "hotel 3pm" is a time
            || ((nx === 'at' || nx === 'in') && (nx2 === undefined || TIMEISH.test(nx2) || COUNT.has(nx2)
                || (nx2 === 'the' && TIMEISH.test(toks[i + 3] ?? ''))))   // "in the morning"
          if (ends) hits.push(toks[i])
        }
        if (hits.length) {
          // Every generic word is checked ("from home to the airport": home saved, airport not → ask airport).
          const savedRows = await db.select({ label: subscriber_places.label }).from(subscriber_places)
            .where(eq(subscriber_places.subscriber_id, sub.id))
          const savedLabels = new Set<string>()
          for (const r of savedRows as Array<{ label: string | null }>) {
            const l = norm(String(r.label ?? '')).replace(/^(my|the|our|his|her) /, '').replace(/ (address|place|location|spot)$/, '')
            if (!l) continue
            savedLabels.add(l)
            savedLabels.add(placeWordKey(l))   // T8: a place saved as "work" also answers "office", and the other way round
            for (const w of l.split(' ')) savedLabels.add(w)   // "kids school" → "school" is that place (the model maps it, saved-places rule 2)
          }
          const hit = hits.find(h => !savedLabels.has(h) && !savedLabels.has(placeWordKey(h)))   // T8: "work" = the saved office
          if (hit) {
            const ask = genericAskText(hit)
            console.log(`📍 Generic place word "${hit}" in the customer's text, nothing saved — asking, model skipped`)
            trace.event({ stage: 'net', name: 'generic_place_ask', payload: { word: hit, where: 'inbound' } })
            await saveToConversation(phone, conversationId, 'assistant', ask, 'outbound')
            return ask
          }
        }
      }
    } catch (e: any) { console.warn('[generic-place] check failed, normal flow:', e?.message) }

    // Detect a ROUTINE/SCHEDULE setup so the single-ride card trigger below
    // can never hijack it. That trigger forces ONE on-demand preview_booking
    // the instant an address resolves — which, on a multi-leg or repeating
    // request, drops the other trips and books a single ride. For these,
    // preview_routine is the ONLY card path; if the AI didn't send it, its
    // own text goes out instead (never a wrong single booking).
    //
    // Scanned across the RECENT CONVERSATION, not just this message — a setup
    // spans several turns (e.g. the follow-up reply that just names the gym
    // has no times/keywords, but the setup is still in progress). Includes the
    // AI's own "setting up your routine/schedule" wording as a signal.
    const _recentText = [
      ...history.slice(-12).map((m: any) =>
        typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) ? m.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join(' ')
        : ''),
      text || '',
    ].join('  ')
    const _timeMatches = _recentText.match(/\b\d{1,2}(:\d{2})?\s*(a\.?m\.?|p\.?m\.?)\b/gi) || []
    const looksLikeGroupSetup =
      /\b(every|each|daily|nightly|week\s?day|week\s?days|work\s?day|work\s?days|routine|recurring)\b/i.test(_recentText) ||
      /\bday\s*plan\b/i.test(_recentText) ||
      /\b(set(ting)?\s*up|confirm|setup)\s+(your\s+)?(routine|schedule)\b/i.test(_recentText) ||
      _timeMatches.length >= 2

    // ── DETERMINISTIC ROUTER (Option 1) ──────────────────────────────────
    // Run the intent classifier only on booking-ish conversations (never on
    // "hi") to keep cost down. CODE — not the AI — then decides the flow.
    // Booking-ish gate. English keywords OR digits/times OR ANY non-ASCII text
    // (Chinese, Arabic, Hindi, Urdu, …). We can't keyword-match every language,
    // so any non-English message runs the classifier — that's what lets a
    // non-English booking reach the card. English chit-chat ("hi"/"thanks")
    // stays ASCII with no keyword, so it still skips the classifier (no cost).
    const _bookingish =
      /\b(ride|trip|book|schedule|routine|every|daily|week\s?day|pickup|pick me|drop|airport|tomorrow|today|morning|evening|night|home|office|mall|hotel|beach|\d{1,2}\s*(?:am|pm)|\d{1,2}:\d{2})\b/i.test(_recentText) ||
      NON_LATIN_SCRIPT.test(text || '')
    let precheckNotExact = false    // 14 Oct: the Google pre-check found a problem with a place in THIS message
    let timePastThisTurn = false    // 14 Oct: preview_booking said the time has passed → the AI asks, no forced card
    let intent = _bookingish ? await classifyBookingIntent(text || '', aiHistory) : null

    // ── Fix 3 C1b (AK, 13 Oct 2026) — A NAMED ANSWER TO OUR BRANCH QUESTION ──────
    // "Which Carrefour? 1… 2… 3…" → "at mall of emirates": code joins it with the
    // place and checks Google (same chain + the customer's own words must be in
    // Google's answer). Found → the AI is told the exact branch to use. Not found →
    // nothing changes (the AI handles it, every place still checked by code).
    let _namePick: string | null = null
    try {
      const _raw = (text || '').trim()
      const _isNumberPick = /^\s*(?:(?:option|number|no\.?)\s*)?(?:[1-3]|(?:the\s+)?(?:first|second|third|1st|2nd|3rd|nearest|closest|last)(?:\s+(?:one|branch|option))?)\s*[.!]?\s*(?:please|pls)?\s*$/i.test(_raw)
      const _newTrip = Array.isArray(intent?.legs) && intent!.legs!.some((l: any) => String(l?.pickup ?? '').trim() && String(l?.dropoff ?? '').trim()
        && placeNamedIn(String(l.pickup), _raw, new Set()) && placeNamedIn(String(l.dropoff), _raw, new Set()))
      // Which list is he answering? One list → that one. Several → only one whose place name he wrote.
      const _nzc = (x: string) => String(x ?? '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim()
      const _named = _offered.filter(l => (' ' + _nzc(_raw) + ' ').includes(' ' + _nzc(l.words) + ' '))
      const _l = _offered.length === 1 ? _offered[0] : (_named.length === 1 ? _named[0] : null)
      const _isQuestion = /\?\s*$/.test(_raw) || /^\s*(how|what|when|where|why|who|is|are|can|could|do|does|will)\b/i.test(_raw)
      if (_l && sub && !image && !document && _raw && _raw.length <= 80 && !_isNumberPick && !_newTrip && !_isQuestion
          && !/\b(cancel\w*|cancle|cacel|cansel)\b/i.test(_raw) && !/^\s*\[/.test(_raw)) {
        const _b = await Promise.race([
          pickBranchByWords(phone, _l.words, _raw),
          new Promise<null>(r => setTimeout(() => r(null), 4000)),
        ])
        if (_b) {
          addOfferedPick(phone, _l.words, _b)
          _namePick = chosenText(_b)
          systemWithContext += `\n\nTHE CUSTOMER PICKED A BRANCH (found by the system with Google — exact): "${_l.words}" → use exactly "${_namePick}" in resolve_addresses in place of "${_l.words}", together with the other places of the trip, then send the card. Never write the map numbers to the customer.`
        }
      }
    } catch (e: any) { console.warn('[C1b] skipped:', e?.message) }

    // ── #7 (AK, 13 Oct 2026) — CHECK THE PLACES BEFORE THE AI ANSWERS ──────────
    // The classifier now runs first (it ran right after the main call before —
    // same calls, new order). The places the customer wrote in THIS message are
    // checked with Google; when one is not exact (several branches, an area, a
    // road, a street guess, outside Dubai) the AI is told the truth before it
    // writes a word — so it can never invent "Carrefour Dubai Hills Mall".
    // Places that are all fine → nothing added, the normal flow goes on.
    try {
      const _isCancelMsg = /\b(cancel\w*|cancle|cacel|cacenl|cansel|call\s*off)\b/i.test(text || '')
      if (intent && intent.kind !== 'other' && Array.isArray(intent.legs) && intent.legs.length && sub && !image && !document && !_isCancelMsg) {
        const _labels = await savedLabelSet(sub.id)
        // T8: "in5" when the office is saved as in5 Tech → that saved place, never a Google branch list
        let _savedByName: Array<{ label: string | null; place_name: string | null; address_text: string | null }> = []
        try { _savedByName = await db.select({ label: subscriber_places.label, place_name: subscriber_places.place_name, address_text: subscriber_places.address_text }).from(subscriber_places).where(eq(subscriber_places.subscriber_id, sub.id)) as any } catch { /* as before */ }
        // 14 Oct: an ENTRANCE answer ("cinema parking" to "which entrance are you at?") is not a place to
        // search on Google (live 21:27: it was, and became a "branches" list). Door words stay with the
        // place they belong to (doorNamedBy reads them from the customer's words).
        const _prevGozy = (() => { for (let i = history.length - 1; i >= 0; i--) if (history[i]?.role === 'assistant') return String(history[i]?.content ?? ''); return '' })()
        const _doorAnswer = /\b(?:entrance|gate|door|parking|entry)\b/i.test(_prevGozy) && /\?/.test(_prevGozy)
        const _doorWords = (w: string) => /\b(?:parking|entrance|entry|gate|door|lobby|exit|p\d{1,2})\b/i.test(w) && w.trim().split(/\s+/).length <= 4
          && !/\b(?:mall|airport|hotel|tower|hospital|school|centre|center|park|beach|station|dxb|dwc|t[123])\b/i.test(w)
        const _in = (w: any) => !!String(w ?? '').trim() && placeNamedIn(String(w), text || '', _labels) && !(_doorAnswer && _doorWords(String(w)))
          && !savedPlaceByName(String(w), _savedByName)   // T8: a saved place named by its name
        // "Carrefour nearest to my office": keep the customer's whole phrase even when the
        // classifier shortened it to "Carrefour" — so code can pick that branch.
        const _withNearest = (w: any): string | undefined => {
          const v = String(w ?? '').trim()
          if (!v) return undefined
          const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const m = new RegExp(`(?:\\b(?:the\\s+)?(?:nearest|closest)\\s+${esc}|${esc}\\s*,?\\s*(?:the\\s+)?(?:nearest|closest)(?:\\s+one)?)(?:\\s+(?:to|from)\\s+(?:my\\s+)?[\\p{L}\\p{N}]+)?|${esc}\\s+(?:near|close\\s+to|next\\s+to)\\s+my\\s+[\\p{L}\\p{N}]+`, 'iu').exec(text || '')
          return m ? m[0] : v
        }
        // Every leg goes in (its other place is the "nearest to" point); only places
        // written in THIS message are reported to the AI.
        const _legs = intent.legs.slice(0, 6).map(l => ({
          pickup: _withNearest(l?.pickup), dropoff: _withNearest(l?.dropoff),
          reportPickup: _in(l?.pickup), reportDropoff: _in(l?.dropoff),
        }))
        if (_legs.some(l => l.reportPickup || l.reportDropoff)) {
          // Never let Google slow the answer down: 4 s at most, then the normal flow (as before).
          let _late = false
          const pc = await Promise.race([
            precheckTripPlaces(sub.id, phone, _legs, () => _late),
            new Promise<null>(r => setTimeout(() => { _late = true; r(null) }, 4000)),
          ])
          if (pc && !pc.allFound) {
            systemWithContext += `\n\nADDRESS CHECK — done by the system with Google BEFORE you answer. This is the truth; follow it exactly:\n${pc.instruction}`
            // 14 Oct: code KNOWS a place in this message is not exact (a street guess, branches, outside
            // Dubai…). The card step below must not ask the AI to pick places again (live Villa 23: that
            // second pick guessed "home" and the pin request became "send it in one message").
            precheckNotExact = true
          }
        }
      }
    } catch (e: any) { console.warn('[precheck] skipped:', e?.message) }

    // ── Main Claude call ─────────────────────────────────────
    let response = await client.messages.create({
      model:      'claude-sonnet-4-6',
      max_tokens: 1024,
      system:     sysBlocks() as any,
      tools:      toolDefinitions as any,
      messages,
    })

    // ROOT FIX (AK 8 Nov): an empty first answer (no tool, no words) is never right — live 19:16 "send me updated
    // commute plan" got nothing, twice. Not a booking turn (those have their own card nets) → asked once more.
    if (!(response.content as any[]).some((b: any) => b.type === 'tool_use')
        && !(response.content as any[]).some((b: any) => b.type === 'text' && String(b.text ?? '').trim())) {
      trace.event({ stage: 'net', name: 'empty_ai_retry', payload: {} })
      response = await client.messages.create({
        model:      'claude-sonnet-4-6',
        max_tokens: 1024,
        system:     [...(sysBlocks() as any[]), { type: 'text', text: 'Your previous answer to this message was EMPTY. Answer the customer\'s LAST message now: if it needs a tool (for example plan_request action "my_plan" to send the plan card), call it; otherwise reply in words. Never answer with nothing.' }] as any,
        tools:      toolDefinitions as any,
        messages,
      })
    }

    // One line per main call so cache hits are visible in CloudWatch
    // (cache_read > 0 from the 2nd message onward = caching is working).
    try {
      const u: any = (response as any).usage || {}
      console.log(`💾 tokens in=${u.input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} cache_read=${u.cache_read_input_tokens ?? 0} out=${u.output_tokens ?? 0}`)
    } catch { /* logging only */ }

    // Track whether create_booking was called
    let bookingCreated = false
    let templateSent = false
    let planQuestionSent = false    // P1: a skip / cancel question went out this turn
    let cancelledThisTurn = false   // 14 Oct echo guard: a cancel tool really ran this turn
    let echoDropped = false         // 14 Oct: the AI's reply was a copied cancel line and was dropped
    let planCommuteCalled = false   // AK 8 Nov: the AI used plan_commute this turn (else code forces it for a clear change)
    let cardCacheId: string | null = null   // set when resolve_addresses fully resolves
    let cardAlreadySent = false             // set if the AI itself called preview_booking
    let cardSentThisTurn = false            // 14 Oct: a yellow / schedule card really went out this turn (memo line at the end)
    let cardMemoSaved = false               // 14 Oct: a detailed card memo was already written this turn
    let bookedResult: any = null            // legacy: create_booking result on the old AI path. Since 30 Sep 2026 the model has no booking tool, so this stays null; kept so the code below is untouched
    let placeSaved = false                  // set when save_subscriber_place actually succeeds (guards the save-place net)
    let placeSavedLabel = ''                // B2: which label was saved (home / office → the commute next step)
    let planBlockedThisTurn = false         // set when a tool refused because the package doesn't allow the ride
    let planBlockMessage = ''               // the exact sentence the customer should read instead
    let planBlockButton = false             // Commute B1: send it with the [Top up tokens] button
    let sentByCodeText = ''                 // a refusal already sent by code (with its button) — kept in the history
    let keepRidesRefused = 0                // T1: preview_routine refused a card that would drop a ride
    // Set when resolve_addresses ran this turn and could NOT pin every address.
    // The card trigger uses it to refuse the FORCED re-resolve below: re-asking
    // the model for an address that just failed makes it substitute a saved
    // place ("home") for the one it cannot find, which produced a Home → Home
    // card on 14 Sep 2026 and silenced the model's own correct "send me a pin"
    // reply. When an address genuinely cannot be resolved, the right output is
    // that clarifying question — not a card built from a guess.
    let resolveFailedThisTurn = false
    // Fix 4 (30 Sep 2026): resolve_addresses met a bare generic word ("school")
    // with no saved place under it. The reply is then the fixed question from
    // tools.ts — code, not the model — and no card can be sent this turn.
    let genericAskWord: string | null = null

    // DETERMINISTIC MULTI-STOP BACKSTOP (code, not the AI) — a real schedule has
    // legs at DIFFERENT times. If the classifier split ONE outing (one pickup time,
    // places chained with "then": "8am home → office → gym → home") into several
    // legs that share the SAME time — or carry no distinct time at all — that is a
    // SINGLE multi-stop ride, not a schedule. Collapse it in code to one leg
    // (pickup = first place, drop-off = last place) so useGroupFlow can never
    // hard-block the single-ride card on a chained errand. The real stops are
    // rebuilt from the conversation by resolve_addresses, not from this leg.
    if (intent && intent.kind === 'schedule' && Array.isArray(intent.legs) && intent.legs.length >= 2) {
      const _allTimes = intent.legs.map((l: any) => (l?.time || '').trim())
      const _legTimes = _allTimes.filter(Boolean)
      const _distinctTimes = new Set(_legTimes)
      // Collapse ONLY when EVERY leg carries a time AND they are all the same time
      // (one outing chained with "then"). If any leg has a blank time, this is an
      // incomplete REAL schedule — leave it alone so we never drop timed trips.
      const _everyLegHasTime = _allTimes.every(Boolean)
      if (_everyLegHasTime && _distinctTimes.size === 1) {
        console.warn(`🧭 Multi-stop backstop: "schedule" with 1 shared time across ${intent.legs.length} legs → treating as SINGLE multi-stop ride`)
        trace.event({ stage: 'net', name: 'multistop_backstop', payload: { legs: intent.legs.length } })
        intent = {
          ...intent,
          kind: 'single',
          stops: undefined,   // fix 3b: the real stops are not known here → never "no stops"
          legs: [{
            time:    _legTimes[0] || (intent.legs[0] as any)?.time || '',
            pickup:  (intent.legs[0] as any)?.pickup || '',
            dropoff: (intent.legs[intent.legs.length - 1] as any)?.dropoff || '',
          }],
        } as BookingIntent
      }
    }
    // Take over ONLY when it is unambiguously a group setup: a repeating routine,
    // or a schedule with 2+ legs. A single trip (or a 1-leg "schedule") is left
    // entirely to the normal single-ride flow, so a plain ride can never be
    // blocked by a misread. Fall back to the old keyword guard if the classifier
    // did not run (chit-chat) or failed.
    const legCount = Array.isArray(intent?.legs) ? intent!.legs!.length : 0
    // NOTE: a schedule still needs TWO legs to take the group flow. A single
    // future trip becomes a schedule through the preview_booking guard
    // instead (it returns NOT_A_TODAY_RIDE and the card trigger below sends
    // the schedule card). Lowering this to one leg looked tidier but let a
    // misread single ride block the booking tools and silently drop stops.
    const useGroupFlow = intent
      ? (intent.kind === 'routine' || (intent.kind === 'schedule' && legCount >= 2))
      : looksLikeGroupSetup

    // STRAY-AFFIRMATION GUARD (#19) — if the LATEST message is not itself a
    // booking request (classifier says "other": a bare "yes"/"ok"/"thanks"),
    // only allow a booking tool to run if a card is actually AWAITING confirmation.
    // If nothing is waiting (the ride is already confirmed), a stray "yes" must
    // NOT re-book. Only query when it matters (kind==='other') to save a call.
    const _latestNotBooking = intent?.kind === 'other'
    // Build 6: after the customer taps Change on a card, the card is closed and
    // gozy asks "What should I change? …". Their next message IS a booking
    // change ("gate 3", "cinema parking", "7pm") even when the classifier
    // calls it "other" — so a Change answer is never treated as a stray "ok".
    const _lastGozyLine = (() => {
      for (let i = history.length - 1; i >= 0; i--) if (history[i]?.role === 'assistant') return String(history[i]?.content ?? '')
      return ''
    })()
    const _answeringChange = _lastGozyLine.startsWith('What should I change?')
      || /^Which \*[^*]+\*\? Send me the name/.test(_lastGozyLine)   // fix 4/4c: "Citizens School" answers "Which school?" — it completes the ride, never a stray "ok"
    const awaitingCard = (_latestNotBooking && sub && !_answeringChange) ? await hasAwaitingConfirmation(sub.id) : true
    // SECOND SIGNAL (risk fix) — the current message must ALSO contain no booking
    // content. If the classifier misreads a real request as "other" but the words
    // clearly ask for a ride ("book me a ride to office at 6pm"), we must NOT treat
    // it as a stray affirmation. This keeps a classifier misread from ever dropping
    // a genuine booking. (English keywords + time patterns; a non-English booking
    // that is ALSO misread is the rare residual, and it self-corrects: no card → the
    // customer re-asks.)
    const _hasBookingContent =
      /\b(ride|trip|book|booking|same|again|schedul|routine|pick ?me|take ?me|drop ?off|drop me|airport|mall|hotel|beach|home|office|tomorrow|today|tonight|morning|evening|\d{1,2}\s*(?:am|pm)|\d{1,2}:\d{2})\b/i.test(text || '') ||   // 14 Oct: "the same booking again"
      /^\s*\[(place chosen|location pin|google maps link)\]/i.test(text || '') ||   // a place the customer picked / sent IS booking content (13 Oct)
      // #7 (fix 2): "2" / "the first one" / "the nearest" answering our branch question
      !!_namePick ||   // Fix 3 C1b: a named branch answer is booking content
      (_offered.length > 0 && /^\s*(?:(?:option|number|no\.?)\s*)?(?:[1-3]|(?:the\s+)?(?:first|second|third|1st|2nd|3rd|nearest|closest|last)(?:\s+(?:one|branch|option))?)\s*[.!]?\s*(?:please|pls)?\s*$/i.test(text || ''))
    // Is the CURRENT message a genuine short acknowledgement (thanks/ok/yes) — as
    // opposed to a complaint or question that the classifier also labels "other"?
    // Used ONLY to gate the Point-3b reply cleanup, so a complaint's empathetic
    // reply (which may itself contain "confirmed"/✅) is never overwritten.
    const _isAcknowledgement =
      (text || '').trim().length <= 40 &&
      (/\b(thanks?|thank\s*you|thx|ty|ok(ay)?|kk|great|perfect|cool|got\s*it|sounds?\s*good|nice|awesome|cheers|appreciate|no\s*thanks|yes|yep|yeah|yup|sure|alright|all\s*good|understood|welcome)\b/i.test(text || '')
       || /(谢谢|多谢|感谢|好的|好嘞|收到|明白|没问题|спасибо|спс|хорошо|отлично|понял|شكرا|شكرا?ً|تمام|حسنا|جميل|ممتاز|👍|🙏|😊|👌)/.test(text || ''))
    // True only when the latest message is a genuine bare affirmation/ack with no
    // card waiting — blocks BOTH the booking tools (main loop) AND the post-loop
    // card trigger, so a stray "yes" can neither re-book nor re-card.
    // FIX 8 (29 Sep 2026) — a "yes" to gozy's OWN question is an answer, not noise.
    // Live 19:03: gozy wrote "earliest is 23:33. Shall I book that?" (text, no
    // card); the customer's "yes" was blocked here as a stray affirmation and
    // replaced with "Great, feel free to reach out anytime!" — the ride was lost.
    // When the last gozy line ends with a question mark or says "reply YES", and
    // the customer answers yes/ok/go ahead, the guard stands down so the normal
    // flow (resolve → yellow card) runs. A "thanks" is not an answer and stays stray.
    const _gozyAskedQuestion =
      (/\?[^\p{L}\p{N}]*$/u.test(_lastGozyLine) && !/anything else|anything more|need anything|how can i help|can i help|what else|else i can|else you need/i.test(_lastGozyLine))   // a closing "Anything else?" is not an offer
      || /reply\s+yes/i.test(_lastGozyLine)
    const _saidYes = /^\s*(yes|yes please|yep|yeah|yup|sure|ok(ay)?|go ahead|book it|do it|confirm|please do|نعم|好的|是的|да)(?![\p{L}\p{N}])/iu.test(text || '')
    const _answeringGozy = _gozyAskedQuestion && _saidYes
    if (_answeringGozy) trace.event({ stage: 'net', name: 'yes_to_question', payload: { text: (text || '').slice(0, 40) } })
    const strayAffirmation = _latestNotBooking && !awaitingCard && !_hasBookingContent && !_answeringGozy
    // CANCEL GUARD (Build 6 hotfix 3, 23 Sep 2026) — a short message that asks to
    // cancel ("cancel it", "cancel my ride", "cacenl A6889") is NEVER a booking,
    // whatever the classifier says. Live finding: the classifier read "cancel it"
    // as a complete ride from the conversation context, and the card trigger
    // below sent a fresh yellow card instead of the assistant's "Which ride?".
    // Blocks preview/create_booking in the loop AND the post-loop card trigger.
    // A message that also asks to book ("cancel it and book 7pm instead") is left
    // to the normal flow.
    const _isCancelRequest =
      (text || '').trim().length <= 80 &&
      (/\b(cancel\w*|cancle|cacel|cacenl|cansel|call\s*off)\b/i.test(text || '') ||
       // P1: skip / pause too — but not inside a plan being set up ("Mon–Fri, skip Wednesdays")
       (/\b(skip\w*|pause\w*)\b/i.test(text || '') && !/\b(every|routine|daily|each|weekdays?|stop|toll|road|traffic|queue|line)\b/i.test(text || ''))) &&
      !/\b(book\w*|instead|rebook|new ride|another|pick ?me|take ?me|send (?:me )?(?:a|one)|reschedule|move|change)\b/i.test(text || '')
    if (_isCancelRequest) trace.event({ stage: 'net', name: 'cancel_guard', payload: { text: (text || '').slice(0, 60), classifier: intent?.kind ?? null } })

    // LOOP CAP — the tool loop makes ONE Claude call per round. A model that keeps
    // retrying a blocked/failing tool (e.g. a router-blocked single-ride tool during
    // a group setup, or the stray-affirmation guard) would otherwise spin forever →
    // runaway cost and a WhatsApp turn that never returns. Cap the rounds; on the cap
    // we BREAK and fall through to the deterministic post-loop logic (card triggers,
    // safety nets, empty-reply floor), so the customer still gets a correct card or a
    // safe reply — never silence. A normal booking is ~2 rounds; a multi-leg schedule
    // ~4–6 — 8 leaves clear headroom, so a legitimate turn is never cut short.
    const MAX_TOOL_ROUNDS = 8
    let toolRounds = 0

    while (response.stop_reason === 'tool_use') {
      if (++toolRounds > MAX_TOOL_ROUNDS) {
        console.warn(`⛔ Tool-loop cap hit (${MAX_TOOL_ROUNDS} rounds) — breaking out to avoid a runaway loop; falling through to the safe post-loop logic`)
        break
      }
      const toolUses    = response.content.filter((b) => b.type === 'tool_use')
      const toolResults = []

      for (const toolUse of toolUses) {
        if (toolUse.type !== 'tool_use') continue

        // ROUTER GUARD — during a multi-trip schedule / repeating routine, the
        // single-ride tools are HARD-blocked in code. This is what makes it
        // impossible for a schedule to collapse into one wrong ride (the bug).
        // The schedule card is built by code below, not by these tools.
        if (useGroupFlow && (toolUse.name === 'preview_booking' || toolUse.name === 'create_booking')) {
          console.warn(`🧭 Router: blocked ${toolUse.name} during a group (schedule/routine) setup`)
          toolResults.push({
            type: 'tool_result' as const,
            tool_use_id: toolUse.id,
            content: JSON.stringify({ error: 'This is a multi-trip schedule or repeating routine — do NOT use preview_booking or create_booking. Resolve each leg, then the system builds the schedule card.' }),
          })
          continue
        }

        // STRAY-AFFIRMATION GUARD (#19) — the latest message is not a booking
        // request AND no card is awaiting confirmation → a bare "yes/ok/thanks"
        // after an already-confirmed ride. Do NOT let it (re)book. This stops the
        // confusing "you already have that ride" churn on a stray affirmation.
        if (strayAffirmation && !useGroupFlow
            && (toolUse.name === 'preview_booking' || toolUse.name === 'create_booking')) {
          console.warn(`🧭 Stray-affirmation guard: blocked ${toolUse.name} — latest message is not a booking request and no card is awaiting confirmation`)
          toolResults.push({
            type: 'tool_result' as const,
            tool_use_id: toolUse.id,
            content: JSON.stringify({ error: 'NOT_A_BOOKING_REQUEST — the customer\'s latest message is not a new or changed ride request, and there is no card awaiting confirmation. Do NOT book or re-book anything and do NOT claim any ride was booked. Reply briefly and warmly in the customer\'s language.' }),
          })
          continue
        }

        // P1: ONE skip / cancel question per turn — a second one would close the
        // first, and its buttons would then do nothing.
        if ((toolUse.name === 'cancel_booking' || toolUse.name === 'plan_request' || toolUse.name === 'ride_in_progress') && planQuestionSent) {
          toolResults.push({
            type: 'tool_result' as const,
            tool_use_id: toolUse.id,
            content: JSON.stringify({ error: 'ONE question per message — a question was already sent this turn. Write nothing.' }),
          })
          continue
        }

        // CANCEL GUARD (hotfix 3) — a cancel request never books.
        if (_isCancelRequest && (toolUse.name === 'preview_booking' || toolUse.name === 'create_booking' || toolUse.name === 'preview_routine')) {   // P1: + preview_routine
          console.warn(`🧭 Cancel guard: blocked ${toolUse.name} — the customer asked to cancel, not to book`)
          toolResults.push({
            type: 'tool_result' as const,
            tool_use_id: toolUse.id,
            content: JSON.stringify({ error: 'NOT_A_BOOKING_REQUEST — the customer asked to CANCEL a ride. Do NOT book anything. Use get_my_bookings, then cancel_booking (one ride) or plan_request (commute plan: skip days, cancel the plan). Write nothing after it.' }),
          })
          continue
        }

        // NO BOOKING TOOL (AK, 30 Sep 2026) — create_booking is not in the model's
        // tool list any more (tools.ts). This is the belt to that braces: even if
        // the model ever emits the name, it is refused here and never executed.
        if (toolUse.name === 'create_booking') {
          console.warn('🚫 create_booking refused — the model has no booking right; code books on the card')
          trace.event({ stage: 'net', name: 'create_booking_refused', payload: { input: toolUse.input } })
          toolResults.push({
            type: 'tool_result' as const,
            tool_use_id: toolUse.id,
            content: JSON.stringify({ error: 'NO_BOOKING_TOOL — you cannot create a booking. The member confirms on the card and code books it. Reply briefly; never say the ride is booked.' }),
          })
          continue
        }

        let _toolInput = toolUse.input as Record<string, any>
        // code-only fields (_customer_words, _legacy …) never come from the model
        if (Object.keys(_toolInput).some(k => k.startsWith('_'))) _toolInput = Object.fromEntries(Object.entries(_toolInput).filter(([k]) => !k.startsWith('_')))
        // T1: the customer's own words reach preview_routine (a ride may only be removed when they asked)
        if (toolUse.name === 'preview_routine' && !image && !document) _toolInput = { ..._toolInput, _customer_words: (text || '').slice(0, 600) }
        // ONE FORM: plan_commute reads the customer's words of this turn and the 2 before (a removal asked two messages ago still counts)
        if (toolUse.name === 'plan_commute') {
          const _prevTurns = history.filter((m: any) => m?.role === 'user').map((m: any) => typeof m?.content === 'string' ? m.content : '').slice(-2)
          _toolInput = { ..._toolInput, _customer_words: [text || '', ..._prevTurns].join(' \n ').slice(0, 900) }
        }
        if (toolUse.name === 'resolve_addresses' && sub) {
          try {
            const _userTurns = history.filter((m: any) => m?.role === 'user').map((m: any) => typeof m?.content === 'string' ? m.content : '')
            const _custText = [text || '', ..._userTurns.slice(-8)].join(' \n ')
            const _sp = await db.select({ label: subscriber_places.label, lat: subscriber_places.lat, lng: subscriber_places.lng })
              .from(subscriber_places).where(eq(subscriber_places.subscriber_id, sub.id))
            const _fixed = await pinGuardPlaces(_toolInput?.places, phone, _custText, _sp.map((r: any) => String(r.label ?? '')), {
              lastCustomerTurns: [text || '', ..._userTurns.slice(-1)],
              savedPoints: _sp.filter((r: any) => r.lat != null && r.lng != null).map((r: any) => ({ lat: Number(r.lat), lng: Number(r.lng) })),
              // Where Google puts the AI's place — an exact place, or an area / road ("DIFC") by its point.
              lookup: async (q: string) => {
                const r = await googlePlaceLookup(q, q, process.env.GOOGLE_MAPS_API_KEY ?? '')
                if (r.lat != null && r.lng != null) return { lat: r.lat, lng: r.lng }
                if ((r.issue === 'area' || r.issue === 'road' || r.issue === 'street') && r.issue_lat != null && r.issue_lng != null) return { lat: r.issue_lat, lng: r.issue_lng }
                return null
              },
            })
            if (_fixed) _toolInput = { ..._toolInput, places: _fixed }
          } catch (e: any) { console.warn('[A12 guard] skipped:', e?.message) }
          // #9 (fix 2): the customer's own words of this message → the entrance step reads them.
          if (!image && !document) _toolInput = { ..._toolInput, _customer_words: (text || '').slice(0, 600) }
        }
        console.log(`🔧 Tool call: ${toolUse.name}`, _toolInput)
        const result = await executeTool(toolUse.name, _toolInput, phone)
        console.log(`✅ Tool result: ${result}`)
        // A routine/schedule/ride card counts as "already sent" ONLY when it
        // actually sent — otherwise the card-trigger / code-builder / routine net
        // would all skip, and a FAILED preview_routine (e.g. a bad hand-copied
        // cache_id) would silently block the reliable code-built card AND let a
        // fabricated "routine is set" text through. Same honesty rule as B1.
        if ((toolUse.name === 'preview_booking' || toolUse.name === 'preview_routine')
            && (result.includes('__card_sent') || result.includes('__template_sent'))) {
          cardAlreadySent = true
          cardSentThisTurn = true
        }
        // B2: the commute card. Only a REAL card counts (a question code asked is not a card).
        // Code already wrote the detailed memo (commute/plan.ts) → no generic "[Card sent]" memo on top.
        if (toolUse.name === 'plan_commute') planCommuteCalled = true
        if (toolUse.name === 'plan_commute' && result.includes('__card_sent')) {
          cardAlreadySent = true
          cardSentThisTurn = true   // the turn ends after the card (no second AI call, no second card)
          cardMemoSaved = true
          sentByCodeText = '[Sent: the yellow commute plan card — waiting for ✅ Confirm or ✏️ Edit]'   // D9: a fact line, never words the AI could copy
        }
        // B1 FIX — mark a booking as created ONLY on a REAL success. The old code
        // set this flag the moment it SAW a create_booking call, before knowing
        // if it worked. With the coords guard, create_booking can refuse (returns
        // an error, no booking_id) — flipping the flag on the mere attempt would
        // let a false "Booked ✅" out and retire a live pending card on a booking
        // that never happened. Now we parse the result and require a real ref.
        if (toolUse.name === 'create_booking') {
          try { const p = JSON.parse(result); if (p.booking_id && !p.error) { bookingCreated = true; bookedResult = p } } catch (_) {}
        }
        // The model DID save a place this turn — mark it so the save-place net below
        // doesn't run again (and doesn't claim we saved when it actually did).
        if (toolUse.name === 'save_subscriber_place') {
          try { const p = JSON.parse(result); if (p.success) { placeSaved = true; placeSavedLabel = String(p.label ?? (toolUse.input as any)?.label ?? '') } } catch (_) {}
        }
        if (toolUse.name === 'preview_routine' && result.includes('KEEP_ALL_RIDES')) keepRidesRefused++   // T1
        if (toolUse.name === 'cancel_booking') cancelledThisTurn = true
        if ((toolUse.name === 'cancel_booking' || toolUse.name === 'plan_request' || toolUse.name === 'ride_in_progress') && result.includes('__card_sent')) planQuestionSent = true
        if (toolUse.name === 'preview_booking' && /time is in the past|less than \d+ minutes away/.test(result)) timePastThisTurn = true
        if (result.includes('__template_sent')) templateSent = true
        if (result.includes('__card_sent')) templateSent = true
        // A package refusal ends this turn: no card, no booking, and the customer
        // hears the exact reason instead of the model's optimistic draft.
        if (result.includes('"blocked":true')) {
          try {
            const p = JSON.parse(result)
            if (p.blocked) {
              planBlockedThisTurn = true
              if (p.customer_message) planBlockMessage = String(p.customer_message)
              planBlockButton = !!p.customer_button   // the button follows the LAST refusal
            }
          } catch (_) { planBlockedThisTurn = true }
        }

        // ── CARD TRIGGER (capture) ───────────────────────────
        // When resolve_addresses confirms ALL addresses resolved,
        // remember its cache_id. Strict guard: only all_resolved === true.
        // Unresolved addresses → no card; the AI keeps chatting to
        // clarify, exactly as before.
        if (toolUse.name === 'resolve_addresses') {
          try {
            const parsed = JSON.parse(result)
            if (parsed.all_resolved === true && parsed.cache_id) {
              cardCacheId = parsed.cache_id
            } else if (parsed.all_resolved !== true) {
              // At least one address could not be PINNED TO A PLACE. Remember
              // it, so the card trigger does not force a re-resolve and let the
              // model guess a replacement place.
              // Deliberately NOT set when all_resolved === true but the cache_id
              // is missing: that is a storage hiccup, not an unknown address, and
              // the forced re-resolve is a legitimate recovery for it.
              // Sticky on purpose: if a later resolve in the same turn succeeds
              // it sets cardCacheId, and the forced branch is skipped anyway.
              resolveFailedThisTurn = true
            }
            if (Array.isArray(parsed.generic_unsaved) && parsed.generic_unsaved.length) genericAskWord = String(parsed.generic_unsaved[0])
          } catch (_) {}
        }

        toolResults.push({
          type:        'tool_result' as const,
          tool_use_id: toolUse.id,
          content:     result,
        })
      }

      messages.push({ role: 'assistant' as const, content: response.content as any })
      messages.push({ role: 'user' as const,      content: toolResults as any })

      // 14 Oct (speed): the card is out → the turn is done. The AI's next call only wrote
      // "Card sent 🚗 Tap Confirm" (deleted below anyway): 2–3 s and one call saved per booking.
      if (cardSentThisTurn && !bookingCreated && !/\b(?:save|remember|store|keep)\b/i.test(text || '')) {
        trace.event({ stage: 'net', name: 'stop_after_card', payload: { rounds: toolRounds } })
        response = { ...response, stop_reason: 'end_turn', content: (response.content as any[]).filter((b: any) => b.type !== 'tool_use') } as any
        break
      }

      response = await client.messages.create({
        model:      'claude-sonnet-4-6',
        max_tokens: 1024,
        system:     sysBlocks() as any,
        tools:      toolDefinitions as any,
        messages,
      })
    }

    // If we broke out of the loop on the cap above, the last `response` still holds
    // unanswered tool_use blocks. The post-loop recovery (card trigger / safety net /
    // routine net) appends `response.content` as an assistant turn; an assistant turn
    // carrying a tool_use with no matching tool_result is rejected by the API. Strip
    // those blocks so recovery still builds valid messages (and can even send a proper
    // card). On a normal loop exit stop_reason is not 'tool_use', so this is a no-op.
    if (response.stop_reason === 'tool_use') {
      response = { ...response, content: (response.content as any[]).filter((b: any) => b.type !== 'tool_use') } as any
    }

    let replyText = response.content
      .filter((b) => b.type === 'text')
      .map((b) => (b as any).text)
      .join('\n')

    // ── COMMUTE CHANGE BY CODE (AK, 8 Nov 2026) ──────────────────────────────────
    // Live 20:11 / 20:24: "change my next week commute plan, no Wednesdays", "remove wednesday"
    // → the AI wrote nothing and called nothing. A Commute Flex member's clear change
    // (days off / back, a pickup time) is never left to the AI's mood: when it did not
    // call plan_commute itself, code makes it fill plan_commute (forced tool — the same
    // way every message is classified) and runs it. A stop or a new home/office still
    // goes the normal way (the place must be found first). A vague "change my plan"
    // with no answer → the Edit text ("Just write it, for example …").
    if ((_commutePlan || (_commuteSetup && _commuteCardWaiting)) && sub && !planCommuteCalled
        && !cardAlreadySent && !templateSent && !bookingCreated && !planBlockedThisTurn && !_isCancelRequest && !image && !document
        && (!intent || intent.kind === 'other' || intent.kind === 'routine')) {   // a one-off ride (single / schedule) is never a plan change
      const _t = (text || '').trim()
      const _DAY = '(?:mon|tue|wed|thu|fri)(?:day|sday|nesday|rsday)?s?'
      const _dayChange = new RegExp(`\\b(?:no|not|without|remove|drop|off|except|don'?t|dont|won'?t|not going|not working|i(?:'m| am) off|back|again|add|restore|also|include)\\b[^\\n]{0,40}\\b${_DAY}\\b|\\b${_DAY}\\b[^\\n]{0,24}\\b(?:off|out|no rides?|not needed|back|again)\\b`, 'i')
      const _timeChange = /\b(?:pick ?me ?up|pickup|morning|evening|time|slot|instead|commute|plan)\b[^\n]{0,40}\b\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|h)?\b|\b\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)\b[^\n]{0,30}\b(?:instead|pickup|pick ?me|morning|evening)\b/i
      // never a question ("why no ride on Wednesday?") nor a ride request ("book Friday 10am to the mall")
      const _question = /\?\s*$|^\s*(?:why|what|when|where|which|who|is|are|do|does|did|will|would|can|could|how|any)\b/i.test(_t)
      const _rideAsk = /\b(?:book|ride|trip|drop|take me|bring me|go to|going to|tomorrow|today|tonight|saturday|sunday|weekend|airport|mall)\b/i.test(_t)
      const _needsPlace = /\b(?:stop|via|on the way|school|gym|home|house|office|work|address|pin|location)\b/i.test(_t)
      const _vague = /\b(?:change|edit|update|modify|adjust)\b[^\n]{0,30}\b(?:plan|commute|schedule)\b/i.test(_t)
      const _clear = _t.length <= 200 && !_needsPlace && !_question && !_rideAsk && (_dayChange.test(_t) || _timeChange.test(_t))
      if (_clear && !_ridesText) {
        // ONE FORM: without the current rides in the context the AI would invent a list → the Edit text instead
        if (!replyText.trim()) replyText = COMMUTE_EDIT_WRITE
        trace.event({ stage: 'net', name: 'commute_change_no_rides_text', payload: {} })
      } else if (_clear) {
        try {
          trace.event({ stage: 'net', name: 'commute_change_forced', payload: { text: _t.slice(0, 120), ai_text: replyText.slice(0, 80) } })
          const forced = await client.messages.create({
            model:       'claude-sonnet-4-6',
            max_tokens:  600,
            system:      [...(sysBlocks() as any[]), { type: 'text', text: 'The customer\'s LAST message is a change of their commute plan. Fill plan_commute with "rides" = the CURRENT RIDES from the context with ONLY that change applied: every ride, same time / places / days except what they asked (days they do not need → take those days off EVERY ride (one ride only when they name it: "no Wednesday morning"); a day back → add it; a pickup time → that ride\'s time, HH:MM 24-hour, one of the pickup times). Nothing else.' }] as any,
            tools:       (toolDefinitions as any[]).filter((d: any) => d.name === 'plan_commute') as any,
            tool_choice: { type: 'tool', name: 'plan_commute' } as any,
            messages:    [...safeHistory, { role: 'user' as const, content: _t }],
          })
          const use = (forced.content as any[]).find((b: any) => b.type === 'tool_use' && b.name === 'plan_commute')
          const _prevTurns = history.filter((m: any) => m?.role === 'user').map((m: any) => typeof m?.content === 'string' ? m.content : '').slice(-2)
          const input: Record<string, any> = { ...Object.fromEntries(Object.entries(use?.input ?? {}).filter(([k]) => !k.startsWith('_'))), subscriber_id: sub.id, _customer_words: [_t, ..._prevTurns].join(' \n ').slice(0, 900) }
          if (_dayChange.test(_t)) input.confirm_removal = true          // this path only runs on a clear day change ("drop Wednesday") — the words allow it
          const hasChange = ['rides', 'work_start', 'work_finish'].some(k => input[k] != null && (!Array.isArray(input[k]) || input[k].length))
          if (hasChange) {
            let r = await executeTool('plan_commute', input, phone)
            planCommuteCalled = true
            // 11 Nov: "no Wednesday" filled on one ride only → code takes that day off EVERY ride and tries once more
            const _dayAll = /DAY_OFF_ALL — the customer took ([A-Za-z, ]+?) off\b/.exec(r)
            if (_dayAll && Array.isArray(input.rides)) {
              const _n: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5 }
              const _off = _dayAll[1].split(',').map(x => _n[x.trim()]).filter(Boolean)
              input.rides = input.rides.map((x: any) => ({ ...x, days: (Array.isArray(x.days) && x.days.length ? x.days : [1, 2, 3, 4, 5]).filter((d: number) => !_off.includes(d)) })).filter((x: any) => x.days.length)
              if (input.rides.length) { r = await executeTool('plan_commute', input, phone); trace.event({ stage: 'net', name: 'commute_change_forced_day_all', payload: { off: _off } }) }
            }
            if (r.includes('__card_sent')) {
              cardAlreadySent = true; cardSentThisTurn = true; cardMemoSaved = true; templateSent = true   // the card speaks
              sentByCodeText = '[Sent: the yellow commute plan card — waiting for ✅ Confirm or ✏️ Edit]'   // D9: a fact line, never words the AI could copy
              replyText = ''
              trace.event({ stage: 'net', name: 'commute_change_forced_card', payload: { input: JSON.stringify(input).slice(0, 200) } })
            } else if (r.includes('__template_sent')) {
              templateSent = true; replyText = ''
            } else {
              console.warn("[commute] forced plan_commute did not send a card:", r.slice(0, 300)); trace.event({ stage: "net", name: "commute_change_forced_failed", ok: false, payload: { result: r.slice(0, 200) } })
              if (!replyText.trim()) replyText = 'Sorry, I couldn’t update your plan just now 🙏 Please tell me the change once more, for example "no Wednesdays" or "pick me up at 7:30 AM".'
            }
          } else if (!replyText.trim()) replyText = COMMUTE_EDIT_WRITE
        } catch (e: any) {
          console.warn('[commute] forced change failed:', e?.message)
          trace.event({ stage: 'net', name: 'commute_change_forced_failed', ok: false, error: e?.message })
          if (!replyText.trim()) replyText = COMMUTE_EDIT_WRITE
        }
      } else if (_vague && !replyText.trim()) {
        replyText = COMMUTE_EDIT_WRITE   // "change my commute plan" with no answer → "Just write it, for example …"
        trace.event({ stage: 'net', name: 'commute_change_ask', payload: {} })
      }
    }

    // ── ECHO GUARD (14 Oct 2026) — the AI repeated code's own cancel lines ─────────
    // Live 21:21–21:28: "9pm", "am", "home", "cinema parking" were all answered with
    // "No problem — I've cancelled that… That ride request is cancelled — nothing is
    // pending" copied from memory. When the customer did not cancel and nothing was
    // cancelled this turn, that reply is dropped; the code below (card trigger, nets,
    // reply floor) answers instead.
    {
      const _CODE_LINES = /No problem — I[’']ve cancelled that\.? ?Let me know whenever you[’']d like to book\.?|No problem — nothing set up\.? ?Just say the word when you[’']re ready\.?|That (?:ride|routine) request is cancelled — nothing is (?:booked|scheduled) and nothing is pending\.?|Cancelled ✅ No charge\.?|Cancelled\. (?:No charge|It was [\d.]+ tokens?)\.(?:\nBalance:[^\n]*)?/g
      const _stripped = replyText.replace(_CODE_LINES, '')
      const _rest = _stripped.replace(/[\s🙂👍✅.—-]+/gu, '')
      if (replyText.trim() && _stripped !== replyText && _rest.length < 12 && !_isCancelRequest && !cancelledThisTurn && !templateSent) {
        console.warn('🔁 Echo guard: the AI repeated a system cancel line — dropped')
        trace.event({ stage: 'net', name: 'echo_guard', payload: { text: replyText.slice(0, 160) } })
        replyText = ''
        echoDropped = true
      }
    }

    // AK 8 Nov (root fix): "[Sent: …]" / "[Card sent] …" lines are code's notes of what went out. The AI never
    // writes them to the customer: a copied one is removed (nothing left → the reply floor below).
    {
      const _noted = replyText.replace(/^[ \t]*\[(?:Sent|Saved|Card sent|Commute[^\]\n]*|System:)[^\]\n]*\][^\n]*\n?/gm, '')
      if (_noted !== replyText) { trace.event({ stage: 'net', name: 'code_line_echo', payload: { text: replyText.slice(0, 160) } }); replyText = _noted.trim() }
    }

    // A tool refused because the package doesn't allow the ride. The model's
    // draft is a confirmation, so it is replaced by the real reason — unless a
    // card already went out this turn, in which case a second, contradicting
    // message would be worse than saying nothing more.
    if (planBlockedThisTurn && planBlockMessage) {
      if (templateSent) console.warn('[plan] blocked after a card was already sent — not stacking a second message')
      else if (planBlockButton) {
        // Text + [Top up tokens] link button, sent by code; the reply stays empty.
        try {
          await sendTopUp(phone, planBlockMessage)
          sentByCodeText = planBlockMessage
          replyText = ''
          templateSent = true
        } catch (e: any) { console.warn('[plan] top-up button send failed, plain reply:', e?.message); replyText = planBlockMessage }
      } else replyText = planBlockMessage
    }

    // ── STRAY-AFFIRMATION CLEAN REPLY (Point 3) ──────────────────────────
    // On a genuine bare "thanks/ok" with nothing pending, the model sometimes
    // re-shows the trip or writes a fabricated "Booked ✅". The tool block above
    // stops any actual (re)booking, but the model can still TALK like it booked.
    // Here CODE replaces that reply with a short, warm acknowledgement.
    // TIGHT GATE: only when the reply actually LOOKS like a fabricated
    // confirmation — so a complaint/question that the classifier also labels
    // "other" (empathy, an answer) is NEVER overwritten. Markers cover English +
    // common Chinese/Arabic confirmation phrasing. Fail-open on any error.
    const _looksLikeFakeConfirm =
      /\b(booked|confirmed|all set|is set|scheduled)\b/i.test(replyText) ||
      /✅/.test(replyText) ||
      /\bpickup\b[\s\S]*\bdrop[\s-]?off\b/i.test(replyText) ||
      /(已预订|已确认|请确认|确认您的|上车地点|下车地点|تم الحجز|تم تأكيد|تأكيد الرحلة|نقطة الانطلاق)/.test(replyText)
    if (strayAffirmation && _isAcknowledgement && !templateSent && !bookingCreated && _looksLikeFakeConfirm) {
      try {
        const ack = await client.messages.create({
          model:      'claude-sonnet-4-6',
          max_tokens: 120,
          system:     'The customer just sent a brief acknowledgement (e.g. "thanks", "ok", "great"). There is NOTHING to book or confirm. Reply with ONE short, warm line in the SAME language as their message. Do NOT mention booking, confirming, a card, a time, or any ride. No details.',
          messages:   [{ role: 'user' as const, content: text || 'thanks' }],
        })
        const ackText = ack.content.filter((b) => b.type === 'text').map((b) => (b as any).text).join('').trim()
        if (ackText) {
          replyText = ackText
          console.log('🧭 Stray-affirmation: replaced reply with a clean acknowledgement')
        }
      } catch (_) { /* keep the model's reply on error */ }
    }

    // ── ANTI-MIXING GUARD ────────────────────────────────────
    // If a booking was just created via the TEXT path (subscriber typed
    // YES), immediately supersede any still-awaiting card for this
    // subscriber so its Confirm button can no longer create a second
    // booking. Fail-open: any error here never blocks the booking.
    if (bookingCreated && sub) {
      try {
        await db.update(pending_bookings)
          .set({ status: 'superseded' })
          .where(and(
            eq(pending_bookings.subscriber_id, sub.id),
            eq(pending_bookings.status, 'awaiting_confirmation'),
          ))
      } catch (err: any) {
        console.error('Anti-mixing guard failed (non-blocking):', err.message)
      }
    }

    // ── SCHEDULE / ROUTINE BUILDER (Option 1 — CODE builds the card) ─────────
    // When the classifier says this is a complete multi-trip schedule or a
    // repeating routine, CODE assembles the card: it resolves EACH leg itself
    // and calls preview_routine directly — the AI is never trusted to remember.
    // Runs only if a card wasn't already sent this turn (if the AI called
    // preview_routine correctly, cardAlreadySent is set and we skip). If any leg
    // can't be pinned to coordinates, we DON'T fire — the AI's text (asking to
    // clarify / share a pin) goes out instead, honouring the coords invariant.
    const _haveWhen = intent
      ? (intent.kind === 'schedule' ? !!intent.date : (Array.isArray(intent.days_of_week) && intent.days_of_week.length > 0))
      : false
    if (useGroupFlow && intent?.complete && _haveWhen && legCount >= 1 && !cardAlreadySent && !templateSent && !bookingCreated && !_isCancelRequest && !((_commuteSetup || (_commutePlan && (intent?.days_of_week ?? []).some((d: number) => d >= 1 && d <= 5))) && intent?.kind !== 'schedule') && sub) {   // B2: no weekly routine card during the commute setup (one-day schedules as before)
      try {
        // DUPLICATE GUARD — never send a second identical schedule/routine card
        // (stray follow-up re-fire, or stacking on an already-confirmed routine).
        const _whenKey = intent!.kind === 'schedule'
          ? (intent!.date ?? '')
          : [...(intent!.days_of_week ?? [])].sort((a, b) => a - b).join('-')
        const _times = intent!.legs!.map(l => l.time)
        if (await scheduleAlreadyLive(sub.id, intent!.kind, _whenKey, _times)) {
          console.log('🧭 Router: an identical schedule/routine is already pending or just confirmed — not sending a duplicate card')
          throw new Error('__duplicate_schedule')
        }

        // PLACES MUST COME FROM THE CHAT (AK, 30 Sep 2026) — the classifier once
        // filled a vague "plan my food day" with four areas nobody had mentioned,
        // and the code built a card from them. A leg place is accepted only if it
        // is a saved place, or it appears (whole, or by one distinctive word) in
        // the customer's message or the recent conversation — the customer's own
        // words or a suggestion Gozy made and the customer answered. Otherwise no
        // card: the assistant's text (asking which places) goes out instead.
        const _pn = (v: string) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim()
        const _chatText = _pn([text || '', ...history.filter((m: any) => String(m?.content ?? '').trim()).slice(-12).map((m: any) =>
          typeof m?.content === 'string' ? m.content
            : Array.isArray(m?.content) ? m.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join(' ') : '')].join(' \n '))
        const _savedForCard = new Set<string>()
        try {
          const rows = await db.select({ label: subscriber_places.label }).from(subscriber_places).where(eq(subscriber_places.subscriber_id, sub.id))
          for (const r of rows as Array<{ label: string | null }>) {
            const l = _pn(String(r.label ?? '')).replace(/^(my|the|our|his|her) /, '')
            if (l) _savedForCard.add(l)
          }
        } catch (_) { /* no saved places → only the chat can vouch for a place */ }
        const _GENERIC_TOKENS = new Set(['dubai','uae','road','street','area','the','and','near','from','mall','city','beach','tower','building','hotel','park','centre','center','old','new',
          'jumeirah','marina','downtown','deira','business','creek','international','silicon','oasis','village','circle','hills','lake','lakes','palm'])
        const _NON_LATIN = /(?!\p{Script=Latin})\p{L}/u   // a LETTER of a non-Latin script (Arabic, Chinese, Cyrillic, Hindi…); emoji, dashes, curly quotes do NOT count
        const _placeInChat = (place: string): boolean => {
          const n = _pn(place).replace(/^(my|the|our) /, '')
          if (!n) return false
          if (_savedForCard.has(n)) return true
          if (_chatText.includes(n)) return true
          // The customer wrote in another script and the classifier translated the
          // place to English — the chat cannot vouch for it word by word. Let it
          // through: resolve_addresses and the customer's Confirm still decide.
          if (_NON_LATIN.test(text || '') && !_NON_LATIN.test(n)) return true
          const toks = n.split(' ').filter(w => (w.length >= (_NON_LATIN.test(w) || /\d/.test(w) ? 2 : 4)) && !_GENERIC_TOKENS.has(w))
          return toks.some(w => _chatText.includes(w))
        }
        const _invented = intent!.legs!.flatMap(l => [l.pickup, l.dropoff]).filter(pl => pl && !_placeInChat(pl))
        if (_invented.length) {
          console.log('🧭 Router: schedule has places nobody mentioned — no card:', _invented.join(' | '))
          trace.event({ stage: 'net', name: 'schedule_place_not_in_chat', payload: { places: _invented.slice(0, 6) } })
          throw new Error('__place_not_in_chat')
        }

        const legParams: Array<{ time: string; cache_id: string }> = []
        let allLegsOk = true
        let badLeg = ''
        for (const leg of intent!.legs!) {
          const places = [leg.pickup, leg.dropoff].filter(Boolean)
          if (places.length < 2 || !leg.time) { allLegsOk = false; badLeg = leg.dropoff || leg.pickup || '(a trip)'; break }
          const rRes = await executeTool('resolve_addresses', { subscriber_id: sub.id, places }, phone)
          let parsed: any = null
          try { parsed = JSON.parse(rRes) } catch (_) {}
          if (!parsed || parsed.all_resolved !== true || !parsed.cache_id) {
            allLegsOk = false
            badLeg = leg.dropoff || leg.pickup || '(a trip)'
            break
          }
          legParams.push({ time: leg.time, cache_id: parsed.cache_id })
        }

        if (allLegsOk && legParams.length) {
          const routineInput: Record<string, any> = {
            subscriber_id: sub.id,
            kind:          intent!.kind, // 'schedule' | 'routine'
            legs:          legParams,
            _customer_words: (text || '').slice(0, 600),   // T1: a ride may only be removed when the customer asked
          }
          if (intent!.kind === 'schedule') {
            if (intent!.date) routineInput.date = intent!.date
          } else {
            if (Array.isArray(intent!.days_of_week)) routineInput.days_of_week = intent!.days_of_week
            if (intent!.start_date) routineInput.start_date = intent!.start_date
          }
          console.log('🧭 Router: code-building the schedule/routine card', JSON.stringify(routineInput))
          const rr = await executeTool('preview_routine', routineInput, phone)
          console.log('🧭 Router preview_routine result:', rr)
          if (rr.includes('KEEP_ALL_RIDES')) keepRidesRefused++   // T1
          if (rr.includes('__card_sent') || rr.includes('__template_sent')) {
            templateSent = true // the card speaks — suppress the AI's text
            cardSentThisTurn = true
            // MEMORY LINE (AK, 30 Sep 2026) — the assistant never saw this card
            // (code built it), so tell its memory what went out. Same mechanism as
            // the Build 7 button lines: one assistant line, nothing sent, nothing
            // booked. Without it the assistant later denies the card ("I haven't
            // set anything up yet") and suggests a different plan.
            try {
              const _dayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']
              const _when = intent!.kind === 'schedule'
                ? `for ${intent!.date}`
                : `every ${(intent!.days_of_week ?? []).map(d => _dayNames[d] ?? d).join(', ')}${intent!.start_date ? ` from ${intent!.start_date}` : ''}`
              const _legsTxt = intent!.legs!.map(l => `${l.time} ${l.pickup} → ${l.dropoff}`).join(' · ')
              const _memo = `[Card sent] I sent the ${intent!.kind} card ${_when}: ${_legsTxt}. It is waiting for the customer to tap Confirm — nothing is set up until then. If they ask about it, describe exactly these stops; do not propose a different plan unless they ask to change it.`
              await saveToConversation(phone, conversationId, 'assistant', _memo, 'outbound', true)   // 14 Oct: a memo (shown to the AI as the latest one)
              cardMemoSaved = true
              trace.event({ stage: 'net', name: 'card_memory_line', payload: { kind: intent!.kind, legs: intent!.legs!.length } })
            } catch (e: any) { console.warn('🧭 Router: could not save the card memory line:', e?.message) }
          } else if (rr.includes('"blocked":true')) {
            // The package refuses it — no card. Say why, instead of the model's
            // "I'll set that up", which would be a promise we are not keeping.
            planBlockedThisTurn = true
            try {
              const p = JSON.parse(rr)
              if (p.customer_message && p.customer_button) {
                try {
                  await sendTopUp(phone, String(p.customer_message))
                  sentByCodeText = String(p.customer_message)
                  replyText = ''; templateSent = true
                } catch (_) { replyText = p.customer_message }
              } else if (p.customer_message) replyText = p.customer_message
            } catch (_) {}
          } else {
            // Card could not be built (e.g. missing date). Leave the AI's text.
            console.warn('🧭 Router: preview_routine did not send a card:', rr)
          }
        } else {
          // A leg has no map location yet — do NOT fire a card. The AI's text
          // (asking the customer to clarify that place / share a pin) goes out.
          console.log('🧭 Router: schedule not fully resolvable yet — leaving to AI to clarify', badLeg)
        }
      } catch (e: any) {
        if (e?.message !== '__duplicate_schedule' && e?.message !== '__place_not_in_chat') {
          console.error('🧭 Router: schedule build failed (leaving to AI):', e?.message)
        }
      }
    }

    // ── PLACE-EDIT DETECTION (shared by the card trigger below and the
    // save-place net further down). Computed from the customer's TEXT only.
    const _t = (text || '').trim()
    // (A) "save X as Y" — a direct save command (not a question).
    const _saveAsIntent =
      /\bsave\b[\s\S]{0,80}\bas\b\s+\S/i.test(_t) &&   // gap wide enough for long place names
      !/\?\s*$/.test(_t) &&
      !/^\s*(how|what|why|when|where|which|who|can\s+i|could\s+i|do\s+you|does|is\s+it|should\s+i)\b/i.test(_t)

    // (B) UPDATE / CHANGE an existing saved place — "change my home address to
    // this", "update my office", "make this my home", or a plain "yes" right after
    // Gozy offered to save/update a place (this flow spans turns: send a pin, then
    // confirm). REQUIRES a pin/link with coordinates in the recent conversation
    // (scanned below) — without a shared location it never fires, which keeps it
    // safe. Fixes the bug where the model SAID "Updated · home" without saving.
    const _cleanLbl = (s: string) => (s || '')
      .replace(/\b(address|location|place|spot)\b/ig, '')
      // B (fix 2, AK 13 Oct): "your NEW office" / "your SAVED home" → office / home (live 10:29 / 10:31).
      .replace(/\b(new|saved|current|existing)\b/ig, ' ')
      .replace(/^\s*(my|your|the|a)\s+/i, '')
      .replace(/[^a-z0-9 ]/ig, ' ')
      .trim().split(/\s+/).filter(Boolean).slice(0, 3).join(' ')
    // Words that can never be a place label on their own (pronouns, articles,
    // booking vocabulary). Checked WORD-WISE — "pickup time" is rejected because
    // "pickup" is in the list, not only when the whole label equals a word.
    const _NOT_A_PLACE = /^(a|an|the|my|your|our|it|this|that|me|him|her|us|them|here|there|one|new|same|booking|ride|rides|trip|time|pickup|pick|drop|dropoff|schedule|order|reservation|plan|route|name|number|phone|email|password|flight|payment|card|driver|price|balance|package)$/i
    const _badLabel = (s: string) => !s || s.length < 2 || s.split(' ').some(w => _NOT_A_PLACE.test(w))

    // Direct phrasing: "change my home to this" / "update my office" / "make this my home" …
    // If the customer TYPED a target after to/as/is ("update my home to Marina
    // Walk Tower 3"), we do NOT fire — the pin in context is not what they mean;
    // the model handles it. Only a context reference (this/that/here/the pin…)
    // or no target at all uses the pin.
    const _directM = _t.match(/\b(?:change|update|set|edit|move|correct|fix)\s+(?:my\s+)?([a-z][a-z0-9]{1,18}(?:\s+[a-z0-9]{1,18})?)\s+(?:address|location)?\s*(?:to|as|is|now)\b\s*(.*)$/i)
    const _directTail = (_directM?.[2] ?? '').trim()
    const _tailIsCtx = !_directTail
      || /^(this|that|it|here|there|this\s+one|that\s+one|(?:the|this|that)\s+(?:pin|link|location|address|spot|place)(?:\s+(?:i|that\s+i)\s+(?:sent|shared|just\s+sent))?)\s*[.!?]?\s*(?:please|pls)?\s*[.!?]?$/i.test(_directTail)
    let _updLabel = _cleanLbl(
      (_directM && _tailIsCtx ? _directM[1] : '')
      || _t.match(/\bmake\s+(?:this|it|that|here)\s+my\s+([a-z][a-z0-9]{1,18}(?:\s+[a-z0-9]{1,18})?)\b/i)?.[1]
      || _t.match(/\b(?:this|that|it)\s+is\s+my\s+(?:new\s+)?([a-z][a-z0-9]{1,18}(?:\s+[a-z0-9]{1,18})?)\b/i)?.[1]
      || _t.match(/\b(?:change|update|set|edit)\s+(?:my\s+)?([a-z][a-z0-9]{1,18})\s*$/i)?.[1]
      || ''
    )
    // Drop pronouns / fillers so "change it" isn't saved as a place called "it".
    if (_badLabel(_updLabel)) _updLabel = ''
    // A place SAVE/UPDATE message ("save this as home", "change my home to this",
    // "make this my office") is never a ride confirmation — the save-place net owns
    // it. Without this guard the AI's "…reply YES…" wording on such a message forced
    // a stale resolve_addresses + preview_booking (seen live 12 Sep: only the
    // already_booked check stopped a wrong yellow card from going out).
    const _placeEditMsg = _saveAsIntent || !!_updLabel
    if (_placeEditMsg) {
      console.log('💾 Place-edit message detected — card trigger suppressed for this turn')
      trace.event({ stage: 'net', name: 'place_edit_guard', payload: { saveAs: _saveAsIntent, updLabel: _updLabel } })
    }


    // ── CARD TRIGGER (fire) ──────────────────────────────────
    // Fire the card when ANY of:
    //  (a) resolve_addresses fully resolved this turn (cardCacheId set), or
    //  (b) the AI wrote a confirmation-style text (Pickup/Drop-off or
    //      "reply YES") WITHOUT resolving — it reused addresses from memory, or
    //  (c) LANGUAGE-AGNOSTIC: the intent classifier says this is a COMPLETE
    //      single ride. The English text detector in (b) misses a confirmation
    //      written in Chinese/Arabic/Hindi/etc — so a non-English booking never
    //      got a card. The classifier reads MEANING, not English keywords, so it
    //      triggers the card in EVERY language. Same "AI understands, code
    //      decides" pattern as the schedule builder.
    // Then force resolve_addresses first, exactly like the booking safety net.
    // Strict rule preserved: no card unless all_resolved === true.
    const looksLikeConfirmation =
      /\bpickup\b[\s\S]*\bdrop[\s-]?off\b/i.test(replyText) ||
      /reply\s+yes/i.test(replyText)
    // LANGUAGE-AGNOSTIC (all languages, English included). The classifier-driven
    // trigger fires whenever the classifier is sure the latest message is ONE
    // complete single ride — regardless of language. This guarantees CODE (not the
    // AI) always sends the yellow card, so the AI can never "confirm" a ride with
    // plain text instead of the card. (That was the failure: the AI wrote its own
    // "please confirm… all correct?" text, sent NO card, so no awaiting-card record
    // existed — and the customer's real "yes" then looked like a stray affirmation
    // and was blocked, producing a false "all set" with no booking.)
    // ADDITIVE to the normal English path: when the AI resolves the address itself
    // (branch (a) → cardCacheId set) or already sent the card (cardAlreadySent), the
    // trigger is unaffected and behaviour is unchanged. It only kicks in when the AI
    // SKIPPED resolve AND wrote a confirmation the English text detector (b) did not
    // recognise. If the forced resolve cannot fully pin the addresses, NO card is
    // sent and the AI's clarifying text goes out unchanged (the strict
    // all_resolved === true rule below is preserved).
    const singleReady =
      intent?.kind === 'single' && intent.complete === true &&
      Array.isArray(intent.legs) && intent.legs.length >= 1

    // T1 (2 Nov 2026) — a schedule / routine / commute card is open or being changed
    // (sent in the last 30 min, not confirmed or cancelled): the forced card below stays
    // quiet. Live test: it pushed one-ride cards (wrong ride, wrong time) over gozy's
    // answers while the customer changed a 2-ride schedule, and replaced a commute edit
    // with "Your package starts on Wed 4 Nov". gozy's own reply goes out instead.
    let _cardOpen = sub ? await cardOpenRecently(sub.id) : false
    // D11b (AK 20 Nov): the open card is only a COMMUTE plan card and the customer asks for ONE ride (the AI did not treat
    // it as a plan change) → the booking card goes too; both cards stay open, each with its own buttons. Safe by design:
    // if no booking card really goes out, the customer gets exactly what he gets today (the reply is restored below).
    let _d11b = false
    const _d11bReply = replyText
    if (_cardOpen && sub && intent?.kind === 'single' && intent.complete === true && !planCommuteCalled && !cardAlreadySent && await openCardIsCommute(sub.id)) {
      _cardOpen = false; _d11b = true
      trace.event({ stage: 'net', name: 'card_trigger_beside_commute_card', payload: {} })
    }
    if (_cardOpen && (cardCacheId || looksLikeConfirmation || singleReady) && !cardAlreadySent) {
      trace.event({ stage: 'net', name: 'card_trigger_skipped_open_card', payload: {} })
    }
    // T1 — preview_routine refused a card that would drop a ride and gozy did not send a
    // correct one this turn → the last correct card goes out again, unchanged. Nothing lost.
    if (keepRidesRefused > 0 && !cardAlreadySent && sub) {
      const kept = await resendOpenCard(sub.id, phone)
      trace.event({ stage: 'net', name: 'keep_all_rides_resend', ok: kept, payload: { refused: keepRidesRefused } })
      if (kept) {
        cardAlreadySent = true
        cardSentThisTurn = true
        replyText = KEPT_TEXT
      }
    }

    if ((cardCacheId || looksLikeConfirmation || singleReady) && !cardAlreadySent && !bookingCreated && !useGroupFlow && !strayAffirmation && !_isCancelRequest && !_placeEditMsg && !planBlockedThisTurn && !_cardOpen && sub) {
      try {
        // The booking conversation (14 Oct): the customer's words for this booking — used for the
        // places (below) and for the card time. See ai/bookingThread.ts.
        const _infoForNet = await savedPlaceInfo(sub.id)
        const _thread = bookingThread(history, text || '', intent as any, _infoForNet)
        const _threadCustomerText = () => _thread.customerText
        // Step 0 — the AI skipped resolve this turn: force it now so the
        // card is always built from freshly verified addresses.
        if (!cardCacheId && resolveFailedThisTurn) {
          // resolve_addresses ALREADY ran this turn and could not pin every
          // address. Forcing it again does not find the missing place — it
          // makes the model substitute one it can find. Stand down and let the
          // model's clarifying text ("share a location pin") go out unchanged.
          console.log('🎴 Card trigger — resolve already failed this turn, no card')
          trace.event({ stage: 'net', name: 'card_trigger_resolve_failed', payload: { looksLikeConfirmation, singleReady } })
          // If the model ALSO drafted a confirmation ("Pickup … Drop-off … reply
          // YES"), that draft must not go out on its own: with no card behind it
          // the subscriber's "yes" is later blocked as a stray affirmation and
          // NOTHING is booked, while they believe it is. Replace it with the
          // honest question. When the draft is already a clarifying question
          // (the normal case) it is left exactly as the model wrote it.
          if (looksLikeConfirmation) {
            replyText = 'I couldn’t pin down one of those addresses on the map. ' +
                        'Could you send me a WhatsApp location pin 📍 for it? Then I’ll get your ride sorted right away. 🚗'
          }
          throw new Error('__no_card_addresses_unresolved')
        }

        if (!cardCacheId) {
          // ── THE BOOKING CONVERSATION (AK, 14 Oct 2026) ────────────────────────────
          // The places for the card come from the customer's booking conversation (see
          // ai/bookingThread.ts) — never from older chat. Order:
          //   1. code already knows a place in this message is NOT exact → no card, the AI's
          //      own question (pin / which branch) goes out;
          //   2. a SIMPLE trip (classifier: one leg, no stops, both names written in the
          //      conversation) → CODE resolves those two places — no AI call;
          //   3. otherwise the AI picks the places, but it sees ONLY the booking conversation;
          //      every place it picks must still be written there (#10).
          if (precheckNotExact) {
            console.log('🎴 Card trigger — the pre-check found a place not exact; no second pick')
            trace.event({ stage: 'net', name: 'card_trigger_precheck_not_exact', payload: { looksLikeConfirmation, singleReady } })
            // Only a real confirmation draft is replaced — the AI's branch list / pin question goes out as written.
            if (looksLikeConfirmation) {
              replyText = 'I couldn’t pin down one of those addresses on the map. Could you send me a WhatsApp location pin 📍 for it? Then I’ll get your ride sorted right away. 🚗'
            }
            throw new Error('__no_card_addresses_unresolved')
          }
          let _allowedText = _thread.allowedText
          try {
            // After Change: the places of the card being changed are allowed too.
            if (_lastGozyLine.startsWith('What should I change?')) {
              const [_sup] = await db.select({ waypoints: pending_bookings.waypoints }).from(pending_bookings)
                .where(and(eq(pending_bookings.subscriber_id, sub.id), eq(pending_bookings.status, 'superseded'),
                           sql`${pending_bookings.created_at} > now() - interval '30 minutes'`))
                .orderBy(sql`${pending_bookings.created_at} desc`).limit(1)
              const _wps: any[] = Array.isArray((_sup as any)?.waypoints) ? (_sup as any).waypoints : []
              _allowedText += ' \n ' + _wps.map(w => [w?.tag, w?.place_name, w?.address, w?.access_point_name, w?.lat != null ? `lat: ${w.lat}, lng: ${w.lng}` : ''].filter(Boolean).join(' , ')).join(' \n ')
            }
            // A pin / map link the customer sent in his last 3 messages (exact numbers must still match).
            for (const m of [...history].reverse().filter((x: any) => x?.role === 'user' && typeof x?.content === 'string').slice(0, 3)) {
              const c = String((m as any).content)
              if (/^\s*\[(location pin|google maps link)\]/i.test(c)) _allowedText += ' \n ' + c
            }
            // Fix 3 C1b: a named branch answer → the exact branch code found.
            if (_namePick) _allowedText += ' \n ' + _namePick
            // #7: "2" answering our branch question → the offered branches.
            if (_offered.length && /^\s*(?:(?:option|number|no\.?)\s*)?(?:[1-3]|(?:the\s+)?(?:first|second|third|1st|2nd|3rd|nearest|closest|last)(?:\s+(?:one|branch|option))?)\s*[.!]?\s*(?:please|pls)?\s*$/i.test(text || '')) {
              _allowedText += ' \n ' + _offered.flatMap(l => l.branches.map(b => chosenText(b))).join(' \n ')
            }
          } catch (e: any) { console.warn('[#10] allowed places read failed (conversation only):', e?.message) }
          const _customerWords = _thread.customerText.slice(0, 600)

          // 2. A simple trip → code resolves the classifier's two places (no AI call).
          const _simple = simpleTripPlaces(intent as any, _thread, _infoForNet, !!_namePick || _offered.length > 0, _lastGozyLine)
          let _places: string[] | null = _simple ? [..._simple] : null
          if (_places) trace.event({ stage: 'net', name: 'card_places_by_code', payload: { pickup: _places[0].slice(0, 80), dropoff: _places[1].slice(0, 80), lines: _thread.entries.length } })

          // 3. Otherwise the AI picks — seeing only the booking conversation.
          if (!_places) {
            console.log('🎴 Card trigger — the AI picks the places from the booking conversation')
            trace.event({ stage: 'net', name: 'card_trigger_forced_resolve', payload: { looksLikeConfirmation, singleReady, lines: _thread.entries.length } })
            const _threadMsgs: any[] = []
            for (const e of _thread.entries) {
              const prev = _threadMsgs[_threadMsgs.length - 1]
              if (!_threadMsgs.length && e.role !== 'user') continue
              if (prev && prev.role === e.role) prev.content = `${prev.content}\n\n${e.content}`
              else _threadMsgs.push({ role: e.role, content: e.content })
            }
            const _cardNote = _lastGozyLine.startsWith('What should I change?') && _allowedText.includes('lat:')
              ? ` The card being changed had these places (keep the ones the customer did not change): ${_allowedText.split(' \n ').filter(l => /lat:/.test(l)).join(' | ').slice(0, 600)}.`
              : ''
            const resolveMessages = [
              ..._threadMsgs,
              { role: 'assistant' as const, content: (response.content as any[]).length ? response.content as any : [{ type: 'text', text: '…' }] },
              {
                role:    'user' as const,
                content: 'SYSTEM: Call resolve_addresses with the pickup and destination (and any stops) of THIS booking conversation only — places the customer wrote above, or one you suggested and the customer accepted. Never a place from older chat.' + _cardNote,
              },
            ]
            const resolveResponse = await client.messages.create({
              model:       'claude-sonnet-4-6',
              max_tokens:  512,
              system:      sysBlocks() as any,
              tools:       toolDefinitions as any,
              tool_choice: { type: 'tool', name: 'resolve_addresses' } as any,
              messages:    resolveMessages,
            })
            const _use: any = resolveResponse.content.find((b) => b.type === 'tool_use' && (b as any).name === 'resolve_addresses')
            const _pl: any[] = Array.isArray(_use?.input?.places) ? _use.input.places.map((x: any) => String(x ?? '')) : []
            const _notInMsg = _pl.filter(p => !placeNamedIn(p, _allowedText, _infoForNet.labels, _infoForNet.addr))
            if (!_pl.length || _notInMsg.length) {
              console.warn('🎴 Card trigger — place(s) not in the booking conversation, no card:', _notInMsg)
              trace.event({ stage: 'net', name: 'card_trigger_place_not_in_message', payload: { places: _notInMsg.slice(0, 4).map(x => String(x).slice(0, 80)) } })
              if (looksLikeConfirmation || /\b(card|sending|send it|booked|confirm(ed)?)\b/i.test(replyText)) {
                replyText = 'Let me get this right — where should the driver pick you up, and where to? 🚗'
              }
              throw new Error('__no_card_addresses_unresolved')
            }
            _places = _pl
          }

          const result = await executeTool('resolve_addresses', { subscriber_id: sub.id, places: _places, _customer_words: _customerWords }, phone)
          console.log(`✅ Card trigger resolve result: ${result}`)
          try {
            const parsed = JSON.parse(result)
            if (parsed.all_resolved === true && parsed.cache_id) cardCacheId = parsed.cache_id
            if (Array.isArray(parsed.generic_unsaved) && parsed.generic_unsaved.length) genericAskWord = String(parsed.generic_unsaved[0])
          } catch (_) {}
          if (!cardCacheId && (looksLikeConfirmation || /\b(card|sending|send it|booked|confirm(ed)?)\b/i.test(replyText))) {
            // Not found on Google → an honest pin request, never a confirmation with no card behind it.
            replyText = 'I couldn’t pin down one of those addresses on the map. Could you send me a WhatsApp location pin 📍 for it? Then I’ll get your ride sorted right away. 🚗'
          }
        }

        if (!cardCacheId) {
          // Addresses could not be fully verified — no card (your rule).
          // The AI's text goes out as normal so the subscriber can clarify.
          console.log('🎴 Card trigger — addresses not fully resolved, no card')
          throw new Error('__no_card_addresses_unresolved')
        }

        // ── THE CARD TIME (AK, 14 Oct 2026) ─────────────────────────────────────
        // The AI already asked about the time this turn ("9pm has passed — tonight or
        // tomorrow?") → its question goes out; no card is forced over it (live 21:22).
        // Gozy Business (20 Dec, live 17:55): the customer gave NO time in this message and the classifier says the
        // time is unknown → never let the AI pick a time from older messages ("5 PM" from an earlier trip).
        // Code asks one fixed question instead (PRD CH-02: one fixed question per missing part).
        if (_bizContext && intent?.kind === 'single' && Array.isArray(intent.legs) && intent.legs.length
            && intent.legs.every((l: any) => !l?.time || String(l.time).includes('UNKNOWN'))
            && !codeTime(text || '', intent as any)) {
          console.log('🎴 Card trigger — no pickup time given; asking for it (Business)')
          trace.event({ stage: 'net', name: 'card_trigger_time_missing', payload: {} })
          replyText = 'When should Driver pick you up? You can say "now" or a time, like "6:30 PM".'
          throw new Error('__no_card_addresses_unresolved')
        }
        if (timePastThisTurn) {
          console.log('🎴 Card trigger — the AI is asking about the time; no forced card')
          trace.event({ stage: 'net', name: 'card_trigger_time_question', payload: {} })
          throw new Error('__no_card_addresses_unresolved')
        }
        // Code reads the time from the customer's own words when it is clear ("10am",
        // "tomorrow 6:30pm", "in 30 minutes", "now") and the classifier agrees → no AI call.
        // Otherwise the AI fills it in (as before).
        const _codeTime = codeTime(_threadCustomerText(), intent as any)
        const cardInputs: Array<Record<string, any>> = []
        if (_codeTime) {
          cardInputs.push({ subscriber_id: sub.id, cache_id: cardCacheId, ..._codeTime })
          trace.event({ stage: 'net', name: 'card_time_by_code', payload: { ..._codeTime } })
        } else {
          console.log('🎴 Card trigger — forcing preview_booking with cache_id', cardCacheId)
          const cardMessages = [
            ...messages,
            { role: 'assistant' as const, content: (response.content as any[]).length ? response.content as any : [{ type: 'text', text: '…' }] },
            {
              role:    'user' as const,
              content: `SYSTEM: Addresses are resolved (cache_id="${cardCacheId}"). Call preview_booking now with cache_id="${cardCacheId}" and the timing the subscriber gave in our conversation — use pickup_date + pickup_time for a clock time, OR pickup_date="relative" with relative_minutes when they said "in N minutes/hours" (or the equivalent in any language). Do not write any text.`,
            },
          ]
          const cardResponse = await client.messages.create({
            model:       'claude-sonnet-4-6',
            max_tokens:  512,
            system:      sysBlocks() as any,
            tools:       toolDefinitions as any,
            tool_choice: { type: 'tool', name: 'preview_booking' } as any,
            messages:    cardMessages,
          })
          for (const toolUse of cardResponse.content.filter((b) => b.type === 'tool_use')) {
            if (toolUse.type !== 'tool_use' || toolUse.name !== 'preview_booking') continue
            // Inject the correct cache_id from the resolve step — never
            // trust the AI's hand-copied UUID (same rule as the safety net).
            cardInputs.push({ ...(toolUse.input as Record<string, any>), cache_id: cardCacheId })
          }
        }
        {
          for (const fixedInput of cardInputs.slice(0, 1)) {
            console.log('🎴 Forcing preview_booking', fixedInput)
            const cardResult = await executeTool('preview_booking', fixedInput, phone)
            console.log(`✅ Card result: ${cardResult}`)
            // Suppress the AI's text ONLY if the card actually sent.
            // On any card failure the text confirmation goes out as backup.
            if (cardResult.includes('__card_sent')) { templateSent = true; cardSentThisTurn = true }
            else if (cardResult.includes('"blocked":true')) {
              // The package does not allow this ride (no trips, expired, on hold).
              // No card was sent — the AI's draft is a confirmation, so it MUST be
              // replaced by the real reason, in the customer's own words.
              try {
                const p = JSON.parse(cardResult)
                planBlockedThisTurn = true
                if (p.customer_message && p.customer_button) {
                  // Commute B1: refusal with the [Top up tokens] button, sent by code.
                  try {
                    await sendTopUp(phone, String(p.customer_message))
                    sentByCodeText = String(p.customer_message)
                    replyText = ''; templateSent = true
                  } catch (_) { replyText = p.customer_message }
                } else if (p.customer_message) replyText = p.customer_message
              } catch (_) { /* keep the AI text rather than nothing */ }
            }
            else if (cardResult.includes('NOT_A_TODAY_RIDE')) {
              // TRIP TYPE — this pickup is not today, so it is a SCHEDULE.
              // Send the schedule card instead of the booking card, reusing
              // the addresses we already resolved. Without this the model's
              // draft ("confirmed for tomorrow 9am") would go out with
              // nothing booked and no card — the worst possible outcome.
              let sched: any = null
              try { sched = JSON.parse(cardResult) } catch { /* handled below */ }
              const schedDate = sched?.schedule_date
              // Use the HH:MM the tool prepared — preview_routine rejects "9:00".
              const legTime = sched?.leg_time
              if (schedDate && legTime) {
                console.log(`📅 Card trigger — not today (${schedDate}); sending the SCHEDULE card instead`)
                const rResult = await executeTool('preview_routine', {
                  subscriber_id: sub.id,
                  kind: 'schedule',
                  date: schedDate,
                  legs: [{ time: legTime, cache_id: cardCacheId }],
                }, phone)
                console.log('✅ Schedule card result:', rResult)
                if (rResult.includes('__card_sent') || rResult.includes('__template_sent')) {
                  templateSent = true
                  cardSentThisTurn = true
                  replyText = ''
                } else {
                  replyText = 'Let me set that up as a schedule — I’ll send a card to confirm in a moment. If you don’t see it shortly, just resend your request.'
                }
              } else {
                // Cannot build the schedule call (no clock time — e.g. the
                // customer said "in 2 hours" for another day). Never let the
                // draft confirmation stand.
                replyText = 'Let me set that up for you — what time would you like that ride?'
              }
            }
            else if (/time is in the past/i.test(cardResult)) {
              // 14 Oct: the clock time has passed today → ask, never a card for tomorrow unasked (live 21:22).
              const _hhmm = String(fixedInput.pickup_time ?? '')
              const _nice = /^\d{2}:\d{2}$/.test(_hhmm) ? (() => { const [h, m] = _hhmm.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''}${h >= 12 ? 'pm' : 'am'}` })() : _hhmm
              replyText = `That time has already passed today — did you mean later tonight, or tomorrow${_nice ? ` at ${_nice}` : ''}? 🚗`
              trace.event({ stage: 'net', name: 'card_time_past_asked', payload: { time: _hhmm } })
            }
            else if (/less than \d+ minutes away/i.test(cardResult)) {
              // AK 20 Nov (review 5.2): no fixed sentence — the AI writes the answer itself from the rule; code only gives it the clock.
              const _clock = noticeClock()
              let _own = ''
              try {
                const nResp = await client.messages.create({
                  model: 'claude-sonnet-4-6', max_tokens: 200, system: sysBlocks() as any,
                  tools: toolDefinitions as any, tool_choice: { type: 'none' } as any,
                  messages: [...messages, { role: 'user' as const, content: `SYSTEM: The customer asked for a ride that is less than ${MIN_NOTICE_TEXT} from now. Nothing is booked and no card was sent. The rule: a ride today needs ${MIN_NOTICE_TEXT} notice. It is now ${_clock.now} in Dubai, so the EARLIEST pickup is ${_clock.earliest}. Write ONE short, polite message to the customer in their language: tell them this rule kindly, offer exactly ${_clock.earliest} (never another time; write times like "${_clock.earliest}") and end with a question asking whether to book it. Do not say anything is booked or sent.` }],
                })
                _own = (nResp.content as any[]).filter((b: any) => b.type === 'text').map((b: any) => String(b.text ?? '')).join('').trim()
              } catch (e: any) { console.warn('[claude] notice reply not written by the AI:', e?.message) }
              // the AI's own words (they must end with the question, so a "yes" is read as the answer — FIX 8);
              // only if that call fails, a plain line built from the same facts (never silence)
              const _ownOk = !!_own && /\?[^\p{L}\p{N}]*$/u.test(_own)
              replyText = _ownOk ? _own : `Sorry, a ride today needs ${MIN_NOTICE_TEXT} notice 🙏\nThe earliest pickup is *${_clock.earliest}*.\nShall I book it for you?`
              trace.event({ stage: 'net', name: 'card_time_notice_asked', payload: { earliest: _clock.earliest, by: _ownOk ? 'ai' : 'fallback' } })
            }
            else if (cardResult.includes('already_booked')) {
              // STEP 3 — the ride is already booked; a stray "yes"/re-trigger tried
              // to re-book it. No card was sent; give a clean no-duplicate reply.
              // templateSent stays false, so this replyText is what the subscriber sees.
              replyText = 'You already have that ride — I won’t create a duplicate. Want a different time or place instead?'
            }
          }
        }
      } catch (err: any) {
        if (err?.message !== '__no_card_addresses_unresolved') {
          console.error('🎴 Card trigger failed (falling back to text):', err.message)
        }
        // Do NOT suppress text — the AI's confirmation is the backup,
        // so the subscriber is never left without a reply.
      }
    }
    // D11b: no booking card went out (a weekday, a refusal, a schedule) → exactly today's answer, nothing else.
    if (_d11b && !cardSentThisTurn && !sentByCodeText) { replyText = _d11bReply; planBlockedThisTurn = false }   // (a refusal code already SENT — e.g. no tokens — stays as it is)

    // Fix 4 — a generic word with nothing saved: the fixed question replaces
    // whatever the model drafted (no card was sent — all_resolved was false).
    if (genericAskWord && !cardCacheId && !templateSent && !bookingCreated && !cardAlreadySent && !planBlockedThisTurn) {
      replyText = genericAskText(genericAskWord)
      trace.event({ stage: 'net', name: 'generic_place_ask', payload: { word: genericAskWord } })
    }

    // If a tool already sent a code template this turn, suppress the
    // AI's own text so the subscriber sees ONLY the template/card.
    if (templateSent) replyText = ''

    // ── "BOOKED" WORD CHECK — LOG ONLY (AK, 30 Sep 2026) ──────────────────
    // The old SAFETY NET here (Phase 10, before the cards existed) force-called
    // create_booking whenever the reply contained the word "booked" — including
    // "Nothing is booked". It created real rides nobody confirmed. It is GONE.
    // The AI no longer has a booking tool at all (tools.ts): a ride is created
    // ONLY by code — the yellow card's Confirm button, a typed yes to that card
    // (index.ts), or the schedule engine. This block only records, for the log,
    // when the model uses the word without a booking existing this turn.
    if (/\bbooked\b/i.test(replyText) && !bookingCreated && sub) {
      trace.event({ stage: 'net', name: 'booked_word_no_booking', payload: { text: replyText.slice(0, 160) } })
      // Narrow honesty check: a reply that OPENS with "Booked" (the old
      // confirmation script) while no booking exists is a false claim — replace
      // it. Anything else ("Nothing is booked", "your 5pm ride is booked" after
      // get_my_bookings) is left exactly as the model wrote it.
      // Only when the FIRST LINE is a bare "Booked" confirmation (old script:
      // "Booked. 5pm from home ✅"). A list heading ("*Booked rides:*") or
      // "Booked already — A6889" after get_my_bookings is left alone.
      const _firstLine = replyText.split('\n')[0]
      if (/^\W*booked\b(?![^\n]*\b(already|rides?|trips?)\b)/i.test(_firstLine) && !templateSent) {
        console.warn('🚫 False "Booked" reply replaced — nothing was booked this turn')
        trace.event({ stage: 'net', name: 'false_booked_replaced', payload: { text: replyText.slice(0, 160) } })
        replyText = 'Nothing is booked yet — please tap Confirm on the card, or tell me the ride and I’ll send you one. 🙂'
      }
    }

    // ── ROUTINE / SCHEDULE NET ───────────────────────────────
    // Mirrors the on-demand card net, for the group path. In CHAT a routine or
    // schedule can only ever reach the yellow PREVIEW card — the actual "set"
    // happens LATER, when the customer taps Confirm (routineButtons.ts, a
    // separate webhook). So on a group setup the model must NEVER confirm in
    // text. This net fires ONLY when the model claimed a routine/schedule was
    // set on a group setup WITHOUT the card having been sent (the exact failure
    // that shipped a fabricated "Routine is set" with no trips). Best-effort: it
    // forces preview_routine so the real card+buttons go out; if a card can't be
    // sent, the fabricated success text is REPLACED with a safe, honest message.
    // The normal path (model called preview_routine itself → cardAlreadySent)
    // skips this entirely, so a working flow is never touched.
    if (useGroupFlow && !cardAlreadySent && !templateSent && !bookingCreated && !planBlockedThisTurn && !_isCancelRequest && !((_commuteSetup || (_commutePlan && (intent?.days_of_week ?? []).some((d: number) => d >= 1 && d <= 5))) && intent?.kind !== 'schedule') && sub) {   // P1: a skip / cancel never builds a plan card · B2: nor a weekly routine during the commute setup (plan_commute)
      const groupSuccessClaim =
        /\b(routine|schedule)\b[^.!?\n]{0,40}\b(is set|set up|all set|confirmed|sorted|active|ready|good to go|done|in place)\b/i.test(replyText)
      if (groupSuccessClaim) {
        console.warn('🔁 Routine net — model claimed a routine/schedule was set with NO card sent; forcing preview_routine')
        let cardSent = false
        try {
          const rMessages = [
            ...messages,
            { role: 'assistant' as const, content: response.content as any },
            {
              role:    'user' as const,
              content: 'SYSTEM: This is a routine/schedule setup and the CONFIRM card was NOT sent. Call preview_routine NOW using the kind ("routine" or "schedule"), days_of_week (routine) or date (schedule), start_date if the customer gave one, and each leg as { time, cache_id } from the addresses already resolved in our conversation. Do not write any text.',
            },
          ]
          const rResponse = await client.messages.create({
            model:       'claude-sonnet-4-6',
            max_tokens:  512,
            system:      sysBlocks() as any,
            tools:       toolDefinitions as any,
            tool_choice: { type: 'tool', name: 'preview_routine' } as any,
            messages:    rMessages,
          })
          if (rResponse.stop_reason === 'tool_use') {
            for (const toolUse of rResponse.content.filter((b) => b.type === 'tool_use')) {
              if (toolUse.type !== 'tool_use' || toolUse.name !== 'preview_routine') continue
              console.log('🔁 Routine net — forcing preview_routine', toolUse.input)
              const rResult = await executeTool('preview_routine', { ...(toolUse.input as Record<string, any>), _customer_words: (text || '').slice(0, 600) }, phone)
              console.log('✅ Routine net result:', rResult)
              if (rResult.includes('__card_sent') || rResult.includes('__template_sent')) cardSent = true
            }
          }
        } catch (err: any) {
          console.error('🔁 Routine net force failed:', err?.message)
        }
        if (cardSent) {
          // The card (with Confirm / Edit / Cancel) speaks — never send the
          // model's fabricated text alongside it. Set templateSent so the
          // empty-reply floor below does NOT re-add a nudge on top of the card.
          templateSent = true
          cardSentThisTurn = true
          replyText = ''
        } else {
          // GUARANTEE: a fabricated "routine is set" must never reach the
          // customer when nothing was actually set up.
          console.warn('🔁 Routine net — card could not be sent; replacing the false confirmation with a safe message')
          replyText = "Let me get that set up for you — I'll send a card to confirm in a moment. If you don't see it shortly, just resend your request."
        }
      }
    }

    // ── GREEN CONFIRMED CARD on a typed / AI booking ─────────
    // LEGACY (30 Sep 2026): the model has no booking tool, so bookedResult is
    // always null and this block never runs. Left in place, untouched, on purpose.
    // A ride booked through the typed-"yes" / safety-net path (this file) must
    // give the SAME green confirmed card the tap-Confirm button gives. Before
    // this, typing "yes" only got a one-line text, which felt less certain to the
    // customer. We reuse the exact sendConfirmedCard the button uses, built from
    // the card_waypoints create_booking hands back. This file runs ONLY for typed
    // messages (button taps go through preBookingButtons), so a booking here is
    // never the button path → no double card. Best-effort: it can NEVER break the
    // booking. On ANY failure (e.g. the subscriber has no main driver) we KEEP the
    // AI's "Booked ✅" text as the fallback — exactly like the button path does.
    if (bookedResult?.booking_id && Array.isArray(bookedResult.card_waypoints)
        && bookedResult.card_waypoints.length >= 2 && !useGroupFlow && sub) {
      try {
        await sendConfirmedCard(phone, sub.id, {
          waypoints:     bookedResult.card_waypoints,
          scheduled_for: bookedResult.scheduled_for_utc,
        }, bookedResult.booking_id)
        replyText = ''      // the green card speaks — don't also send the "Booked" text
        templateSent = true // stop the empty-reply floor from adding a nudge on top
      } catch (cardErr: any) {
        console.warn('[greenCard] typed-path green card failed — keeping text fallback:', cardErr?.message)
      }
    }

    // ── SAVE-PLACE NET — CODE guarantees the save ──────────────
    // The model often SAYS "saved" without ever calling save_subscriber_place, so
    // nothing lands in the DB (and a saved place must carry coordinates). When the
    // customer clearly asks to save a place, CODE does it: resolve the place to
    // coordinates (search_place), then write it (save_subscriber_place). Never fake
    // "saved"; if it can't be pinned, ask for a location pin. Skipped entirely when
    // the model already saved successfully this turn (placeSaved).
    // A save COMMAND — "save X as Y" — but NOT a question that merely contains the
    // words ("how do I save money as a subscriber?"). Fire on the pattern unless the
    // message is a question (ends with "?" or opens with a question word). This still
    // catches "Gozy, save Marina Mall as mymall" (a real command with a name prefix).
    // Did the label come from Gozy's OWN save/update proposal (trusted) or from the
    // customer's free text (must be validated against real saved places below)?
    let _updFromProposal = false
    if (!_updLabel) {
      // A bare confirmation right after Gozy proposed a save/update — take the
      // label Gozy named ("Shall I update your **home**…" → "home").
      const _affirm = /^\W*(yes|yep|yeah|yup|sure|ok(?:ay)?|correct|confirm|go\s*ahead|do\s*it|please\s*do|this\s*one|that\s*one|update\s*it|change\s*it|save\s*it|right)\b/i.test(_t)
      if (_affirm) {
        // Gozy's PREVIOUS reply — read from `history` (the stored conversation),
        // NOT from `messages`, which by now also holds this turn's tool_use /
        // tool_result rounds and would return the model's own preamble.
        let _lastAsst = ''
        for (let i = history.length - 1; i >= 0; i--) {
          if ((history[i] as any)?.role === 'assistant') {
            const c = (history[i] as any).content
            _lastAsst = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: any) => b?.text || '').join(' ') : ''
            break
          }
        }
        // Only treat the affirmation as a place-save confirm if Gozy's message was
        // actually about saving/updating a PLACE (mentions address/place/pin/save) —
        // never a booking-time change like "change your pickup to 5pm".
        const _asstAboutPlace = /\b(save|saved|address|place|location|pin)\b/i.test(_lastAsst)
        // Two proposal shapes:
        //  (1) "…update your **home** to…" — Gozy named an EXISTING label → must
        //      still pass the existence gate below (it is NOT auto-trusted, so a
        //      reply like "set your pickup from your home to…" cannot overwrite home).
        //  (2) "…save it as **Gym**…" — Gozy proposed a NEW label → trusted. The
        //      label must be bold-wrapped or end at punctuation / "for|next|so", so
        //      the prompt's own "Save it as a place, or book…" can never yield "a".
        const _prop1 = _asstAboutPlace ? _cleanLbl(_lastAsst.match(/\b(?:update|set|save|change)\s+your\s+(?:(?:saved|current|existing)\s+)?\*{0,2}([a-z][a-z0-9 ]{1,18}?)\*{0,2}\b(?:\s+(?:to|address|place|now)|[*.?!,:])/i)?.[1] || '') : ''
        const _prop2 = _asstAboutPlace ? _cleanLbl(
          _lastAsst.match(/\bsave\s+(?:it|this|that)\s+as\s+\*\*([a-z][a-z0-9 ]{1,18}?)\*\*/i)?.[1]
          || _lastAsst.match(/\bsave\s+(?:it|this|that)\s+as\s+([a-z][a-z0-9 ]{1,18}?)(?=\s*(?:for\b|next\b|so\b|[*.?!,]|$))/i)?.[1]
          || ''
        ) : ''
        if (_prop2 && !_badLabel(_prop2)) { _updLabel = _prop2; _updFromProposal = true }   // Gozy named a NEW label itself
        else if (_prop1 && !_badLabel(_prop1)) { _updLabel = _prop1 }                        // existing label → existence gate applies
      }
    }

    // Recent pin/link coordinates — the GATE for an update-save AND the coord
    // source for any context-ref save. Newest pair wins.
    const _ctxCoords = (() => {
      // Only the 3 most recent user turns (+ the current message) — a pin the
      // customer just shared for THIS save, not a stale one from an earlier ride.
      // Scan `history` (stored turns only): `messages` also contains this turn's
      // tool_result entries as role 'user', which would silently eat the window.
      const recent = [text || '', ...[...history].reverse()
        .filter((m: any) => m.role === 'user')
        .map((m: any) => (typeof m.content === 'string' ? m.content : ''))
        .slice(0, 3)]
      for (const tt of recent) {
        const cm = tt.match(/lat:\s*(-?\d+(?:\.\d+)?)\s*[, ]+\s*lng:\s*(-?\d+(?:\.\d+)?)/i)
        if (cm) {
          const la = parseFloat(cm[1]), ln = parseFloat(cm[2])
          if (isFinite(la) && isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180) {
            const a = tt.replace(/^\s*\[(Location pin|Google Maps link)\]\s*/i, '').replace(/[,(]?\s*lat:.*$/i, '').trim()
            return { lat: la, lng: ln, addr: a || 'Pinned location', fromLink: /^\s*\[Google Maps link\]/i.test(tt) }
          }
        }
      }
      return null
    })()

    // EXISTENCE GATE — a DIRECT "change/update my X" must target a place that is
    // actually saved (any label, custom ones included). This blocks everyday nouns
    // ("update my meeting to 5pm", "set my alarm") from ever being saved as a place.
    // A label Gozy proposed itself (_updFromProposal) is already trusted, so it skips
    // the check. If the lookup fails, we DON'T fire (fail safe).
    let _updLabelExists = false
    if (_updLabel && !_updFromProposal && !!_ctxCoords && sub) {
      try {
        const _gp = await executeTool('get_subscriber_places', { subscriber_id: sub.id }, phone)
        const _pl = JSON.parse(_gp)
        const _labels: string[] = (Array.isArray(_pl?.places) ? _pl.places : [])
          .map((p: any) => String(p?.label ?? '').toLowerCase())
        _updLabelExists = _labels.includes(_updLabel.toLowerCase())
      } catch (_) { _updLabelExists = false }
    }
    const _updateIntent = !!_updLabel && !!_ctxCoords && (_updFromProposal || _updLabelExists)
    const _saveIntent = _saveAsIntent || _updateIntent
    // Never send a save reply on top of a card/booking produced this turn.
    if (_saveIntent && !placeSaved && !templateSent && !bookingCreated && sub) {
      // Label + place phrase depend on which branch fired.
      let saveLabel = '', savePlaceRaw = '', _isContextRef = true
      let saveNetDone = false   // an honest reply already went out (pin-protected place) — no "couldn't pin" fallback
      if (_saveAsIntent) {
        // "save X as Y" — take what follows "as", stop at the first natural
        // boundary, drop a leading my/the/a, cap to a few words.
        let _rawLabel = (_t.match(/\bas\s+(.+)$/i)?.[1] ?? '')
        _rawLabel = _rawLabel.split(/\s*,|\s+and\s+|\s+please\b|\s+for\s+|\n/i)[0] || ''
        saveLabel = _rawLabel
          .replace(/^\s*(my|the|a)\s+/i, '')
          .replace(/^["'*\s]+|["'*.,!?\s]+$/g, '')
          .trim()
          .split(/\s+/).slice(0, 3).join(' ')
        const _placeM = _t.match(/\bsave\s+(.+?)\s+as\b/i)
        savePlaceRaw = _placeM ? _placeM[1].trim() : ''
        _isContextRef = !savePlaceRaw
          || /^(the|a|an|my|this|that|it|here|there)$/i.test(savePlaceRaw)
          || /\b(this|that|it|here|there|pin|link|location|address|spot|place|drop|pickup|destination)\b/i.test(savePlaceRaw)
      } else {
        // Update branch — always a context ref; the pin/link coords are the source.
        saveLabel = _updLabel
        savePlaceRaw = ''
        _isContextRef = true
      }
      if (saveLabel) {
        try {
          let addr: string | null = null, lat: any = null, lng: any = null
          let placeName: string | null = null   // the Google place name ("in5 Tech") — kept apart from the tag, shown first on cards
          // Step 1 — a pin / Google link the customer just sent carries EXACT coords.
          // For a context reference ("save this address as home") this is the RIGHT
          // source, so check it FIRST — never Google-search a vague phrase like
          // "this address" (that saved the wrong place). Newest coordinate pair wins.
          if (_isContextRef && _ctxCoords) {
            lat = _ctxCoords.lat; lng = _ctxCoords.lng; addr = _ctxCoords.addr
            // A Google-link NAME ("Fitness First Al Barsha") is a place name. A pin's reverse-geocoded street,
            // a "dropped pin" link (coordinates as name) or an address-style link name is not — the save tool then looks the name up.
            if (_ctxCoords.fromLink && addr && addr.length <= 60
                && !/^(pinned location|location at)/i.test(addr.trim())
                && !/\d+°|^-?\d{1,3}\.\d+|\s-\s|\b(rd|road|st|street|ave|avenue|blvd)\b/i.test(addr)) placeName = addr.trim()
            console.log('💾 Save-place net — using exact coordinates from a pin / Google link in context')
          }
          // Step 2 — an explicit real place name ("save Marina Mall as mymall") →
          // search Google for it. Only for a non-context-ref place phrase.
          if (lat == null && !_isContextRef && savePlaceRaw) {
            const sr = await executeTool('search_place', { query: savePlaceRaw }, phone)
            try { const p = JSON.parse(sr); if (p.found && p.lat != null && p.lng != null) { addr = p.address; lat = p.lat; lng = p.lng; if (p.name) placeName = String(p.name) } } catch (_) {}
          }
          // Step 3 — still nothing (a save-as context ref with no pin, or a search
          // miss) → let the model pick the exact place, then WE save it. An UPDATE
          // must use the pin the customer just sent, so it never fabricates here.
          if (lat == null && _saveAsIntent) {
            const sMsgs = [
              ...messages,
              { role: 'assistant' as const, content: response.content as any },
              { role: 'user' as const, content: `SYSTEM: The customer wants to save a place labelled "${saveLabel}". Call search_place with the exact place from our conversation (a real place name or full address). Do not write any text.` },
            ]
            const sResp = await client.messages.create({
              model: 'claude-sonnet-4-6', max_tokens: 256, system: sysBlocks() as any,
              tools: toolDefinitions as any, tool_choice: { type: 'tool', name: 'search_place' } as any, messages: sMsgs,
            })
            if (sResp.stop_reason === 'tool_use') {
              for (const tu of sResp.content.filter((b) => b.type === 'tool_use')) {
                if (tu.type !== 'tool_use' || tu.name !== 'search_place') continue
                const sr = await executeTool('search_place', tu.input as Record<string, any>, phone)
                try { const p = JSON.parse(sr); if (p.found && p.lat != null && p.lng != null) { addr = p.address; lat = p.lat; lng = p.lng; if (p.name) placeName = String(p.name) } } catch (_) {}
              }
            }
          }
          // Step 2 — WRITE it (coords invariant: never save a place without a pin).
          if (addr && lat != null && lng != null) {
            const saveRes = await executeTool('save_subscriber_place', { subscriber_id: sub.id, label: saveLabel, address_text: addr, lat, lng, ...(placeName ? { place_name: placeName } : {}) }, phone)
            let savedAddr = addr, savedVerb = 'Saved'
            let savedName: string | null = placeName
            let routineNotice = ''
            let pinProtected = false
            try { const p = JSON.parse(saveRes); if (p.success) { placeSaved = true; if (p.saved_as) savedAddr = p.saved_as; if (p.action === 'updated') savedVerb = 'Updated'; if (p.place_name) savedName = String(p.place_name); if (p.routine_notice) routineNotice = String(p.routine_notice); if (p.label) saveLabel = String(p.label); placeSavedLabel = String(saveLabel ?? '') } else if (/PIN_PROTECTED/.test(String(p.error ?? ''))) pinProtected = true } catch (_) {}
            if (pinProtected) {
              // AK 9 Nov: the place was set from the customer's own pin — a typed / searched place can't move it
              trace.event({ stage: 'net', name: 'save_pin_protected_reply', payload: { label: saveLabel } })
              replyText = `Your **${saveLabel}** was saved from your own location pin, so I kept it 📍 To move it, please send a new pin of the right spot.`
              saveNetDone = true
            }
            // Rule: an address starts with the place name — the reply follows the card ("in5 Tech, King Salman …").
            if (placeSaved && savedName && !savedAddr.toLowerCase().startsWith(savedName.toLowerCase())) savedAddr = `${savedName}, ${savedAddr}`
            if (placeSaved) {
              console.log(`💾 Save-place net — ${savedVerb.toLowerCase()} "${saveLabel}" → ${savedAddr}`)
              trace.event({ stage: 'net', name: 'save_place', ok: true, payload: { action: savedVerb, label: saveLabel, address: savedAddr, fromUpdate: _updateIntent } })
              replyText = `${savedVerb} · **${saveLabel}** 📍 ${savedAddr}. Not the right spot? Send a pin and I'll fix it.`
              // A23 (AK, 13 Oct): a routine still uses the old spot → say so (rides are not changed).
              if (routineNotice) replyText += `\n\n${routineNotice}`
            }
          }
        } catch (e: any) {
          console.error('💾 Save-place net failed:', e?.message)
        }
        // Honest fallback OUTSIDE the try — so an exception in the forced call can
        // never leave the model's fabricated "saved" text as the reply.
        if (!placeSaved && !saveNetDone) {
          console.warn('💾 Save-place net — could not save the place; asking for a pin')
          trace.event({ stage: 'net', name: 'save_place', ok: false, payload: { label: saveLabel, fromUpdate: _updateIntent } })
          replyText = `I couldn't pin that place well enough to save it. Share a location pin (📍) or the full address and I'll save it as **${saveLabel}**.`
        }
      }
    }

    // ── A (fix 2, AK 13 Oct 2026) — NEVER A FAKE "SAVED" ───────────────────
    // Live 10:29:59: "Saved · office 📍 DIFC Conference Centre…" went out and
    // nothing was saved (no save step ran). A reply that says a place was saved /
    // updated is sent only when a save really happened this turn — or when it is
    // true already (that label IS saved at that place, e.g. "yes, your gym is
    // saved · Mall of the Emirates"). Otherwise the honest line replaces it.
    if (!placeSaved && !templateSent && sub && replyText) {
      const _claim =
        replyText.match(/\b(?:saved|updated)\s*·\s*\*{0,2}([\p{L}\p{N} ]{1,30}?)\*{0,2}\s*(?:📍|\n|$)/iu)
        ?? replyText.match(/\b(?:i'?ve|i have|has been|have been|is now|now)\s+(?:saved|updated)\b(?![^.\n]{0,30}\b(?:ride|booking|trip|time|schedule|routine|card|pickup time)\b)[^.\n]{0,40}?\bas\s+(?:your\s+)?\*{0,2}([\p{L}\p{N} ]{1,30}?)\*{0,2}(?:[.!,\n📍✅]|$)/iu)
        ?? replyText.match(/\byour\s+\*{0,2}([\p{L}\p{N}]{2,20})\*{0,2}\s+(?:is|has been)\s+(?:saved|updated)\b/iu)
      // "your X has been updated": a place claim only when X is one of his saved labels, a
      // place word, or the reply shows a 📍 place — never "your pickup / flight / title …".
      const _placeLike = async (lbl: string) => {
        if (/📍/.test(replyText)) return true
        if (/^(home|house|office|work|gym|school|apartment|flat|villa)$/i.test(lbl)) return true
        try { return (await savedLabelSet(sub.id)).has(canonicalLabel(lbl)) } catch { return false }
      }
      const _isPattern3 = !!_claim && !/\b(?:saved|updated)\s*·/i.test(replyText) && !/\bas\s+(?:your\s+)?\*{0,2}[\p{L}\p{N}]/iu.test(replyText)
      const _negated = /\b(not|n't|couldn'?t|unable|haven'?t|wasn'?t)\b[^.\n]{0,25}\b(saved|updated)\b/i.test(replyText)
      const _lbl0 = String(_claim?.[1] ?? '').trim().replace(/^(your|my|the)\s+/i, '')
      // Not a place: "your note has been saved", "saved as your preference".
      const _notPlace = /^(note|notes|preference|preferences|booking|ride|rides|trip|request|details|detail|time|schedule|routine|card|payment|number|name|email|info|information|message|change|changes|settings?|feedback|plan|it|that|this|pickup|drop|dropoff|flight|address|title|complaint|location|profile|account|package|balance|phone|reservation|order)$/i.test(_lbl0)
      if (_claim && !_negated && !_notPlace && (!_isPattern3 || await _placeLike(_lbl0))) {
        const _lbl = _lbl0
        let _isTrue = false
        try {
          const rows = await db.select({ label: subscriber_places.label, address_text: subscriber_places.address_text, place_name: subscriber_places.place_name })
            .from(subscriber_places).where(eq(subscriber_places.subscriber_id, sub.id))
          const _r = _pnorm(replyText)
          const _row = (rows as any[]).find(r => canonicalLabel(String(r.label ?? '')) === canonicalLabel(_lbl))
          const _named = !!_row && (
            (_row.place_name && _r.includes(_pnorm(String(_row.place_name)))) ||
            (_row.address_text && _r.includes(_pnorm(String(_row.address_text).split(/,| - /)[0]))))
          // TRUE when that label IS saved and the reply names that place — or names no place at all
          // ("Yes, your home is saved ✅"). A reply naming ANOTHER place (📍 …) is the fake.
          // Only "is SAVED" can be a bare truth; "has been UPDATED" must name the new place.
          const _bare = !!replyText.match(/\byour\s+\*{0,2}([\p{L}\p{N}]{2,20})\*{0,2}\s+(?:is|has been)\s+saved\b/iu) && !/📍/.test(replyText) && !/\bupdated\b/i.test(replyText)
          _isTrue = !!_row && (_named || _bare)
        } catch (_) { _isTrue = false }
        if (!_isTrue) {
          console.warn(`💾 Fake "saved" reply blocked — nothing was saved this turn (label "${_lbl}")`)
          trace.event({ stage: 'net', name: 'fake_saved_blocked', payload: { label: _lbl, text: replyText.slice(0, 160) } })
          replyText = _lbl
            ? `I couldn't save it yet 🙏 Please send a location pin 📍 of the place and I'll save it as **${_lbl}**.`
            : `I couldn't save it yet 🙏 Please send a location pin 📍 of the place and I'll save it for you.`
        }
      }
    }

    // ── P1 FAKE SKIP / CANCEL GUARD (30 Oct 2026, AK) ─────────────────────
    // The AI has no tool that skips or cancels — only the customer's Yes tap
    // (or typed yes) does, in code. So a reply that SAYS a ride / day / plan is
    // skipped or cancelled, when no card went out this turn and nothing really
    // changed in the last minutes, is a fake: it is replaced by an honest line.
    if (!templateSent && replyText.trim()) {
      const _claim = /\b(?:is|are|was|were|got|been|now|i)\s+(?:all\s+|now\s+|been\s+|successfully\s+)?(?:skipped|cancell?ed|paused)\b|\bi(?:[’']ve| have)\s+(?:\w+\s+){0,2}(?:skipped|cancell?ed|paused)\b|\bi[’']ll\s+(?:go ahead and\s+|now\s+)?(?:skip|cancel|pause)\b|^\W*(?:skipped|cancell?ed|paused)\b|\b(?:skipped|cancell?ed|paused)\b[^\n]{0,20}✅|✅[^\n]{0,20}\b(?:skipped|cancell?ed|paused)\b/im
      const _neg = /\b(?:not|nothing|never|haven[’']t|hasn[’']t|isn[’']t|aren[’']t|wasn[’']t|won[’']t|can[’']t|cannot|if|when|once|after)\b[^.\n]{0,30}\b(?:skipped|cancell?ed|paused)\b/i
      // Checked only when the customer asked to cancel / skip now (not "why was it
      // cancelled?"), or when the AI says it did it itself ("I've skipped…").
      const _first = /\bi(?:[’']ve| have| just)\s+(?:\w+\s+){0,2}(?:skipped|cancell?ed|paused)\b|\bi[’']ll\s+(?:go ahead and\s+|now\s+)?(?:skip|cancel|pause)\b|\bdone\b[^\n]{0,30}\b(?:skipped|cancell?ed|paused)\b/i
      const _askingWhy = /^\s*(why|when|was|were|did|is|are|has|have|what|which|how)\b/i.test(text || '')
      if (((_isCancelRequest && !_askingWhy && _claim.test(replyText)) || _first.test(replyText)) && !_neg.test(replyText)) {
        let _real = true
        try { const { realChangeRecently } = await import('../planActions'); _real = await realChangeRecently(phone) } catch { _real = true }
        if (!_real) {
          console.warn('🛑 Fake skip/cancel reply blocked — nothing was changed this turn')
          trace.event({ stage: 'net', name: 'fake_cancel_blocked', payload: { text: replyText.slice(0, 160) } })
          replyText = 'Nothing changes until you tap *Yes* on the confirm button 🙏 Tell me which ride or day and I’ll send it.'
        }
      }
    }

    // B2 (A2) + T9 (AK 8 Nov): home / office saved in chat during the commute setup →
    // "🏠 Home saved ✅ Thank you!" (its own message), then the fixed next step instead of the "Saved" line:
    // both saved now → the work hours · one still missing and gozy was asking for places → that place.
    if (placeSaved && _commuteSetup && !_commuteHadBoth && !templateSent && !cardAlreadySent && /^(home|house|office|work)$/i.test(placeSavedLabel.trim()) && sub) {
      try {
        const cst2 = await loadCommuteState(sub.id)
        if (cst2?.isCommute && !cst2.planRef && !cst2.pending) {
          const _savedKey: 'home' | 'office' = /^(home|house)$/i.test(placeSavedLabel.trim()) ? 'home' : 'office'
          const _still = commuteMissing(cst2)
          const _inSetup = history.slice(-8).some((h: any) => h?.role === 'assistant' && COMMUTE_ASK_RE.test(String(h?.content ?? '')))
          const _next = !_still.length ? COMMUTE_TIMES_ASK : (_inSetup && !_still.includes(_savedKey)) ? commutePlaceAsk(_still[0]) : null
          if (_next) {
            try { await commuteSay(phone, COMMUTE_PLACE_SAVED(_savedKey)); replyText = _next }
            catch { replyText = `${COMMUTE_PLACE_SAVED(_savedKey)}\n\n${_next}` }
            trace.event({ stage: 'net', name: 'commute_place_saved_next', payload: { saved: _savedKey, next: _still[0] ?? 'times' } })
          }
        }
      } catch (e: any) { console.warn('[claude] commute places check failed:', e?.message) }
    }
    // B2 honesty net (the routine net is off during the commute setup): the plan is set ONLY by the
    // ✅ Confirm tap — a reply claiming it is set, with no card this turn, is replaced.
    if ((_commuteSetup || (_commutePlan && _commuteCardWaiting && /next week/i.test(replyText))) && !cardAlreadySent && !templateSent && sub
        && /\b(commute|plan)\b[^.!?\n]{0,40}\b(is|has been|all)\s+(set|confirmed|created|changed|updated)\b/i.test(replyText)
        && !/\b(tap|once|after|when you)\b/i.test(replyText)) {
      trace.event({ stage: 'net', name: 'commute_false_set', payload: { text: replyText.slice(0, 160) } })
      replyText = _commutePlan
        ? 'Your plan for next week isn’t set yet 🙂 Please tap ✅ Confirm on your commute card above 👆'
        : _commuteCardWaiting
        ? 'Your commute plan isn’t set yet 🙂 Please tap ✅ Confirm on your commute card above 👆'
        : _commuteMissing.length
        ? `Nothing is set yet 🙂 ${commutePlaceAsk(_commuteMissing[0] === 'office' ? 'office' : 'home')}`   // T9: one place at a time
        : 'Nothing is set yet 🙂 Just tell gozy when you start and finish work, and I’ll send your commute card to confirm.'
    }

    // 11 Nov (live 13:47): "what is my regular commute plan?" → the AI copied a memo line, nothing was left →
    // "Sorry, I didn't catch that". A plan member asking for their plan with no reply → code sends the plan card.
    // D9 (AK 20 Nov): the AI wrote "here is your plan 👆" but no card went out → code sends the plan card instead of that text.
    const _planPointer = !!replyText.trim() && /\bplan\b[^\n]{0,40}👆|👆[^\n]{0,10}$/iu.test(replyText) && /\bplan\b/i.test(replyText)
    if (!templateSent && (!replyText.trim() || (_planPointer && !_commuteCardWaiting)) && _commutePlan && sub && !cardAlreadySent && !bookingCreated   // a waiting yellow card: the 👆 is about that card
        && (_planPointer || /\b(?:what|show|see|send|tell|which|check|view)\b[^\n]{0,30}\bplan\b|\bmy (?:regular |weekly |routine )?(?:commute )?plan\b/i.test(text || ''))) {
      try {
        const r = await executeTool('plan_request', { subscriber_id: sub.id, action: 'my_plan' }, phone)
        if (r.includes('__card_sent')) { cardAlreadySent = true; cardSentThisTurn = true; cardMemoSaved = true; templateSent = true; replyText = '' }   // plan_request writes its own "[Sent: …]" line
        trace.event({ stage: 'net', name: 'plan_card_by_code', payload: { sent: r.includes('__card_sent') } })
      } catch (e: any) { console.warn('[plan] card by code failed:', e?.message) }
    }

    // EMPTY-REPLY FLOOR — the customer must never get silence. If no card was
    // sent (templateSent false) and the model produced no text (e.g. a group
    // setup where a leg couldn't be pinned and the model only tried a now-blocked
    // single-ride tool), send a safe, honest nudge instead of an empty message.
    if (!templateSent && !replyText.trim()) {
      replyText = echoDropped
        ? 'Got it 👍 Whenever you’d like a ride, just tell me where and when.'
        : resolveFailedThisTurn   // AK 8 Nov: only when a place really was not found this turn
        ? "I'm on it — could you share the exact place or a location pin (📍) for the spot I couldn't find, and I'll line up your trips?"
        : 'Sorry, I didn’t catch that 🙏 Could you say it once more?'
    }

    if (cardSentThisTurn && !replyText.trim() && !cardMemoSaved) {
      // 14 Oct: a card went out and no text — leave one memo line so the next message starts a NEW
      // booking conversation (ai/bookingThread.ts) and the AI knows a card is waiting.
      await saveToConversation(phone, conversationId, 'assistant', '[Card sent] A card is waiting for the customer to tap Confirm, Change or Cancel.', 'outbound', true)
    } else {
      // AK 8 Nov (root fix): never an EMPTY Gozy line — when code already answered, its own line is the reply.
      const _line = replyText.trim() ? replyText : sentByCodeText
      if (_line && _line.trim()) await saveToConversation(phone, conversationId, 'assistant', _line, 'outbound')
    }

    return replyText
  }
}
