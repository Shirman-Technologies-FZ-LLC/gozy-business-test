// ============================================================
// GOZY — ONBOARDING (Build 2, locked by AK 27 Sep 2026)
// File: apps/api/src/onboarding.ts   (NEW)
//
// Sent ONCE, right after a website activation succeeds (activateMember in
// web/routes.ts). Every text here is fixed — the AI never writes any of it.
//
//   1. Welcome card  (image: name · gozy ID · plan · until · saved places · main driver)
//   2. Message 2     (intro + 4 examples + FAQ link, with 3 reply buttons)
//   3. Button reply  (Save my places / Ride or schedule / Khallas, I got it)
//
// Button taps are routed from index.ts by ONE hook (extractOnboardingButton /
// handleOnboardingButton), exactly like the pre-booking and routine buttons.
// Nothing here ever throws to its caller: a failed card falls back to a
// plain-text welcome, a failed button reply is logged.
//
// Texts: Gozy_Build2_*_LOCKED_27Sep2026.md (project docs).
//
// B2 COMMUTE ONBOARDING (AK confirmed 29–30 Oct 2026) — for Commute Flex:
//   1. Welcome card (Package · Starting balance · Valid for … (last day) · gold
//      FOUNDING MEMBER seal for the first 100 members)
//   2. Package card ("About Commute Flex package")
//   3. One message: [🚗 Set my commute] [Later] — or, when home/office is
//      missing, the ask for it + [Later]. Taps: commute/buttons.ts.
// Other packages keep message 2 with the 3 old buttons (the card is the new one).
// ============================================================

import { db } from '@gozy/db'
import { subscriber_places, subscribers } from '@gozy/db/schema'
import { eq, sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from './whatsapp'
import { uploadWhatsAppImage } from './sendPreBookingCard'
import { loadMainDriverPanel } from './mainDriverPanel'
import { loadConversation, saveToConversation } from './conversation'
import { renderWelcomeCardPng } from './templates/welcomeCardRenderer'
import { renderPackageCardPng } from './templates/packageCardRenderer'   // B2: card 2
import { trace } from './trace'
import { callName } from './callName'   // title + first name (11 Oct)
import { loadState } from './commute/plan'                             // B2
import * as CT from './commute/texts'                                                 // B2 fixed texts
import { dayLabel } from './commute/texts'

// ── Button ids ───────────────────────────────────────────────
const BTN_PLACES = 'onb_places'
const BTN_RIDE   = 'onb_ride'
const BTN_DONE   = 'onb_done'
const BUTTONS = [
  { id: BTN_PLACES, title: '📍 Save my places' },   // ≤ 20 chars each (WhatsApp limit)
  { id: BTN_RIDE,   title: '🚗 Ride or schedule' },
  { id: BTN_DONE,   title: 'Khallas, I got it' },
]

export const FAQ_URL = 'https://gozy.ai/#faq'

// ── Fixed texts ──────────────────────────────────────────────
export function message2Text(name: string): string {
  // Blank lines between blocks and a bold lead-in — same words, easier to read on a phone.
  return [
    `We're happy to have you, ${callName(name)} 🎉`,
    ``,
    `*gozy is simple:* tell gozy what you need, the way you'd tell your driver or assistant. For example:`,
    ``,
    `🚗 "Hi gozy, pick me up from office in 1 hour, going to Dubai Mall"`,
    ``,
    `🗓 "gozy, set my weekday routine: 7:30 AM home to office, 5:30 PM office to home"`,
    ``,
    `📍 send a pin and say "save as gym" or "pick me up from here"`,
    ``,
    `🎤 or just send a voice note`,
    ``,
    `The more you gozy, the more surprises ✨`,
    `Rules & FAQ: ${FAQ_URL}`,
  ].join('\n')
}

export function savePlacesText(tags: string[]): string {
  const first = tags.length ? `Your saved places: ${tags.join(' · ')}` : `You have no saved places yet.`
  return `${first}\nTo add one, send a location pin, a Google Maps link or an address, and write "save as [tag name]" — for example home, gym, school 📍`
}

export const RIDE_OR_SCHEDULE_TEXT = [
  `Tell me pickup place, destination and pickup time ⏰ Any place works — a saved tag, a place name, an address or a pin 📍`,
  `🚗 "home to Mall of the Emirates, pickup at 5 PM"`,
  `🗓 For a routine, add the days: "every weekday 7:30 AM home to office"`,
].join('\n')

export const KHALLAS_TEXT = `Perfect 👍 I'm here whenever you need a ride 🚗`

// Plain-text fallback if the card image cannot be rendered or uploaded.
function welcomeFallbackText(a: WelcomeArgs): string {
  return `Welcome to gozy, ${callName(a.name)} 👋 Your ${a.plan} package (${a.rides} tokens${a.km ? ` + ${a.km.toLocaleString('en-US')} km` : ''}) is valid until ${a.validUntil} (last day). Your gozy ID is ${a.gozyId}.`
}

// ── Helpers ──────────────────────────────────────────────────
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

async function savedTags(subscriberId: string): Promise<string[]> {
  try {
    const rows = await db.select({ label: subscriber_places.label }).from(subscriber_places)
      .where(eq(subscriber_places.subscriber_id, subscriberId))
    return rows.map((r: { label: string | null }) => cap(String(r.label ?? '').trim())).filter(Boolean)
  } catch (e: any) {
    console.warn('[onboarding] places lookup failed:', e?.message)
    return []
  }
}

async function remember(phone: string, text: string): Promise<void> {
  try {
    const { conversationId } = await loadConversation(phone)
    await saveToConversation(phone, conversationId, 'assistant', text, 'outbound')
  } catch (e: any) { console.warn('[onboarding] could not save to context:', e?.message) }
}

function creds(): { apiKey: string; baseUrl: string } {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error('360dialog credentials not set in environment')
  return { apiKey, baseUrl }
}

async function post360(body: any): Promise<void> {
  const { apiKey, baseUrl } = creds()
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST', headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`360dialog API error: ${res.status} — ${await res.text()}`)
}

async function sendImage(to: string, mediaId: string): Promise<void> {
  await post360({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'image', image: { id: mediaId } })
}

async function sendButtonsWith(to: string, text: string, buttons: Array<{ id: string; title: string }>): Promise<void> {
  await post360({
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'interactive',
    interactive: { type: 'button', body: { text }, action: { buttons: buttons.map(b => ({ type: 'reply', reply: { id: b.id, title: b.title } })) } },
  })
}

async function sendButtons(to: string, text: string): Promise<void> {
  await post360({
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'interactive',
    interactive: {
      type: 'button',
      body: { text },
      action: { buttons: BUTTONS.map(b => ({ type: 'reply', reply: { id: b.id, title: b.title } })) },
    },
  })
}

// ── 1 + 2. The welcome sequence ──────────────────────────────
export interface WelcomeArgs {
  phone: string          // digits only, as stored on subscribers.phone
  subscriberId: string
  name: string           // "Mr Alishir" — title + name exactly as typed on the website
  gozyId: string         // "DR83721-1"
  plan: string           // "Explorer"
  rides: number          // TOKENS of the package (44) — name kept
  km?: number            // 880
  validUntil: string     // last day, "1 Dec 2026" (prettyDate)
}

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

/**
 * B2 (AK 30 Oct): the first 100 members are founding members. Claimed once, under a
 * lock, so two activations at the same second can never make 101. Never throws.
 */
export async function claimFounding(subscriberId: string): Promise<boolean> {
  try {
    return await db.transaction(async (tx: any) => {
      await tx.execute(sql`select pg_advisory_xact_lock(424201)`)
      const lim = Number(rowsOf(await tx.execute(sql`select value from gozy_settings where key = 'founding_limit'`))[0]?.value ?? 100) || 100
      const cur = rowsOf(await tx.execute(sql`select founding_member from subscribers where id = ${subscriberId}::uuid`))[0]
      if (!cur) return false
      if (cur.founding_member) return true
      const n = Number(rowsOf(await tx.execute(sql`select count(*)::int as n from subscribers where founding_member`))[0]?.n ?? 0)
      if (n >= lim) return false
      await tx.execute(sql`update subscribers set founding_member = true where id = ${subscriberId}::uuid`)
      return true
    })
  } catch (e: any) {
    console.warn('[onboarding] founding check failed (no seal):', e?.message)
    return false
  }
}

const ymd = (v: any): string | null => v == null ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10))

export async function sendWelcomeSequence(a: WelcomeArgs): Promise<void> {
  const t0 = Date.now()
  const to = a.phone.replace(/\D/g, '')
  const st = await loadState(a.subscriberId).catch((e: any) => { console.warn('[onboarding] state read failed:', e?.message); return null })
  const commute = !!st?.isCommute
  const founding = await claimFounding(a.subscriberId)

  // 1. Welcome card (image). Falls back to one plain line.
  let cardOk = false
  try {
    const [tags, panel] = await Promise.all([savedTags(a.subscriberId), loadMainDriverPanel(a.subscriberId)])
    const start = ymd(st?.sub?.package_start), last = ymd(st?.sub?.package_expiry)
    const png = renderWelcomeCardPng({
      name: callName(a.name, undefined, a.name), gozyId: a.gozyId,
      packageName: a.plan, tokens: a.rides, km: a.km,
      validLabel: start && last ? `${dayLabel(start)} – ${dayLabel(last)} (last day)` : `until ${a.validUntil}`,
      places: tags, founding,
      driver: panel?.driver, faceDataUri: panel?.faceDataUri, carDataUri: panel?.carDataUri,
    })
    const mediaId = await uploadWhatsAppImage(png)
    await sendImage(to, mediaId)
    cardOk = true
    await remember(to, `[welcome card sent] ${a.name} · ${a.gozyId} · ${a.plan} ${a.rides} tokens${a.km ? ` + ${a.km} km` : ''} · last day ${a.validUntil}` +
      (tags.length ? ` · saved places: ${tags.join(', ')}` : ' · no saved places') +
      (panel ? ` · main driver ${panel.driver.name}` : ''))
  } catch (e: any) {
    console.error('[onboarding] welcome card failed, sending text instead:', e?.message)
    try { const t = welcomeFallbackText(a); await sendWhatsAppMessage(to, t); await remember(to, t) }
    catch (e2: any) { console.error('[onboarding] welcome text failed too:', e2?.message) }
  }

  // 2. Card 2 — "About Commute Flex package" (Commute Flex only).
  let pkgOk = !commute
  if (commute) {
    try {
      const png = renderPackageCardPng({ packageName: a.plan, km: Number(a.km ?? st?.sub?.package_km ?? 0) })
      const mediaId = await uploadWhatsAppImage(png)
      await sendImage(to, mediaId)
      pkgOk = true
      await remember(to, `[package card sent] About ${a.plan}: weekdays = commute (2 tokens a day), weekend = on-demand rides; skipped days' tokens stay; 1 ride = 1 token, each stop on the way = 0.5 token; confirm the commute every Saturday; check-in card before rides.`)
    } catch (e: any) { console.error('[onboarding] package card failed (message still goes):', e?.message) }
  }

  // 3. The message with buttons.
  let msg2Ok = false
  try {
    if (commute) {
      try { await db.execute(sql`update subscribers set commute_welcome_at = now() where id = ${a.subscriberId}::uuid`) } catch (e: any) { console.warn('[onboarding] commute_welcome_at not set:', e?.message) }
      let t = CT.welcomeMessage(a.name, founding)   // T9 (AK 8 Nov): one message; home / office are asked after the tap
      // a returning member who already has a commute plan: no setup buttons
      const hasPlan = !!st?.planRef
      if (hasPlan) t = `${t}\n\n${CT.ALREADY_SET}`
      const buttons = hasPlan ? [] : [{ id: CT.BTN_SET, title: CT.SET_TITLE }, { id: CT.BTN_LATER, title: CT.LATER_TITLE }]
      try {
        if (buttons.length) await sendButtonsWith(to, t, buttons); else await sendWhatsAppMessage(to, t)
      } catch (e: any) {
        // buttons refused → the same words as plain text (the customer can still write the work times)
        console.warn('[onboarding] commute message with buttons failed, plain text:', e?.message)
        await sendWhatsAppMessage(to, t)   // its text already says how: "Gozy, set up my commute plan"
      }
      msg2Ok = true
      await remember(to, t)
    } else {
      const t = message2Text(a.name)
      await sendButtons(to, t)
      msg2Ok = true
      await remember(to, t)
    }
  } catch (e: any) {
    console.error('[onboarding] message 2 failed:', e?.message)
  }
  trace.event({ stage: 'activation', name: 'welcome_sequence', ok: cardOk && pkgOk && msg2Ok, duration_ms: Date.now() - t0,
    payload: { gozy_id: a.gozyId, card: cardOk, package_card: commute ? pkgOk : undefined, message2: msg2Ok, commute, founding } })
}

// ── 3. Button taps ───────────────────────────────────────────
export function extractOnboardingButton(message: any): string | null {
  if (message?.type !== 'interactive' || message.interactive?.type !== 'button_reply') return null
  const id: string = message.interactive.button_reply?.id ?? ''
  return id === BTN_PLACES || id === BTN_RIDE || id === BTN_DONE ? id : null
}

export async function handleOnboardingButton(from: string, buttonId: string, subscriberId?: string | null): Promise<void> {
  const to = from.replace(/\D/g, '')
  try {
    let text: string
    if (buttonId === BTN_PLACES) {
      const sid = subscriberId ?? await subscriberIdByPhone(to)
      text = savePlacesText(sid ? await savedTags(sid) : [])
    } else if (buttonId === BTN_RIDE) {
      text = RIDE_OR_SCHEDULE_TEXT
    } else {
      text = KHALLAS_TEXT
    }
    await sendWhatsAppMessage(to, text)
    await remember(to, text)
    trace.event({ stage: 'activation', name: 'onboarding_button', ok: true, payload: { button: buttonId } })
  } catch (e: any) {
    console.error('[onboarding] button reply failed:', e?.message)
    trace.event({ stage: 'activation', name: 'onboarding_button', ok: false, error: e?.message, payload: { button: buttonId } })
  }
}

async function subscriberIdByPhone(phone: string): Promise<string | null> {
  try {
    const [row] = await db.select({ id: subscribers.id }).from(subscribers).where(eq(subscribers.phone, phone)).limit(1)
    return row?.id ?? null
  } catch (e: any) {
    console.warn('[onboarding] subscriber lookup failed:', e?.message)
    return null
  }
}
