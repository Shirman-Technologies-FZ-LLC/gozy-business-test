// ============================================================
// GOZY BUSINESS — THE BRAIN   (plan 1.9–1.10)
// File: apps/api/src/business/brain.ts
//
// "AI understands, code acts." The AI reads ONE message (with the trip being built and the
// last few lines of chat) and returns a structured request through a forced tool. It never
// books, prices, checks access or writes texts the user sees for trips — code does all that.
// The only free text it may write is a short answer to a general question ("help"/"other").
// If the AI is unreachable, a small code reader handles the common shapes.
// ============================================================

import Anthropic from '@anthropic-ai/sdk'
import { trace } from '../trace'
import { withModelSwitch, BASE_MODEL } from '../ai/model'

export type Intent = 'book' | 'change' | 'cancel' | 'status' | 'my_trips' | 'my_routines' | 'stop_routine' | 'yes' | 'no' | 'help' | 'other'

export interface Reading {
  intent: Intent
  pickup?: string | null
  dropoff?: string | null
  stops?: string[] | null
  /** 'now' or Dubai local 'YYYY-MM-DD HH:MM' */
  when?: string | null
  vehicle?: 'team' | 'executive' | null
  flight_no?: string | null
  booking_ref?: string | null
  note?: string | null
  /** a colleague the trip is for ("book for Ravi") */
  for_person?: string | null
  /** a repeating trip: weekdays 1 = Mon … 7 = Sun */
  routine_days?: number[] | null
  routine_code?: string | null
  /** "send me a car" / "come pick me up" — destination not given yet */
  come?: boolean | null
  /** team trip: colleagues travelling together ("me, Ravi and Maria") — names as written, without "me" */
  people?: string[] | null
  /** many cars at once ("3 cars") */
  cars?: number | null
  reply?: string | null
}

export interface BrainContext {
  nowDubai: string                    // 'Sunday 2026-12-06 19:30'
  givenName: string
  companyName: string
  places: string[]                    // names the user can use: offices, shared places, saved places
  draft: Record<string, unknown> | null
  history: Array<{ role: 'user' | 'gozy'; text: string }>
  upcoming: Array<{ ref: string; when: string; from: string; to: string }>
}

const TOOL: Anthropic.Tool = {
  name: 'read_message',
  description: 'Return what the user wants, as structured fields. Only fill fields the user actually gave in THIS message (or clearly confirmed).',
  input_schema: {
    type: 'object',
    properties: {
      intent: { type: 'string', enum: ['book', 'change', 'cancel', 'status', 'my_trips', 'my_routines', 'stop_routine', 'yes', 'no', 'help', 'other'],
        description: 'book = a new trip or details for the trip being built · change = change an existing booked trip · cancel = cancel a trip (or stop the one being built) · status = where is my car / driver · my_trips = list upcoming trips · my_routines = list repeating trips · stop_routine = stop a repeating trip · yes / no = answer to Gozy\'s last question · help = how Gozy works · other = anything else' },
      pickup: { type: 'string', description: 'pickup place exactly as the user named it ("office", "home", "Dubai Mall", "DXB T3")' },
      dropoff: { type: 'string', description: 'destination exactly as the user named it' },
      stops: { type: 'array', items: { type: 'string' }, description: 'stops on the way, in order' },
      when: { type: 'string', description: '"now" for as soon as possible, otherwise Dubai local time "YYYY-MM-DD HH:MM" (24h). Resolve "tomorrow 9am", "in 30 min", "Monday 8:15" from the current time given.' },
      vehicle: { type: 'string', enum: ['team', 'executive'], description: 'only if the user asked for a type of car' },
      flight_no: { type: 'string', description: 'flight number for an airport pickup, e.g. EK203' },
      booking_ref: { type: 'string', description: 'trip code the user mentioned (A1234, S1234-02, RS1234-01)' },
      note: { type: 'string', description: 'a note for the driver ("2 bags", "gate 4")' },
      routine_days: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'ONLY for a repeating trip ("every weekday", "Mon and Wed", "every day"): weekdays 1 = Monday … 7 = Sunday. "weekdays" = 1-5. Put the time in "when" (the first trip).' },
      routine_code: { type: 'string', description: 'routine code the user mentioned (RS1234)' },
      people: { type: 'array', items: { type: 'string' }, description: 'ONLY for a team trip where several colleagues travel together ("me, Ravi and Maria to DXB"): the colleagues\' names as written, without the user himself.' },
      cars: { type: 'integer', minimum: 1, maximum: 20, description: 'ONLY when the user asks for more than one car ("3 cars", "two cars").' },
      come: { type: 'boolean', description: 'true when the user wants a car to come to them and gives NO destination ("send me a car", "come pick me up at the office"). The destination is told later.' },
      for_person: { type: 'string', description: 'ONLY when the trip is for someone else ("book a car for Ravi", "for my colleague Maria Santos"): their name as written. Not for "me".' },
      reply: { type: 'string', description: 'ONLY for help / other: a short, polite answer (max 2 sentences). Gozy books company trips on WhatsApp.' },
    },
    required: ['intent'],
  },
}

function systemPrompt(c: BrainContext): string {
  return [
    `You read WhatsApp messages for Gozy Business, a company car service in the UAE. You only extract fields; code does the rest.`,
    `Now (Dubai): ${c.nowDubai}. User: ${c.givenName} at ${c.companyName}.`,
    `Places this user can name: ${c.places.join(' · ') || '—'}.`,
    `Trip being built: ${c.draft ? JSON.stringify(c.draft) : 'none'}.`,
    `Upcoming trips: ${c.upcoming.length ? c.upcoming.map(u => `${u.ref} ${u.when} ${u.from} → ${u.to}`).join(' | ') : 'none'}.`,
    `Rules: keep place names as the user wrote them. "to the office" without a pickup → only dropoff. A bare time or place while a trip is being built → intent book with just that field.`,
    `"ok", "yes", "confirm", "book it" → yes. "no", "not now" → no. Never invent places or times.`,
  ].join('\n')
}

let client: Anthropic | null = null
function ai(): Anthropic {
  if (!client) client = withModelSwitch(trace.wrapAnthropic(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })))
  return client
}

export const brain = {
  async read(text: string, c: BrainContext): Promise<Reading> {
    if (!process.env.ANTHROPIC_API_KEY) return simpleRead(text, c)
    try {
      const messages: Anthropic.MessageParam[] = []
      for (const h of c.history.slice(-8)) messages.push({ role: h.role === 'user' ? 'user' : 'assistant', content: h.text || '…' })
      messages.push({ role: 'user', content: text })
      // the API wants user first and alternating roles
      const merged: Anthropic.MessageParam[] = []
      for (const m of messages) {
        const prev = merged[merged.length - 1]
        if (prev && prev.role === m.role) prev.content = `${prev.content}\n${m.content}`
        else merged.push({ ...m })
      }
      while (merged.length && merged[0].role !== 'user') merged.shift()
      const res = await ai().messages.create({
        model: BASE_MODEL, max_tokens: 400, temperature: 0,
        system: systemPrompt(c), tools: [TOOL], tool_choice: { type: 'tool', name: 'read_message' } as any,
        messages: merged,
      })
      const block = res.content.find((b: any) => b.type === 'tool_use') as any
      const r = (block?.input ?? { intent: 'other' }) as Reading
      trace.event({ stage: 'classifier', name: 'business_read', payload: r as any })
      return r
    } catch (e: any) {
      trace.event({ stage: 'classifier', name: 'business_read_failed', ok: false, error: String(e?.message ?? e).slice(0, 200) })
      return simpleRead(text, c)
    }
  },
}

// ── code reader (AI down, and tests) ─────────────────────────
const YES = /^(yes|yeah|yep|ok|okay|confirm|confirmed|book it|go ahead|sure|👍|✅)\b/i
const NO = /^(no|nope|not now|stop)\b/i

export function simpleRead(text: string, c: Pick<BrainContext, 'nowDubai'>): Reading {
  const t = text.trim()
  if (/\b(my routines?)\b/i.test(t)) return { intent: 'my_routines' }
  if (/\b(stop|end)\b.*\broutine\b/i.test(t)) return { intent: 'stop_routine', routine_code: /\b(RS\d{4})\b/i.exec(t)?.[1]?.toUpperCase() ?? null }
  if (YES.test(t)) return { intent: 'yes' }
  if (NO.test(t)) return { intent: 'no' }
  const ref = /\b(RS\d{4}-\d{2}|S\d{4}-\d{2}|A\d{4,5})\b/i.exec(t)?.[1]?.toUpperCase() ?? null
  if (/\bcancel\b/i.test(t)) return { intent: 'cancel', booking_ref: ref }
  if (ref && /\b(change|move|update)\b/i.test(t)) {
    const r: Reading = { intent: 'change', booking_ref: ref }
    const w = readWhen(t, c.nowDubai); if (w) r.when = w
    const to = /\bto\s+(?!\d)(.+?)$/i.exec(t.replace(/\b(at|in)\s+\d.*$/i, ''))?.[1]; if (to && !w) r.dropoff = to.trim()
    return r
  }
  if (/\b(my trips|upcoming|bookings)\b/i.test(t)) return { intent: 'my_trips' }
  if (/\b(where is|where's|status|driver)\b/i.test(t)) return { intent: 'status', booking_ref: ref }
  if (/^(help|how)\b/i.test(t)) return { intent: 'help', reply: null }
  const r: Reading = { intent: 'book' }
  const END = String.raw`(?=\s+(?:to|from|via|at|for)\s+|\s+in\s+\d|\s+(?:now|today|tomorrow|asap)\b|,|$)`
  const from = new RegExp(String.raw`\bfrom\s+(.+?)` + END, 'i').exec(t)?.[1]
  const to = new RegExp(String.raw`\bto\s+(.+?)` + END, 'i').exec(t)?.[1]
  const via = new RegExp(String.raw`\bvia\s+(.+?)` + END, 'i').exec(t)?.[1]
  if (from) r.pickup = from.trim()
  if (to) r.dropoff = to.trim()
  if (via) r.stops = [via.trim()]
  r.when = readWhen(t, c.nowDubai)
  if (/\bexecutive\b/i.test(t)) r.vehicle = 'executive'
  const days = readDays(t); if (days) r.routine_days = days
  const cars = /\b(\d{1,2}|two|three|four|five)\s+cars\b/i.exec(t)?.[1]
  if (cars) r.cars = ({ two: 2, three: 3, four: 4, five: 5 } as Record<string, number>)[cars.toLowerCase()] ?? Number(cars)
  const team = /\b(?:with|me and|me,)\s+([A-Z][a-z]+(?:(?:,\s*|\s+and\s+)[A-Z][a-z]+)*)/.exec(t)?.[1]
  if (team) { r.people = team.split(/,\s*|\s+and\s+/).filter(Boolean); delete r.for_person }
  if (/\b(send (me )?a car|come (and )?pick me|come to me)\b/i.test(t) && !r.dropoff) { r.come = true; if (!r.when) r.when = 'now'
    const at = /\b(?:at|from)\s+(?:the\s+)?(office|home|[A-Z][\w ]+)$/i.exec(t)?.[1]; if (at && !r.pickup) r.pickup = at }
  const forWho = /\bfor\s+(?:my\s+colleague\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/.exec(t)?.[1]
  if (forWho && !/^(Me|Tomorrow|Today)$/.test(forWho)) r.for_person = forWho
  const fl = /\b([A-Z]{2}\d{2,4})\b/.exec(t)?.[1]; if (fl && /flight|land/i.test(t)) r.flight_no = fl
  if (!r.pickup && !r.dropoff && !r.when && !r.stops && !r.come) return { intent: 'other', reply: null }
  return r
}

/** 'now' | 'YYYY-MM-DD HH:MM' (Dubai) | null — from words like "now", "tomorrow 9am", "at 14:30", "in 30 min". */
export function readWhen(t: string, nowDubai: string): string | null {
  const now = parseDubai(nowDubai.replace(/^[A-Za-z]+\s+/, ''))
  if (!now) return null
  if (/\b(now|asap|right away)\b/i.test(t)) return 'now'
  const inMin = /\bin\s+(\d{1,3})\s*(min|mins|minutes)\b/i.exec(t)
  if (inMin) return fmtDubai(new Date(now.getTime() + Number(inMin[1]) * 60_000))
  const tm = /\b(?:at\s+)?(\d{1,2})(?::|\.)?(\d{2})?\s*(am|pm)?\b/i.exec(t.replace(/\b\d{4}-\d{2}-\d{2}\b/, ''))
  const hasTime = tm && (tm[2] || tm[3] || /\bat\s+\d/i.test(t))
  if (!hasTime) return null
  let h = Number(tm![1]); const m = Number(tm![2] ?? 0)
  if (tm![3]?.toLowerCase() === 'pm' && h < 12) h += 12
  if (tm![3]?.toLowerCase() === 'am' && h === 12) h = 0
  if (h > 23 || m > 59) return null
  const d = new Date(now)
  if (/\btomorrow\b/i.test(t)) d.setUTCDate(d.getUTCDate() + 1)
  d.setUTCHours(h, m, 0, 0)
  if (!/\b(today|tomorrow)\b/i.test(t) && d.getTime() < now.getTime()) d.setUTCDate(d.getUTCDate() + 1)
  return fmtDubai(d)
}

// Dubai clock helpers. A "Dubai date" here is a Date whose UTC fields hold Dubai wall time.
export const DUBAI_OFFSET_MS = 4 * 3600_000
export function parseDubai(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s.trim())
  if (!m) return null
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]))
}
export function fmtDubai(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}
/** real instant → Dubai wall-time string */
export function dubaiNow(at: Date = new Date()): string {
  const d = new Date(at.getTime() + DUBAI_OFFSET_MS)
  return `${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getUTCDay()]} ${fmtDubai(d)}`
}
/** Dubai wall time 'YYYY-MM-DD HH:MM' → real instant */
export function dubaiToInstant(s: string): Date | null {
  const d = parseDubai(s)
  return d ? new Date(d.getTime() - DUBAI_OFFSET_MS) : null
}

const DAYNAMES: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 }
/** "every weekday" → [1..5] · "every day" → [1..7] · "every Monday and Wednesday" → [1, 3] */
export function readDays(t: string): number[] | null {
  if (!/\b(every|each|daily|weekdays?)\b/i.test(t)) return null
  if (/\b(weekdays?|working days|mon(day)?\s*(-|to|–)\s*fri(day)?)\b/i.test(t)) return [1, 2, 3, 4, 5]
  if (/\b(every\s*day|daily)\b/i.test(t)) return [1, 2, 3, 4, 5, 6, 7]
  const found = [...t.toLowerCase().matchAll(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/g)].map(m => DAYNAMES[m[1]])
  return found.length ? [...new Set(found)].sort() : null
}
