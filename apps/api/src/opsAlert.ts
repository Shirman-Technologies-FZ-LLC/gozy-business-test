// ============================================================
// GOZY — OPS ALERTS AS CARDS (L1 / L2 / L3)   (24 Nov 2026, approved by AK)
// File: apps/api/src/opsAlert.ts   (rewritten — was Build 5b, 26 Sep 2026)
//
// AK: "do not touch other files, make sure this is only for ops alert".
// So this is the ONLY file that changes. Every place in the server still calls
// sendOpsAlert(problem, ride, details) exactly as before; this file reads those
// words and turns each alert into a Gozy card (the booking-card design):
//   L1 URGENT  red     — a customer is affected in the next minutes; sent at once, any hour
//   L2 CHECK   yellow  — needs a person today; 23:00–06:00 waits till 06:00
//                        (rides without a driver never wait)
//   L3 SUMMARY blue    — one card a day at 09:00 (yesterday's rides, waitlist,
//                        km checks, technical problems)
// Technical alerts, km checks and waitlist sign-ups are not sent one by one —
// they are logged and counted in the 09:00 summary.
//
// Rules: the same alert for the same ride once in 12 h · GPS lost: the first and
// one more after 30 min, then nothing for that ride · one "driver late" per ride
// (the ETA watch and the 10-min check share it), "very late" once · a ride still
// open 2 h after pickup → one L2 card (checked here every 5 min, read only).
//
// Delivery: the card picture when the ops number wrote to Gozy in the last 23 h;
// otherwise the approved template `ops_alert_card` (picture header + one line —
// AK creates it in 360dialog). Until Meta approves it, the old `ops_alert` text
// template is used (always delivered). Never throws. Every alert is logged in
// trace.system_events (name 'ops_alert') with its full words.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'
import { isWindowOpen } from './window'
import { sendTemplate } from './templates'
import { sendImage } from './commute/send'
import { uploadWhatsAppMedia } from './tripChat/media'
import { C, F, PAD, STRIP_H, esc, wrap, trunc, logoLockup, renderPng, standardSvg, STD_W, STD_H } from './templates/gozyCardKit'
import { trace } from './trace'
import { callName } from './callName'

// ─── kinds ───────────────────────────────────────────────────
export type AlertLevel = 1 | 2 | 3
export type AlertKind =
  // L1
  | 'no_driver' | 'driver_not_left' | 'driver_late' | 'driver_very_late' | 'gps_lost' | 'new_stop_not_sent' | 'customer_help'
  // L2
  | 'no_driver_tomorrow' | 'no_driver_soon' | 'ride_not_ended' | 'customer_request' | 'payment' | 'commute_week' | 'skip_cancel' | 'driver_message'
  // L3
  | 'summary'
  // not sent alone — counted in the 09:00 summary
  | 'system' | 'km_check' | 'waitlist'

export const KINDS: Record<AlertKind, { level: AlertLevel; title: string; send: boolean }> = {
  no_driver:          { level: 1, title: 'NO DRIVER', send: true },
  driver_not_left:    { level: 1, title: 'DRIVER NOT LEFT', send: true },
  driver_late:        { level: 1, title: 'DRIVER LATE', send: true },
  driver_very_late:   { level: 1, title: 'DRIVER VERY LATE', send: true },
  gps_lost:           { level: 1, title: 'GPS LOST', send: true },
  new_stop_not_sent:  { level: 1, title: 'NEW STOP NOT SENT', send: true },
  customer_help:      { level: 1, title: 'CUSTOMER NEEDS HELP', send: true },
  no_driver_tomorrow: { level: 2, title: 'NO DRIVER TOMORROW', send: true },
  no_driver_soon:     { level: 2, title: 'NO DRIVER SOON', send: true },
  ride_not_ended:     { level: 2, title: 'TRIP NOT ENDED', send: true },
  customer_request:   { level: 2, title: 'CUSTOMER REQUEST', send: true },
  payment:            { level: 2, title: 'PAYMENT', send: true },
  commute_week:       { level: 2, title: 'COMMUTE WEEK', send: true },
  skip_cancel:        { level: 2, title: 'SKIP / CANCEL', send: true },
  driver_message:     { level: 2, title: 'DRIVER MESSAGE', send: true },
  summary:            { level: 3, title: 'YESTERDAY', send: true },
  system:             { level: 3, title: 'SYSTEM PROBLEM', send: false },
  km_check:           { level: 3, title: 'KM CHECK', send: false },
  waitlist:           { level: 3, title: 'WAITLIST', send: false },
}
const LEVEL_WORD: Record<AlertLevel, string> = { 1: 'URGENT', 2: 'CHECK', 3: 'SUMMARY' }

export interface CardLine { k: string; v: string; ref?: string | null; sub?: string | null }
export interface OpsCard {
  kind: AlertKind
  /** Dedupe key; default kind + first ref. Same key → sent once in 12 h. */
  key?: string
  /** Grouped cards: refs on the card; refs already sent for this kind are dropped (all sent → nothing). */
  items?: string[]
  title?: string               // override the kind's title
  pill?: string | null         // TODAY · STARTED · TOMORROW · 23 NOV
  big?: string | null          // 16:39 · 2 rides · AED 450
  gozyId?: string | null
  lines: CardLine[]            // up to 3
  what: string                 // WHAT HAPPENED (up to 4 lines on the card)
  todo: string                 // the box at the bottom
}

// ─── small helpers for callers ───────────────────────────────
const DUBAI_MS = 4 * 3600_000
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
function toDate(d: Date | string | number | null | undefined): Date | null {
  if (d == null || d === '') return null
  if (d instanceof Date) return isNaN(d.getTime()) ? null : d
  if (typeof d === 'number') return new Date(d)
  const s = String(d).trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')     // Postgres gives "…+00"
  const t = new Date(/(Z|[+-]\d{2}(:?\d{2})?)$/i.test(s) ? s : `${s}Z`)      // a timestamp without zone is UTC
  return isNaN(t.getTime()) ? null : t
}
const ymdOf = (ms: number) => new Date(ms + DUBAI_MS).toISOString().slice(0, 10)
/** "16:39" in Dubai. */
export function hhmm(d: Date | string | number | null | undefined): string {
  const t = toDate(d); return t ? new Date(t.getTime() + DUBAI_MS).toISOString().slice(11, 16) : '—'
}
/** TODAY · TOMORROW · YESTERDAY · 23 NOV (Dubai). */
export function dayPill(d: Date | string | number | null | undefined, now = Date.now()): string {
  const t = toDate(d); if (!t) return 'TODAY'
  const a = ymdOf(t.getTime()), today = ymdOf(now)
  if (a === today) return 'TODAY'
  if (a === ymdOf(now + 86400_000)) return 'TOMORROW'
  if (a === ymdOf(now - 86400_000)) return 'YESTERDAY'
  return `${a.slice(8, 10)} ${MON[+a.slice(5, 7) - 1]}`
}
/** "+971 50 123 4567" from any stored form ("971501234567", "+971…"). */
export function prettyPhone(p?: string | null): string {
  const d = String(p ?? '').replace(/\D/g, '')
  if (!d || String(p).startsWith('pending:')) return ''
  if (d.startsWith('971') && d.length === 12) return `+971 ${d.slice(3, 5)} ${d.slice(5, 8)} ${d.slice(8)}`
  return `+${d}`
}
/** "N ride" / "N rides". */
export const rides = (n: number) => `${n} ${n === 1 ? 'trip' : 'trips'}`

// ─── one ride's facts for a card (read only; null when it cannot be read) ───
export interface RideFacts {
  id: string; ref: string; at: Date | null; started: Date | null
  customer: string; customerPhone: string; gozyId: string
  driver: string | null; driverPhone: string; from: string; to: string
}
const placeName = (w: any): string => {
  const s = String(w?.place_name ?? w?.name ?? w?.label ?? w?.address ?? '').trim()
  return s.split(',')[0].trim()
}
/** A ride by its uuid, the first 8 characters of its uuid, or its ref (A5814 / RS3769-01). */
export async function rideFacts(idOrRef: string | null | undefined): Promise<RideFacts | null> {
  const v = String(idOrRef ?? '').trim()
  if (!v || v === '-') return null
  const where = /^[0-9a-f-]{36}$/i.test(v) ? sql`b.id = ${v}::uuid` : /^[0-9a-f]{8}$/i.test(v) ? sql`b.id::text like ${v + '%'}` : /^[A-Z]{1,3}\d{3,6}(-\d{1,3})?$/.test(v) ? sql`b.booking_ref = ${v}` : null
  if (!where) return null
  try {
    const r = rowsOf(await db.execute(sql`
      select b.id, b.booking_ref, b.scheduled_for, coalesce(b.journey_started_at, b.en_route_at) as started, b.waypoints,
             s.name as s_name, s.title as s_title, s.phone as s_phone, s.member_ref,
             d.name as d_name, d.phone as d_phone
        from bookings b left join subscribers s on s.id = b.subscriber_id left join drivers d on d.id = b.driver_id
       where ${where} order by b.scheduled_for desc limit 1`))[0]
    if (!r) return null
    let wps: any = r.waypoints
    if (typeof wps === 'string') { try { wps = JSON.parse(wps) } catch { wps = [] } }
    if (!Array.isArray(wps)) wps = []
    return {
      id: String(r.id), ref: r.booking_ref ? String(r.booking_ref) : String(r.id).slice(0, 8),
      at: toDate(r.scheduled_for), started: toDate(r.started),
      customer: callName(r.s_name, r.s_title, 'customer'), customerPhone: String(r.s_phone ?? ''), gozyId: String(r.member_ref ?? ''),
      driver: r.d_name ? String(r.d_name) : null, driverPhone: String(r.d_phone ?? ''),
      from: wps.length ? placeName(wps[0]) : '', to: wps.length > 1 ? placeName(wps[wps.length - 1]) : '',
    }
  } catch (e: any) { console.warn('[opsAlert] trip facts:', e?.message); return null }
}
/** The customer of a plan (RS3769) or of a subscriber id, for a card line. Never throws. */
export async function customerOf(p: { groupRef?: string | null; subscriberId?: string | null; memberRef?: string | null }): Promise<{ line: CardLine; gozyId: string | null }> {
  const ref = p.groupRef ? String(p.groupRef) : p.memberRef ? String(p.memberRef) : null
  try {
    const r = p.subscriberId && /^[0-9a-f-]{36}$/i.test(p.subscriberId)
      ? rowsOf(await db.execute(sql`select name, title, phone, member_ref from subscribers where id = ${p.subscriberId}::uuid limit 1`))[0]
      : p.groupRef ? rowsOf(await db.execute(sql`select s.name, s.title, s.phone, s.member_ref from schedule_groups g join subscribers s on s.id = g.subscriber_id where g.group_ref = ${String(p.groupRef)} limit 1`))[0]
      : p.memberRef ? rowsOf(await db.execute(sql`select name, title, phone, member_ref from subscribers where member_ref = ${String(p.memberRef)} limit 1`))[0] : null
    if (r) return { line: { k: 'Customer', v: callName(r.name, r.title, 'customer'), ref, sub: prettyPhone(r.phone) || null }, gozyId: r.member_ref ? String(r.member_ref) : null }
  } catch (e: any) { console.warn('[opsAlert] customer:', e?.message) }
  return { line: { k: 'Customer', v: p.groupRef ? 'plan' : 'customer', ref }, gozyId: null }
}
/** L2 PAYMENT card (customer by Gozy ID). */
export async function paymentAlert(p: { memberRef?: string | null; key: string; problem: string; amount?: number | string | null; what: string; todo?: string }, now = Date.now()): Promise<boolean> {
  const c = await customerOf({ memberRef: p.memberRef ?? null })
  const amt = p.amount != null && p.amount !== '' && isFinite(Number(p.amount)) ? `AED ${Number(p.amount).toLocaleString('en-US')}` : null
  return opsAlert({ kind: 'payment', key: p.key, pill: 'TODAY', big: amt ?? hhmm(now), gozyId: c.gozyId ?? p.memberRef ?? null,
    lines: [{ ...c.line, ref: c.gozyId ?? p.memberRef ?? null }, { k: 'Problem', v: p.problem }], what: p.what, todo: p.todo ?? 'Fix by hand' }, now)
}
/** "2026-11-24" → "24 Nov". */
export function dayMonth(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd)); if (!m) return String(ymd)
  return `${m[3]} ${MON[+m[2] - 1].charAt(0)}${MON[+m[2] - 1].slice(1).toLowerCase()}`
}
export const customerLine = (f: RideFacts, phone = true): CardLine => ({ k: 'Customer', v: f.customer, ref: f.ref, sub: phone ? prettyPhone(f.customerPhone) : null })
export const driverLine = (f: RideFacts): CardLine => ({ k: 'Driver', v: f.driver ?? 'none', sub: f.driver ? prettyPhone(f.driverPhone) : null })
export const routeLine = (f: RideFacts): CardLine => ({ k: 'Pickup', v: f.from && f.to ? `${f.from} → ${f.to}` : f.from || '—' })

// ─── the card ────────────────────────────────────────────────
const LV: Record<AlertLevel, { bg: string; deep: string; panel: string; line: string }> = {
  1: { bg: '#C0392B', deep: '#8E2A1F', panel: '#FBEDEB', line: '#F0C9C3' },
  2: { bg: C.amber, deep: C.amberDeep, panel: '#FBF5EA', line: C.amberLine },
  3: { bg: '#2F6FB0', deep: '#1E4F82', panel: '#EDF3FA', line: '#C9DBEE' },
}

export function titleOf(card: OpsCard): string {
  const k = KINDS[card.kind] ?? KINDS.system
  return `${LEVEL_WORD[k.level]} · ${card.title ?? k.title}`
}

// The brand fonts have no arrow glyph (resvg then draws the whole line in another font).
const clean = (t: unknown) => String(t ?? '').replace(/\s*(→|->|=>)\s*/g, ' – ').replace(/[\u{1F000}-\u{1FFFF}\u2600-\u27BF]/gu, '').trim()

/** The card as SVG (exported for tests). */
export function buildOpsCardSvg(card0: OpsCard): string {
  const card: OpsCard = { ...card0, pill: card0.pill ? clean(card0.pill) : card0.pill, big: card0.big ? clean(card0.big) : card0.big, what: clean(card0.what), todo: clean(card0.todo),
    lines: card0.lines.map(l => ({ k: clean(l.k), v: clean(l.v), ref: l.ref ? clean(l.ref) : l.ref, sub: l.sub ? clean(l.sub) : l.sub })) }
  const level = (KINDS[card.kind] ?? KINDS.system).level
  const L = LV[level], W = STD_W, H = STD_H, BH = 306
  const title = titleOf(card)
  const tFont = Math.min(60, Math.floor(940 / Math.max(1, title.length * 0.56)))
  let s = `<rect width="${W}" height="${H}" fill="${C.white}"/><rect width="${W}" height="${BH}" fill="${L.bg}"/>`
  if (card.gozyId) s += `<text x="${PAD}" y="40" font-family=${JSON.stringify(F.mono)} font-size="22" font-weight="600" letter-spacing="3" fill="rgba(255,255,255,0.7)">${esc(`GOZY ID ${card.gozyId}`)}</text>`
  s += `<rect x="${PAD}" y="58" width="118" height="86" rx="18" fill="${C.white}"/>`
    + `<text x="${PAD + 59}" y="123" text-anchor="middle" font-family=${JSON.stringify(F.display)} font-size="60" font-weight="800" fill="${L.deep}">L${level}</text>`
    + `<text x="${PAD + 142}" y="123" font-family=${JSON.stringify(F.display)} font-size="${tFont}" font-weight="800" fill="${C.white}">${esc(title)}</text>`
  let x = PAD
  const pill = card.pill ? trunc(String(card.pill).toUpperCase(), 12) : ''
  if (pill) {
    const pw = pill.length * 27 + 62
    s += `<rect x="${PAD}" y="166" width="${pw}" height="72" rx="18" fill="${C.white}"/>`
      + `<text x="${PAD + pw / 2}" y="216" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="38" font-weight="700" letter-spacing="3" fill="${L.deep}">${esc(pill)}</text>`
    x = PAD + pw + 32
  }
  if (card.big) s += `<text x="${x}" y="240" font-family=${JSON.stringify(F.display)} font-size="88" font-weight="800" letter-spacing="-2" fill="${C.white}">${esc(trunc(String(card.big), Math.max(4, Math.floor((870 - x) / 46))))}</text>`
  s += logoLockup(W - PAD, 150)

  let y = BH + 66
  for (const r of card.lines.slice(0, 3)) {
    const room = 32 - r.k.length - (r.ref ? Math.ceil(String(r.ref).length * 0.75) + 1 : 0)
    s += `<text x="${PAD}" y="${y}" font-family=${JSON.stringify(F.display)} font-size="58" font-weight="800" letter-spacing="-1">`
      + `<tspan fill="${L.deep}">${esc(r.k)}:</tspan><tspan dx="18" fill="${C.ink}">${esc(trunc(String(r.v || '—'), Math.max(6, room)))}</tspan>`
      + (r.ref ? `<tspan dx="22" font-family=${JSON.stringify(F.mono)} font-size="40" font-weight="700" fill="${C.mut}">${esc(trunc(String(r.ref), 18))}</tspan>` : '')
      + `</text>`
    if (r.sub) { s += `<text x="${PAD}" y="${y + 54}" font-family=${JSON.stringify(F.sans)} font-size="43" font-weight="500" fill="${C.mutSoft}">${esc(trunc(String(r.sub), 44))}</text>`; y += 54 }
    y += 86
  }
  y += 6
  s += `<line x1="${PAD}" y1="${y - 52}" x2="${W - PAD}" y2="${y - 52}" stroke="${L.line}" stroke-width="2.5"/>`
    + `<text x="${PAD}" y="${y}" font-family=${JSON.stringify(F.mono)} font-size="24" font-weight="700" letter-spacing="3" fill="${L.deep}">WHAT HAPPENED</text>`
  const ny = H - 70 - STRIP_H
  const maxLines = Math.max(1, Math.min(4, Math.floor((ny - 70 - 16 - (y + 54) + 50) / 50)))
  wrap(String(card.what || '—'), 54, maxLines).forEach((ln, i) => {
    s += `<text x="${PAD}" y="${y + 54 + i * 50}" font-family=${JSON.stringify(F.sans)} font-size="40" font-weight="500" fill="${C.ink2}">${esc(ln)}</text>`
  })
  s += `<rect x="${PAD}" y="${ny - 70}" width="${W - 2 * PAD}" height="104" rx="26" fill="${L.panel}" stroke="${L.line}" stroke-width="2.5"/>`
    + `<text x="${PAD + 34}" y="${ny}" font-family=${JSON.stringify(F.display)} font-size="46" font-weight="800" fill="${L.deep}">${esc(trunc(String(card.todo || ''), 40))}</text>`
    + `<rect x="0" y="${H - STRIP_H}" width="${W}" height="${STRIP_H}" fill="${L.line}"/>`
  return standardSvg(s, W, H)
}

/** One short line (template value / picture caption / log). */
export function shortLine(card: OpsCard): string {
  const k = KINDS[card.kind] ?? KINDS.system
  const first = card.lines[0]
  const who = first ? `${first.v}${first.ref ? ` ${first.ref}` : ''}` : ''
  return [`L${k.level} ${titleOf(card)}`, [card.pill && card.pill !== 'TODAY' ? card.pill : '', card.big].filter(Boolean).join(' '), who].filter(Boolean).join(' · ')
}
/** The plain text version (window open but the picture could not be made). */
export function textOf(card: OpsCard): string {
  const lines = card.lines.slice(0, 3).map(r => `${r.k}: ${r.v}${r.ref ? ` (${r.ref})` : ''}${r.sub ? ` · ${r.sub}` : ''}`)
  return [`*${shortLine(card)}*`, ...lines, card.what, `To do: ${card.todo}`].filter(Boolean).join('\n')
}

// ─── once only ───────────────────────────────────────────────
const ONCE_MS = 12 * 3600_000
const sent = new Map<string, number>()
function prune(now: number) { for (const [k, t] of sent) if (now - t > ONCE_MS) sent.delete(k) }
function keyOf(card: OpsCard): string {
  return card.key ?? `${card.kind}|${card.items?.[0] ?? card.lines.find(l => l.ref)?.ref ?? card.lines[0]?.v ?? ''}`
}

// ─── the night hold for L2 (23:00–06:00 Dubai) ───────────────
const held: OpsCard[] = []
const dubaiHour = (now = Date.now()) => new Date(now + DUBAI_MS).getUTCHours()
export const isNight = (now = Date.now()) => { const h = dubaiHour(now); return h >= 23 || h < 6 }

// ─── the door ────────────────────────────────────────────────
function opsPhone(): string { return String(process.env.OPS_WHATSAPP_NUMBER || process.env.OPS_WHATSAPP || '').trim() }

function log(card: OpsCard, how: string, ok: boolean, error?: string) {
  const k = KINDS[card.kind] ?? KINDS.system
  trace.event({
    stage: 'net', name: 'ops_alert', ok, error: error ?? null,
    rid: `ops_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,   // outside a request the log needs its own id
    phone: opsPhone() || undefined,
    payload: { level: k.level, kind: card.kind, title: titleOf(card), problem: titleOf(card), ride: card.items?.join(', ') ?? card.lines.find(l => l.ref)?.ref ?? null,
      pill: card.pill ?? null, big: card.big ?? null, lines: card.lines, what: card.what, todo: card.todo, how },
  })
}

/**
 * Send one ops alert card. True = sent (or a repeat / held for the morning / counted for the
 * summary); false = nothing could be sent. Never throws.
 */
export async function opsAlert(card: OpsCard, now = Date.now()): Promise<boolean> {
  try {
    const k = KINDS[card.kind] ?? KINDS.system
    if (!k.send) { log(card, 'summary_only', true); return true }
    prune(now)
    // grouped cards: drop refs already sent for this kind
    if (card.items?.length) {
      const fresh = card.items.filter(r => !sent.has(`${card.kind}|item|${r}`))
      if (!fresh.length) return true
      if (fresh.length !== card.items.length) card = { ...card, items: fresh }
    }
    const key = keyOf(card)
    if (!card.items?.length && sent.has(key)) return true
    // Rides without a driver are never held: a ride at 06:45 must not wait for a 06:00 alert.
    if (k.level === 2 && isNight(now) && card.kind !== 'no_driver_tomorrow' && card.kind !== 'no_driver_soon') {
      if (!held.some(h => keyOf(h) === key)) held.push(card)
      markSent(card, now)
      log(card, 'held_till_06', true)
      return true
    }
    markSent(card, now)
    const ok = await deliver(card)
    if (!ok) unmark(card)                       // let the next try send it
    return ok
  } catch (e: any) {
    console.error('[opsAlert] failed:', e?.message)
    return false
  }
}
function markSent(card: OpsCard, now: number) {
  sent.set(keyOf(card), now)
  for (const r of card.items ?? []) sent.set(`${card.kind}|item|${r}`, now)
}
function unmark(card: OpsCard) {
  sent.delete(keyOf(card))
  for (const r of card.items ?? []) sent.delete(`${card.kind}|item|${r}`)
}

// The ops_alert_card template (picture header + one line). A refusal (not approved yet) rests it 15 min.
let cardTemplateOffUntil = 0
async function sendCardTemplate(phone: string, mediaId: string, line: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error('360dialog credentials not set in environment')
  const text = String(line).replace(/\s*[\r\n]+\s*/g, ' · ').replace(/\s+/g, ' ').trim().slice(0, 700) || '-'
  let last = ''
  for (const code of ['en', 'en_US']) {
    const res = await fetch(`${baseUrl}/messages`, {
      method: 'POST', headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: phone.replace(/\D/g, ''), type: 'template',
        template: { name: 'ops_alert_card', language: { code }, components: [
          { type: 'header', parameters: [{ type: 'image', image: { id: mediaId } }] },
          { type: 'body', parameters: [{ type: 'text', text }] }] } }),
    })
    if (res.ok) return
    last = `${res.status} — ${(await res.text()).slice(0, 300)}`
    if (!/132001/.test(last)) break
  }
  if (/1320\d\d/.test(last)) cardTemplateOffUntil = Date.now() + 15 * 60_000
  throw new Error(`ops_alert_card: ${last}`)
}

async function deliver(card: OpsCard): Promise<boolean> {
  const phone = opsPhone()
  if (!phone) { console.warn('[opsAlert] OPS_WHATSAPP_NUMBER not set —', shortLine(card)); log(card, 'no_number', false, 'OPS_WHATSAPP_NUMBER not set'); return false }
  const open = await isWindowOpen(phone).catch(() => false)
  let mediaId: string | null = null
  try { mediaId = await uploadWhatsAppMedia(renderPng(buildOpsCardSvg(card)), 'image/png') }
  catch (e: any) { console.warn('[opsAlert] card picture failed, text instead:', e?.message) }
  const tries: Array<[string, () => Promise<unknown>]> = []
  if (mediaId && open) tries.push(['card', () => sendImage(phone, mediaId!, shortLine(card))])
  if (mediaId && !open && Date.now() >= cardTemplateOffUntil) tries.push(['card_template', () => sendCardTemplate(phone, mediaId!, shortLine(card))])
  if (open) tries.push(['text', () => sendWhatsAppMessage(phone, textOf(card))])
  const second = card.lines[0] ? `${card.lines[0].ref ?? ''} ${card.pill && card.pill !== 'TODAY' ? card.pill : ''} ${card.big ?? ''}`.replace(/\s+/g, ' ').trim() : ''
  tries.push(['old_template', () => sendTemplate(phone, 'ops_alert', [`L${KINDS[card.kind].level} ${titleOf(card)}`, second || '-', `${card.what} To do: ${card.todo}`])])
  let last = ''
  for (const [how, run] of tries) {
    try { await run(); log(card, how, true); return true }
    catch (e: any) { last = String(e?.message ?? e).slice(0, 300); console.warn(`[opsAlert] ${how} failed:`, last) }
  }
  log(card, 'failed', false, last)
  return false
}

// ─── 06:00 release + 09:00 summary ───────────────────────────
// Started when this file is loaded (no other file changes). OPS_ALERT_JOBS=off stops it.
let ticks = 0
if ((process.env.OPS_ALERT_JOBS ?? 'on').toLowerCase() !== 'off') setInterval(() => { void minuteTick() }, 60_000).unref?.()
export async function minuteTick(now = Date.now()): Promise<void> {
  try {
    if (!isNight(now) && held.length) {
      const out = held.splice(0, held.length)
      for (const c of out) { const ok = await deliver(c); if (!ok) console.warn('[opsAlert] held card not sent:', shortLine(c)) }
    }
    if (ticks++ % 5 === 0) await rideNotEnded(now)
    const h = dubaiHour(now)
    if (h >= 9 && h < 12 && await claimSummary(ymdOf(now))) {
      const card = await buildSummary(now)
      const ok = await deliver(card)
      if (!ok) await releaseSummary(ymdOf(now))
    }
  } catch (e: any) { console.warn('[opsAlert] minute tick:', e?.message) }
}

// one summary a day, even with two servers: claimed in gozy_settings
let summaryDay = ''
async function claimSummary(day: string): Promise<boolean> {
  if (summaryDay === day) return false
  try {
    const r = await db.execute(sql`
      insert into gozy_settings (key, value, note) values ('ops_summary_sent', ${day}, 'Day the 09:00 ops summary card was sent (opsAlert.ts)')
      on conflict (key) do update set value = excluded.value where gozy_settings.value is distinct from excluded.value
      returning key`)
    const got = ((r as any).rows ?? r ?? []).length > 0
    summaryDay = day
    return got
  } catch (e: any) {
    console.warn('[opsAlert] summary claim (memory only):', e?.message)
    summaryDay = day
    return true
  }
}
async function releaseSummary(day: string) {
  summaryDay = ''
  try { await db.execute(sql`update gozy_settings set value = '' where key = 'ops_summary_sent' and value = ${day}`) } catch { /* next minute retries in memory */ }
}

const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? [])
async function q(text: ReturnType<typeof sql>): Promise<any[] | null> { try { return rowsOf(await db.execute(text)) } catch (e: any) { console.warn('[opsAlert] summary read:', e?.message); return null } }

/** The 09:00 card: yesterday's rides, new waitlist, km checks, technical problems. */
export async function buildSummary(now = Date.now()): Promise<OpsCard> {
  const today = ymdOf(now)
  const from = `${ymdOf(now - 86400_000)}T00:00:00+04:00`, to = `${today}T00:00:00+04:00`
  const ridesR = await q(sql`
    select count(*) filter (where b.status = 'completed')::int as done,
           count(*) filter (where b.status = 'completed' and b.arrived_at is not null and b.arrived_at > b.scheduled_for)::int as late,
           count(*) filter (where b.status in ('no_show', 'reset') or exists (select 1 from incidents i where i.booking_id = b.id and i.type = 'no_show_closed'))::int as no_show,
           count(*) filter (where b.status = 'cancelled' and not exists (select 1 from incidents i where i.booking_id = b.id and i.type = 'no_show_closed'))::int as cancelled
      from bookings b where b.scheduled_for >= ${from}::timestamptz and b.scheduled_for < ${to}::timestamptz`)
  const waitR = await q(sql`
    select coalesce(name, '') as name from prospects
     where state = 'waitlisted' and coalesce(waitlisted_at, created_at) >= ${from}::timestamptz and coalesce(waitlisted_at, created_at) < ${to}::timestamptz
     order by coalesce(waitlisted_at, created_at) limit 50`)
  const logR = await q(sql`
    select payload->>'kind' as kind, payload->>'ride' as ride from trace.system_events
     where name = 'ops_alert' and ts >= ${from}::timestamptz and ts < ${to}::timestamptz and payload->>'kind' in ('system', 'km_check')`)
  const r = ridesR?.[0]
  const done = Number(r?.done ?? 0), late = Number(r?.late ?? 0), ns = Number(r?.no_show ?? 0), canc = Number(r?.cancelled ?? 0)
  const wait = (waitR ?? []).map(x => String(x.name || '').trim()).filter(Boolean)
  const km = (logR ?? []).filter(x => x.kind === 'km_check'), sys = (logR ?? []).filter(x => x.kind === 'system')
  const waitN = waitR ? waitR.length : null
  const what = [
    ridesR ? `${rides(done)} done, ${done - late} on time.` : 'Trips could not be read.',
    ridesR ? `${ns} no-show, ${late} late, ${canc} cancelled.` : '',
    waitN == null ? '' : waitN ? `New on the waitlist: ${wait.slice(0, 5).join(', ')}${waitN > 5 ? ` +${waitN - 5}` : ''}.` : 'No new waitlist sign-ups.',
    km.length ? `Km check: ${km.map(x => x.ride).filter(Boolean).slice(0, 4).join(', ')}.` : '',
  ].filter(Boolean).join(' ')
  return {
    kind: 'summary', key: `summary|${today}`, pill: dayPill(now - 86400_000, now) === 'YESTERDAY' ? `${ymdOf(now - 86400_000).slice(8, 10)} ${MON[+ymdOf(now - 86400_000).slice(5, 7) - 1]}` : '', big: ridesR ? rides(done) : '—',
    lines: [
      { k: 'Done', v: ridesR ? `${done} · on time ${done - late}` : '—' },
      { k: 'Problems', v: ridesR ? `${ns} no-show · ${late} late` : '—' },
      { k: 'Waitlist', v: `${waitN ?? '—'} new · Km check ${km.length}` },
    ],
    what,
    todo: sys.length ? `${sys.length} system ${sys.length === 1 ? 'problem' : 'problems'} — tell Claude` : 'Nothing urgent · 0 system problems',
  }
}

export function _held() { return held.slice() }

// ─── ride still open 2 h after pickup → one L2 card (read only) ───
const notEnded = new Map<string, number>()
async function rideNotEnded(now = Date.now()): Promise<void> {
  const open = await q(sql`
    select b.id, b.booking_ref, b.scheduled_for from bookings b
     where coalesce(b.status,'') not in ('completed','cancelled','no_show','reset','expired')
       and b.completed_at is null
       and coalesce(b.journey_started_at, b.en_route_at, b.arrived_at) is not null
       and b.scheduled_for < now() - interval '2 hours'
       and b.scheduled_for > now() - interval '24 hours'
     order by b.scheduled_for limit 20`)
  for (const [k, t] of notEnded) if (now - t > 36 * 3600_000) notEnded.delete(k)
  for (const x of open ?? []) {
    const id = String(x.id)
    if (notEnded.has(id)) continue
    notEnded.set(id, now)
    const f = await rideFacts(id)
    const ref = x.booking_ref ? String(x.booking_ref) : id.slice(0, 8)
    const at = toDate(x.scheduled_for)
    const hours = at ? Math.max(2, Math.floor((now - at.getTime()) / 3600_000)) : 2
    const ok = await opsAlert({ kind: 'ride_not_ended', key: `ride_not_ended|${ref}`, pill: dayPill(at, now), big: hhmm(at), gozyId: f?.gozyId || null,
      lines: [f ? driverLine(f) : { k: 'Driver', v: 'driver' }, f ? customerLine(f, false) : { k: 'Customer', v: 'customer', ref }, { k: 'Open', v: `${hours} h after pickup` }],
      what: 'The trip is still open; km and tokens are not charged until the driver ends it in the app.',
      todo: 'Ask the driver to end it' }, now)
    if (!ok) notEnded.delete(id)
  }
}

// ─── the door every file calls (unchanged signature) ─────────
// Reads the old words (problem · ride · details) and sends the right card.
const REF_RE = /\b([A-Z]{1,3}\d{3,6}(?:-\d{1,3})?)\b/g
const refsIn = (t: unknown): string[] => [...new Set([...String(t ?? '').matchAll(REF_RE)].map(m => m[1]))]
const firstRef = (t: unknown): string | null => refsIn(t)[0] ?? null
const gps = new Map<string, { at: number; n: number }>()

/** A ride-based card: customer, driver and route looked up from the ride (or the given fallback). */
async function rideCard(kind: AlertKind, ride: string, extra: CardLine, what: string, todo: string, opts: { key?: string; driverFirst?: boolean; fallbackWho?: string; title?: string } = {}, now = Date.now()): Promise<boolean> {
  const ref = firstRef(ride) ?? (/^[0-9a-f]{8}/i.test(ride) ? ride.slice(0, 8) : ride)
  const f = await rideFacts(/^[0-9a-f-]{36}$/i.test(ride) ? ride : ref)
  const r = f?.ref ?? ref
  const lines: CardLine[] = f
    ? (opts.driverFirst ? [driverLine(f), customerLine(f, false), extra] : [customerLine(f), kind === 'no_driver' ? routeLine(f) : driverLine(f), extra])
    : [{ k: 'Customer', v: opts.fallbackWho || 'customer', ref: r }, extra]
  return opsAlert({ kind, title: opts.title, key: opts.key ?? `${kind}|${r}`, pill: kind === 'gps_lost' || kind === 'new_stop_not_sent' ? 'STARTED' : dayPill(f?.at ?? now, now),
    big: kind === 'gps_lost' || kind === 'new_stop_not_sent' ? hhmm(f?.started ?? f?.at ?? null) : hhmm(f?.at ?? null), gozyId: f?.gozyId || null, lines, what, todo }, now)
}

/** Ops alert (same call as before 24 Nov). True = sent / already sent / held / counted; false = nothing could be sent. Never throws. */
export async function sendOpsAlert(problem: string, ride: string, details: string, now = Date.now()): Promise<boolean> {
  try {
    const p = String(problem || '').trim(), rd = String(ride || '').trim(), d = String(details || '').trim()
    let m: RegExpMatchArray | null

    // ── L1 ──
    if (p === 'No driver assigned' || p === 'No driver accepted') {
      const who = d.split(/[,—]/)[0].trim()
      const f = await rideFacts(firstRef(rd))
      const soon = !f?.at || f.at.getTime() - now < 3 * 3600_000
      return rideCard(soon ? 'no_driver' : 'no_driver_tomorrow', rd, { k: 'Driver', v: 'none' },
        p === 'No driver assigned' ? `The pickup time passed 5 min ago and the trip still has no driver.` : `Nobody accepted the trip: the main driver and the backups did not accept.`,
        'Assign a driver now — Command Center', { key: `no_driver|${firstRef(rd) ?? rd}`, fallbackWho: who, title: soon ? undefined : 'NO DRIVER' }, now)
    }
    if ((m = p.match(/^Driver late (\d+) min$/)) || (m = p.match(/^.+ running late for .+$/))) {
      const late = /^Driver late (\d+) min$/.exec(p)?.[1]
      return rideCard('driver_late', rd, late ? { k: 'Late', v: `${late} min` } : { k: 'ETA', v: (d.match(/ETA (\d\d:\d\d)/)?.[1] ?? '—') },
        late ? `${late} min after the pickup time and the driver is not at the door yet.` : d.replace(/\s*Change the driver \(ops\) or tell the customer\.?/, ''),
        'Call the driver / tell the customer', { key: `driver_late|${firstRef(rd) ?? rd}`, driverFirst: true, fallbackWho: d.split(',')[1]?.trim() }, now)
    }
    if ((m = p.match(/^Driver (\d+) min late — reassign now$/))) {
      return rideCard('driver_very_late', rd, { k: 'Late', v: `${m[1]} min` }, `${m[1]} min after the pickup time and the driver is not at the door.`,
        'Change the driver now', { key: `driver_very_late|${firstRef(rd) ?? rd}`, driverFirst: true, fallbackWho: d.split(',')[1]?.trim() }, now)
    }
    if (/hasn't left for/.test(p)) {
      return rideCard('driver_not_left', rd, { k: 'Must leave', v: d.match(/left by (\d\d:\d\d)/)?.[1] ?? '—' }, d.replace(/\s*Call him or change the driver \(ops\)\.?/, ''),
        'Call the driver or change driver', { driverFirst: true }, now)
    }
    if ((m = p.match(/^Driver GPS silent (.+)$/))) {
      const ref = firstRef(rd) ?? rd, mins = Number(m[1].match(/(\d+)/)?.[1] ?? NaN)
      for (const [k, t] of gps) if (now - t.at > 12 * 3600_000) gps.delete(k)
      const was = gps.get(ref)
      const n = !was ? 1 : was.n === 1 && (isNaN(mins) || mins >= 30) && now - was.at >= 20 * 60_000 ? 2 : 0
      if (!n) return true                                              // the other 10-minute repeats: not sent
      gps.set(ref, { at: now, n })
      const ok = await rideCard('gps_lost', rd, { k: 'No location', v: m[1] }, `The driver app has sent no location for ${m[1]} during the trip. The customer link shows "signal lost".${n === 2 ? ' Second and last alert for this trip.' : ''}`,
        'Call the driver', { key: `gps_lost|${ref}|${n}`, driverFirst: true }, now)
      if (!ok) { if (was) gps.set(ref, was); else gps.delete(ref) }
      return ok
    }
    if (/^Journey change could not be saved$|^Driver not told about a route change$|^Journey change stuck$/.test(p)) {
      const what = p === 'Journey change stuck' ? 'A route change started 2 min ago and never finished. Check the trip route.'
        : p === 'Driver not told about a route change' ? 'The customer changed the route; the driver app was told 5 times and did not get it.'
        : `The customer asked to change the route, but it could not be saved (${d.slice(0, 120)}).`
      return rideCard('new_stop_not_sent', rd, { k: 'Problem', v: p === 'Journey change stuck' ? 'change stuck' : p === 'Driver not told about a route change' ? 'driver not told' : 'change not saved' },
        what, 'Call the driver with the new stop', { key: `stop|${p}|${rd}`, driverFirst: true }, now)
    }
    if ((m = p.match(/^Customer needs help \(level (\S+)\)$/))) {
      const lvl = Number(m[1]), urgent = !(lvl >= 3)
      const [who, ...rest] = d.split(':')
      const f = await rideFacts(firstRef(rd))
      return opsAlert({ kind: urgent ? 'customer_help' : 'customer_request', key: `help|${rd}|${d.slice(0, 80)}`, pill: 'TODAY', big: hhmm(now), gozyId: f?.gozyId || null,
        lines: [f ? customerLine(f) : { k: 'Customer', v: who.trim() || 'customer', ref: rd && rd !== 'no trip' ? rd : null }, { k: 'About', v: rest.join(':').trim().slice(0, 60) || '—' }],
        what: `The AI handed this customer to ops (${urgent ? 'urgent' : 'not urgent'}, level ${m[1]}): ${rest.join(':').trim().slice(0, 160)}`,
        todo: 'Call or WhatsApp the customer' }, now)
    }

    // ── L2 ──
    if (p === 'Late schedule — unconfirmed') {
      return rideCard('no_driver_tomorrow', rd, { k: 'Why', v: 'booked after 17:00' }, 'Booked after the 5 PM check, so it stays with the main driver and there is no backup cascade. He has not confirmed yet.',
        'Check that he confirms — DCM', { key: `late_schedule|${firstRef(rd) ?? rd}`, title: 'NOT CONFIRMED TOMORROW', fallbackWho: d.split('—')[0].trim() }, now)
    }
    if (p === 'Unconfirmed trips released — no backup' || /commute (?:ride|trip)\(s\) nobody can take on/.test(p)) {
      const gate = p.startsWith('Unconfirmed')
      const parts = gate ? d.split('|').map(x => x.trim()).filter(Boolean) : []
      const refs = gate ? parts.map(x => firstRef(x)).filter(Boolean) as string[] : refsIn(rd)
      const names = gate ? [...new Set(parts.map(x => (x.split('—')[1] ?? '').trim()).filter(Boolean))] : []
      const times = gate ? parts.map(x => x.match(/(\d\d:\d\d)/)?.[1]).filter(Boolean) as string[] : []
      if (!gate) for (const r of refs.slice(0, 6)) { const f = await rideFacts(r); if (f) { if (!names.includes(f.customer)) names.push(f.customer); if (f.at) times.push(hhmm(f.at)) } }
      const day = gate ? 'TOMORROW' : (() => { const y = p.match(/on (\d{4}-\d{2}-\d{2})/)?.[1]; return y ? dayPill(`${y}T12:00:00+04:00`, now) : 'TOMORROW' })()
      return opsAlert({ kind: 'no_driver_tomorrow', title: day === 'TOMORROW' ? undefined : 'NO DRIVER', items: refs.length ? refs : [rd], pill: day, big: rides(refs.length || 1),
        lines: [{ k: names.length > 1 ? 'Customers' : 'Customer', v: names.slice(0, 3).join(' · ') + (names.length > 3 ? ` +${names.length - 3}` : '') || '—', ref: refs.length === 1 ? refs[0] : null },
                { k: 'Rides', v: times.slice(0, 4).join(' · ') + (times.length > 4 ? ' …' : '') || '—' },
                { k: 'Why', v: gate ? 'driver did not confirm' : 'nobody can take them', sub: gate ? 'no backup driver could take them' : 'driver off or too far' }],
        what: gate ? `At the 17:00 check the driver had not confirmed, so the trips were released. No backup driver could take them: ${refs.join(', ')}.`
          : `The DCM planner could not give these commute trips a driver: ${refs.slice(0, 8).join(', ')}. Add a driver, change the driver, or change a slot.`,
        todo: gate ? 'Assign in DCM before 22:00' : 'Assign in DCM' }, now)
    }
    if ((m = p.match(/^(\d+) (?:ride|trip)\(s\) unassigned in next (\d+) min$/))) {
      const items = rd.split(',').map(x => x.trim()).filter(Boolean)
      const soon: string[] = [], later: Array<{ ref: string; t: string; who: string }> = []
      for (const it of items) {
        const ref = firstRef(it); if (!ref) continue
        const f = await rideFacts(ref)
        if (f?.at && f.at.getTime() - now <= 30 * 60_000) soon.push(ref)
        else later.push({ ref, t: it.split('@')[1]?.trim() ?? (f?.at ? hhmm(f.at) : '—'), who: f?.customer ?? '' })
      }
      let ok = true
      for (const ref of soon) ok = (await rideCard('no_driver', ref, { k: 'Driver', v: 'none' }, 'The pickup is within 30 min and the trip has no driver.', 'Assign a driver now — Command Center', { key: `no_driver|${ref}` }, now)) && ok
      if (later.length) {
        const names = [...new Set(later.map(x => x.who).filter(Boolean))]
        ok = (await opsAlert({ kind: 'no_driver_soon', items: later.map(x => x.ref), pill: `NEXT ${m[2]} MIN`, big: rides(later.length),
          lines: [{ k: 'Rides', v: later.slice(0, 4).map(x => x.t).join(' · ') + (later.length > 4 ? ' …' : '') },
                  { k: names.length > 1 ? 'Customers' : 'Customer', v: names.slice(0, 3).join(' · ') || '—' }],
          what: `These trips start in 30–${m[2]} min and have no driver: ${later.map(x => x.ref).slice(0, 8).join(', ')}.`, todo: 'Assign in Command Center' }, now)) && ok
      }
      return ok
    }
    if ((m = p.match(/^(\d+) routine (?:ride|trip)\(s\) never created$/))) {
      const items = rd.split(',').map(x => x.trim()).filter(Boolean)
      return opsAlert({ kind: 'no_driver_soon', title: 'PLAN TRIP MISSING', items, pill: 'TODAY', big: rides(items.length),
        lines: [{ k: 'Plans', v: items.slice(0, 3).map(x => x.split('@')[0].trim()).join(' · ') }, { k: 'Pickups', v: items.slice(0, 4).map(x => x.split('@')[1]?.trim() ?? '').join(' · ') }],
        what: `These plan trips were never created, and their pickup time has passed: ${items.slice(0, 6).join(', ')}.`, todo: 'Check the plan — Command Center' }, now)
    }
    if (p === 'Plan change request') {
      const mm = d.match(/^(.*?) \(([^)]*)\): ([\s\S]*)$/)
      const c = await customerOf({ groupRef: firstRef(rd) })
      return opsAlert({ kind: 'customer_request', key: `plan_change|${rd}|${d.slice(0, 80)}`, pill: 'TODAY', big: hhmm(now), gozyId: c.gozyId,
        lines: [{ k: 'Customer', v: mm?.[1] || c.line.v, ref: rd && rd !== '-' ? rd : null, sub: prettyPhone(mm?.[2]) || c.line.sub || null }, { k: 'Request', v: 'plan change from next week' }],
        what: `"${(mm?.[3] ?? d).slice(0, 200)}" — the customer was told our team will update the plan and confirm.`, todo: 'Reply / change the plan' }, now)
    }
    if (/^Skip \/ cancel failed$|^Skipped trip still open$|^Skipped trip is open again$|^Cancelled plan has open trips$|^Skip \/ cancel stuck$/.test(p)) {
      const refs = refsIn(rd)
      const c = refs[0] && /^RS\d+$/.test(refs[0]) ? await customerOf({ groupRef: refs[0] }) : null
      const who = d.match(/^(.*?) \(([^)]*)\)/)
      return opsAlert({ kind: 'skip_cancel', key: `skip|${p}|${rd}|${d.slice(0, 60)}`, items: p === 'Skipped trip is open again' || p === 'Cancelled plan has open trips' ? refs : undefined,
        pill: 'CHECK', big: refs.length > 1 ? rides(refs.length) : refs[0] ?? 'skip',
        lines: [who ? { k: 'Customer', v: who[1], ref: refs[0] ?? null, sub: prettyPhone(who[2]) || null } : c ? c.line : { k: refs.length > 1 ? 'Rides' : 'Plan', v: refs.slice(0, 4).join(' · ') || rd || '—' },
                { k: 'Problem', v: p.toLowerCase() }],
        what: `${p}. ${d}`.slice(0, 220), todo: 'Cancel the trip by hand' }, now)
    }
    if (/^Commute week (not fully applied|confirm failed|not created)$|^Commute plan start not moved$/.test(p)) {
      const c = await customerOf({ groupRef: firstRef(rd) ?? rd })
      const week = d.match(/(\d{4}-\d{2}-\d{2})/)?.[1]
      return opsAlert({ kind: 'commute_week', key: `week|${p}|${rd}|${week ?? ''}`, pill: p.startsWith('Commute plan') ? 'NEW START' : 'WEEK', big: week ? dayMonth(week) : '—', gozyId: c.gozyId,
        lines: [c.line, { k: 'Problem', v: p.replace(/^Commute /, '').toLowerCase() }], what: d.slice(0, 220), todo: 'Check the customer\'s week in DCM' }, now)
    }
    if (/^Payment amount mismatch$|^Second package paid$|^Renewal paid — member not found$|^Top-up paid — package not active$|^Renewal started without a picked date$|^Start date change with a renewal waiting$/.test(p)) {
      const memberRef = /^[A-Z]{2}\d+-\d+$/.test(rd) ? rd : null
      const amount = d.match(/AED (\d+(?:\.\d+)?)/)?.[1] ?? null
      return paymentAlert({ memberRef, key: `pay|${p}|${rd}|${d.slice(0, 40)}`, problem: p.replace(/ — /g, ', ').toLowerCase(), amount, what: d.slice(0, 220),
        todo: p === 'Start date change with a renewal waiting' ? 'Move both dates by hand' : 'Fix by hand' }, now)
    }
    if (/^Driver message|^\d+ driver message\(s\) expired/.test(p)) {
      return rideCard('driver_message', rd, { k: 'Problem', v: /refused/.test(p) ? 'refused by WhatsApp' : /failed/.test(p) ? 'failed 4 times' : /expired/.test(p) ? 'not delivered in 45 min' : 'not delivered' },
        `${p}. ${d}`.slice(0, 220), 'Pass the message by hand', { key: `chat|${p}|${rd}`, driverFirst: true }, now)
    }

    // ── counted in the 09:00 summary ──
    if (p === 'New waitlist sign-up') return opsAlert({ kind: 'waitlist', key: `waitlist|${rd}`, lines: [{ k: 'Name', v: d.split('·')[0].trim(), ref: rd }], what: d, todo: '' }, now)
    if (/^(?:Ride|Trip) km/.test(p)) return opsAlert({ kind: 'km_check', key: `km|${rd}`, lines: [{ k: 'Ride', v: rd, ref: rd }], what: `${p}: ${d}`, todo: '' }, now)
    if (/^Token ledger not written$|trip_chat_sessions table missing|^Commute week caught up$/.test(p)) {
      return opsAlert({ kind: 'system', key: `system|${p}|${rd}`, lines: [{ k: 'Ride', v: rd, ref: firstRef(rd) }], what: `${p}: ${d}`.slice(0, 300), todo: 'Tell Claude' }, now)
    }

    // ── anything else: an L2 card with the old words (nothing is ever lost) ──
    return opsAlert({ kind: 'customer_request', title: p.toUpperCase().slice(0, 30) || 'ATTENTION NEEDED', key: `other|${p}|${rd}`, pill: 'TODAY', big: hhmm(now),
      lines: [{ k: 'Ride', v: rd || '—', ref: firstRef(rd) }], what: d || p, todo: 'Check the Command Center' }, now)
  } catch (e: any) {
    console.error('[opsAlert] failed:', e?.message, '|', problem, ride)
    return false
  }
}

/** For tests only. */
export function _resetForTests() { sent.clear(); held.splice(0, held.length); summaryDay = ''; gps.clear(); notEnded.clear(); cardTemplateOffUntil = 0; ticks = 0 }
export const _rideNotEnded = rideNotEnded
