// ============================================================
// GOZY — WHATSAPP TEMPLATES (Build 5, 26 Sep 2026)
// File: apps/api/src/templates.ts   (NEW)
//
// WhatsApp delivers a normal message only within 24 h of the customer's
// last message (window.ts is the clock). Outside that window ONLY an
// approved template gets through. Templates are BACKUPS: the card or the
// normal message goes first whenever the window is open; the template is
// sent only when it is shut — a case where the customer gets NOTHING today.
//
// Every template here must exist in 360dialog with EXACTLY this many
// variables (checked before sending). A template variable can never
// contain a line break, so values are flattened to one line.
//
// A template says "Reply here and I'll send the full list/week". That
// promise is kept by `pending_followup` on the subscriber: the full
// message is parked there and delivered by followup.ts the moment the
// customer writes back (which re-opens the window).
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

// name → number of body variables, exactly as approved in 360dialog.
export const TEMPLATES = {
  // Hi {{1}}, you have {{2}} gozy rides tomorrow, {{3}} — first pickup {{4}} from {{5}}. Reply here and I'll send the full list. 🚗
  routine_tomorrow: 5,
  // Hi {{1}}, your gozy routine {{2}} is set for the week from {{3}} — {{4}} rides, first pickup {{5}}. Reply here and I'll send the full week. 📅
  routine_week: 5,
  // ── Build 5b (submitted 26 Sep 2026) ──
  // Hi {{1}}, your gozy ride tomorrow at {{2}} is confirmed — {{3}}. I'll message you an hour before pickup. 📅
  ride_tomorrow: 3,
  // Hi {{1}}, your gozy ride is in about an hour — {{2}} pickup, {{3}}. Your driver is {{4}}. Reply here if anything changes. ⏰
  ride_soon: 4,
  // AK 20 Nov — replaces `ride_soon` (which stays as the backup until this one is approved):
  // Your ride is in about an hour ⏰ / Pickup at *{{1}}* · {{2}} 📍
  ride_soon_short: 2,
  // Hi {{1}}, {{2}} is on the way for your {{3}} pickup — {{4}}. Track your ride live here: {{5}} 🚗
  driver_on_the_way: 5,
  // Hi {{1}}, you're on the gozy waitlist ✅ … (approved 29 Sep as `waitlist_confirmed2`, category Marketing, 1 variable)
  waitlist_confirmed2: 1,
  // gozy ops alert ⚠️ Problem: {{1}}. Ride: {{2}}. Customer and route: {{3}}. Please check the Command Center and take action now.
  ops_alert: 3,
} as const
export type TemplateName = keyof typeof TEMPLATES

// The language the templates were approved in. 360dialog shows "en" for
// English; if a template was approved as en_US the first send fails with a
// "template not found" style error and we retry once with the other code.
const LANGS = ['en', 'en_US']

function oneLine(v: unknown, max = 300): string {
  return String(v ?? '').replace(/\s*[\r\n]+\s*/g, ' · ').replace(/\s+/g, ' ').trim().slice(0, max) || '-'
}

/** Send an approved template. Throws on a 360dialog error (callers log it). */
export async function sendTemplate(to: string, name: TemplateName, values: unknown[]): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY
  const baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error('360dialog credentials not set in environment')

  const expected = TEMPLATES[name]
  if (!expected) throw new Error(`unknown template ${name}`)
  if (values.length !== expected) throw new Error(`template ${name} expects ${expected} values, got ${values.length}`)

  const phone = to.replace(/\+/g, '').replace(/\s/g, '')
  const parameters = values.map(v => ({ type: 'text', text: oneLine(v) }))

  let lastErr = ''
  for (const code of LANGS) {
    const body = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: phone,
      type: 'template',
      template: { name, language: { code }, components: [{ type: 'body', parameters }] },
    }
    const res = await fetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (res.ok) { console.log(`✅ Template ${name} (${code}) sent to ${to}`); return }
    lastErr = `${res.status} — ${await res.text()}`
    // Only a template/language lookup failure is worth retrying with the other code.
    if (!/template|language|132001|132012/i.test(lastErr)) break
  }
  throw new Error(`360dialog template error (${name}): ${lastErr}`)
}

// ── 20 Nov 2026: templates with a card picture on top and / or buttons ─────────
// Created by AK in 360dialog on 20 Nov (all Utility, English). Each one is the SAME message the customer
// gets inside the 24-hour window, for the case the window is closed. WhatsApp allows no emoji on template buttons.
//   header 'image' = the card picture (a fresh upload each time) · body = number of {{n}} values ·
//   quick = number of quick-reply buttons (each carries OUR button id as its payload, so a tap works like a normal tap).
//   A fixed link button ("Manage subscription", "Top up tokens") needs no value and is not counted.
export const RICH_TEMPLATES = {
  // [card] Your *{{1}}* is booked ✅ / Please kindly check in before your ride 🙏   [Check in] [Cancel]
  commute_checkin:   { header: 'image', body: 1, quick: 2 },
  // [yellow plan card] Your plan for next week is ready 👆 / Please kindly confirm *by Sunday 6 PM* 🙏 / Otherwise we'll keep the same plan.   [Confirm] [Edit] [Later]
  weekly_plan_ready: { header: 'image', body: 0, quick: 3 },
  // [green plan card] Your commute plan is set ✅ / 🔔 We send a check-in card before rides. / 💬 For any change, please message me.
  weekly_plan_set:   { header: 'image', body: 0, quick: 0 },
  // Driver sent you a message: / {{1}} / Please tap Reply to answer 🙏   [Reply]
  driver_message:    { header: null, body: 1, quick: 1 },
  // Hi {{1}} 🙏 Your package starts tomorrow. Shall we set your commute plan now? It takes one minute.   [Set my commute]
  package_starts:    { header: null, body: 1, quick: 1 },
  // Hi {{1}} 🙏 It's our honour to be part of your journey. Your package is valid until {{2}}. Please kindly renew early …   [Manage subscription → gozy.ai/start]
  package_ending:    { header: null, body: 2, quick: 0 },
  // Hi {{1}} 🙏 Your tokens are running short for your planned rides. Balance: {{2}}. You can top up anytime here.   [Top up tokens → gozy.ai/topup]
  tokens_short:      { header: null, body: 2, quick: 0 },
} as const
export type RichTemplateName = keyof typeof RICH_TEMPLATES

/** A template that WhatsApp refused. `templateLevel` = the template itself is the problem (not approved yet, paused, wrong values). */
export class TemplateError extends Error {
  constructor(public template: string, public status: number, public body: string, public templateLevel: boolean) {
    super(`360dialog template error (${template}): ${status} — ${body.slice(0, 300)}`)
  }
}
// not approved / paused / disabled / wrong number of values → the same answer for every customer: stop trying for 15 minutes
const TEMPLATE_LEVEL = /132000|132001|132005|132007|132012|132015|132016/
const richOffUntil = new Map<string, number>()
/** false while a template is resting after WhatsApp refused it (callers then use today's behaviour without a call). */
export function richTemplateUsable(name: RichTemplateName, now = Date.now()): boolean {
  return (process.env.RICH_TEMPLATES ?? 'on').toLowerCase() !== 'off' && now >= (richOffUntil.get(name) ?? 0)
}

/**
 * Send one of the 20 Nov templates. Returns the WhatsApp message id (for a later mark on the card).
 * THROWS when it cannot be sent — every caller catches and falls back to what it did before
 * (so a template that is still "Pending" at Meta changes nothing). Kill switch: RICH_TEMPLATES=off.
 */
export async function sendRichTemplate(to: string, name: RichTemplateName, p: { mediaId?: string; values?: unknown[]; payloads?: string[] } = {}): Promise<string | null> {
  const apiKey = process.env.DIALOG360_API_KEY
  const baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error('360dialog credentials not set in environment')
  const def = RICH_TEMPLATES[name]
  if (!def) throw new Error(`unknown template ${name}`)
  if (!richTemplateUsable(name)) throw new TemplateError(name, 0, 'resting (refused a moment ago) or switched off', true)
  const values = p.values ?? [], payloads = p.payloads ?? []
  if (values.length !== def.body) throw new Error(`template ${name} expects ${def.body} values, got ${values.length}`)
  if (payloads.length !== def.quick) throw new Error(`template ${name} expects ${def.quick} button ids, got ${payloads.length}`)
  if (def.header === 'image' && !p.mediaId) throw new Error(`template ${name} needs the card picture`)

  const components: any[] = []
  if (def.header === 'image') components.push({ type: 'header', parameters: [{ type: 'image', image: { id: p.mediaId } }] })
  if (def.body > 0) components.push({ type: 'body', parameters: values.map(v => ({ type: 'text', text: oneLine(v, 700) })) })
  payloads.forEach((payload, i) => components.push({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload }] }))

  const phone = to.replace(/\D/g, '')
  let last: TemplateError | null = null
  for (const code of LANGS) {
    const res = await fetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: phone, type: 'template',
        template: { name, language: { code }, ...(components.length ? { components } : {}) } }),
      signal: AbortSignal.timeout(15_000),
    })
    if (res.ok) {
      console.log(`✅ Template ${name} (${code}) sent to ${to}`)
      try { const j: any = await res.json(); return j?.messages?.[0]?.id ? String(j.messages[0].id) : null } catch { return null }
    }
    const text = await res.text()
    last = new TemplateError(name, res.status, text, TEMPLATE_LEVEL.test(text))
    if (!/132001/.test(text)) break          // only "not found in this language" is worth the second language code
  }
  if (last?.templateLevel) richOffUntil.set(name, Date.now() + 15 * 60_000)
  throw last ?? new Error(`template ${name} failed`)
}

// ── Follow-up parked for the customer's next reply ──────────────────────
export type PendingFollowup =
  | { kind: 'text'; text: string; at: string }
  | { kind: 'routine_week'; group_ref: string; at: string }

/** Park the full message for delivery when the customer next writes. */
export type NewFollowup = { kind: 'text'; text: string } | { kind: 'routine_week'; group_ref: string }
export async function setPendingFollowup(phone: string, f: NewFollowup): Promise<void> {
  const bare = phone.replace(/^\+/, '')
  const payload = JSON.stringify({ ...f, at: new Date().toISOString() })
  // Sunday parks the week card at 18:00 and the 8pm list follows two hours
  // later: the card must not be overwritten by the list. Everything else
  // replaces what was there (the newest list is the right one).
  await db.execute(sql`
    update subscribers
    set pending_followup = case
      when pending_followup->>'kind' = 'routine_week' and ${f.kind} <> 'routine_week' then pending_followup
      else ${payload}::jsonb end
    where phone = ${bare} or phone = ${'+' + bare}
  `)
}

/** Take (and clear) the parked follow-up for this phone, or null. Atomic
 *  (one statement; the outer `is not null` guard stops a second concurrent
 *  webhook from delivering it twice). RETURNING reads the OLD row on purpose. */
export async function takePendingFollowup(phone: string): Promise<PendingFollowup | null> {
  const bare = phone.replace(/^\+/, '')
  try {
    const res = await db.execute(sql`
      update subscribers s set pending_followup = null
      from (select id, pending_followup from subscribers
            where (phone = ${bare} or phone = ${'+' + bare}) and pending_followup is not null
            limit 1) old
      where s.id = old.id and s.pending_followup is not null
      returning old.pending_followup as f
    `)
    const row = ((res as any).rows ?? (res as any))[0]
    const f = row?.f
    if (!f) return null
    const obj = typeof f === 'string' ? JSON.parse(f) : f
    // Stale follow-ups are dropped: tomorrow's list is wrong the day after
    // tomorrow (28 h); the week card stays useful for 3 days.
    const ttlMs = obj?.kind === 'text' ? 28 * 3600 * 1000 : 3 * 24 * 3600 * 1000
    if (obj?.at && Date.now() - Date.parse(obj.at) > ttlMs) return null
    return obj as PendingFollowup
  } catch (e: any) {
    console.warn('[templates] could not read pending_followup:', e?.message)
    return null
  }
}
