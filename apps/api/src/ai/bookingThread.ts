// ============================================================
// GOZY — THE BOOKING CONVERSATION (AK, 14 Oct 2026)
// File: apps/api/src/ai/bookingThread.ts   (NEW)
//
// When code makes the yellow card it used to ask the AI "which places?" and the AI
// looked at the WHOLE chat — and picked an old place ("home", the saved "mall"). The #10
// rule blocked that, and the customer got "send it in one message" instead of a card.
//
// Now the places come from the BOOKING CONVERSATION: the customer's messages since
// the last card / booking / cancel (or since the last message that named both the
// pickup and the drop-off), plus Gozy's own lines inside it (a suggestion the customer
// accepted — "Carrefour Midtown… shall I book?" → "9pm"). Never from older chat.
//
//   bookingThread()     the conversation (entries, customer words, allowed words)
//   simpleTripPlaces()  pickup + drop-off for a SIMPLE trip, both inside the conversation
//   codeTime()          the card time when the customer wrote it clearly
//
// Pure functions: no database, no network, never throw.
// ============================================================

import { isMemoLine } from '../conversation'
import { placeNamedIn, NON_LATIN_SCRIPT } from './placeMatch'
import { canonicalLabel, MIN_NOTICE_MIN } from '../tools'

export type Intent = {
  kind?: string
  legs?: Array<{ time?: string; pickup?: string; dropoff?: string }>
  stops?: string[]
  complete?: boolean
}
export type SavedInfo = { labels: Set<string>; addr: Map<string, string> }
const THREAD_MAX_AGE_MS = 3 * 60 * 60_000   // a booking conversation older than this is over

export type Thread = {
  entries: Array<{ role: 'user' | 'assistant'; content: string }>   // oldest first, current message last
  customerText: string      // the customer's words in this conversation (one per line)
  allowedText: string       // the customer's words + Gozy's own lines in it (not numbered lists)
}

const str = (c: unknown) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => (typeof x?.text === 'string' ? x.text : '')).join(' ') : '')

/** A Gozy line that ends a request: a card went out, or a button tap closed it. */
function endsRequest(m: { role: string; content: unknown; memo?: boolean }): boolean {
  if (m.role !== 'assistant') return false
  if (/^\s*\[Saved:/.test(str(m.content))) return false   // 11 Nov: a saved-place note is part of the same request
  if (isMemoLine(m as any)) return true
  const t = str(m.content)
  return /\[Card sent\]|Tap Confirm to|Card sent|Your (?:ride|trip) is booked|Cancelled ✅|I[’']ve cancelled that|nothing set up/i.test(t)
}

const VAGUE = /^(?:(?:this|that|same|current|where)\s+)*(?:here|there|this|that|location|pin|place|spot|same|current|i am|im|building|tower|house)$/
const MAX_ENTRIES = 10

export function bookingThread(history: any[], text: string, intent: Intent | null, info: SavedInfo): Thread {
  const entries: Thread['entries'] = []
  try {
    const legs = Array.isArray(intent?.legs) ? intent!.legs! : []
    // Both places are REALLY written in this message: never for non-Latin text (placeNamedIn says yes
    // to everything there) and never for "here / there / my location" (the place is a pin sent earlier).
    const bothNamed = (msg: string) => legs.length === 1
      && !!String(legs[0]?.pickup ?? '').trim() && !!String(legs[0]?.dropoff ?? '').trim()
      && !NON_LATIN_SCRIPT.test(msg)
      && ![legs[0].pickup, legs[0].dropoff].some(w => VAGUE.test(String(w ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:from|to|at)\s+/, '').replace(/^(?:my|the|our|a|an)\s+/, '')))
      && placeNamedIn(String(legs[0].pickup), msg, info.labels, info.addr)
      && placeNamedIn(String(legs[0].dropoff), msg, info.labels, info.addr)
    // The message being answered names both places → it starts a new booking; older lines are not used.
    const current = String(text ?? '')
    for (let i = bothNamed(current) ? -1 : history.length - 1; i >= 0 && entries.length < MAX_ENTRIES; i--) {
      const m = history[i]
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue
      if (typeof m.ts === 'number' && Date.now() - m.ts > THREAD_MAX_AGE_MS) break
      if (endsRequest(m)) break
      const content = str(m.content)
      if (!content.trim()) continue
      entries.unshift({ role: m.role, content })
      if (m.role === 'user' && bothNamed(content)) break   // this message started the booking
    }
  } catch { /* fall through: the current message alone */ }
  entries.push({ role: 'user', content: String(text ?? '') })
  const customerText = entries.filter(e => e.role === 'user').map(e => e.content).join(' \n ')
  const allowedText = entries
    .filter(e => e.role === 'user' || !/(?:^|\n)\s*(?:[1-3][.)]|[1-3]️⃣|\*[1-3]\.\*)\s|\b1[.)]\s.*\b2[.)]\s/.test(e.content))   // a numbered list is handled by the #7 answer logic
    .map(e => e.content).join(' \n ')
  return { entries, customerText, allowedText }
}

const FOREIGN_HOME = /\b(?:ghar|bait|beit|bayt|bet|daftar|dafter|mera|meri|apna|apni|maktab)\b/
const CHAIN = /\b(?:then|via|stops?|on the way|after that|nearest|closest|near|next to|close to|back|return|round ?trip|pass by|first|and)\b|&|\+|→|->|>/i

/**
 * The classifier's pickup + drop-off for a SIMPLE trip (one leg, no stops), when both are
 * real names written inside the booking conversation. null = anything else → the AI path.
 */
export function simpleTripPlaces(intent: Intent | null, thread: Thread, info: SavedInfo, branchPick: boolean, lastGozyLine: string): [string, string] | null {
  try {
    if (!intent || intent.kind !== 'single' || intent.complete !== true || !Array.isArray(intent.legs) || intent.legs.length !== 1) return null
    if (!Array.isArray(intent.stops) || intent.stops.length !== 0) return null
    if (branchPick || String(lastGozyLine ?? '').startsWith('What should I change?')) return null
    const ct = thread.customerText
    if (/^\s*\[/.test(ct) || NON_LATIN_SCRIPT.test(ct) || CHAIN.test(ct)) return null
    if (thread.entries.some(e => e.role === 'user' && (e.content.match(/\bto\b/gi) ?? []).length >= 2)) return null   // "A to B to C"
    if (thread.entries.some(e => e.role === 'user' && /^\s*\[(location pin|google maps link)\]/i.test(e.content))) return null
    const pu = String(intent.legs[0]?.pickup ?? '').trim(), dr = String(intent.legs[0]?.dropoff ?? '').trim()
    if (!pu || !dr || pu.toLowerCase() === dr.toLowerCase()) return null
    const words = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:from|to|at)\s+/, '').replace(/^(?:my|the|our|a|an)\s+/, '')
    const bad = (w: string) => {
      const n = words(w)
      if (!n || /\b(?:and|or)\b/.test(n)) return true                                   // "Dubai Mall and Marina Mall"
      if (info.labels.has(canonicalLabel(n))) return false                               // a saved place
      if (VAGUE.test(n) || /\bwhere i am\b|\bi sent\b/.test(n) || FOREIGN_HOME.test(n)) return true
      if (/\b(?:same|usual|last|previous|before|again|friend|kids?|son|daughter|wife|husband|mom|mum|dad|brother|sister|nearest|closest|any|some|nice|good|big|cheap|lobby|metro|station|somewhere|anywhere)\b/.test(n)) return true
      if (/^(?:hotel|airport|mall|school|hospital|clinic|restaurant|office|tower|building|beach|park|market|supermarket|pharmacy|gym|club|cafe|mosque|church|salon|bank)(?:\s+(?:lobby|entrance|gate|parking))?$/.test(n)) return true   // a kind of place, not a name
      if (!n.includes(' ')) return true                                                 // one unknown word
      return false
    }
    if (bad(pu) || bad(dr)) return null
    // A place only in Gozy's own line (a suggestion) counts only when the customer's latest message
    // plainly accepts it: a time / yes / short answer with no place of its own and no "no / other".
    const last = thread.entries[thread.entries.length - 1]?.content ?? ''
    const inCustomer = (w: string) => placeNamedIn(w, thread.customerText, info.labels, info.addr)
    const accepted = !/\b(?:no|not|nope|instead|other|another|different|else|change|rather|prefer)\b/i.test(last) && last.trim().split(/\s+/).length <= 6
    const gozyLines = thread.entries.filter(e => e.role === 'assistant' && !/\bor\b/i.test(e.content)).map(e => e.content).join(' \n ')   // "DXB or DWC?" offers a choice → the AI
    const inGozy = (w: string) => placeNamedIn(w, gozyLines, info.labels, info.addr)
    for (const w of [pu, dr]) {
      if (inCustomer(w)) continue
      if (accepted && inGozy(w)) continue
      return null
    }
    return [pu, dr]
  } catch { return null }
}

export type CodeTime = { pickup_date: string; pickup_time: string } | { pickup_date: 'relative'; relative_minutes: number }

const WORD_NUM: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6 }
// Any of these → the AI decides the time (dates, arrival/deadline times, ranges, zones, repeats…).
const TIME_DOUBT = /\b(?:day after|days?\b|week|month|next|this coming|on the \d|\d{1,2}(?:st|nd|rd|th)\b|\d{1,2}\/\d{1,2}|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|eid|holiday|flight|fly|land|arriv|reach|\bby\b|need to be|have to be|must be|before|after|until|till|latest|no later|deadline|meeting|dinner|lunch|breakfast|appointment|event|match|movie|show|class|exam|interview|zone|gmt|uk time|ist|pst|est\b|daily|every|each|weekly|not now|instead|or\b|between|from\s+\d|and\s+(?:a\s+)?half|half\s+an?|\d\s*(?:-|–)\s*\d|\d\s*to\s*\d|ish\b|around|about|roughly|approximately|sharp|o'?clock|noon|midnight|morning|afternoon|evening|night)\b/

/**
 * The card time, read by code from the customer's own words — ONLY when it is completely clear:
 *   one clock time with am/pm or HH:MM ("10am", "6:30 pm", "18:00"), with "today/tonight/tomorrow"
 *   or no day word at all; or one plain "in N minutes/hours"; or "now / asap" alone.
 * The classifier must read the same time (and date). Any doubt → null → the AI fills it in (as before).
 */
export function codeTime(customerText: string, intent: Intent | null, now = new Date()): CodeTime | null {
  try {
    const t = String(customerText ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
    if (!t || !intent || intent.kind !== 'single' || intent.complete !== true || !Array.isArray(intent.legs) || intent.legs.length !== 1) return null
    if (TIME_DOUBT.test(t)) return null
    if (/[٠-٩]/.test(t)) return null                                                        // Arabic digits → the AI
    const legTime = String(intent.legs[0]?.time ?? '').trim()
    const clockRe = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b|\b([01]?\d|2[0-3]):([0-5]\d)\b/g
    const clocks = [...t.matchAll(clockRe)]
    const rels = [...t.matchAll(/\bin\s+(\d{1,3}|one|a|an|two|three|four|five|six)\s*(hour|hours|hr|hrs|h|minute|minutes|min|mins)\b/g)]
    const nowWords = /\b(?:right now|now|asap|as soon as possible|as soon as you can|as fast as you can|immediately|right away)\b/.test(t)
    const otherDigits = t.replace(clockRe, ' ').replace(/\bin\s+\d{1,3}\s*(?:hour|hours|hr|hrs|h|minute|minutes|min|mins)\b/g, ' ')
    const strayNumber = /\b\d{1,2}\b(?!\s*(?:am|pm|:))/.test(otherDigits) && !/\b(?:villa|flat|apartment|apt|building|bldg|street|st|road|rd|unit|office|floor|level|gate|p|t|terminal|tower)\s*\d/i.test(t) && !/\d\s*(?:st|street|road|rd)\b/.test(t)
    // ── now / asap ── (the classifier's time is not reliable here: live it wrote "21:00" for "as fast as you can")
    if (nowWords) {
      if (clocks.length || rels.length || strayNumber) return null
      return { pickup_date: 'relative', relative_minutes: MIN_NOTICE_MIN }
    }
    // ── in N minutes / hours ──
    if (rels.length) {
      if (rels.length !== 1 || clocks.length || strayNumber) return null
      const n = /^\d/.test(rels[0][1]) ? Number(rels[0][1]) : WORD_NUM[rels[0][1]] ?? NaN
      if (!Number.isFinite(n) || n <= 0) return null
      const mins = /^h/.test(rels[0][2]) ? n * 60 : n
      if (mins < MIN_NOTICE_MIN || mins > 12 * 60) return null                            // too soon (the tool would ask) / too far
      if (/\b(?:hour|hr|h)\b/.test(rels[0][2]) && /\bmin/.test(t)) return null             // "1 hour 30 min"
      return { pickup_date: 'relative', relative_minutes: mins }
    }
    // ── one clock time ──
    if (clocks.length !== 1 || strayNumber) return null
    const c = clocks[0]
    let hh: number, mm: number
    if (c[3]) {
      hh = Number(c[1]); mm = Number(c[2] ?? '0')
      const pm = /^p/.test(c[3])
      if (hh < 1 || hh > 12 || mm > 59) return null
      if (pm && hh !== 12) hh += 12
      if (!pm && hh === 12) hh = 0
    } else { hh = Number(c[4]); mm = Number(c[5]) }
    const hhmm = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
    if (legTime !== hhmm) return null                                                      // the classifier read it differently
    // Any "tomorrow"-like word that is not a known spelling → the AI decides (review 14 Oct: "tmw 6pm" was read as today).
    const dayLike = t.match(/\b(?:t[o0]m+\w*|tm\w*|2m[o0]\w*|tod\w*|2day\w*|ton[iy]\w*)\b/g) ?? []
    const KNOWN_TOMORROW = /^(?:tomorrow|tmrw|tmr|tmw|tmro|tomoro|tomorow|tommorow|tommorrow|2moro|2morrow|2mro)$/
    const KNOWN_TODAY = /^(?:today|tonight|2day)$/
    if (dayLike.some(w => !KNOWN_TOMORROW.test(w) && !KNOWN_TODAY.test(w) && !/^(?:tom|tommy|toms|tomato\w*|tomb\w*)$/.test(w))) return null
    const tomorrowWords = dayLike.filter(w => KNOWN_TOMORROW.test(w)).length
    const todayWords = dayLike.filter(w => KNOWN_TODAY.test(w)).length
    if (tomorrowWords + todayWords > 1) return null                                        // two day words → the AI
    const dubai = new Date(now.getTime() + 4 * 3600_000)
    const ymd = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
    const todayStr = ymd(dubai), tomorrowStr = ymd(new Date(dubai.getTime() + 24 * 3600_000))
    const want = tomorrowWords ? 'tomorrow' : 'today'
    const legDate = String((intent as any).date ?? '').trim()
    if (legDate && legDate !== (want === 'tomorrow' ? tomorrowStr : todayStr)) return null   // the classifier read another day
    return { pickup_date: want, pickup_time: hhmm }
  } catch { return null }
}
