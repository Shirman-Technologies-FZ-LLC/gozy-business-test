// ============================================================
// GOZY — ANOTHER ENTRANCE, CHOSEN IN CODE (Fix 3 F3, AK 13 Oct 2026)
// File: apps/api/src/entranceChoice.ts   (NEW)
//
// Live 19:38: "another entrance please" → the AI answered from memory with
// entrances that do not exist ("Grand Atrium, Fountain…"). Our entrances are set
// up in the system (places / access_points). So entrances are handled by CODE:
//   1. the customer asks for another entrance (after Change, or with a card open)
//      → code reads the place(s) of that card and sends OUR entrance list, numbered;
//   2. the customer answers "2" or a name ("cinema parking")
//      → code makes the new card through preview_booking (every check as today),
//        same trip, only the entrance changed.
// When code cannot decide (no ride card, reply not understood, server restarted),
// the AI carries on — and is given only our names (contextNote).
// Fix 3 review (AK, 13 Oct): words alone are not enough ("which gate is the driver at?",
// "I am at the other gate", "new gate for my flight"). Before the list is sent, a quick
// AI yes/no check reads the message: is the customer asking to CHANGE the entrance?
// The AI only judges the meaning; entrance names still come only from our system and
// code still makes the card. No / failed / slow (4 s) → the normal flow, with our names.
// Never throws: any problem → { handled: false } → the normal flow.
// ============================================================

import Anthropic from '@anthropic-ai/sdk'
import { sendTopUp } from './tokens'   // Commute B1: refusals with [Top up tokens]
import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { loadCatalog, doorsFor, useForIndex, type AccessPointRow } from './accessPoints'
import { executeTool, cacheWithDoor, MIN_NOTICE_MIN } from './tools'
import { previewRoutine } from './previewRoutine'                 // 15 Oct: a TOMORROW card (schedule) can change its entrance too
import { dubaiToUtc } from './dispatch/schedule-time'
import type { ScheduleSpec } from './routineCardModel'
import { phoneKey } from './addressCheck'
import { trace } from './trace'
import { withModelSwitch } from './ai/model'   // AK 7 Nov: Sonnet 5 switch

export type Opt = { n: number; index: number; placeName: string; ap: AccessPointRow; others: AccessPointRow[]; current?: boolean; leg?: number; legLabel?: string }   // leg: trip number on a multi-trip / routine card
type Ask = { at: number; pendingId: string; cacheId: string; scheduledFor: Date; options: Opt[]; subscriberId: string }

const asks = new Map<string, Ask>()
const ASK_TTL_MS = 20 * 60_000
const CHECK_MS = 4_000
const client = withModelSwitch(trace.wrapAnthropic(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })))   // Sonnet 5 switch (ai/model.ts)

/**
 * The AI yes/no check: is this message a request to CHANGE the entrance of the ride card?
 * true = yes · false = no · null = could not tell (error / slow) → the caller takes the normal flow.
 */
export async function asksToChangeEntrance(text: string, places: string[]): Promise<boolean | null> {
  const TOOL = {
    name: 'entrance_request',
    description: 'Say whether the latest customer message asks to change the entrance.',
    input_schema: { type: 'object', properties: { change_entrance: { type: 'boolean' } }, required: ['change_entrance'] },
  }
  const ask = [
    'A customer of Gozy (a ride service in Dubai) has a ride (a card waiting for Confirm, or a ride in progress).',
    `The ride: ${places.join(' → ').slice(0, 300)}.`,
    `Their latest message: "${String(text).slice(0, 200)}"`,
    'Is the customer asking to CHANGE which entrance / gate / door / parking the driver uses at a place on THIS ride (or to see the entrance options)?',
    'YES examples: "another entrance please", "tell the driver to use another entrance", "different gate", "which entrances are there?", "change the entrance to cinema parking".',
    'NO examples: a question about where the driver is ("which gate is the driver at?"), the customer saying where they are standing ("I am at the other gate"), a flight or airport gate, a new booking, anything else.',
    'Answer with the entrance_request tool only.',
  ].join('\n')
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const resp: any = await Promise.race([
      client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 60,
        tools: [TOOL] as any,
        tool_choice: { type: 'tool', name: 'entrance_request' } as any,
        messages: [{ role: 'user', content: ask }],
      }, { timeout: CHECK_MS, maxRetries: 0 } as any),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), CHECK_MS) }),
    ])
    const use = resp?.content?.find((b: any) => b.type === 'tool_use' && b.name === 'entrance_request')
    const v = use?.input?.change_entrance
    const answer = typeof v === 'boolean' ? v : null
    trace.event({ stage: 'net', name: 'entrance_ai_check', payload: { text: String(text).slice(0, 120), answer } })
    return answer
  } catch (e: any) {
    console.warn('[entrance] AI check failed, normal flow:', e?.message)
    trace.event({ stage: 'net', name: 'entrance_ai_check', ok: false, payload: { error: String(e?.message ?? e).slice(0, 120) } })
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** "another entrance", "different gate", "other parking", "which entrances…" — never "same entrance". */
export function wantsOtherEntrance(text: string): boolean {
  const t = String(text ?? '')
  if (/\b(same|keep|usual)\b/i.test(t)) return false
  return /\b(?:another|other|different|change|new)\s+(?:the\s+)?(?:entrance|entry|door|gate|parking)s?\b/i.test(t)
    || /\bchange\s+(?:the\s+)?(?:entrance|entry|door|gate)\b/i.test(t)
    || /\bwhich\s+(?:entrances?|gates?|doors?)\b/i.test(t)
    || /\b(?:entrance|gate|door)\s+(?:options|list|choices)\b/i.test(t)
    || /\bnot\s+(?:this|that)\s+(?:entrance|gate|door)\b/i.test(t)
}

/**
 * T7 (AK, 2 Nov 2026) — CARD STAGE ONLY: the same words as wantsOtherEntrance, plus up to 4 words
 * between the change word and the gate word ("drop me at a different Dubai Mall entrance",
 * "change the Dubai Mall gate"). Live 15:36: that message missed the list and the AI typed its own
 * (4 gates, pickup and drop-off mixed). The in-ride code (tripChat/journey.ts) keeps
 * wantsOtherEntrance unchanged. The AI yes/no check (asksToChangeEntrance) still runs before any
 * list, so "my other friend is at the gate" is not a request.
 */
export function wantsOtherEntranceOnCard(text: string): boolean {
  const t = String(text ?? '')
  if (wantsOtherEntrance(t)) return true
  if (/\b(same|keep|usual)\b/i.test(t)) return false
  return /\b(?:another|other|different|change|new)\b(?:\s+[\p{L}\p{N}'&-]+){0,4}?\s+(?:entrances?|entry|doors?|gates?|parking)\b/iu.test(t)
}

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

/**
 * The ride card the customer is looking at / changing: the NEWEST card of the last
 * 30 minutes, whatever its state — used only when it is still waiting (or closed by
 * Change), has no booking, is still ahead, and no booking was made after it.
 */
export type RideCard = { id: string; cache_id: string; waypoints: any[]; scheduled_for: Date; created_at: Date; spec?: ScheduleSpec }   // spec = a schedule / routine card (waypoints = its first trip)

/** The card the customer is looking at: the NEWER of the today card and the tomorrow (schedule) card. */
export async function recentRideCard(subscriberId: string): Promise<RideCard | null> {
  const [today, sched] = await Promise.all([recentTodayCard(subscriberId), recentScheduleCard(subscriberId)])
  if (today && sched) return sched.created_at.getTime() > today.created_at.getTime() ? sched : today
  return today ?? sched
}

async function recentTodayCard(subscriberId: string): Promise<RideCard | null> {
  const r = rowsOf(await db.execute(sql`
    select p.id, p.cache_id, p.waypoints, p.scheduled_for, p.status, p.booking_id, p.created_at,
           (p.scheduled_for > now() + interval '2 minutes') as ahead,
           exists (select 1 from bookings b where b.subscriber_id = p.subscriber_id and b.created_at > p.created_at) as booked_after
      from pending_bookings p
     where p.subscriber_id = ${subscriberId}::uuid
       and p.created_at > now() - interval '30 minutes'
     order by p.created_at desc limit 1`))
  const x = r[0]
  if (!x || !x.cache_id || x.booking_id || !x.ahead || x.booked_after) return null
  if (x.status !== 'awaiting_confirmation' && x.status !== 'superseded') return null
  let wps: any = x.waypoints
  if (typeof wps === 'string') { try { wps = JSON.parse(wps) } catch { wps = null } }
  if (!Array.isArray(wps)) return null
  return { id: String(x.id), cache_id: String(x.cache_id), waypoints: wps, scheduled_for: new Date(x.scheduled_for), created_at: new Date(x.created_at) }
}

/**
 * 15 Oct 2026 (AK): a ride for TOMORROW is a schedule card (pending_schedules), not a ride card —
 * so "another entrance" found nothing (live 23:45). Same checks as the today card: the newest
 * schedule / routine card of the last 30 minutes, still waiting (or closed by Change), not set up
 * since, and (for a schedule) its last trip still ahead. A day with several trips and a weekly
 * routine are handled too: the list is shown per trip (AK, 15 Oct).
 */
async function recentScheduleCard(subscriberId: string): Promise<RideCard | null> {
  const r = rowsOf(await db.execute(sql`
    select p.id, p.spec, p.status, p.kind, p.group_ref, p.created_at,
           exists (select 1 from pending_schedules q where q.subscriber_id = p.subscriber_id and q.status = 'confirmed' and q.created_at > p.created_at) as set_after,
           exists (select 1 from bookings b where b.subscriber_id = p.subscriber_id and b.created_at > p.created_at) as booked_after
      from pending_schedules p
     where p.subscriber_id = ${subscriberId}::uuid
       and p.created_at > now() - interval '30 minutes'
     order by p.created_at desc limit 1`))
  const x = r[0]
  if (!x || (x.kind !== 'schedule' && x.kind !== 'routine') || x.group_ref || x.set_after || x.booked_after) return null   // a ride booked after it → that trip is over
  if (x.status !== 'awaiting_confirmation' && x.status !== 'superseded') return null
  let spec: any = x.spec
  if (typeof spec === 'string') { try { spec = JSON.parse(spec) } catch { spec = null } }
  if (!spec || (spec.kind !== 'schedule' && spec.kind !== 'routine') || !Array.isArray(spec.legs) || !spec.legs.length || spec.legs.length > 6) return null
  if (spec.commute) return null   // B2: the commute card is rebuilt only by plan_commute (its own days per ride, its own buttons)
  for (const leg of spec.legs) {
    if (!/^\d{2}:\d{2}$/.test(String(leg?.timeHHMM ?? '')) || !Array.isArray(leg.waypoints) || leg.waypoints.length < 2) return null
  }
  let at = new Date(Date.now() + 24 * 3600_000)   // a routine has no single date: always "ahead"
  if (spec.kind === 'schedule') {
    if (!spec.dateYMD) return null
    const times = spec.legs.map((l: any) => String(l.timeHHMM)).sort()
    at = dubaiToUtc(String(spec.dateYMD), times[times.length - 1])
    if (!(at.getTime() > Date.now() + 2 * 60_000)) return null
  }
  return { id: String(x.id), cache_id: '', waypoints: spec.legs[0].waypoints, scheduled_for: at, created_at: new Date(x.created_at), spec: spec as ScheduleSpec }
}

const nz = (x: string) => String(x ?? '').toLowerCase().replace(/[‘’'`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim()
const compact = (x: string) => nz(x).replace(/\b(?:terminal|t)\s*(\d)\b/g, 't$1').replace(/\b(p|gate)\s+(\d{1,2})\b/g, '$1$2')
const DOOR_GENERIC = new Set(['parking', 'entrance', 'entry', 'gate', 'door', 'level', 'ground', 'lower', 'upper', 'the', 'near', 'side', 'mall', 'and', 'of', 'at', 'to', 'by', 'main', 'car', 'park'])

/** The customer's answer → one option, or null. Number, full name, or the door's own words (one door only). */
export function matchAnswer(options: Opt[], text: string): Opt | null {
  const t = String(text ?? '').trim().replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
  const num = /^\s*(?:(?:option|number|no\.?|#)\s*)?(\d{1,2})\s*[.!)]?\s*(?:please|pls)?\s*$/i.exec(t)
  if (num) return options.find(o => o.n === Number(num[1])) ?? null
  // "not fashion avenue, the other one" → not a pick (the AI asks, with our names).
  if (/\b(not|no|except|without|other|another|different)\b/i.test(t)) return null
  const w = ' ' + compact(t) + ' '
  const full = options.filter(o => w.includes(' ' + compact(o.ap.name) + ' '))
  if (full.length) {
    const best = full.sort((a, b) => b.ap.name.length - a.ap.name.length)
    const same = best.filter(o => compact(o.ap.name) === compact(best[0].ap.name))
    return new Set(same.map(o => `${o.placeName}|${o.leg ?? 0}`)).size > 1 ? null : best[0]     // same name at two places / two trips → can't tell (use the number)
  }
  const tok = options.filter(o => (compact(o.ap.name).match(/\b(?:p|gate|t)\d{1,2}\b/g) ?? []).some(k => w.includes(' ' + k + ' ')))
  if (tok.length === 1) return tok[0]
  const words = compact(t).split(' ')
  const own = options.filter(o => {
    const d = compact(o.ap.name).split(' ').filter(x => x.length >= 3 && !DOOR_GENERIC.has(x) && !/^(?:p|gate|t|l)\d/.test(x) && !/^\d/.test(x))
    return d.length > 0 && d.every(x => words.includes(x))
  })
  return own.length === 1 ? own[0] : null
}

export function questionText(options: Opt[]): string {
  const places = [...new Set(options.map(o => o.placeName))]
  const line = (o: Opt) => `${o.n}. ${o.ap.name}${o.current ? ' (now)' : ''}`
  const legs = [...new Set(options.map(o => o.legLabel).filter(Boolean))] as string[]
  if (legs.length > 1) {
    // Several trips on the card: one block per trip, the place named in each block.
    const parts = legs.map(l => `*${l}*\n${options.filter(o => o.legLabel === l).map(o => `${o.n}. ${o.ap.name} — ${o.placeName}${o.current ? ' (now)' : ''}`).join('\n')}`)
    return `Which entrance? 🚪\n${parts.join('\n')}\nReply with the number or the name.`.slice(0, 1500)
  }
  if (places.length === 1) {
    return `Which entrance at *${places[0]}*? 🚪\n${options.map(line).join('\n')}\nReply with the number or the name.`.slice(0, 1500)
  }
  const parts = places.map(p => `*${p}*\n${options.filter(o => o.placeName === p).map(line).join('\n')}`)
  return `Which entrance? 🚪\n${parts.join('\n')}\nReply with the number or the name.`.slice(0, 1500)
}

/** A door named in a REQUEST ("change the entrance to cinema parking") — full name or name without its number; never a bare number. */
export function matchAnswerNamed(options: Opt[], text: string): Opt | null {
  // "different entrance, not cinema parking" names the door the customer does NOT want → ask with the list.
  if (/\b(not|no|except|without|instead\s+of|but)\b/i.test(String(text ?? ''))) return null
  const w =' ' + compact(String(text ?? '')) + ' '
  const full = options.filter(o => w.includes(' ' + compact(o.ap.name) + ' '))
  if (full.length && new Set(full.map(o => `${o.placeName}|${o.leg ?? 0}`)).size === 1) return full.sort((a, b) => b.ap.name.length - a.ap.name.length)[0]
  const core = (n: string) => compact(n).replace(/\b(?:p|gate|t|level|l)\d{1,2}\b/g, ' ').replace(/\s+/g, ' ').trim()
  const hits = options.filter(o => { const c = core(o.ap.name); return c.split(' ').length >= 2 && c.length >= 6 && w.includes(' ' + c + ' ') })
  return hits.length === 1 ? hits[0] : null   // the same door on two trips → the list (by number)
}

/** The new card: same trip, one entrance changed — made by preview_booking (every check as today). */
async function makeCard(subscriberId: string, phone: string, card: RideCard, pick: Opt): Promise<EntranceTurn> {
  const other = pick.others.find(a => a.id !== pick.ap.id)
  // A TOMORROW card: the same schedule spec with one entrance changed → the existing schedule-card
  // function sends the new card and retires the old one (exactly as the Change flow does).
  if (card.spec) {
    const spec: ScheduleSpec = JSON.parse(JSON.stringify(card.spec))
    const wp = spec.legs[pick.leg ?? 0]?.waypoints?.[pick.index]
    if (!wp) return { handled: false }
    wp.access_point_id = pick.ap.id
    wp.access_point_name = pick.ap.name
    const r = await previewRoutine(subscriberId, phone, spec)
    if (r.ok) {
      trace.event({ stage: 'net', name: 'entrance_changed_by_code', payload: { place: pick.placeName, entrance: pick.ap.name, card: 'schedule' } })
      return { handled: true, reply: '', memo: `[Card sent] New ${spec.kind} card${spec.dateYMD ? ` for ${spec.dateYMD}` : ''}: the same trips, entrance *${pick.ap.name}* at ${pick.placeName}${pick.legLabel ? ` (${pick.legLabel})` : ''}. It is waiting for the customer to tap Confirm.` }
    }
    trace.event({ stage: 'net', name: 'entrance_card_failed', ok: false, payload: { card: 'schedule', error: String(r.error ?? '').slice(0, 200) } })
    return { handled: false, contextNote: `\n\nThe customer picked the entrance "${pick.ap.name}" at ${pick.placeName} for ${spec.dateYMD ? `the ${spec.dateYMD} trip` : `their ${spec.kind}`}. Pass it inside the place text to resolve_addresses ("${pick.placeName} ${pick.ap.name}") and send a new card.` }
  }
  const newCache = await cacheWithDoor(subscriberId, card.cache_id, pick.index, { id: pick.ap.id, name: pick.ap.name }, other?.name)
  if (!newCache) return { handled: false, contextNote: `\n\nThe customer picked the entrance "${pick.ap.name}" at ${pick.placeName}. Pass it inside the place text to resolve_addresses ("${pick.placeName} ${pick.ap.name}") and send a new card.` }
  // A ride "now" (less than the 20-minute notice left) keeps its meaning: as soon as possible.
  const soon = card.scheduled_for.getTime() < Date.now() + MIN_NOTICE_MIN * 60_000
  const d = new Date(card.scheduled_for.getTime() + 4 * 3600_000)
  const p2 = (x: number) => String(x).padStart(2, '0')
  const res = await executeTool('preview_booking', soon
    ? { subscriber_id: subscriberId, cache_id: newCache, pickup_date: 'relative', relative_minutes: MIN_NOTICE_MIN }
    : { subscriber_id: subscriberId, cache_id: newCache,
        pickup_date: `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`,
        pickup_time: `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` }, phone)
  if (res.includes('__card_sent')) {
    trace.event({ stage: 'net', name: 'entrance_changed_by_code', payload: { place: pick.placeName, entrance: pick.ap.name } })
    return { handled: true, reply: '', memo: `[Card sent] New yellow card: the same trip, entrance *${pick.ap.name}* at ${pick.placeName}. It is waiting for the customer to tap Confirm.` }
  }
  let msg = ''
  let button = false
  try { const p = JSON.parse(res); if (p?.customer_message) msg = String(p.customer_message); button = !!p?.customer_button } catch (_) { /* below */ }
  if (msg && button) {
    // Commute B1: a token / km refusal goes out with the [Top up tokens] button.
    try { await sendTopUp(phone, msg); return { handled: true, reply: '', memo: msg } } catch (_) { /* plain text below */ }
  }
  trace.event({ stage: 'net', name: 'entrance_card_failed', ok: false, payload: { result: res.slice(0, 200) } })
  return msg ? { handled: true, reply: msg } : { handled: false, contextNote: `\n\nThe customer picked the entrance "${pick.ap.name}" at ${pick.placeName}. Pass it inside the place text to resolve_addresses ("${pick.placeName} ${pick.ap.name}") and send a new card.` }
}

export type EntranceTurn = { handled: true; reply: string; memo?: string } | { handled: false; contextNote?: string }

/**
 * One customer message → handled here (question sent / new card made) or not.
 * Called before the AI. Never throws.
 */
export async function entranceTurn(subscriberId: string, phone: string, text: string): Promise<EntranceTurn> {
  try {
    const key = phoneKey(phone)
    const raw = String(text ?? '').trim()
    if (!key || !raw || raw.length > 120) return { handled: false }

    // ── 2. An answer to our entrance question ─────────────────────────────
    const open = asks.get(key)
    if (open && (Date.now() - open.at >= ASK_TTL_MS || open.subscriberId !== subscriberId)) asks.delete(key)
    if (open && asks.has(key) && !wantsOtherEntranceOnCard(raw)) {   // T7: asking again in any wording → the list again (step 1)
      asks.delete(key)                                   // one answer only — never a stale question later
      const pick = matchAnswer(open.options, raw)
      if (!pick) {
        // Not understood → the AI talks this one turn, with OUR names only (not for cancel / no / a new topic).
        if (/\b(cancel\w*|stop|no|nope|never ?mind|forget)\b/i.test(raw) || raw.split(/\s+/).length >= 4 || /\d\s*(am|pm)\b|\d{1,2}:\d{2}/i.test(raw)) return { handled: false }
        return { handled: false, contextNote: `\n\nENTRANCES (from our system — the ONLY entrances that exist; never name any other): ${open.options.map(o => `${o.n}. ${o.ap.name} (${o.placeName})`).join(' · ')}. The customer was asked to pick one by number or name.` }
      }
      // The card must still be THE card the question was about (not cancelled / booked / replaced).
      const live = await recentRideCard(subscriberId)
      if (!live || live.id !== open.pendingId) return { handled: false }
      return await makeCard(subscriberId, phone, live, pick)
    }

    // ── 1. The customer asks for another entrance ─────────────────────────
    if (!wantsOtherEntranceOnCard(raw)) return { handled: false }   // T7: any wording (card stage only)
    const card = await recentRideCard(subscriberId)
    if (!card) return { handled: false, contextNote: '\n\nIF the customer is asking to change an entrance: never name an entrance from your own knowledge — entrance names come only from the system. Ask them to tap Change on the card and write the entrance, or call resolve_addresses again so the system gives you the entrances. If the message is about something else (where the driver is, a flight gate…), just answer it.' }
    const cat = await loadCatalog()
    const options: Opt[] = []
    const legs: Array<{ wps: any[]; leg?: number; legLabel?: string }> = card.spec && card.spec.legs.length > 1
      ? card.spec.legs.map((l, li) => ({ wps: l.waypoints, leg: li, legLabel: `Trip ${li + 1} · ${l.timeHHMM}` }))
      : [{ wps: card.waypoints, leg: card.spec ? 0 : undefined }]
    for (const L of legs) {
      const n = L.wps.length
      L.wps.forEach((w: any, i: number) => {
        const place = w?.place_id ? cat.places.find(p => p.id === w.place_id) : undefined
        if (!place) return
        const doors = doorsFor(cat, place, useForIndex(i, n))
        if (doors.length < 2) return
        for (const ap of doors.slice(0, 12)) {
          if (options.length >= 24) return
          options.push({ n: options.length + 1, index: i, placeName: String(w.place_name || place.name), ap, others: doors, current: !!w.access_point_id && w.access_point_id === ap.id, leg: L.leg, legLabel: L.legLabel })
        }
      })
    }
    if (!options.length) return { handled: false, contextNote: '\n\nIF the customer is asking to change an entrance: the place(s) on this ride have only one entrance in our system — say so kindly, and never name an entrance from your own knowledge. If the message is about something else (where the driver is, a flight gate…), just answer it.' }
    // The AI yes/no check: is this really a request to change the entrance?
    const yes = await asksToChangeEntrance(raw, card.waypoints.map((w: any) => String(w?.place_name ?? '')).filter(Boolean))
    if (yes !== true) {
      return { handled: false, contextNote: `\n\nENTRANCES (from our system — the ONLY entrances that exist; never name any other), in case the customer's message is about an entrance: ${options.map(o => `${o.ap.name} (${o.placeName})${o.current ? ' — on the card now' : ''}`).join(' · ')}. If the message is about something else (where the driver is, a flight gate…), just answer it.` }
    }
    // "change the entrance to cinema parking" — the entrance is already named → straight to the new card.
    const direct = matchAnswerNamed(options, raw)
    if (direct && !direct.current) return await makeCard(subscriberId, phone, card, direct)
    asks.set(key, { at: Date.now(), pendingId: card.id, cacheId: card.cache_id, scheduledFor: card.scheduled_for, options, subscriberId })
    if (asks.size > 2000) { const k = asks.keys().next().value; if (k) asks.delete(k) }
    trace.event({ stage: 'net', name: 'entrance_question_by_code', payload: { places: [...new Set(options.map(o => o.placeName))], count: options.length } })
    return { handled: true, reply: questionText(options) }
  } catch (e: any) {
    console.warn('[entrance] skipped, normal flow:', e?.message)
    return { handled: false }
  }
}
