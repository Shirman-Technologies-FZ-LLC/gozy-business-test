// ============================================================
// GOZY — WEBSITE CHECKOUT · the routes
// File: apps/api/src/web/routes.ts
//
// Mounted under /api/web by ./index.ts, only when WEB_CHECKOUT=on.
//
//   POST /invite/validate         code → tier, discount, prices
//   POST /checkout/session        plan + code → Stripe client secret + summary
//   GET  /checkout/:id/status     polled by /welcome
//   POST /webhooks/stripe         Stripe tells us "paid"
//   POST /otp/send                6-digit code to the WhatsApp number
//   POST /otp/check               code + name → subscriber created/activated (ACTIVATION_MODE=otp)
//   POST /activate/prepare        name + number → activation code + wa.me link (ACTIVATION_MODE=whatsapp)
//   POST /places                  saved places (verified, or paid in whatsapp mode)
//   POST /waitlist                landing-page waitlist
//   POST /start-date              B4: the start date picked on /welcome (new member, or a renewal after the package ended)
//   POST /topup/find              B4: gozy ID or WhatsApp number → "Is this you?" (first name + last initial only)
//   GET  /topup/packs             B4: the top-up packs and prices (token_packs)
//   POST /topup/session           B4: top-up checkout for the confirmed member
//
// B4 (1 Nov 2026): three kinds of payment on checkout_sessions.kind —
//   package  a new package with an invite code (as before)
//   renew    a member types their gozy ID in the code box on /start: same discount as the code they joined with
//   topup    gozy.ai/topup: tokens + km added to the member's package the moment Stripe confirms
//
// Money rule: every amount is computed here from the packages table.
// The website only displays what these routes return.
// ============================================================

import { Hono } from 'hono'
import { and, eq, gt, desc, sql, isNull } from 'drizzle-orm'
import {
  invite_codes, checkout_sessions, webhook_events, subscribers, subscriber_places, prospects,
} from '@gozy/db/schema'
import { db } from './db'
import { webEnv, stripeConfigured, twilioConfigured, otpTestBypass } from './env'
import { rateLimit, clientIp, allowHit } from './rate'
import { loadPlans, loadWebPlans, priceWithDiscount, codePrice, isPlanKey, isoDate, prettyDate, dubaiToday, addDays, lastDayOf, pctFor, earliestStart, latestStart, dayLabel, shortName, type Plan } from './plans'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { createCheckoutSession, retrieveCheckoutSession, verifyWebhookSignature, updateCustomer, type StripeSession } from './stripe'
import { sendOtp, checkOtp } from './twilio'
import { sendWhatsAppMessage } from '../whatsapp'
import { sendTemplate } from '../templates'   // Build 5b — waitlist confirmation must be a template
import { sendOpsAlert } from '../opsAlert'    // Build 5b
import { sendWelcomeSequence } from '../onboarding'   // Build 2 onboarding
import { newAccount, accountForPhone, memberId } from './ids'
import { callName } from '../callName'   // title + first name (11 Oct)
import { tokenNumber } from '../tokens'   // B4: balance in the top-up message

export const web = new Hono()

// ── helpers ──────────────────────────────────────────────────
const CODE_RE = /^[A-Z0-9]{4,12}$/                 // B4: codes of 4–12 letters/digits (was exactly 5)
const GOZY_ID_RE = /^D[RCT]\d{5}-\d{1,2}$/          // DR83721-1
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/

function cleanCode(v: unknown): string | null {
  const s = String(v ?? '').trim().toUpperCase()
  return CODE_RE.test(s) ? s : null
}
function cleanGozyId(v: unknown): string | null {
  const s = String(v ?? '').replace(/\s+/g, '').toUpperCase()
  return GOZY_ID_RE.test(s) ? s : null
}
/** The /start box takes an invite code OR a gozy ID (renewal). */
function codeOrId(v: unknown): { code: string } | { gozyId: string } | null {
  const id = cleanGozyId(v)
  if (id) return { gozyId: id }
  const code = cleanCode(v)
  return code ? { code } : null
}
/** What people type on /topup: "+971 50 123 4567", "050 123 4567", "501234567" → 971501234567 */
function phoneFromInput(v: unknown): string | null {
  let d = String(v ?? '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (d.length === 10 && d.startsWith('05')) d = '971' + d.slice(1)
  else if (d.length === 9 && d.startsWith('5')) d = '971' + d
  return cleanPhone(d)
}
/** The page's own random id for this browser tab ("a refresh reuses its own open payment"). */
function cleanRef(v: unknown): string | null {
  const s = String(v ?? '').trim()
  return /^[A-Za-z0-9_-]{16,64}$/.test(s) ? s : null
}
function ymdOf(v: unknown): string | null {
  if (!v) return null
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  const s = String(v).slice(0, 10)
  return YMD_RE.test(s) ? s : null
}
function dateOf(ymd: string): Date { return new Date(ymd + 'T00:00:00Z') }
const rowsOf = (res: any): any[] => res?.rows ?? (Array.isArray(res) ? res : [])
/** digits only, no '+', the format the WhatsApp flow stores (971501234567) */
function cleanPhone(v: unknown): string | null {
  const d = String(v ?? '').replace(/\D/g, '')
  if (d.length < 9 || d.length > 15) return null
  return d
}
function cleanText(v: unknown, max: number): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}
function maskPhone(d: string): string { return d.length > 4 ? '•'.repeat(d.length - 4) + d.slice(-4) : d }

async function readJson(c: any): Promise<Record<string, unknown>> {
  try { const j = await c.req.json(); return (j && typeof j === 'object') ? j : {} } catch { return {} }
}

function summaryOf(row: typeof checkout_sessions.$inferSelect, plan: Plan) {
  const from  = row.valid_from  ? new Date(row.valid_from  + 'T00:00:00Z') : null
  const until = row.valid_until ? new Date(row.valid_until + 'T00:00:00Z') : null
  const chosen = row.kind === 'renew' ? !!row.start_chosen_at || !!row.applied_at || row.status === 'verified' : !!row.start_chosen_at
  return {
    kind: row.kind ?? 'package',
    plan: row.plan_key, plan_name: plan.name, trips: plan.trips, km: plan.km, tokens: plan.tokens ? plan.trips : null, seats: plan.seats, days: webEnv.planDays,
    list: row.amount_list, discount_pct: row.discount_pct, discount: row.amount_list - row.amount_final, total: row.amount_final,
    // a special price on the code (not a plain % off) → the page says "Special price", not "N%"
    special: row.amount_final < row.amount_list && row.amount_final !== Math.round(row.amount_list * (1 - row.discount_pct / 100)),
    tier: row.tier, invite_code: row.invite_code,
    // the dates are real once a start was picked (or a renewal follows the running package); before that they are a placeholder
    start_chosen: chosen,
    valid_from: from ? prettyDate(from) : null, valid_until: until ? prettyDate(until) : null,
    starts_label: chosen && from ? dayLabel(from) : null, last_label: chosen && until ? dayLabel(until) : null,
    start_ymd: chosen ? ymdOf(row.valid_from) : null,
  }
}

// ── members (B4: renew with a gozy ID, top-up) ────────────────
type Member = {
  id: string; name: string; title: string | null; phone: string; status: string | null
  package_id: string | null; package_start: string | null; package_expiry: string | null; member_ref: string | null
  plan_key: string | null; plan_name: string | null; tokens_remaining: number; km_remaining: number; tier: string | null
  account_role: string | null   // 'member' = a Gozy Family seat (the owner renews / tops up — B5)
}
function memberOf(r: any): Member {
  return {
    id: String(r.id), name: String(r.name ?? ''), title: r.title ?? null, phone: String(r.phone ?? ''), status: r.status ?? null,
    package_id: r.package_id ?? null, package_start: ymdOf(r.package_start), package_expiry: ymdOf(r.package_expiry),
    member_ref: r.member_ref ?? null, plan_key: r.plan_key ?? null, plan_name: r.plan_name ?? null,
    tokens_remaining: Number(r.tokens_remaining ?? 0) || 0, km_remaining: Number(r.km_remaining ?? 0) || 0, tier: r.tier ?? null,
    account_role: r.account_role ?? null,
  }
}
const MEMBER_COLS = sql`s.id, s.name, s.title, s.phone, s.status, s.package_id, s.package_start, s.package_expiry, s.member_ref, s.tier,
  s.tokens_remaining, s.km_remaining, s.account_role, p.plan_key, p.name as plan_name`
async function memberByRef(ref: string): Promise<Member | null> {
  const r = rowsOf(await db.execute(sql`select ${MEMBER_COLS} from subscribers s left join packages p on p.id = s.package_id
    where upper(s.member_ref) = ${ref} and s.phone not like 'pending:%' limit 2`))
  return r.length === 1 ? memberOf(r[0]) : null
}
async function memberByPhone(phone: string): Promise<Member | null> {
  const r = rowsOf(await db.execute(sql`select ${MEMBER_COLS} from subscribers s left join packages p on p.id = s.package_id
    where s.phone = ${phone} limit 1`))
  return r.length ? memberOf(r[0]) : null
}
/** A member who may renew on /start: a real number, a gozy ID, not suspended by ops. */
function canRenew(m: Member | null): m is Member {
  return !!m && !!m.member_ref && !m.phone.startsWith('pending:') && m.status !== 'suspended' && m.account_role !== 'member'
}
/** The package is running (or bought and not started yet): status active and its last day today or later. */
function packageRunning(m: Member, today = dubaiToday()): boolean {
  return m.status === 'active' && !!m.package_expiry && m.package_expiry >= isoDate(today)
}
/** Renewal of a running package starts the day after it ends (AK, 1 Nov); an ended one waits for the date on /welcome. */
function renewalStart(m: Member, today = dubaiToday()): Date | null {
  return packageRunning(m, today) ? addDays(dateOf(m.package_expiry!), 1) : null
}
/** B4 review: every look-up of a member (gozy ID on /start, /topup/find) shares one bucket: 5 per 10 minutes per device. */
const LOOKUP_LIMIT = 5
async function memberLookupOk(c: any): Promise<boolean> { return allowHit('member-lookup', LOOKUP_LIMIT, 10 * 60, c) }

/** /topup/find hands out a short-lived token for the confirmed member; /topup/session takes only that token
 *  (so the session route cannot be used to look people up). Signed with a key derived from the Stripe secret. */
const TOKEN_TTL_MS = 30 * 60 * 1000
function tokenKey(): string { return createHmac('sha256', webEnv.stripeSecretKey || 'gozy-dev').update('gozy-topup-v1').digest('hex') }
function topupToken(ref: string, now = Date.now()): string {
  const exp = String(now + TOKEN_TTL_MS)
  return `${ref}.${exp}.${createHmac('sha256', tokenKey()).update(`${ref}.${exp}`).digest('hex').slice(0, 32)}`
}
function refFromToken(tok: unknown, now = Date.now()): string | null {
  const m = /^(D[RCT]\d{5}-\d{1,2})\.(\d{10,16})\.([0-9a-f]{32})$/.exec(String(tok ?? ''))
  if (!m || Number(m[2]) < now) return null
  const want = createHmac('sha256', tokenKey()).update(`${m[1]}.${m[2]}`).digest('hex').slice(0, 32)
  return timingSafeEqual(Buffer.from(want), Buffer.from(m[3])) ? m[1] : null
}

/** A paid package already waiting to start (renewed twice?) → its start day, else null. */
async function waitingPackage(subscriberId: string): Promise<Date | null> {
  const r = rowsOf(await db.execute(sql`
    select valid_from from checkout_sessions
     where subscriber_id = ${subscriberId}::uuid and kind in ('package','renew')
       and ((status = 'verified' and applied_at is null) or (status = 'paid' and kind = 'renew'))
     order by created_at desc limit 1`))
  const d = ymdOf(r[0]?.valid_from)
  return d ? dateOf(d) : (r.length ? dubaiToday() : null)
}
const ALREADY_RENEWED = (_d: Date) => 'You have already renewed — your next package is booked. Message gozy on WhatsApp if you need more.'

/** The code a member joined with (AK, 1 Nov: "enter the gozy ID, get the same discount"). Used or not, it still holds the discount. */
async function joinCode(subscriberId: string): Promise<typeof invite_codes.$inferSelect | null> {
  const r = rowsOf(await db.execute(sql`
    select cs.invite_code from checkout_sessions cs
     where cs.subscriber_id = ${subscriberId}::uuid and cs.kind = 'package' and cs.invite_code is not null
       and cs.status in ('paid','verified')
     order by cs.created_at asc limit 1`))
  const code = r[0]?.invite_code
  if (!code) return null
  const [row] = await db.select().from(invite_codes).where(eq(invite_codes.code, String(code)))
  return row && row.status !== 'disabled' ? row : null   // a code ops switched off gives no renewal discount either
}

async function codeNotes(code: string): Promise<string | null> {
  const [r] = await db.select({ notes: invite_codes.notes }).from(invite_codes).where(eq(invite_codes.code, code))
  return r?.notes ?? null
}

async function activeCode(code: string) {
  const [row] = await db.select().from(invite_codes).where(eq(invite_codes.code, code))
  if (!row || row.status !== 'active') return null
  return row
}

function pricesFor(plans: Record<string, Plan>, code: typeof invite_codes.$inferSelect | null) {
  const prices: Record<string, { list: number; final: number; pct: number; special: boolean; trips: number; km: number; tokens?: number; seats?: number }> = {}
  for (const p of Object.values(plans)) {
    const m = codePrice(code, p.key, p.list)
    prices[p.key] = { list: m.list, final: m.total, pct: m.pct, special: m.special, trips: p.trips, km: p.km, ...(p.tokens ? { tokens: p.trips, seats: p.seats } : {}) }
  }
  return prices
}

// ── 1. invite / validate ─────────────────────────────────────
// B4: the box takes an invite code (per-package discount) or a member's gozy ID (renewal, same discount as their join code).
web.post('/invite/validate', rateLimit('validate', 20, 10 * 60), async (c) => {
  const body = await readJson(c)
  const input = codeOrId(body.code)
  if (!input) return c.json({ valid: false })
  const plans = await loadWebPlans()

  if ('gozyId' in input) {
    if (!(await memberLookupOk(c))) return c.json({ valid: false, error: 'Too many attempts. Please wait a few minutes and try again.' })
    const m = await memberByRef(input.gozyId)
    if (!canRenew(m)) return c.json({ valid: false })
    const waiting = await waitingPackage(m.id)
    if (waiting) return c.json({ valid: false, error: ALREADY_RENEWED(waiting) })
    const code = await joinCode(m.id)
    const start = renewalStart(m)
    return c.json({
      valid: true, tier: code?.tier ?? 'member', discount_pct: code ? pctFor(code, 'commute_flex') : 0, prices: pricesFor(plans, code), days: webEnv.planDays,
      renew: true, member: { ref: m.member_ref, name: shortName(m.name) },
      running: !!start,   // the dates are shown on /pay, after the member chose a package (no dates from a bare lookup)
    })
  }

  const row = await activeCode(input.code)
  if (!row) return c.json({ valid: false })
  return c.json({ valid: true, tier: row.tier, discount_pct: row.discount_pct, prices: pricesFor(plans, row), days: webEnv.planDays })
})

// ── 2. checkout / session ────────────────────────────────────
web.post('/checkout/session', rateLimit('session', 20, 10 * 60), async (c) => {
  if (!stripeConfigured()) return c.json({ error: 'Payments are not configured yet.' }, 503)
  const body = await readJson(c)
  const input = codeOrId(body.invite_code)
  const planKey = body.plan
  if (!input || !isPlanKey(planKey)) return c.json({ error: 'Please go back and check your package and invite code.' }, 400)

  const plans = await loadWebPlans()
  const plan = plans[planKey]
  if (!plan) return c.json({ error: 'Please go back and check your package and invite code.' }, 400)

  // package: an active invite code · renew: a member's gozy ID (their join code's discount, used or not)
  let kind: 'package' | 'renew' = 'package'
  let inv: typeof invite_codes.$inferSelect | null = null
  let member: Member | null = null
  let from = earliestStart()   // placeholder until the start date is picked on /welcome
  if ('gozyId' in input) {
    // its own small bucket (a renewing member may open /pay a few times); the look-up itself is on /invite/validate
    if (!allowHit('renew-session', 6, 10 * 60, c)) return c.json({ error: 'Too many attempts. Please wait a few minutes and try again.' }, 429)
    member = await memberByRef(input.gozyId)
    if (!canRenew(member)) return c.json({ error: "We couldn't find this gozy ID. Please check it, or message gozy on WhatsApp." }, 400)
    const waiting = await waitingPackage(member.id)
    if (waiting) return c.json({ error: ALREADY_RENEWED(waiting) }, 409)
    kind = 'renew'
    inv = await joinCode(member.id)
    from = renewalStart(member) ?? from
  } else {
    inv = await activeCode(input.code)
    if (!inv) return c.json({ error: "This code isn't active." }, 400)
  }
  const money = codePrice(inv, plan.key, plan.list)   // a special price on the code, or its % discount
  const pct = money.pct
  const until = lastDayOf(from)
  const queuedRenewal = kind === 'renew' && !!member && !!renewalStart(member)

  // Same browser (client_ref from the page) + same code/member + same package already has an open Stripe
  // session (page refresh, second tab): hand back that one. Never someone else's (B4 review: shared IPs).
  const ip = clientIp(c)
  const clientRef = cleanRef(body.client_ref)
  const [open] = clientRef ? await db.select().from(checkout_sessions).where(and(
    eq(checkout_sessions.kind, kind), eq(checkout_sessions.plan_key, plan.key),
    kind === 'renew' ? eq(checkout_sessions.subscriber_id, member!.id) : eq(checkout_sessions.invite_code, inv!.code),
    sql`${checkout_sessions.status} in ('pending','paid','verified')`, eq(checkout_sessions.client_ref, clientRef),
    gt(checkout_sessions.created_at, new Date(Date.now() - 55 * 60 * 1000)),
  )).orderBy(desc(checkout_sessions.created_at)).limit(1) : []
  // this tab paid for this already (back button / refresh after paying) → its welcome page, not a second payment
  if (open && (open.status === 'paid' || open.status === 'verified')) return c.json({ already_paid: true, session_id: open.id })
  if (open?.stripe_session_id && open.amount_final === money.total) {
    try {
      const s = await retrieveCheckoutSession(open.stripe_session_id)
      if (s.status === 'complete' && s.payment_status === 'paid') {   // paid, webhook not here yet: never open a second payment
        await markPaid(s).catch(err => console.error('[web] markPaid on reuse failed:', err?.message))
        return c.json({ already_paid: true, session_id: open.id })
      }
      if (s.status === 'open' && s.client_secret) {
        return c.json({ session_id: open.id, client_secret: s.client_secret, summary: {
          ...summaryOf(open, plan),
          ...(member ? { member: { ref: member.member_ref, name: shortName(member.name) } } : {}),
          ...(queuedRenewal ? { start_chosen: true, starts_label: dayLabel(from), last_label: dayLabel(until) } : {}),
        } })
      }
    } catch (err: any) { console.warn('[web] could not reuse open session:', err?.message) }
  }

  const [row] = await db.insert(checkout_sessions).values({
    package_id: plan.id, plan_key: plan.key, invite_code: inv?.code ?? null, tier: inv?.tier ?? (member?.tier || 'member'),
    discount_pct: pct, amount_list: money.list, amount_final: money.total, currency: 'AED',
    status: 'pending', valid_from: isoDate(from), valid_until: isoDate(until),
    client_ip: ip, client_ref: clientRef, kind,
    ...(member ? { subscriber_id: member.id, member_ref: member.member_ref } : {}),
  }).returning()

  let stripeSession: StripeSession
  try {
    stripeSession = await createCheckoutSession({
      sessionRowId: row.id,
      productName: `gozy ${plan.name} · ${plan.trips} ride tokens · ${plan.km.toLocaleString('en-US')} km · ${webEnv.planDays} days`,
      amountAed: money.total,
      description: queuedRenewal
        ? `Renewal for ${member!.member_ref} · ${prettyDate(from)} – ${prettyDate(until)} · one-time payment · no auto-renewal`
        : `${webEnv.planDays} days from the start date you choose · one-time payment · no auto-renewal`,
      metadata: { session_row_id: row.id, kind, plan: plan.key, invite_code: inv?.code ?? '', tier: row.tier, ...(member?.member_ref ? { gozy_id: member.member_ref } : {}) },
    })
  } catch (err: any) {
    console.error('[web] stripe session failed:', err?.message)
    await db.update(checkout_sessions).set({ status: 'expired' }).where(eq(checkout_sessions.id, row.id))
    return c.json({ error: 'We could not start the payment. Please try again in a moment.' }, 502)
  }

  await db.update(checkout_sessions).set({ stripe_session_id: stripeSession.id }).where(eq(checkout_sessions.id, row.id))

  return c.json({
    session_id: row.id,
    client_secret: stripeSession.client_secret,
    summary: {
      ...summaryOf({ ...row, stripe_session_id: stripeSession.id }, plan),
      ...(member ? { member: { ref: member.member_ref, name: shortName(member.name) } } : {}),
      // a renewal of a running package has its dates already (the day after the old one ends)
      ...(queuedRenewal ? { start_chosen: true, starts_label: dayLabel(from), last_label: dayLabel(until) } : {}),
    },
  })
})

// ── 3. checkout / :id / status ───────────────────────────────
web.get('/checkout/:id/status', rateLimit('status', 300, 10 * 60), async (c) => {   // /welcome polls every 5 s while waiting for the WhatsApp message
  const id = c.req.param('id') ?? ''
  if (!UUID_RE.test(id)) return c.json({ error: 'Unknown session' }, 404)
  let [row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, id))
  if (!row) return c.json({ error: 'Unknown session' }, 404)
  // Webhook late? Ask Stripe directly (at most once every 5 s per session) and apply the same pending→paid step.
  if (row.status === 'pending' && row.stripe_session_id && stripeConfigured()) {
    try {
      const s = await retrieveCheckoutSession(row.stripe_session_id)
      if (s.status === 'complete' && s.payment_status === 'paid') {
        await markPaid(s)
        ;[row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, id))
      }
    } catch (err: any) { console.warn('[web] status fallback failed:', err?.message) }
  }
  if (row.kind === 'topup') {
    return c.json({ status: row.status, kind: 'topup', email: row.email, summary: await topupSummary(row) }, 200, { 'Cache-Control': 'no-store' })
  }
  const plans = await loadPlans()
  const plan = plans[String(row.plan_key)]
  // renew: the member it is for (first name + last initial), and when the package starts
  let member: { ref: string | null; name: string } | null = null
  let renew: { queued: boolean; needs_date: boolean } | null = null
  if (row.kind === 'renew' && row.subscriber_id) {
    const [m] = rowsOf(await db.execute(sql`select ${MEMBER_COLS} from subscribers s left join packages p on p.id = s.package_id where s.id = ${row.subscriber_id}::uuid`)).map(memberOf)
    if (m) member = { ref: m.member_ref, name: shortName(m.name) }
    const queued = row.status === 'verified' ? !row.applied_at : !!(m && renewalStart(m))
    renew = { queued, needs_date: row.status === 'paid' && !queued && !row.start_chosen_at }
  }
  const today = dubaiToday()
  return c.json({
    status: row.status,
    kind: row.kind ?? 'package',
    member, renew,
    start: { earliest: isoDate(earliestStart(today)), latest: isoDate(latestStart(today)) },
    summary: plan ? summaryOf(row, plan) : null,   // a retired plan still shows its status
    email: row.email,
    otp_phone: row.otp_phone ? maskPhone(row.otp_phone) : null,
    verified: row.status === 'verified',
    gozy_id: (row.status === 'paid' || row.status === 'verified') ? row.member_ref : null,
    activation_mode: webEnv.activationMode,
    // whatsapp mode: the customer pressed Continue and we are waiting for their message
    activation: (webEnv.activationMode === 'whatsapp' && row.status === 'paid' && row.activation_code && row.member_ref)
      ? { text: activationText(row.member_ref, row.activation_code), link: activationLink(row.member_ref, row.activation_code), contact_name: row.contact_name }
      : null,
  }, 200, { 'Cache-Control': 'no-store' })
})

// ── 4. webhooks / stripe ─────────────────────────────────────
// Stripe calls this. We answer fast and never process an event twice.
web.post('/webhooks/stripe', async (c) => {
  const raw = await c.req.text()
  if (!verifyWebhookSignature(raw, c.req.header('stripe-signature'), webEnv.stripeWebhookSecret)) {
    return c.json({ error: 'bad signature' }, 400)
  }
  let event: { id: string; type: string; data: { object: any } }
  try { event = JSON.parse(raw) } catch { return c.json({ error: 'bad json' }, 400) }

  const [seen] = await db.select({ id: webhook_events.event_id }).from(webhook_events).where(eq(webhook_events.event_id, event.id))
  if (seen) return c.json({ received: true, duplicate: true })

  try {
    await handleStripeEvent(event)
    await db.insert(webhook_events).values({ event_id: event.id, source: 'stripe', type: event.type }).onConflictDoNothing()
    return c.json({ received: true })
  } catch (err: any) {
    console.error('[web] webhook processing failed:', event.type, err?.message)
    return c.json({ error: 'processing failed' }, 500)   // Stripe retries
  }
})


/** pending → paid, exactly once. A second call (duplicate webhook, status fallback) changes nothing. */
async function markPaid(s: StripeSession): Promise<void> {
  const rowId = s.metadata?.session_row_id
  if (!rowId || !UUID_RE.test(rowId)) { console.warn('[web] completed session without our id', s.id); return }
  if (s.payment_status !== 'paid') return
  // safety check: the amount Stripe took is the amount we priced (every amount is set here, so a mismatch means a bug)
  const [priced] = await db.select({ amount: checkout_sessions.amount_final, status: checkout_sessions.status, ref: checkout_sessions.member_ref }).from(checkout_sessions).where(eq(checkout_sessions.id, rowId))
  if (priced?.status === 'pending' && s.amount_total != null && (s.amount_total !== priced.amount * 100 || (s.currency ?? 'aed').toLowerCase() !== 'aed')) {
    console.error(`[web] OPS CHECK: session ${rowId} Stripe amount ${s.amount_total} ${s.currency} ≠ AED ${priced.amount}`)
    sendOpsAlert('Payment amount mismatch', priced.ref ?? rowId, `Stripe took ${s.amount_total / 100} ${String(s.currency ?? '').toUpperCase()} for session ${rowId}, priced AED ${priced.amount}. Please check.`).catch(() => {})
  }

  // B4: the dates are NOT set here any more — a new package starts on the day picked on /welcome,
  // a renewal the day after the running package ends, a top-up has no dates of its own.
  const updated = await db.update(checkout_sessions).set({
    status: 'paid', paid_at: new Date(),
    stripe_session_id: s.id, stripe_payment_intent: s.payment_intent, stripe_customer_id: s.customer,
    stripe_invoice_id: s.invoice ?? undefined,
    email: s.customer_details?.email ?? null, name_from_stripe: s.customer_details?.name ?? null,
  }).where(and(eq(checkout_sessions.id, rowId), eq(checkout_sessions.status, 'pending'))).returning({ code: checkout_sessions.invite_code, kind: checkout_sessions.kind })

  // B4: a top-up / renewal is applied whenever the session is paid and not yet applied — also on a Stripe
  // retry or the status fallback. Both are safe to run twice. An error goes up: the webhook answers 500
  // and Stripe sends it again (the plan job also sweeps paid sessions left behind).
  const [now] = await db.select({ kind: checkout_sessions.kind, status: checkout_sessions.status }).from(checkout_sessions).where(eq(checkout_sessions.id, rowId))
  if (now?.kind === 'topup') {
    if (updated.length) console.log(`[web] paid: top-up session ${rowId}`)
    if (now.status === 'paid') await applyTopup(rowId)
    return
  }
  if (now?.kind === 'renew') {
    if (updated.length) console.log(`[web] paid: renewal session ${rowId}`)
    if (now.status === 'paid') await applyRenewal(rowId)
    return
  }
  if (updated.length && updated[0].code) {
    // retire the code: first plan only. If it was already retired by another
    // paid session in the meantime, log it for ops — the money was taken, the
    // member gets the plan, and ops decides about the second discount by hand.
    // A code whose notes say 'reusable' (ops test codes) is never retired.
    const [codeRow] = await db.select({ notes: invite_codes.notes }).from(invite_codes).where(eq(invite_codes.code, updated[0].code))
    if ((codeRow?.notes ?? '').trim().toLowerCase() === 'reusable') {
      console.log(`[web] paid with reusable code ${updated[0].code}: not retired`)
    } else {
      const retired = await db.update(invite_codes).set({ status: 'used', used_at: new Date(), checkout_session_id: rowId })
        .where(and(eq(invite_codes.code, updated[0].code), eq(invite_codes.status, 'active'))).returning({ code: invite_codes.code })
      if (!retired.length) console.warn(`[web] OPS CHECK: code ${updated[0].code} was already used; session ${rowId} paid with it again`)
    }
    console.log(`[web] paid: session ${rowId}`)
    try { await openAccountAfterPayment(rowId, s) } catch (err: any) { console.error('[web] account after payment failed:', err?.message) }
  }
}

/**
 * Account number at payment (AK, 10 Sep): the moment Stripe confirms the money,
 * the buyer gets a gozy account number and a subscribers row with the name and
 * email from the payment (phone comes later, at OTP). A returning member is
 * recognised by email and keeps their number. The number goes on the Stripe
 * customer so it appears on receipts and invoices.
 */
async function openAccountAfterPayment(rowId: string, s: StripeSession): Promise<void> {
  const [row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, rowId))
  if (!row || row.member_ref) return
  const email = (s.customer_details?.email ?? '').trim().toLowerCase() || null
  const name = cleanText(s.customer_details?.name, 80) || 'gozy member'

  // returning member? (same email as an existing member with a real phone)
  let existing: typeof subscribers.$inferSelect | undefined
  if (email) {
    const rows = await db.select().from(subscribers)
      .where(and(sql`lower(${subscribers.email}) = ${email}`, sql`${subscribers.phone} not like 'pending:%'`)).limit(2)
    if (rows.length === 1) existing = rows[0]
  }

  let account: string, memberRef: string, subscriberId: string
  if (existing) {
    account = existing.gozy_account ?? await newAccount('D', 'R', 'checkout')
    memberRef = existing.member_ref ?? memberId(account, 1)
    await db.update(subscribers).set({
      billing_name: name, email: existing.email ?? email,
      ...(existing.member_ref && existing.gozy_account ? {} : { member_ref: memberRef, gozy_account: account, gozy_member: 1, customer_type: existing.customer_type ?? 'resident' }),
    }).where(eq(subscribers.id, existing.id))
    subscriberId = existing.id
  } else {
    account = await newAccount('D', 'R', 'checkout')
    memberRef = memberId(account, 1)
    const [ins] = await db.insert(subscribers).values({
      name, billing_name: name, email, phone: `pending:${rowId}`,   // real WhatsApp number arrives at OTP
      status: 'active_pending_setup', tier: row.tier,
      stripe_customer_id: s.customer, checkout_session_id: rowId,
      member_ref: memberRef, gozy_account: account, gozy_member: 1, customer_type: 'resident',
    }).returning({ id: subscribers.id })
    subscriberId = ins.id
  }

  await db.update(checkout_sessions).set({ member_ref: memberRef, subscriber_id: subscriberId }).where(eq(checkout_sessions.id, rowId))
  if (s.customer) {
    updateCustomer(s.customer, { name: `${existing?.name ?? name} · ${account}`, metadata: { gozy_id: memberRef, gozy_account: account } })
      .catch(err => console.error('[web] stripe customer update failed:', err?.message))
  }
  console.log(`[web] account ${memberRef} for session ${rowId}${existing ? ' (returning member)' : ''}`)
}

async function handleStripeEvent(event: { id: string; type: string; data: { object: any } }): Promise<void> {
  const obj = event.data.object

  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    await markPaid(obj as StripeSession)
    return
  }

  if (event.type === 'checkout.session.expired') {
    const rowId = obj?.metadata?.session_row_id
    if (rowId && UUID_RE.test(rowId)) {
      await db.update(checkout_sessions).set({ status: 'expired' })
        .where(and(eq(checkout_sessions.id, rowId), eq(checkout_sessions.status, 'pending')))
    }
    return
  }

  if (event.type === 'invoice.paid') {
    const invoiceId: string | undefined = obj?.id
    const rowId: string | undefined = obj?.metadata?.session_row_id
    if (invoiceId && rowId && UUID_RE.test(rowId)) {
      await db.update(checkout_sessions).set({ stripe_invoice_id: invoiceId }).where(eq(checkout_sessions.id, rowId))
    }
    // Zoho Books job hooks in here later (after launch).
    return
  }

  // Refunds are never automatic (AK, 9 Sep): a charge.refunded event is acknowledged and ignored;
  // ops handles each case by hand.
  // anything else: acknowledged, ignored
}

// ── 5. otp / send ────────────────────────────────────────────
web.post('/otp/send', rateLimit('otp-send', 8, 10 * 60), async (c) => {
  if (webEnv.activationMode !== 'otp') return c.json({ error: 'Please use the WhatsApp step on this page.' }, 409)   // B4 review
  const body = await readJson(c)
  const id = String(body.session ?? '')
  const phone = cleanPhone(body.phone)
  if (!UUID_RE.test(id) || !phone) return c.json({ error: 'Please enter your WhatsApp number with the country code.' }, 400)

  const [row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, id))
  if (!row || row.kind !== 'package') return c.json({ error: 'Unknown session' }, 404)   // B4: renewals and top-ups never connect a number here
  if (row.status === 'verified') return c.json({ error: 'This number is already connected.' }, 409)
  if (row.status === 'expired') return c.json({ error: 'This payment session has expired. Please start again from gozy.ai/start.' }, 409)
  if (row.status !== 'paid') return c.json({ error: 'Payment is not confirmed yet. Please wait a moment.' }, 409)
  if (row.otp_attempts >= 5) return c.json({ error: 'Too many codes sent. Please message gozy on WhatsApp and we will connect you.' }, 429)
  if (row.otp_sent_at && Date.now() - row.otp_sent_at.getTime() < 30 * 1000) {
    return c.json({ error: 'Please wait 30 seconds before asking for a new code.' }, 429)
  }

  const testMode = await otpTestBypass(row.invite_code, codeNotes)
  if (!testMode && !twilioConfigured()) return c.json({ error: 'Verification is not configured yet.' }, 503)
  try {
    if (testMode) console.log(`[web] OTP test mode: no message sent for session ${id}`)
    else await sendOtp('+' + phone)
  } catch (err: any) {
    console.error('[web] otp send failed:', err?.message)
    return c.json({ error: 'We could not send the code. Check the number and try again.' }, 502)
  }
  await db.update(checkout_sessions).set({ otp_phone: phone, otp_sent_at: new Date(), otp_attempts: row.otp_attempts + 1 })
    .where(eq(checkout_sessions.id, id))
  return c.json({ ok: true, sent_to: maskPhone(phone), channel: webEnv.otpChannel })
})

// ── 6. otp / check → subscriber ──────────────────────────────
web.post('/otp/check', rateLimit('otp-check', 15, 10 * 60), async (c) => {
  if (webEnv.activationMode !== 'otp') return c.json({ error: 'Please use the WhatsApp step on this page.' }, 409)   // B4 review
  const body = await readJson(c)
  const id = String(body.session ?? '')
  const phone = cleanPhone(body.phone)
  const code = String(body.code ?? '').replace(/\D/g, '')
  const name = cleanText(body.name, 80)
  const titleRaw = cleanText(body.title, 10)
  const title = ['Mr', 'Mrs', 'Ms', 'Dr'].includes(titleRaw) ? titleRaw : null
  const marketing = body.marketing_email === true

  if (!UUID_RE.test(id) || !phone || code.length !== 6) return c.json({ error: 'Please enter the 6-digit code.' }, 400)
  if (!name) return c.json({ error: 'Please tell us your name.' }, 400)
  const fullName = title ? `${title} ${name}` : name   // same shape as whatsapp mode: title blended into the name

  const [row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, id))
  if (!row || row.kind !== 'package') return c.json({ error: 'Unknown session' }, 404)
  if (row.status === 'verified') return c.json({ ok: true, already: true })
  if (row.status !== 'paid') return c.json({ error: 'Payment is not confirmed yet.' }, 409)
  if (row.otp_phone !== phone) return c.json({ error: 'This code was sent to a different number. Please request a new code.' }, 400)

  const testMode = await otpTestBypass(row.invite_code, codeNotes)
  if (!testMode && !twilioConfigured()) return c.json({ error: 'Verification is not configured yet.' }, 503)
  let good = false
  try { good = testMode ? code === webEnv.otpTestCode : await checkOtp('+' + phone, code) } catch (err: any) {
    console.error('[web] otp check failed:', err?.message)
    return c.json({ error: 'We could not check the code. Please try again.' }, 502)
  }
  if (!good) return c.json({ error: "That code isn't right. Check WhatsApp and try again." }, 400)

  const done = await activateMember({ row, phone, name: fullName, title: null, marketing })
  if (!done) return c.json({ ok: true, already: true })
  return c.json({ ok: true, subscriber_id: done.subscriberId, gozy_id: done.gozyId, queued: done.queued, starts_on: prettyDate(done.startsOn), valid_until: prettyDate(done.until) })
})

// ── shared: make (or update) the member once the phone is proven ──────────
// Used by /otp/check (code typed on the site) and by WhatsApp activation
// (message received from the number). Same rules in both modes: fold into an
// existing member found by phone ("existing number wins"), Option B queue,
// mark the session verified, re-stamp Stripe, welcome message.
export type ActivateArgs = { row: typeof checkout_sessions.$inferSelect; phone: string; name: string; title: string | null; marketing: boolean
  renew?: boolean   // B4: renewal with the gozy ID — the member's own details stay, "Renewed ✅" instead of the onboarding
}
export type ActivateResult = { subscriberId: string; gozyId: string; queued: boolean; startsOn: Date; until: Date }
export async function activateMember({ row, phone, name, title, marketing, renew = false }: ActivateArgs): Promise<ActivateResult | null> {
  const plans = await loadPlans()
  const plan = plans[String(row.plan_key)]
  if (!plan) throw new Error(`packages: plan "${row.plan_key}" is not active`)
  const today = dubaiToday()

  // Option B (AK, 9 Sep): a member whose current plan is still running keeps it
  // untouched; the new plan is queued to start the day after it ends. The daily
  // plan job applies queued plans (applied_at = null) on their start date.
  // B4 (AK, 1 Nov): the package starts on the day picked on /welcome (never in the past);
  // nothing picked (OTP mode, an old page) → the earliest start, the day after tomorrow.
  let startsOn = earliestStart(today)   // set from the locked session row below
  let queued = false
  let afterCurrent = false   // queued behind a running (or already queued) package
  let leftBefore = 0   // tokens left on the old package when a new one overwrites it (ledger delta)
  // gozy ID: the number given at payment (on the session). Older sessions without one get one now.
  let account = row.member_ref ? row.member_ref.split('-')[0] : await newAccount('D', 'R', 'checkout')
  let gozyId = row.member_ref ?? memberId(account, 1)
  const subscriberId = await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('gozy.ledger', '1', true)`)   // B1: this transaction writes its own token_ledger row
    // lock our session row: a double-tap cannot create two subscribers
    const [locked] = await tx.select({ status: checkout_sessions.status, subscriber_id: checkout_sessions.subscriber_id,
      start_chosen_at: checkout_sessions.start_chosen_at, valid_from: checkout_sessions.valid_from })
      .from(checkout_sessions).where(eq(checkout_sessions.id, row.id)).for('update')
    if (!locked || locked.status !== 'paid') return null   // already verified (or not paid): nothing to do, no message
    // B4: the day picked on /welcome, read under the lock (never in the past); none → the day after tomorrow
    const chosen = locked.start_chosen_at ? ymdOf(locked.valid_from) : null
    // (an Explorer session was paid on the old site, before B4, where a package started on the activation day — kept)
    startsOn = chosen ? (chosen >= isoDate(today) ? dateOf(chosen) : today) : (row.plan_key === 'explorer' ? today : earliestStart(today))
    // the member row is locked too: two payments for one member are put on it one after the other
    const [existing] = await tx.select().from(subscribers).where(eq(subscribers.phone, phone)).for('update')
    // the row opened at payment (phone still 'pending:…'), if any
    const [pendingRow] = locked.subscriber_id
      ? await tx.select().from(subscribers).where(and(eq(subscribers.id, locked.subscriber_id), sql`${subscribers.phone} like 'pending:%'`))
      : []
    let subId: string

    if (existing) {
      // a member with this phone already exists: they keep THEIR number; the payment-time row (if any) is folded into them
      if (existing.gozy_account && existing.member_ref) { account = existing.gozy_account; gozyId = existing.member_ref }
      else if (!pendingRow) {
        // the session's number belongs to a member matched by email at payment, not to this phone: give this member a fresh number
        account = await newAccount('D', 'R', 'checkout'); gozyId = memberId(account, 1)
      }
      if (pendingRow && pendingRow.id !== existing.id) {
        await tx.update(subscribers).set({ billing_name: pendingRow.billing_name ?? row.name_from_stripe ?? undefined }).where(eq(subscribers.id, existing.id))
        await tx.update(invite_codes).set({ used_by: existing.id }).where(eq(invite_codes.used_by, pendingRow.id))
        await tx.update(checkout_sessions).set({ subscriber_id: existing.id }).where(eq(checkout_sessions.subscriber_id, pendingRow.id))
        await tx.update(subscriber_places).set({ subscriber_id: existing.id }).where(eq(subscriber_places.subscriber_id, pendingRow.id))   // places saved on /welcome move with them
        await tx.delete(subscribers).where(eq(subscribers.id, pendingRow.id))
        if (gozyId !== row.member_ref) console.warn(`[web] OPS CHECK: session ${row.id} was invoiced as ${row.member_ref} but the phone belongs to ${gozyId}`)
      }
      const oldExpiry = existing.package_expiry ? new Date(existing.package_expiry + 'T00:00:00Z') : null
      let after: Date | null = (oldExpiry && oldExpiry >= today && existing.status === 'active') ? oldExpiry : null
      // B4 review: a package already paid and waiting (a second renewal) → this one goes after it, never on the same day
      const [pq] = rowsOf(await tx.execute(sql`
        select max(valid_until) as last from checkout_sessions
         where subscriber_id = ${existing.id}::uuid and status = 'verified' and applied_at is null
           and id <> ${row.id}::uuid and kind in ('package','renew')`))
      const queuedLast = ymdOf(pq?.last)
      if (queuedLast && (!after || dateOf(queuedLast) > after)) {
        after = dateOf(queuedLast)
        console.warn(`[web] OPS CHECK: ${existing.member_ref} paid again while a package was already waiting — this one starts after it`)
        sendOpsAlert('Second package paid', existing.member_ref ?? existing.id, `Session ${row.id}: the member already had a paid package waiting. This one is queued after it (from ${prettyDate(addDays(after, 1))}). Check with the member.`).catch(() => {})
      }
      leftBefore = Number(existing.rides_remaining ?? 0) || 0
      if (after) { queued = true; afterCurrent = true; startsOn = addDays(after, 1) }
      // B4 review: a future start for an existing member → the tokens arrive on the start day (plan job), not now
      else if (isoDate(startsOn) > isoDate(today)) queued = true
      const endsOn = lastDayOf(startsOn)

      await tx.update(subscribers).set({
        name, title,
        // a renewal keeps the member's own email and consent (the payer may be someone else); tier stays theirs
        email: renew ? (existing.email ?? row.email) : (row.email ?? existing.email),
        tier: renew ? (existing.tier ?? row.tier) : row.tier,
        stripe_customer_id: renew ? (existing.stripe_customer_id ?? row.stripe_customer_id) : (row.stripe_customer_id ?? existing.stripe_customer_id),
        // B4 review: a queued package is pointed to by the plan job when it starts — not now (WhatsApp
        // "change my start date" moves the dates of the session this points to)
        ...(queued ? {} : { checkout_session_id: row.id }), consent_at: new Date(),
        ...(renew ? {} : { marketing_email_at: marketing ? new Date() : null }),
        ...(existing.member_ref ? {} : { member_ref: gozyId, gozy_account: account, gozy_member: 1, customer_type: 'resident' }),
        ...(queued ? {} : {
          package_id: plan.id,
          rides_remaining: String(plan.trips), km_remaining: plan.km,
          package_start: isoDate(startsOn), package_expiry: isoDate(endsOn),
          // a member ops suspended stays suspended — a payment must not un-suspend anyone
          status: existing.status === 'suspended' ? 'suspended' : 'active',
        }),
      }).where(eq(subscribers.id, existing.id))
      subId = existing.id
    } else if (pendingRow) {
      // the row opened at payment becomes the member: attach the phone, the plan starts today
      await tx.update(subscribers).set({
        name, title, phone, email: row.email ?? pendingRow.email,
        package_id: plan.id,
        rides_remaining: String(plan.trips), km_remaining: plan.km,
        package_start: isoDate(startsOn), package_expiry: isoDate(lastDayOf(startsOn)),
        status: 'active', tier: row.tier,
        stripe_customer_id: row.stripe_customer_id ?? pendingRow.stripe_customer_id,
        checkout_session_id: row.id, consent_at: new Date(),
        marketing_email_at: marketing ? new Date() : null,
      }).where(eq(subscribers.id, pendingRow.id))
      subId = pendingRow.id
    } else {
      if (locked.subscriber_id) {
        // payment matched a member by EMAIL, but the proven phone is new (shared email, changed number):
        // that member keeps their account; this phone becomes a new member with a fresh number
        account = await newAccount('D', 'R', 'checkout'); gozyId = memberId(account, 1)
        console.warn(`[web] OPS CHECK: session ${row.id} was invoiced as ${row.member_ref} (email match) but phone ${phone} is new → ${gozyId}`)
      }
      const [ins] = await tx.insert(subscribers).values({
        name, title, phone, email: row.email,
        package_id: plan.id,
        rides_remaining: String(plan.trips), km_remaining: plan.km,
        package_start: isoDate(startsOn), package_expiry: isoDate(lastDayOf(startsOn)),
        status: 'active', tier: row.tier,
        stripe_customer_id: row.stripe_customer_id,
        checkout_session_id: row.id, consent_at: new Date(),
        marketing_email_at: marketing ? new Date() : null,
        member_ref: gozyId, gozy_account: account, gozy_member: 1, customer_type: 'resident',
      }).returning({ id: subscribers.id })
      subId = ins.id
    }
    // waitlist row for this phone follows the member's number (waitlist numbers are provisional)
    await tx.update(prospects).set({ member_ref: gozyId, gozy_account: account }).where(eq(prospects.phone, phone))

    await tx.update(checkout_sessions).set({
      status: 'verified', subscriber_id: subId, member_ref: gozyId,
      valid_from: isoDate(startsOn), valid_until: isoDate(lastDayOf(startsOn)),
      applied_at: queued ? null : new Date(),
    }).where(eq(checkout_sessions.id, row.id))
    if (row.invite_code && !renew) await tx.update(invite_codes).set({ used_by: subId }).where(eq(invite_codes.code, row.invite_code))
    // B1: the package credit goes to the token ledger. The balance was already
    // overwritten above (through rides_remaining; the DB trigger keeps
    // tokens_remaining equal), so the real change is trips − what was left.
    if (!queued) {
      await tx.execute(sql`
        insert into token_ledger (subscriber_id, delta, balance_after, reason, note, created_by)
        values (${subId}::uuid, ${Number(plan.trips) - Number(leftBefore)}, ${Number(plan.trips)}, 'package', ${`${plan.name} · session ${row.id}${leftBefore ? ` · ${leftBefore} left from the old package` : ''}`}, 'web')`)
    }
    return subId
  })
  if (!subscriberId) return null
  const until = lastDayOf(startsOn)

  // Stripe customer already carries the number from payment; re-stamp only if it changed (returning member).
  if (row.stripe_customer_id && gozyId !== row.member_ref) {
    updateCustomer(row.stripe_customer_id, { name: `${name} · ${account}`, metadata: { gozy_id: gozyId, gozy_account: account } })
      .catch(err => console.error('[web] stripe customer update failed:', err?.message))
  }

  // Welcome on WhatsApp — best effort, never blocks the answer.
  // New member: the Build 2 onboarding (welcome card + message 2 with buttons — ../onboarding.ts).
  // Returning member whose plan is queued: one line, no onboarding (they already know gozy).
  if (renew) {
    // AK, 1 Nov: "Renewed ✅ Commute Flex · 44 ride tokens + 880 km · Wed 9 Dec – Thu 7 Jan"
    sendWhatsAppMessage(phone, renewedText(plan, startsOn, until))
      .catch(err => console.error('[web] renewed message failed:', err?.message))
  } else if (queued) {
    sendWhatsAppMessage(phone, afterCurrent
      ? `Thanks ${callName(name)} 👋 Your next ${plan.name} plan is booked: it starts on ${prettyDate(startsOn)}, right after your current plan, and runs until ${prettyDate(until)}. Nothing changes until then.`
      : `Thanks ${callName(name)} 👋 Your ${plan.name} package is booked: it starts on ${prettyDate(startsOn)} and runs until ${prettyDate(until)}.`)
      .catch(err => console.error('[web] welcome message failed:', err?.message))
  } else {
    sendWelcomeSequence({ phone, subscriberId, name, gozyId, plan: plan.name, rides: plan.trips, km: plan.km, validUntil: prettyDate(until) })
      .catch(err => console.error('[web] welcome sequence failed:', err?.message))
  }

  return { subscriberId, gozyId, queued, startsOn, until }
}


// ── 6b. activate / prepare (ACTIVATION_MODE=whatsapp) ────────
// The customer tells us the name gozy should use and their WhatsApp number,
// then opens the chat with a pre-filled "Hi gozy, activate <ID> · <CODE>".
// Nothing is sent from here; the proof is the message arriving FROM their number.
const ACT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'   // no 0/O/1/I
function genActivationCode(): string {
  const { randomInt } = require('node:crypto') as typeof import('node:crypto')
  let out = ''
  for (let i = 0; i < 5; i++) out += ACT_ALPHABET[randomInt(ACT_ALPHABET.length)]
  return out
}
export function activationText(memberRef: string, code: string): string { return `Hi gozy, activate ${memberRef} · ${code}` }
export function activationLink(memberRef: string, code: string): string {
  return `https://wa.me/${webEnv.gozyWaNumber}?text=${encodeURIComponent(activationText(memberRef, code))}`
}

web.post('/activate/prepare', rateLimit('activate', 15, 10 * 60), async (c) => {
  if (webEnv.activationMode !== 'whatsapp') return c.json({ error: 'Please use the OTP box.' }, 409)
  const body = await readJson(c)
  const id = String(body.session ?? '')
  const phone = cleanPhone(body.phone)
  const name = cleanText(body.name, 80)
  const titleRaw = cleanText(body.title, 10)
  const title = ['Mr', 'Mrs', 'Ms', 'Dr'].includes(titleRaw) ? titleRaw : null
  const marketing = body.marketing_email === true
  if (!UUID_RE.test(id) || !phone) return c.json({ error: 'Please enter your WhatsApp number with the country code.' }, 400)
  if (!name) return c.json({ error: 'Please tell us your name.' }, 400)

  const [row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, id))
  if (!row) return c.json({ error: 'Unknown session' }, 404)
  if (row.kind !== 'package') return c.json({ ok: true, already: true, gozy_id: row.member_ref })   // B4: a renewal is linked by the gozy ID
  if (row.status === 'verified') return c.json({ ok: true, already: true, gozy_id: row.member_ref })
  if (row.status === 'expired') return c.json({ error: 'This payment session has expired. Please start again from gozy.ai/start.' }, 409)
  if (row.status !== 'paid' || !row.member_ref) return c.json({ error: 'Payment is not confirmed yet. Please wait a moment.' }, 409)

  // title blended into the name — one field to address the customer everywhere (AK, 11 Sep)
  const contactName = title ? `${title} ${name}` : name
  const fresh = genActivationCode()
  const [upd] = await db.update(checkout_sessions).set({
    otp_phone: phone, contact_name: contactName, marketing_email: marketing,
    activation_code: sql`coalesce(${checkout_sessions.activation_code}, ${fresh})`,   // first writer wins; a second Continue keeps the same code
  }).where(eq(checkout_sessions.id, id)).returning({ activation_code: checkout_sessions.activation_code })
  const code = upd?.activation_code ?? fresh
  // the row opened at payment (phone still 'pending:…') shows the chosen name to ops right away
  if (row.subscriber_id) {
    await db.update(subscribers).set({ name: contactName })
      .where(and(eq(subscribers.id, row.subscriber_id), sql`${subscribers.phone} like 'pending:%'`))
  }
  return c.json({ ok: true, gozy_id: row.member_ref, code, text: activationText(row.member_ref, code), link: activationLink(row.member_ref, code), phone_masked: maskPhone(phone) })
})

// ── 7. places ────────────────────────────────────────────────
web.post('/places', rateLimit('places', 20, 10 * 60), async (c) => {
  const body = await readJson(c)
  const id = String(body.session ?? '')
  if (!UUID_RE.test(id)) return c.json({ error: 'Unknown session' }, 404)
  const [row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, id))
  if (row && row.kind !== 'package') return c.json({ error: 'Unknown session' }, 404)   // B4: a top-up / renewal session never edits places
  // verified (OTP mode) or paid with the payment-time account (whatsapp mode: places are saved before the customer says hi)
  if (!row || !row.subscriber_id || (row.status !== 'verified' && row.status !== 'paid')) return c.json({ error: 'Please connect your WhatsApp first.' }, 409)
  if (row.status === 'paid') {
    // before activation the target must be this buyer: the row opened at payment, or a member whose phone is the number they typed
    const [target] = await db.select({ phone: subscribers.phone }).from(subscribers).where(eq(subscribers.id, row.subscriber_id))
    const mine = !!target && (target.phone.startsWith('pending:') || (!!row.otp_phone && target.phone === row.otp_phone))
    if (!mine) return c.json({ error: 'Say hi to gozy on WhatsApp first — you can save your places in the chat.' }, 409)
  }

  const list = Array.isArray(body.places) ? body.places.slice(0, 10) : []
  let saved = 0
  for (const p of list as unknown[]) {
    if (!p || typeof p !== 'object') continue
    const q = p as Record<string, unknown>
    const label = cleanText(q.label, 30).toLowerCase()
    const address = cleanText(q.address_text, 200)
    if (!label || !address) continue
    const latN = Number(q.lat), lngN = Number(q.lng)
    const okLat = q.lat != null && Number.isFinite(latN) && Math.abs(latN) <= 90
    const okLng = q.lng != null && Number.isFinite(lngN) && Math.abs(lngN) <= 180
    const lat = okLat && okLng ? latN.toFixed(7) : null
    const lng = okLat && okLng ? lngN.toFixed(7) : null
    // place_type as the WhatsApp flow categorises places (home / office / gym / mall / restaurant / kids_school / other)
    const TYPE_BY_LABEL: Record<string, string> = { home: 'home', office: 'office', work: 'office', gym: 'gym', school: 'kids_school', kids: 'kids_school', parents: 'other', mall: 'mall', restaurant: 'restaurant', hotel: 'other', airport: 'other' }
    const placeType = cleanText(q.place_type, 20) || TYPE_BY_LABEL[label] || 'other'

    const [existing] = await db.select({ id: subscriber_places.id }).from(subscriber_places)
      .where(and(eq(subscriber_places.subscriber_id, row.subscriber_id), eq(subscriber_places.label, label)))
    if (existing) {
      await db.update(subscriber_places).set({ address_text: address, place_type: placeType, last_used_at: new Date(),
        ...(lat && lng ? { lat, lng } : {}) })
        .where(eq(subscriber_places.id, existing.id))
    } else {
      await db.insert(subscriber_places).values({ subscriber_id: row.subscriber_id, label, address_text: address, lat, lng, place_type: placeType, last_used_at: new Date() })
    }
    saved++
  }
  return c.json({ ok: true, saved })
})

// ── 8. waitlist ──────────────────────────────────────────────
web.post('/waitlist', rateLimit('waitlist', 5, 10 * 60), async (c) => {
  const body = await readJson(c)
  const firstName = cleanText(body.first_name, 60)
  const cc = cleanText(body.country_code, 6).replace(/[^\d+]/g, '')
  const local = String(body.phone ?? '').replace(/\D/g, '').replace(/^0+/, '')   // 050… → 50…
  const phone = cleanPhone(`${cc}${local}`)
  const area = cleanText(body.area, 60)
  const plan = cleanText(body.preferred_plan, 20).toLowerCase() || null
  if (!firstName || !phone) return c.json({ error: 'Please enter your first name and WhatsApp number.' }, 400)

  // gozy ID at first contact: reuse whatever this phone already has (member or earlier sign-up), else reserve one
  const account = (await accountForPhone(phone)) ?? await newAccount('D', 'R', 'waitlist')
  const gozyId = memberId(account, 1)
  const [existing] = await db.select({ id: prospects.id, member_ref: prospects.member_ref }).from(prospects).where(eq(prospects.phone, phone))
  if (existing) {
    await db.update(prospects).set({ name: firstName, area: area || null, preferred_plan: plan, country_code: cc || null,
      ...(existing.member_ref ? {} : { member_ref: gozyId, gozy_account: account }) })
      .where(eq(prospects.id, existing.id))
  } else {
    await db.insert(prospects).values({ name: firstName, phone, source: 'waitlisted', state: 'waitlisted',
      area: area || null, preferred_plan: plan, country_code: cc || null, member_ref: gozyId, gozy_account: account })
  }

  // Confirmation to the person + alert to ops — both best effort.
  // Build 5b: this person has never written to gozy, so a plain text can
  // never be delivered (WhatsApp 24-hour rule) — it failed on every sign-up.
  // The approved `waitlist_confirmed2` template is the only message that works.
  sendTemplate(phone, 'waitlist_confirmed2', [callName(firstName)])
    .then(() => db.update(prospects).set({ confirmed_at: new Date() }).where(eq(prospects.phone, phone)))
    .catch(err => console.error('[web] waitlist confirmation failed:', err?.message))
  sendOpsAlert('New waitlist sign-up', gozyId, `${firstName} · +${phone} · ${area || '—'} · ${plan ?? '—'}`).catch(() => {})
  return c.json({ ok: true, gozy_id: gozyId })
})

// ═════════════════════════════════════════════════════════════
// B4 (1 Nov 2026) — start date · renewal · top-up
// ═════════════════════════════════════════════════════════════

/** AK, 1 Nov: "Renewed ✅ Commute Flex · 44 ride tokens + 880 km · Wed 9 Dec – Thu 7 Jan" */
export function renewedText(plan: Plan, startsOn: Date, until: Date): string {
  return `Renewed ✅ ${plan.name} · ${plan.trips} ride tokens + ${plan.km.toLocaleString('en-US')} km · ${dayLabel(startsOn)} – ${dayLabel(until)}`
}

/**
 * A renewal was paid. The package is put on the member right away when it follows a running one
 * (queued: the plan job applies it the day after the old one ends), or when the start date was
 * already picked on /welcome. An ended package without a date waits for /start-date.
 * Never throws for a normal "not yet"; activateMember is idempotent (paid → verified once).
 */
export async function applyRenewal(rowId: string): Promise<'applied' | 'waiting' | 'skipped'> {
  const [row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, rowId))
  if (!row || row.kind !== 'renew' || row.status !== 'paid' || !row.subscriber_id) return 'skipped'
  const [m] = rowsOf(await db.execute(sql`select ${MEMBER_COLS} from subscribers s left join packages p on p.id = s.package_id where s.id = ${row.subscriber_id}::uuid`)).map(memberOf)
  if (!m || m.phone.startsWith('pending:')) {
    const first = await db.update(checkout_sessions).set({ ops_alerted_at: new Date() })
      .where(and(eq(checkout_sessions.id, rowId), isNull(checkout_sessions.ops_alerted_at))).returning({ id: checkout_sessions.id })
    if (first.length) sendOpsAlert('Renewal paid — member not found', row.member_ref ?? rowId, `Session ${rowId} was paid (AED ${row.amount_final}) but the member has no WhatsApp number on file. Please apply it by hand.`).catch(() => {})
    return 'skipped'
  }
  if (!renewalStart(m) && !row.start_chosen_at) return 'waiting'   // /welcome asks for the start date
  const done = await activateMember({ row, phone: m.phone, name: m.name, title: m.title, marketing: false, renew: true })
  return done ? 'applied' : 'skipped'
}

// ── 9. start date (/welcome) ─────────────────────────────────
// New member: picked BEFORE the "Hi gozy, activate …" message (the package starts on it at activation).
// Renewal of an ended package: the package is put on the member right away with this start.
// After that the date is changed on WhatsApp ("change my start date") — never here.
web.post('/start-date', rateLimit('start-date', 20, 10 * 60), async (c) => {
  const body = await readJson(c)
  const id = String(body.session ?? '')
  const ymd = String(body.date ?? '')
  if (!UUID_RE.test(id)) return c.json({ error: 'Unknown session' }, 404)
  const today = dubaiToday()
  const lo = isoDate(earliestStart(today)), hi = isoDate(latestStart(today))
  if (!YMD_RE.test(ymd) || isNaN(dateOf(ymd).getTime()) || isoDate(dateOf(ymd)) !== ymd || ymd < lo || ymd > hi) {
    return c.json({ error: `Please pick a day from ${prettyDate(dateOf(lo))} to ${prettyDate(dateOf(hi))}.` }, 400)
  }
  const [row] = await db.select().from(checkout_sessions).where(eq(checkout_sessions.id, id))
  if (!row || row.kind === 'topup') return c.json({ error: 'Unknown session' }, 404)
  if (row.status === 'verified') return c.json({ error: 'Your package is already set up. To change the start date, just tell gozy on WhatsApp.' }, 409)
  if (row.status !== 'paid') return c.json({ error: 'Payment is not confirmed yet. Please wait a moment.' }, 409)
  if (row.kind === 'renew' && row.subscriber_id) {
    const [m] = rowsOf(await db.execute(sql`select ${MEMBER_COLS} from subscribers s left join packages p on p.id = s.package_id where s.id = ${row.subscriber_id}::uuid`)).map(memberOf)
    const next = m ? renewalStart(m) : null
    if (next) return c.json({ error: `Your new package starts the day after your current one ends — ${prettyDate(next)}.` }, 409)
  }
  const last = lastDayOf(dateOf(ymd))
  const upd = await db.update(checkout_sessions).set({ valid_from: ymd, valid_until: isoDate(last), start_chosen_at: new Date() })
    .where(and(eq(checkout_sessions.id, id), eq(checkout_sessions.status, 'paid'),
      ...(row.kind === 'renew' ? [isNull(checkout_sessions.start_chosen_at)] : []))).returning({ id: checkout_sessions.id })
  if (!upd.length) return c.json({ error: 'Your package is already set up. To change the start date, just tell gozy on WhatsApp.' }, 409)
  let applied = false
  if (row.kind === 'renew') {
    try { applied = (await applyRenewal(id)) === 'applied' } catch (err: any) {
      console.error('[web] renewal with start date failed:', err?.message)
      return c.json({ error: 'We could not set your start date. Please try again in a moment.' }, 502)
    }
  }
  return c.json({ ok: true, starts_on: dayLabel(dateOf(ymd)), last_day: dayLabel(last), date: ymd, applied })
})

// ── 10. top-up ───────────────────────────────────────────────
type Pack = { key: string; tokens: number; km: number; price: number }
async function loadPacks(): Promise<Record<string, Pack>> {
  const r = rowsOf(await db.execute(sql`select pack_key, tokens, km, price_aed from token_packs where is_active = true order by tokens`))
  const out: Record<string, Pack> = Object.create(null)
  for (const p of r) {
    const price = Math.round(Number(p.price_aed))
    if (!Number.isFinite(price) || price < 2) continue
    out[String(p.pack_key)] = { key: String(p.pack_key), tokens: Number(p.tokens), km: Number(p.km) || Number(p.tokens) * 20, price }
  }
  return out
}
/** +5 once; +10 up to 4 times in one payment (AK, 1 Nov: "max 4") */
const MAX_QTY: Record<string, number> = { pack_5: 1, pack_10: 4 }

const NOT_FOUND = "We couldn't find an active package for this ID or number. Check it, or message gozy on WhatsApp."
/** gozy ID or WhatsApp number → a member whose package is running. Ended, suspended, unknown: the same answer. */
async function topupMember(q: unknown): Promise<Member | null> {
  const ref = cleanGozyId(q)
  const phone = ref ? null : phoneFromInput(q)
  if (!ref && !phone) return null
  const m = ref ? await memberByRef(ref) : await memberByPhone(phone!)
  if (!m || !m.member_ref || m.phone.startsWith('pending:') || !m.package_id || !packageRunning(m) || m.account_role === 'member') return null
  return m
}

web.get('/topup/packs', rateLimit('topup-packs', 60, 10 * 60), async (c) => {
  const packs = await loadPacks()
  return c.json({ packs: Object.values(packs).map(p => ({ key: p.key, tokens: p.tokens, km: p.km, price: p.price, max: MAX_QTY[p.key] ?? 1 })) },
    200, { 'Cache-Control': 'no-store' })
})

// 5 searches per 10 minutes per device (AK, 1 Nov) — nobody can walk through numbers.
web.post('/topup/find', async (c) => {
  if (!(await memberLookupOk(c))) return c.json({ error: 'Too many attempts. Please wait a few minutes and try again.' }, 429)
  const body = await readJson(c)
  const m = await topupMember(body.q)
  if (!m) return c.json({ found: false, error: NOT_FOUND })
  return c.json({ found: true, ref: m.member_ref, name: shortName(m.name), package: m.plan_name ?? 'gozy package', token: topupToken(m.member_ref!) })
})

web.post('/topup/session', rateLimit('topup-session', 40, 10 * 60), async (c) => {
  if (!stripeConfigured()) return c.json({ error: 'Payments are not configured yet.' }, 503)
  const body = await readJson(c)
  const ref = refFromToken(body.token)
  if (!ref) return c.json({ error: 'Please find your account again.' }, 400)
  const m = await topupMember(ref)
  if (!m) return c.json({ error: NOT_FOUND }, 400)
  const packs = await loadPacks()
  const pack = packs[String(body.pack ?? '')]
  const qty = Number(body.qty ?? 1)
  if (!pack || !Number.isInteger(qty) || qty < 1 || qty > (MAX_QTY[pack.key] ?? 1)) return c.json({ error: 'Please choose your tokens again.' }, 400)
  const tokens = pack.tokens * qty, km = pack.km * qty, total = pack.price * qty
  const expiry = dateOf(m.package_expiry!)

  const ip = clientIp(c)
  const clientRef = cleanRef(body.client_ref)
  const [open] = clientRef ? await db.select().from(checkout_sessions).where(and(
    eq(checkout_sessions.kind, 'topup'), eq(checkout_sessions.subscriber_id, m.id), eq(checkout_sessions.pack_key, pack.key),
    eq(checkout_sessions.pack_qty, qty), eq(checkout_sessions.amount_final, total),
    eq(checkout_sessions.status, 'pending'), eq(checkout_sessions.client_ref, clientRef),
    gt(checkout_sessions.created_at, new Date(Date.now() - 55 * 60 * 1000)),
  )).orderBy(desc(checkout_sessions.created_at)).limit(1) : []
  if (open?.stripe_session_id) {
    try {
      const s = await retrieveCheckoutSession(open.stripe_session_id)
      if (s.status === 'complete' && s.payment_status === 'paid') {
        await markPaid(s).catch(err => console.error('[web] markPaid on reuse failed:', err?.message))
        return c.json({ already_paid: true, session_id: open.id })
      }
      if (s.status === 'open' && s.client_secret) return c.json({ session_id: open.id, client_secret: s.client_secret, summary: await topupSummary(open) })
    } catch (err: any) { console.warn('[web] could not reuse open top-up session:', err?.message) }
  }

  const [row] = await db.insert(checkout_sessions).values({
    package_id: m.package_id!, plan_key: pack.key, invite_code: null, tier: 'member',
    discount_pct: 0, amount_list: total, amount_final: total, currency: 'AED', status: 'pending',
    valid_from: m.package_start ?? isoDate(dubaiToday()), valid_until: m.package_expiry!,
    client_ip: ip, client_ref: clientRef, kind: 'topup', pack_key: pack.key, pack_qty: qty, topup_tokens: tokens, topup_km: km,
    subscriber_id: m.id, member_ref: m.member_ref,
  }).returning()

  let stripeSession: StripeSession
  try {
    stripeSession = await createCheckoutSession({
      sessionRowId: row.id,
      productName: `gozy top-up · ${tokens} ride tokens + ${km.toLocaleString('en-US')} km`,
      amountAed: total,
      description: `For gozy ID ${m.member_ref} · ends with the package on ${prettyDate(expiry)} · one-time payment`,
      metadata: { session_row_id: row.id, kind: 'topup', pack: pack.key, qty: String(qty), gozy_id: m.member_ref ?? '' },
      returnPath: '/topup/',
    })
  } catch (err: any) {
    console.error('[web] stripe top-up session failed:', err?.message)
    await db.update(checkout_sessions).set({ status: 'expired' }).where(eq(checkout_sessions.id, row.id))
    return c.json({ error: 'We could not start the payment. Please try again in a moment.' }, 502)
  }
  await db.update(checkout_sessions).set({ stripe_session_id: stripeSession.id }).where(eq(checkout_sessions.id, row.id))
  return c.json({ session_id: row.id, client_secret: stripeSession.client_secret, summary: await topupSummary({ ...row, stripe_session_id: stripeSession.id }) })
})

/** What /topup shows: the member (gozy ID + first name, last initial), the tokens, and — once added — the balance. */
async function topupSummary(row: typeof checkout_sessions.$inferSelect) {
  const [m] = row.subscriber_id
    ? rowsOf(await db.execute(sql`select ${MEMBER_COLS} from subscribers s left join packages p on p.id = s.package_id where s.id = ${row.subscriber_id}::uuid`)).map(memberOf)
    : []
  const added = row.status === 'verified'
  return {
    kind: 'topup', pack: row.pack_key, qty: row.pack_qty, tokens: row.topup_tokens, km: row.topup_km, total: row.amount_final,
    ref: m?.member_ref ?? row.member_ref, name: m ? shortName(m.name) : null, package: m?.plan_name ?? null,
    valid_until: m?.package_expiry ? dayLabel(dateOf(m.package_expiry)) : null,
    added,
    balance: added && m ? { tokens: tokenNumber(m.tokens_remaining), km: m.km_remaining } : null,
  }
}

/** AK, 1 Nov — the WhatsApp confirmation after a top-up (a receipt, no approval step). */
export function topupText(a: { ref: string; name: string; tokens: number; km: number; balTokens: number; balKm: number; until: Date; total: number }): string {
  return `Top-up added ✅\ngozy ID ${a.ref} · ${a.name}\n+${a.tokens} ride tokens + ${a.km.toLocaleString('en-US')} km\n` +
    `Balance: ${tokenNumber(a.balTokens)} tokens + ${a.balKm.toLocaleString('en-US')} km\n` +
    `Valid until ${dayLabel(a.until)} · receipt AED ${a.total.toLocaleString('en-US')} by email`
}

/**
 * Paid top-up → tokens + km on the member, once (paid → verified under a row lock), ledger 'topup',
 * then the WhatsApp confirmation. If the package ended in the meantime, nothing is added and ops is told
 * (the money is never lost: the session stays 'paid' for ops).
 */
export async function applyTopup(rowId: string): Promise<'applied' | 'inactive' | 'skipped'> {
  const today = isoDate(dubaiToday())
  const out = await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('gozy.ledger', '1', true)`)   // this transaction writes its own ledger row
    const [row] = await tx.select().from(checkout_sessions).where(eq(checkout_sessions.id, rowId)).for('update')
    if (!row || row.kind !== 'topup' || row.status !== 'paid' || !row.subscriber_id) return { res: 'skipped' as const }
    const t = Number(row.topup_tokens ?? 0), km = Number(row.topup_km ?? 0)
    const sub = rowsOf(await tx.execute(sql`
      select id, phone, name, status, package_expiry, member_ref, coalesce(tokens_remaining, 0) as tokens, coalesce(km_remaining, 0) as km
        from subscribers where id = ${row.subscriber_id}::uuid for update`))[0]
    const expiry = ymdOf(sub?.package_expiry)
    if (!sub || sub.status !== 'active' || !expiry || expiry < today || t <= 0) return { res: 'inactive' as const, row }
    const upd = rowsOf(await tx.execute(sql`
      update subscribers set tokens_remaining = coalesce(tokens_remaining, 0) + ${t}, km_remaining = coalesce(km_remaining, 0) + ${km}
       where id = ${row.subscriber_id}::uuid returning tokens_remaining, km_remaining`))[0]
    const balT = Number(upd?.tokens_remaining ?? 0), balK = Number(upd?.km_remaining ?? 0)
    await tx.execute(sql`
      insert into token_ledger (subscriber_id, delta, balance_after, reason, note, created_by)
      values (${row.subscriber_id}::uuid, ${t}, ${balT}, 'topup', ${`+${t} tokens + ${km} km · ${row.pack_qty} × ${row.pack_key} · session ${row.id}`}, 'web')`)
    await tx.update(checkout_sessions).set({ status: 'verified', applied_at: new Date() }).where(eq(checkout_sessions.id, row.id))
    return { res: 'applied' as const, row, sub, balT, balK, expiry }
  })
  if (out.res === 'inactive') {
    // once per session (the plan job sweeps paid top-ups again)
    const first = await db.update(checkout_sessions).set({ ops_alerted_at: new Date() })
      .where(and(eq(checkout_sessions.id, rowId), isNull(checkout_sessions.ops_alerted_at))).returning({ id: checkout_sessions.id })
    if (first.length) {
      sendOpsAlert('Top-up paid — package not active', out.row?.member_ref ?? rowId,
        `Session ${rowId} was paid (AED ${out.row?.amount_final}) but the member's package is not running. Nothing was added — please add it by hand or refund.`).catch(() => {})
    }
    return 'inactive'
  }
  if (out.res !== 'applied') return out.res
  console.log(`[web] top-up applied: ${out.row.member_ref} +${out.row.topup_tokens} tokens + ${out.row.topup_km} km (session ${rowId})`)
  if (out.sub?.phone && !String(out.sub.phone).startsWith('pending:')) {
    sendWhatsAppMessage(String(out.sub.phone), topupText({
      ref: String(out.sub.member_ref ?? out.row.member_ref ?? ''), name: shortName(out.sub.name),
      tokens: Number(out.row.topup_tokens), km: Number(out.row.topup_km), balTokens: out.balT, balKm: out.balK,
      until: dateOf(out.expiry), total: out.row.amount_final,
    })).catch(err => console.warn('[web] top-up confirmation not delivered (WhatsApp window closed?):', err?.message))
  }
  return 'applied'
}
