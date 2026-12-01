import Anthropic from '@anthropic-ai/sdk'
import { db } from '@gozy/db'
import { subscribers, pending_bookings, subscriber_places } from '@gozy/db/schema'
import { eq, and, sql } from 'drizzle-orm'
import { toolDefinitions, executeTool } from '../tools'
import { loadConversation, saveToConversation } from '../conversation'
import { getSystemPromptParts } from './systemPrompt'
import { trace } from '../trace'   // request tracing (Build 1b)
import { sendConfirmedCard } from '../confirmedCard'
import type { AIAdapter } from './types'

// Every messages.create is recorded (tokens, cost, duration) — the call itself is untouched.
const client = trace.wrapAnthropic(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }))

// Detects actual NON-LATIN SCRIPT letters (Arabic, Hebrew, Cyrillic, Devanagari,
// Thai, Japanese kana, CJK, Hangul, fullwidth forms). Deliberately does NOT match
// emoji, curly quotes, dashes, or accented Latin — so it never fires on an English
// message/reply (which routinely carry 📍 ✅ ’ – ). This is the language signal
// used to decide whether a non-English booking needs the classifier-driven card.
const NON_LATIN_SCRIPT = /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0A80-\u0AFF\u0B00-\u0B7F\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F\u0D80-\u0DFF\u0E00-\u0E7F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uFB50-\uFDFF\uFE70-\uFEFF\uFF00-\uFFEF]/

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
    const convo = history.slice(-12).map((m: any) => {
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
            pickup: { type: 'string', description: 'Exactly as the customer refers to it. Keep saved-place words like "home" and "office" VERBATIM — do not expand them.' },
            dropoff: { type: 'string', description: 'Exactly as the customer refers to it. Keep "home"/"office" verbatim.' },
          }, required: ['time','pickup','dropoff'] } },
          complete: { type: 'boolean', description: 'true ONLY if every leg has a clear time + pickup + dropoff, the day (schedule) or days (routine) are known, and no place still needs the customer to clarify/confirm. Otherwise false.' },
        },
        required: ['kind','legs','complete'],
      },
    }

    const sys = `You classify a Gozy (Dubai ride service) customer's LATEST message about booking. Return ONLY via submit_intent — never write prose.
Judge by MEANING, not keywords: "make a schedule", "plan my Sunday", "8am home to office, 12 office to X..." = schedule; "every weekday", "each morning" = routine; a single one-off trip = single.
MULTI-STOP IS SINGLE. One outing that leaves at ONE time and visits several places in a row — "pick me up at 8, go to A then B then C then home" — is a SINGLE multi-stop ride (kind:"single"), NOT a schedule. Return ONE leg: pickup = the FIRST place, dropoff = the LAST place. The tell: a SCHEDULE gives a DIFFERENT time for each trip ("8am home→office, 12pm office→mall"); a MULTI-STOP trip has ONE pickup time and chains the places with "then".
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
    const sysBlocks = () => ([
      { type: 'text', text: sysStatic, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: systemWithContext },
    ])
    if (sub) {
      systemWithContext += `\n\nCURRENT SUBSCRIBER:
- Name: ${sub.name}
- Status: ${sub.status}
- Package ID: ${sub.package_id ?? 'not set'}
- Rides remaining: ${sub.rides_remaining}
- KM remaining: ${sub.km_remaining}
- Subscriber ID: ${sub.id}`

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
        const places = await db.select({ label: subscriber_places.label, address_text: subscriber_places.address_text })
          .from(subscriber_places)
          .where(eq(subscriber_places.subscriber_id, sub.id))
        const rows = places.filter(p => p.label)
        if (rows.length) {
          const short = (a: string | null) => {
            const t = (a ?? '').trim()
            return t.length > 90 ? t.slice(0, 90) + '…' : t
          }
          systemWithContext += `\n\nSAVED PLACES — this customer has these saved, with the address already known:\n`
            + rows.map(p => `- ${p.label} = ${short(p.address_text) || '(address on file)'}`).join('\n')
            + `\n\nRULES FOR SAVED PLACES:\n`
            + `1. The addresses above are shown so you RECOGNISE each place. They may be shortened. ALWAYS pass the LABEL (the part before "="), never the address text, to resolve_addresses.\n`
            + `2. When the customer refers to one of these — in ANY language, and in their own shorter words ("school" for "ferzin school", "go home", "خذني إلى البيت", "домой") — it IS that place. Pass its label, spelled EXACTLY as listed.\n`
            + `3. NEVER say a place is not saved, and NEVER ask for its address again, when its label is in this list. You still call resolve_addresses with the label — this list is for recognising the place, never for answering with an address or building a card.\n`
            + `4. Only ask for an address when they name a place that is NOT in this list.\n`
            + `5. A public place (a mall, hotel, school, clinic, airport, restaurant, tower) that is NOT in this list is NOT one of these saved places, even if it sits in the same district — pass the name the customer said and let the search find it.`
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
    } else {
      systemWithContext += `\n\nThis person (${phone}) is NOT a subscriber yet. Welcome them warmly and explain the Gozy packages. Do not create bookings for non-subscribers.`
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
When creating a booking: call create_booking tool. NEVER say "Booked" without calling it first.
When checking balance: call check_subscriber_balance tool.
When saving a place: call save_subscriber_place tool.
When escalating: call escalate_to_ops tool.
Subscriber ID for all tool calls: ${sub?.id ?? 'unknown'}`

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
    const safeHistory: any[] = []
    for (const m of history) {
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

    // ── Main Claude call ─────────────────────────────────────
    let response = await client.messages.create({
      model:      'claude-sonnet-4-6',
      max_tokens: 1024,
      system:     sysBlocks() as any,
      tools:      toolDefinitions as any,
      messages,
    })

    // One line per main call so cache hits are visible in CloudWatch
    // (cache_read > 0 from the 2nd message onward = caching is working).
    try {
      const u: any = (response as any).usage || {}
      console.log(`💾 tokens in=${u.input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} cache_read=${u.cache_read_input_tokens ?? 0} out=${u.output_tokens ?? 0}`)
    } catch { /* logging only */ }

    // Track whether create_booking was called
    let bookingCreated = false
    let templateSent = false
    let cardCacheId: string | null = null   // set when resolve_addresses fully resolves
    let cardAlreadySent = false             // set if the AI itself called preview_booking
    let bookedResult: any = null            // create_booking's result on a REAL success (typed/AI path) → send the green card
    let placeSaved = false                  // set when save_subscriber_place actually succeeds (guards the save-place net)
    let planBlockedThisTurn = false         // set when a tool refused because the package doesn't allow the ride
    let planBlockMessage = ''               // the exact sentence the customer should read instead
    // Set when resolve_addresses ran this turn and could NOT pin every address.
    // The card trigger uses it to refuse the FORCED re-resolve below: re-asking
    // the model for an address that just failed makes it substitute a saved
    // place ("home") for the one it cannot find, which produced a Home → Home
    // card on 14 Sep 2026 and silenced the model's own correct "send me a pin"
    // reply. When an address genuinely cannot be resolved, the right output is
    // that clarifying question — not a card built from a guess.
    let resolveFailedThisTurn = false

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
    let intent = _bookingish ? await classifyBookingIntent(text || '', history) : null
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
    const awaitingCard = (_latestNotBooking && sub) ? await hasAwaitingConfirmation(sub.id) : true
    // SECOND SIGNAL (risk fix) — the current message must ALSO contain no booking
    // content. If the classifier misreads a real request as "other" but the words
    // clearly ask for a ride ("book me a ride to office at 6pm"), we must NOT treat
    // it as a stray affirmation. This keeps a classifier misread from ever dropping
    // a genuine booking. (English keywords + time patterns; a non-English booking
    // that is ALSO misread is the rare residual, and it self-corrects: no card → the
    // customer re-asks.)
    const _hasBookingContent =
      /\b(ride|trip|book|schedul|routine|pick ?me|take ?me|drop ?off|drop me|airport|mall|hotel|beach|home|office|tomorrow|today|tonight|morning|evening|\d{1,2}\s*(?:am|pm)|\d{1,2}:\d{2})\b/i.test(text || '')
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
    const strayAffirmation = _latestNotBooking && !awaitingCard && !_hasBookingContent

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

        console.log(`🔧 Tool call: ${toolUse.name}`, toolUse.input)
        const result = await executeTool(toolUse.name, toolUse.input as Record<string, any>, phone)
        console.log(`✅ Tool result: ${result}`)
        // A routine/schedule/ride card counts as "already sent" ONLY when it
        // actually sent — otherwise the card-trigger / code-builder / routine net
        // would all skip, and a FAILED preview_routine (e.g. a bad hand-copied
        // cache_id) would silently block the reliable code-built card AND let a
        // fabricated "routine is set" text through. Same honesty rule as B1.
        if ((toolUse.name === 'preview_booking' || toolUse.name === 'preview_routine')
            && (result.includes('__card_sent') || result.includes('__template_sent'))) {
          cardAlreadySent = true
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
          try { const p = JSON.parse(result); if (p.success) placeSaved = true } catch (_) {}
        }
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

    // A tool refused because the package doesn't allow the ride. The model's
    // draft is a confirmation, so it is replaced by the real reason — unless a
    // card already went out this turn, in which case a second, contradicting
    // message would be worse than saying nothing more.
    if (planBlockedThisTurn && planBlockMessage) {
      if (!templateSent) replyText = planBlockMessage
      else console.warn('[plan] blocked after a card was already sent — not stacking a second message')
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
    if (useGroupFlow && intent?.complete && _haveWhen && legCount >= 1 && !cardAlreadySent && !templateSent && !bookingCreated && sub) {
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
          if (rr.includes('__card_sent') || rr.includes('__template_sent')) {
            templateSent = true // the card speaks — suppress the AI's text
          } else if (rr.includes('"blocked":true')) {
            // The package refuses it — no card. Say why, instead of the model's
            // "I'll set that up", which would be a promise we are not keeping.
            planBlockedThisTurn = true
            try { const p = JSON.parse(rr); if (p.customer_message) replyText = p.customer_message } catch (_) {}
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
        if (e?.message !== '__duplicate_schedule') {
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

    if ((cardCacheId || looksLikeConfirmation || singleReady) && !cardAlreadySent && !bookingCreated && !useGroupFlow && !strayAffirmation && !_placeEditMsg && !planBlockedThisTurn && sub) {
      try {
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
          console.log('🎴 Card trigger — confirmation text without resolve, forcing resolve_addresses')
          trace.event({ stage: 'net', name: 'card_trigger_forced_resolve', payload: { looksLikeConfirmation, singleReady } })
          const resolveMessages = [
            ...messages,
            { role: 'assistant' as const, content: response.content as any },
            {
              role:    'user' as const,
              content: 'SYSTEM: Call resolve_addresses with the pickup and destination (and any stops) from our conversation.',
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
          if (resolveResponse.stop_reason === 'tool_use') {
            for (const toolUse of resolveResponse.content.filter((b) => b.type === 'tool_use')) {
              if (toolUse.type !== 'tool_use') continue
              console.log('🎴 Card trigger: resolve_addresses', toolUse.input)
              const result = await executeTool('resolve_addresses', toolUse.input as Record<string, any>, phone)
              console.log(`✅ Card trigger resolve result: ${result}`)
              try {
                const parsed = JSON.parse(result)
                if (parsed.all_resolved === true && parsed.cache_id) cardCacheId = parsed.cache_id
              } catch (_) {}
            }
          }
        }

        if (!cardCacheId) {
          // Addresses could not be fully verified — no card (your rule).
          // The AI's text goes out as normal so the subscriber can clarify.
          console.log('🎴 Card trigger — addresses not fully resolved, no card')
          throw new Error('__no_card_addresses_unresolved')
        }

        console.log('🎴 Card trigger — forcing preview_booking with cache_id', cardCacheId)
        const cardMessages = [
          ...messages,
          { role: 'assistant' as const, content: response.content as any },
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
        if (cardResponse.stop_reason === 'tool_use') {
          const cardUses = cardResponse.content.filter((b) => b.type === 'tool_use')
          for (const toolUse of cardUses) {
            if (toolUse.type !== 'tool_use' || toolUse.name !== 'preview_booking') continue
            // Inject the correct cache_id from the resolve step — never
            // trust the AI's hand-copied UUID (same rule as the safety net).
            const fixedInput = { ...(toolUse.input as Record<string, any>), cache_id: cardCacheId }
            console.log('🎴 Forcing preview_booking', fixedInput)
            const cardResult = await executeTool('preview_booking', fixedInput, phone)
            console.log(`✅ Card result: ${cardResult}`)
            // Suppress the AI's text ONLY if the card actually sent.
            // On any card failure the text confirmation goes out as backup.
            if (cardResult.includes('__card_sent')) templateSent = true
            else if (cardResult.includes('"blocked":true')) {
              // The package does not allow this ride (no trips, expired, on hold).
              // No card was sent — the AI's draft is a confirmation, so it MUST be
              // replaced by the real reason, in the customer's own words.
              try {
                const p = JSON.parse(cardResult)
                if (p.customer_message) replyText = p.customer_message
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
            else if (cardResult.includes('already_booked')) {
              // STEP 3 — the ride is already booked; a stray "yes"/re-trigger tried
              // to re-book it. No card was sent; give a clean no-duplicate reply.
              // (Message avoids the word "booked" so the safety net below, which
              // fires on /booked/, does not re-trigger.) templateSent stays false,
              // so this replyText is what the subscriber sees.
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

    // If a tool already sent a code template this turn, suppress the
    // AI's own text so the subscriber sees ONLY the template/card.
    if (templateSent) replyText = ''

    // ── SAFETY NET ───────────────────────────────────────────
    // If Claude said "Booked" but did NOT call create_booking,
    // force a second call with tool_choice to create the booking.
    // This runs silently — subscriber only sees the confirmation.

    const isBookingConfirmation = /\bbooked\b/i.test(replyText)

    if (isBookingConfirmation && !bookingCreated && !strayAffirmation && sub) {
      console.log('⚠️  Safety net triggered — Claude confirmed booking without tool call')

      try {
        const safetyMessages = [
          ...messages,
          { role: 'assistant' as const, content: response.content as any },
          {
            role:    'user' as const,
            content: 'SYSTEM: Booking confirmation was sent but create_booking was not called. Step 1: call resolve_addresses with the pickup and destination from our conversation to get a cache_id. Step 2: call create_booking with that cache_id and the scheduled time.',
          },
        ]

        // Step 1 — force resolve_addresses to get cache_id
        const resolveResponse = await client.messages.create({
          model:       'claude-sonnet-4-6',
          max_tokens:  512,
          system:      sysBlocks() as any,
          tools:       toolDefinitions as any,
          tool_choice: { type: 'tool', name: 'resolve_addresses' } as any,
          messages:    safetyMessages,
        })

        let cacheId: string | null = null

        if (resolveResponse.stop_reason === 'tool_use') {
          const resolveUses = resolveResponse.content.filter((b) => b.type === 'tool_use')
          const resolveResults = []
          for (const toolUse of resolveUses) {
            if (toolUse.type !== 'tool_use') continue
            console.log('🔧 Safety net: resolve_addresses', toolUse.input)
            const result = await executeTool('resolve_addresses', toolUse.input as Record<string, any>, phone)
            console.log(`✅ Safety net resolve result: ${result}`)
            try { cacheId = JSON.parse(result).cache_id ?? null } catch (_) {}
            resolveResults.push({ type: 'tool_result' as const, tool_use_id: toolUse.id, content: result })
          }

          if (cacheId) {
            // Step 2 — force create_booking with the cache_id
            const bookingMessages = [
              ...safetyMessages,
              { role: 'assistant' as const, content: resolveResponse.content as any },
              { role: 'user' as const, content: resolveResults as any },
              {
                role:    'user' as const,
                content: `SYSTEM: resolve_addresses returned cache_id="${cacheId}". Now call create_booking with cache_id="${cacheId}" and the scheduled time from our conversation.`,
              },
            ]
            const bookingResponse = await client.messages.create({
              model:       'claude-sonnet-4-6',
              max_tokens:  512,
              system:      sysBlocks() as any,
              tools:       toolDefinitions as any,
              tool_choice: { type: 'tool', name: 'create_booking' } as any,
              messages:    bookingMessages,
            })
            if (bookingResponse.stop_reason === 'tool_use') {
              const bookingUses = bookingResponse.content.filter((b) => b.type === 'tool_use')
              for (const toolUse of bookingUses) {
                if (toolUse.type !== 'tool_use' || toolUse.name !== 'create_booking') continue
                console.log('🔧 Safety net: create_booking', toolUse.input)
                // Inject the correct cache_id from the resolve step — never trust
                // the AI's hand-copied UUID (it can mistype a character).
                const fixedInput = { ...(toolUse.input as Record<string, any>), cache_id: cacheId }
                const result = await executeTool('create_booking', fixedInput)
                console.log(`🔧 Safety net create_booking result: ${result}`)
                // STEP 2 — only mark booked on a REAL success. create_booking now
                // refuses an address with no coordinates (returns an error) and
                // refuses a duplicate (returns already_booked). Otherwise the AI's
                // "Booked" text is a lie and must be replaced.
                let booked = false, alreadyBooked = false, planBlocked = false, planMessage = ''
                try {
                  const p = JSON.parse(result)
                  booked = !!p.booking_id && !p.error
                  alreadyBooked = !!p.already_booked
                  planBlocked = !!p.blocked
                  planMessage = typeof p.customer_message === 'string' ? p.customer_message : ''
                  if (booked) bookedResult = p
                } catch (_) {}
                if (booked) {
                  bookingCreated = true
                  // Anti-mixing: a booking now exists — retire any awaiting card.
                  try {
                    await db.update(pending_bookings)
                      .set({ status: 'superseded' })
                      .where(and(
                        eq(pending_bookings.subscriber_id, sub.id),
                        eq(pending_bookings.status, 'awaiting_confirmation'),
                      ))
                  } catch (_) {}
                } else if (alreadyBooked) {
                  // Duplicate — the ride already exists. The AI said "Booked"; make
                  // sure we don't imply a NEW booking was made.
                  console.warn('🔧 Safety net: ride already booked — replacing "Booked" with a no-duplicate reply')
                  replyText = "You already have that ride booked — I won't create a duplicate. Want me to book a different ride instead?"
                } else if (planBlocked && planMessage) {
                  // The package refused it (no trips left, expired, on hold). Say
                  // exactly why — never send them chasing a location pin.
                  console.warn('🔧 Safety net: booking blocked by the package — replacing false "Booked" reply')
                  replyText = planMessage
                } else {
                  // create_booking refused (e.g. an address has no map location).
                  // The AI already wrote "Booked" — now FALSE. Replace it so we
                  // never claim a booking that did not happen.
                  console.warn('🔧 Safety net: create_booking did NOT succeed — replacing false "Booked" reply')
                  replyText = "I couldn't lock that in just yet — I need an exact location for one of the addresses. Please share a WhatsApp location pin (📍) or a Google Maps link and I'll get it booked right away."
                }
              }
            }
          }
        }
      } catch (err: any) {
        console.error('⚠️  Safety net failed:', err.message)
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
    if (useGroupFlow && !cardAlreadySent && !templateSent && !bookingCreated && !planBlockedThisTurn && sub) {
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
              const rResult = await executeTool('preview_routine', toolUse.input as Record<string, any>, phone)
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
        const _prop1 = _asstAboutPlace ? _cleanLbl(_lastAsst.match(/\b(?:update|set|save|change)\s+your\s+\*{0,2}([a-z][a-z0-9 ]{1,18}?)\*{0,2}\b(?:\s+(?:to|address|place|now)|[*.?!,])/i)?.[1] || '') : ''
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
            return { lat: la, lng: ln, addr: a || 'Pinned location' }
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
          // Step 1 — a pin / Google link the customer just sent carries EXACT coords.
          // For a context reference ("save this address as home") this is the RIGHT
          // source, so check it FIRST — never Google-search a vague phrase like
          // "this address" (that saved the wrong place). Newest coordinate pair wins.
          if (_isContextRef && _ctxCoords) {
            lat = _ctxCoords.lat; lng = _ctxCoords.lng; addr = _ctxCoords.addr
            console.log('💾 Save-place net — using exact coordinates from a pin / Google link in context')
          }
          // Step 2 — an explicit real place name ("save Marina Mall as mymall") →
          // search Google for it. Only for a non-context-ref place phrase.
          if (lat == null && !_isContextRef && savePlaceRaw) {
            const sr = await executeTool('search_place', { query: savePlaceRaw }, phone)
            try { const p = JSON.parse(sr); if (p.found && p.lat != null && p.lng != null) { addr = p.address; lat = p.lat; lng = p.lng } } catch (_) {}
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
                try { const p = JSON.parse(sr); if (p.found && p.lat != null && p.lng != null) { addr = p.address; lat = p.lat; lng = p.lng } } catch (_) {}
              }
            }
          }
          // Step 2 — WRITE it (coords invariant: never save a place without a pin).
          if (addr && lat != null && lng != null) {
            const saveRes = await executeTool('save_subscriber_place', { subscriber_id: sub.id, label: saveLabel, address_text: addr, lat, lng }, phone)
            let savedAddr = addr, savedVerb = 'Saved'
            try { const p = JSON.parse(saveRes); if (p.success) { placeSaved = true; if (p.saved_as) savedAddr = p.saved_as; if (p.action === 'updated') savedVerb = 'Updated' } } catch (_) {}
            if (placeSaved) {
              console.log(`💾 Save-place net — ${savedVerb.toLowerCase()} "${saveLabel}" → ${savedAddr}`)
              trace.event({ stage: 'net', name: 'save_place', ok: true, payload: { action: savedVerb, label: saveLabel, address: savedAddr, fromUpdate: _updateIntent } })
              replyText = `${savedVerb} · **${saveLabel}** 📍 ${savedAddr}. Not the right spot? Send a pin and I'll fix it.`
            }
          }
        } catch (e: any) {
          console.error('💾 Save-place net failed:', e?.message)
        }
        // Honest fallback OUTSIDE the try — so an exception in the forced call can
        // never leave the model's fabricated "saved" text as the reply.
        if (!placeSaved) {
          console.warn('💾 Save-place net — could not save the place; asking for a pin')
          trace.event({ stage: 'net', name: 'save_place', ok: false, payload: { label: saveLabel, fromUpdate: _updateIntent } })
          replyText = `I couldn't pin that place well enough to save it. Share a location pin (📍) or the full address and I'll save it as **${saveLabel}**.`
        }
      }
    }

    // EMPTY-REPLY FLOOR — the customer must never get silence. If no card was
    // sent (templateSent false) and the model produced no text (e.g. a group
    // setup where a leg couldn't be pinned and the model only tried a now-blocked
    // single-ride tool), send a safe, honest nudge instead of an empty message.
    if (!templateSent && !replyText.trim()) {
      replyText = "I'm on it — could you share the exact place or a location pin (📍) for the spot I couldn't find, and I'll line up your trips?"
    }

    await saveToConversation(phone, conversationId, 'assistant', replyText, 'outbound')

    return replyText
  }
}
