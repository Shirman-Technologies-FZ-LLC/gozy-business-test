// ============================================================
// GOZY — P1 OPS API: manage & cancel rides and plans (backend only)
// File: apps/api/src/web/opsRoutes.ts   (NEW, 30 Oct 2026)
//
// Two doors (DCM, 12 Nov 2026):
//   1. header  x-ops-key: <OPS_API_KEY>            — scripts / curl, as before
//   2. header  Authorization: Bearer <ops login>   — the Command Center (see opsLogin below)
// Neither → 401 (503 when no key is set and no login was sent).
// Every POST body carries  "by": "<ops name>"  — it is written to the log
// (with door 2 the login's own e-mail is used instead).
// All the work is in planActions.ts (same code + read-back as the customer path).
// ============================================================

import type { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createHash, timingSafeEqual, randomInt } from 'node:crypto'
import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { trace } from '../trace'
import {
  opsCancelRide, opsCancelPlan, opsChangeDriver, opsSetMainDriver, opsChangeTime,
  opsNoShow, opsSkip, opsPause, opsResume, opsListRides, opsGetPlan, type Part,
  opsUnpin, opsUnpinDay, opsHold, opsSwapDay, opsReleaseHolds,                                                       // DCM Board
  opsSlotCustomers, opsAssignSlot, opsRemoveSlot,                                                                                // DCM Customer slots
} from '../planActions'
import { runPlanner, planOneDay, slotTest, dayBoard, ensureDriverTeam, dayBelongsToEngine, setting, resetPlanConfig, requestPlan } from '../dispatch/commutePlanner'   // P2.5

function keyOk(given: string | undefined): boolean {
  const want = process.env.OPS_API_KEY
  if (!want || !given) return false
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(want).digest()
  return timingSafeEqual(a, b)
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const part = (v: unknown): Part => (v === 'morning' || v === 'evening' ? v : 'both')

// ─── DCM (12 Nov 2026): the Command Center calls this API with the ops LOGIN ───
// No key lives in the browser. The page sends the Supabase session of the person
// who is logged in ("Authorization: Bearer <token>"); Supabase itself checks the
// token and answers is_ops() for that person — the same rule the pages' data uses.
const CC_ORIGINS = ['https://www.gozy.pro', 'https://gozy.pro', 'https://d3obabtj8241mw.cloudfront.net', 'https://business-test.gozy.pro', 'https://regal-fenglisu-57c7d2.netlify.app', 'http://localhost:5173', 'http://127.0.0.1:5173']   // + Business TEST Command Center (1 Dec 2026)
const loginCache = new Map<string, { until: number; who: string | null }>()
// A brake: after 30 refused logins in a minute, nobody new is checked until the minute is over.
let refused = { minute: 0, n: 0 }
const tooManyRefused = (): boolean => { const m = Math.floor(Date.now() / 60_000); if (refused.minute !== m) refused = { minute: m, n: 0 }; return refused.n >= 30 }

function emailOf(token: string): string {
  try { return String(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))?.email ?? '').trim() } catch { return '' }
}
/** The ops person behind a Supabase session token, or null. Cached for a minute. */
export async function opsLogin(authorization: string | undefined, fetchFn: typeof fetch = fetch): Promise<string | null> {
  const m = /^Bearer\s+([A-Za-z0-9._~+/=-]{20,4096})$/.exec(String(authorization ?? '').trim())
  if (!m) return null
  const token = m[1]
  const base = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '')
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key) return null
  const ck = createHash('sha256').update(token).digest('hex')
  const hit = loginCache.get(ck)
  if (hit && hit.until > Date.now()) return hit.who
  if (tooManyRefused()) return null
  let who: string | null = null
  try {
    // 1) Supabase verifies the token and runs is_ops() AS that person.
    const r = await fetchFn(`${base}/rest/v1/rpc/is_ops`, { method: 'POST', headers: { apikey: key, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(6000) })
    if (r.ok) {
      if ((await r.json()) === true) who = emailOf(token) || 'ops'
    } else if (r.status !== 401 && r.status !== 403) {
      // 2) is_ops() not reachable that way → ask Supabase who the token belongs to, then look him up.
      const u = await fetchFn(`${base}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000) })
      const user: any = u.ok ? await u.json() : null
      if (user?.id && /^[0-9a-f-]{36}$/i.test(String(user.id))) {
        const row = (await db.execute(sql`select 1 as ok from ops_users where auth_user_id = ${String(user.id)}::uuid limit 1`) as any)
        const rows = row?.rows ?? (Array.isArray(row) ? row : [])
        if (rows.length) who = String(user.email ?? '').trim() || 'ops'
      }
    }
  } catch (e: any) { console.warn('[ops] login check failed:', e?.message); return null }   // not cached: try again next call
  if (!who) refused.n++
  if (loginCache.size > 500) loginCache.clear()
  loginCache.set(ck, { until: Date.now() + (who ? 60_000 : 15_000), who })
  return who
}

export function registerOpsRoutes(app: Hono): void {
  startOpsNumberRefresh()   // the alert number ops saved in the Command Center (falls back to the server configuration)
  // The browser asks first (OPTIONS) — answered here, before the door below.
  app.use('/api/ops/*', cors({ origin: CC_ORIGINS, allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['Authorization', 'Content-Type', 'x-ops-key'], maxAge: 600 }))
  app.use('/api/ops/*', async (c, next) => {
    // door 1: the key (scripts, curl) — as before
    if (process.env.OPS_API_KEY && keyOk(c.req.header('x-ops-key'))) return next()
    // door 2: the Command Center login
    const who = await opsLogin(c.req.header('authorization'))
    if (who) { (c as any).set('opsBy', who); return next() }
    if (!process.env.OPS_API_KEY && !c.req.header('authorization')) return c.json({ ok: false, error: 'ops api is off' }, 503)
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  })

  // DCM changes that make the autopilot re-plan at once
  const REPLAN_AFTER = new Set(['/api/ops/rides/driver', '/api/ops/rides/time', '/api/ops/rides/hold', '/api/ops/rides/unpin', '/api/ops/rides/swap-day',
    '/api/ops/rides/cancel', '/api/ops/slots/assign', '/api/ops/slots/remove', '/api/ops/plan/kick',
    '/api/ops/drivers/status'])   // a driver suspended / removed / active again → the plan changes
  // One wrapper: body → by check → action → JSON. Never leaks a stack trace.
  const post = (path: string, fn: (b: any, by: string) => Promise<any>) => {
    app.post(path, async (c) => {
      let body: any = {}
      try { body = await c.req.json() } catch { return c.json({ ok: false, error: 'body must be JSON' }, 400) }
      const by = str((c as any).get('opsBy')) || str(body?.by)      // the login name wins over what the page says
      if (!by) return c.json({ ok: false, error: '"by" (your name) is required' }, 400)
      try {
        const r = await fn(body, by)
        if (r?.ok !== false && REPLAN_AFTER.has(path)) requestPlan()           // autopilot: a DCM change → re-plan now (does nothing when the autopilot is off)
        return c.json(r, r?.ok === false ? 400 : 200)
      } catch (e: any) {
        console.error(`[ops] ${path} failed:`, e?.message)
        return c.json({ ok: false, error: 'server error' }, 500)
      }
    })
  }

  post('/api/ops/rides/cancel',      (b, by) => opsCancelRide(str(b.ride), b.charge_one_token === true, by))
  post('/api/ops/plans/cancel',      (b, by) => opsCancelPlan(str(b.plan), by))
  post('/api/ops/rides/driver',      (b, by) => opsChangeDriver(str(b.ride), str(b.driver_id), by))
  post('/api/ops/plans/main-driver', (b, by) => opsSetMainDriver(str(b.customer), str(b.driver_id), by))
  post('/api/ops/rides/time',        (b, by) => opsChangeTime(str(b.ride), str(b.pickup_at), by))
  post('/api/ops/rides/no-show',     (b, by) => opsNoShow(str(b.ride), by))
  post('/api/ops/plans/skip',        (b, by) => opsSkip(str(b.plan), str(b.from), str(b.to), part(b.part), by))
  post('/api/ops/plans/pause',       (b, by) => opsPause(str(b.plan), str(b.from), str(b.to), by))
  post('/api/ops/plans/resume',      (b, by) => opsResume(str(b.plan), by))

  // ── DCM Board ──
  post('/api/ops/rides/unpin',       (b, by) => b.day ? opsUnpinDay(str(b.day), by) : opsUnpin(str(b.ride), by))
  post('/api/ops/rides/hold',        (b, by) => opsHold(str(b.ride), by))
  post('/api/ops/rides/swap-day',    (b, by) => opsSwapDay(str(b.day), str(b.driver_a), str(b.driver_b), by))

  // ── DCM Customer slots: give / change a customer's slot without WhatsApp ──
  post('/api/ops/slots/customers',   () => opsSlotCustomers())
  post('/api/ops/slots/assign',      (b, by) => opsAssignSlot(str(b.customer), Array.isArray(b.days) ? b.days.map(String) : [], str(b.slot), by))
  post('/api/ops/slots/remove',      (b, by) => opsRemoveSlot(str(b.customer), Array.isArray(b.days) ? b.days.map(String) : [], str(b.block), by))

  // ── Command Center Drivers page (21 Nov 2026): add (one or an Excel of many), edit, suspend / activate / remove ──
  post('/api/ops/drivers/add',    (b, by) => opsAddDrivers(b.drivers, by))
  post('/api/ops/drivers/update', (b, by) => opsUpdateDriver(str(b.driver_id), b.driver, by))
  post('/api/ops/drivers/status', (b, by) => opsDriverStatus(str(b.driver_id), str(b.status), by))

  // ── Command Center Settings page (21 Nov 2026): the WhatsApp number that gets the ops alerts ──
  app.get('/api/ops/settings/alert-number', (c) => c.json({ ok: true, ...currentOpsNumber() }))
  post('/api/ops/settings/alert-number', (b, by) => saveOpsNumber(b.phone, by))

  // ── DCM autopilot: the switch on the Board, and "something changed" from Driver shifts ──
  post('/api/ops/autopilot', async (b) => {
    if (typeof b.on !== 'boolean') return { ok: false, error: 'on must be true or false' }
    await db.execute(sql`insert into gozy_settings (key, value, note) values ('autopilot', ${b.on ? 'on' : 'off'}, 'DCM: the planner runs by itself (on / off) — the switch on the Board')
      on conflict (key) do update set value = excluded.value, updated_at = now()`)
    resetPlanConfig()
    return { ok: true, message: b.on ? 'Autopilot on' : 'Autopilot off', autopilot: b.on ? 'on' : 'off' }
  })
  post('/api/ops/plan/kick', async () => ({ ok: true, message: 'the autopilot re-plans now (if on)' }))

  // ── P2.5 planner ──
  const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(`${v}T00:00:00Z`).getTime()) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v)
  post('/api/ops/plan/run', async (b, by) => {
    if (b.day !== undefined && !isDay(str(b.day))) return { ok: false, error: 'day must be YYYY-MM-DD' }
    // DCM Board "Auto-assign day": say plainly when the planner will not touch that day
    if (b.day && dayBelongsToEngine(str(b.day))) return { ok: false, error: 'today, and tomorrow after 17:00, are not re-planned — move rides by hand' }
    resetPlanConfig()                                                   // ops may have flipped a switch a second ago
    const dry = (await setting('plan_enabled', 'on')) === 'off'
    try {
      if (b.day && !dry) await opsReleaseHolds(str(b.day))            // rides in Unassigned may be given a driver again
      return { ok: true, dry_run: dry, days: b.day ? [{ day: str(b.day), ...(await planOneDay(str(b.day), `ops:${by}`)) }] : await runPlanner(`ops:${by}`) }
    }
    catch (e: any) { return { ok: false, error: String(e?.message ?? 'failed') } }
  })
  post('/api/ops/plan/slot-test', async (b) => {
    const days = Array.isArray(b.days) ? b.days.map(String).filter((d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 14) : []
    if (!/^\d{2}:\d{2}$/.test(str(b.slot)) || !days.length || !/^[0-9a-f-]{36}$/i.test(str(b.subscriber_id))) return { ok: false, error: 'subscriber_id, slot HH:MM and days [YYYY-MM-DD] are required' }
    const cl = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null)
    return { ok: true, days: await slotTest({ subscriberId: str(b.subscriber_id), fromCluster: cl(b.from_cluster), toCluster: cl(b.to_cluster), slot: str(b.slot), days }) }
  })
  post('/api/ops/plan/team',      async (b) => {
    if (!/^[0-9a-f-]{36}$/i.test(str(b.subscriber_id))) return { ok: false, error: 'subscriber_id must be the customer id' }
    const t = await ensureDriverTeam(str(b.subscriber_id)); return t ? { ok: true, ...t } : { ok: false, error: 'customer not found or team set by ops' }
  })
  app.get('/api/ops/plan/day', async (c) => {
    const day = c.req.query('date') ?? ''
    if (!isDay(day)) return c.json({ ok: false, error: 'date=YYYY-MM-DD' }, 400)
    try { return c.json({ ok: true, day, rides: await dayBoard(day) }) }
    catch (e: any) { console.error('[ops] plan day failed:', e?.message); return c.json({ ok: false, error: 'server error' }, 500) }
  })

  app.get('/api/ops/rides', async (c) => {
    try {
      const rides = await opsListRides({
        date: c.req.query('date') ?? undefined,
        driver_id: /^[0-9a-f-]{36}$/i.test(c.req.query('driver_id') ?? '') ? c.req.query('driver_id') : undefined,
        subscriber_id: /^[0-9a-f-]{36}$/i.test(c.req.query('subscriber_id') ?? '') ? c.req.query('subscriber_id') : undefined,
      })
      return c.json({ ok: true, rides })
    } catch (e: any) { console.error('[ops] list rides failed:', e?.message); return c.json({ ok: false, error: 'server error' }, 500) }
  })

  app.get('/api/ops/plans/:ref', async (c) => {
    try {
      const p = await opsGetPlan(c.req.param('ref'))
      return p ? c.json({ ok: true, ...p }) : c.json({ ok: false, error: 'plan not found' }, 404)
    } catch (e: any) { console.error('[ops] get plan failed:', e?.message); return c.json({ ok: false, error: 'server error' }, 500) }
  })
}

// ============================================================
// GOZY — OPS API: drivers (add, edit, suspend, remove)
// Part of apps/api/src/web/opsRoutes.ts   (21 Nov 2026 — Command Center tasks 6.1 / 6.2 / 6.3, approved by AK)
//
// The Command Center Drivers page calls these through /api/ops/drivers/*.
//
//   • Add:      the driver row + his app login are made together. The login is the
//               one ops makes by hand today (Gozy_Driver_Onboarding_Process.md):
//               <phone digits>@drivers.gozy.ae, confirmed, and linked to the driver
//               by the EXACT account id that was just created — never by a guessable
//               value. If an account with that email already exists we refuse and
//               add nobody: an account we did not create is not linked.
//   • Password: made here, returned ONCE to the ops person who added the driver,
//               never stored and never logged by us.
//   • Edit:     a new phone moves the login to the new number.
//   • Suspend:  status 'suspended' (the app and the planner refuse a driver who is
//               not 'active') and his coming rides lose their driver, so the planner
//               / ops place them again. A ride under way blocks it.
//   • Remove:   as suspend, plus: the login is deleted, the phone is freed, and the
//               row stays (status 'removed') because his old rides point to it.
//
// The register (AK's Excel, 20 columns, all must be filled) is kept in
// drivers.register (jsonb, SQL 18). name / phone / vehicle_model / vehicle_plate
// stay in their own columns as before.
// ============================================================

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOGIN_DOMAIN = 'drivers.gozy.ae'          // fixed: the app builds the same address (Gozy_Driver_App_Backend_Handover.md)
const MAX_BATCH = 200
const OPEN_SQL = sql`('pending','scheduled','assigned','confirmed')`
const UNDER_WAY_SQL = sql`('active','activated','on_the_way','arrived','journey_started','waiting','back_in_car')`

function driverLog(name: string, payload: Record<string, unknown>, ok = true): void {
  try { trace.event({ stage: 'net', name: `driver_${name}`, ok, payload }) } catch { /* never blocks */ }
  console.log(`🚘 [drivers] ${name} ${ok ? '' : 'FAILED '}${JSON.stringify(payload).slice(0, 300)}`)
}

// ─── the register: 20 columns, all must be filled ────────────
export const REGISTER_KEYS = ['driver_id', 'name', 'nationality', 'phone', 'rta_permit_no', 'permit_expiry', 'licence_no', 'base_location', 'usual_areas',
  'licence_expiry', 'vehicle_make', 'color', 'vehicle_year', 'plate_no', 'plate_code', 'emirate', 'chassis_no', 'insurance_expiry', 'photo_received', 'uber_rating'] as const
export type RegisterKey = typeof REGISTER_KEYS[number]
export type RegisterRow = Record<RegisterKey, string>
const LABEL: Record<RegisterKey, string> = {
  driver_id: 'Driver ID', name: 'Driver full name', nationality: 'Nationality', phone: 'Driver Contact No', rta_permit_no: 'RTA driver permit card no.',
  permit_expiry: 'Permit expiry', licence_no: 'Driving licence no.', base_location: 'Driver base location', usual_areas: 'Usual Job Areas',
  licence_expiry: 'Licence expiry', vehicle_make: 'Vehicle Make', color: 'Color', vehicle_year: 'Vehicle Year', plate_no: 'Plate no.', plate_code: 'Plate code',
  emirate: 'Emirate', chassis_no: 'Vehicle permit / chassis no.', insurance_expiry: 'Insurance expiry', photo_received: 'Photo received', uber_rating: 'Uber Rating',
}
const DATE_KEYS: RegisterKey[] = ['permit_expiry', 'licence_expiry', 'insurance_expiry']

/** Same rule as gozy_norm_phone() and the driver app: 050 123 4567, +971 50 123 4567, 00971501234567 → 971501234567. '' = not a phone. */
export function normPhone(input: unknown): string {
  let d = String(input ?? '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (d.startsWith('0')) d = '971' + d.slice(1)
  return d.length >= 9 && d.length <= 15 ? d : ''
}
export const loginEmail = (digits: string): string => `${digits}@${LOGIN_DOMAIN}`

/** "AHMAD SINAN" / "ahmad sinan" → "Ahmad Sinan". A name already written in mixed letters is kept. */
export function niceName(input: unknown): string {
  const s = String(input ?? '').replace(/[\u00a0\s]+/g, ' ').trim()
  if (!s || (s !== s.toUpperCase() && s !== s.toLowerCase())) return s
  return s.toLowerCase().replace(/(^|[\s\-'])(\p{L})/gu, (_m, a, b) => a + b.toUpperCase())
}
const clean = (v: unknown): string => String(v ?? '').replace(/[\u00a0\s]+/g, ' ').trim()
const isYmd = (v: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(`${v}T00:00:00Z`).getTime()) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v)

/** One register row as the page sends it → a clean row, or the reason it is refused. */
export function checkRow(input: any): { ok: true; row: RegisterRow; phone: string } | { ok: false; error: string } {
  const row = {} as RegisterRow
  for (const k of REGISTER_KEYS) row[k] = clean(input?.[k])
  const empty = REGISTER_KEYS.filter(k => !row[k])
  if (empty.length) return { ok: false, error: `empty: ${empty.map(k => LABEL[k]).join(', ')}` }
  if (/\(example\)/i.test(row.driver_id)) return { ok: false, error: 'the example row is not a driver' }
  const phone = normPhone(row.phone)
  if (!phone) return { ok: false, error: `${LABEL.phone} is not a phone number` }
  for (const k of DATE_KEYS) if (!isYmd(row[k])) return { ok: false, error: `${LABEL[k]} is not a date` }
  const year = Number(row.vehicle_year)
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return { ok: false, error: `${LABEL.vehicle_year} is not a year` }
  const rating = Number(row.uber_rating)
  if (!isFinite(rating) || rating < 0 || rating > 5) return { ok: false, error: `${LABEL.uber_rating} must be 0 to 5` }
  const photo = row.photo_received.toLowerCase()
  if (photo !== 'yes' && photo !== 'no') return { ok: false, error: `${LABEL.photo_received} must be Yes or No` }
  row.photo_received = photo === 'yes' ? 'Yes' : 'No'
  row.name = niceName(row.name)
  row.plate_code = row.plate_code.toUpperCase()
  for (const k of REGISTER_KEYS) if (row[k].length > 120) return { ok: false, error: `${LABEL[k]} is too long` }
  return { ok: true, row, phone }
}
const plateOf = (r: RegisterRow): string => `${r.plate_code} ${r.plate_no}`.trim()
/** What goes into drivers.register: the columns that have no column of their own. */
function registerJson(r: RegisterRow): Record<string, string> {
  const { name: _n, phone: _p, vehicle_make: _v, ...rest } = r
  return rest
}

// ─── Supabase Auth, admin side (the server's own key; the browser never has it) ───
export interface LoginAdmin {
  create(email: string, password: string): Promise<{ id: string } | { error: string; exists?: boolean }>
  setEmail(userId: string, email: string): Promise<{ ok: true } | { error: string; exists?: boolean }>
  remove(userId: string): Promise<{ ok: true } | { error: string }>
}
export function supabaseLoginAdmin(fetchFn: typeof fetch = fetch): LoginAdmin | null {
  const base = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '')
  // Both keys the server may have, new one first. Supabase (docs, API keys): a NEW secret key (sb_secret_…) goes ONLY in
  // the apikey header — it is not a JWT, so "Authorization: Bearer sb_secret_…" is refused. The OLD service_role key
  // is a JWT and goes in both. If the server refuses one key (401 / 403), the other one is tried; a refused call
  // changed nothing, so trying again is safe.
  const keys = [...new Set([process.env.SUPABASE_SECRET_KEY, process.env.SUPABASE_SERVICE_ROLE_KEY].map(k => String(k ?? '').trim()).filter(Boolean))]
  if (!base || !keys.length) return null
  const headersFor = (key: string): Record<string, string> => (key.startsWith('eyJ')
    ? { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
    : { apikey: key, 'Content-Type': 'application/json' })
  const call = async (method: string, path: string, body?: unknown) => {
    let last = { status: 0, ok: false, j: null as any }
    for (const key of keys) {
      const r = await fetchFn(`${base}/auth/v1/admin/users${path}`, {
        method, headers: headersFor(key),
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      })
      let j: any = null
      try { j = await r.json() } catch { /* no body */ }
      last = { status: r.status, ok: r.ok, j }
      if (r.status !== 401 && r.status !== 403) break                  // only a refused KEY is tried again with the other key
    }
    return last
  }
  const said = (x: { j: any }) => `${String(x.j?.error_code ?? '')} ${String(x.j?.msg ?? x.j?.message ?? x.j?.error_description ?? '')}`
  const taken = (x: { status: number; j: any }) => /email_exists|user_already_exists|already (been )?registered|already exists/i.test(said(x))
  const weak = (x: { status: number; j: any }) => /weak_password|password/i.test(said(x)) && !taken(x)
  return {
    async create(email, password) {
      try {
        const x = await call('POST', '', { email, password, email_confirm: true })
        if (x.ok && UUID_RE.test(String(x.j?.id ?? ''))) return { id: String(x.j.id) }
        return { error: weak(x) ? 'the login service refused the password (password rules in Supabase → Authentication)' : `login not created (${x.status})`, exists: taken(x) }
      } catch (e: any) { return { error: `login service not reachable (${String(e?.name ?? 'error')})` } }
    },
    async setEmail(userId, email) {
      try {
        const x = await call('PUT', `/${userId}`, { email, email_confirm: true })
        return x.ok ? { ok: true } : { error: `login not changed (${x.status})`, exists: taken(x) }
      } catch (e: any) { return { error: `login service not reachable (${String(e?.name ?? 'error')})` } }
    },
    async remove(userId) {
      try {
        const x = await call('DELETE', `/${userId}`)
        return x.ok || x.status === 404 ? { ok: true } : { error: `login not deleted (${x.status})` }
      } catch (e: any) { return { error: `login service not reachable (${String(e?.name ?? 'error')})` } }
    },
  }
}

/** 9 characters that cannot be misread (no 0 O 1 l I), e.g. "K7mq-42xp": a capital, small letters, a digit and a "-",
 *  so it passes every password rule Supabase can be set to (length 8+, lower, upper, digit, symbol). */
export function newPassword(): string {
  const A = 'abcdefghjkmnpqrstuvwxyz', U = 'ABCDEFGHJKMNPQRSTUVWXYZ', D = '23456789', ALL = A + D
  for (;;) {
    let s = ''
    for (let i = 0; i < 7; i++) s += ALL[randomInt(ALL.length)]
    if (/[a-z]/.test(s) && /\d/.test(s)) { s = U[randomInt(U.length)] + s; return `${s.slice(0, 4)}-${s.slice(4)}` }
  }
}

// ─── the login: same two steps as the manual process (Gozy_Driver_Onboarding_Process.md) ───
/** An old login with this address that belongs to NOBODY (no driver except a removed one, not ops) is deleted so the
 *  address can be used again — e.g. a leftover test login, or the login of a driver who was removed earlier.
 *  A login that belongs to a driver or to ops is never touched. 'unknown' = the login list could not be read. */
async function freeOldLogin(email: string, admin: LoginAdmin): Promise<'freed' | 'in_use' | 'none' | 'unknown'> {
  let row: any
  try {
    row = rowsOf(await db.execute(sql`
      select u.id,
             exists (select 1 from drivers d where d.auth_user_id = u.id and coalesce(d.status, '') <> 'removed') as driver_login,
             exists (select 1 from ops_users o where o.auth_user_id = u.id) as ops_login
        from auth.users u where lower(u.email) = lower(${email}) limit 1`))[0]
  } catch { return 'unknown' }
  if (!row) return 'none'
  if (row.driver_login === true || row.driver_login === 't' || row.ops_login === true || row.ops_login === 't') return 'in_use'
  const gone = await admin.remove(String(row.id))
  if ('error' in gone) return 'unknown'
  await db.execute(sql`update drivers set auth_user_id = null where auth_user_id = ${String(row.id)}::uuid and status = 'removed'`).catch(() => {})
  return 'freed'
}

/** Step 2 of the manual process: AK's own SQL function link_driver_login(phone) — it finds the login by the address and
 *  the active driver by the phone, and links them. Then we CHECK that the driver is linked to exactly the login just made.
 *  Only where that function does not exist (a test database) the link is written directly. */
async function linkLogin(driverId: string, phone: string, loginId: string): Promise<{ ok: boolean; said: string }> {
  let said = ''
  try {
    const r = rowsOf(await db.execute(sql`select * from link_driver_login(${phone})`))[0]
    said = String(Object.values(r ?? {})[0] ?? '')
  } catch (e: any) {
    if (!/function .*link_driver_login.* does not exist/i.test(String(e?.message))) return { ok: false, said: String(e?.message ?? 'link failed') }
    await db.execute(sql`update drivers set auth_user_id = ${loginId}::uuid where id = ${driverId}::uuid and auth_user_id is null`)
    said = 'linked directly (no link_driver_login on this database)'
  }
  const now = rowsOf(await db.execute(sql`select auth_user_id from drivers where id = ${driverId}::uuid`))[0]
  return { ok: String(now?.auth_user_id ?? '') === loginId, said }
}

// ─── reading ─────────────────────────────────────────────────
interface DriverRow { id: string; name: string; phone: string | null; status: string; auth_user_id: string | null; register: Record<string, any> }
const NO_REGISTER = 'The drivers table has no register field yet — run SQL 18_cc_final.sql first.'
const missingColumn = (e: any): boolean => /column .*(register|auth_user_id).* does not exist/i.test(String(e?.message ?? ''))

async function allDrivers(): Promise<DriverRow[]> {
  return rowsOf(await db.execute(sql`select id, name, phone, coalesce(status, 'active') as status, auth_user_id, coalesce(register, '{}'::jsonb) as register from drivers`))
    .map((d: any) => ({ id: String(d.id), name: String(d.name ?? ''), phone: d.phone ?? null, status: String(d.status), auth_user_id: d.auth_user_id ? String(d.auth_user_id) : null, register: d.register ?? {} }))
}
const live = (d: DriverRow): boolean => d.status !== 'removed'

// ─── add (one or many) ───────────────────────────────────────
export interface AddAnswer {
  ok: boolean; error?: string; message?: string
  added?: { line: number; id: string; driver_id: string; name: string; phone: string; password: string }[]
  refused?: { line: number; driver_id: string; name: string; error: string }[]
}
/** rows: the register rows from the page (line = its row number on the page). Each row stands alone: a refused row never stops the others. */
export async function opsAddDrivers(input: unknown, by: string, admin: LoginAdmin | null = supabaseLoginAdmin()): Promise<AddAnswer> {
  const rows = Array.isArray(input) ? input : []
  if (!rows.length) return { ok: false, error: 'no drivers to add' }
  if (rows.length > MAX_BATCH) return { ok: false, error: `at most ${MAX_BATCH} drivers at once` }
  if (!admin) return { ok: false, error: 'The server cannot make app logins (SUPABASE_URL / key not set).' }
  let have: DriverRow[]
  try { have = (await allDrivers()).filter(live) } catch (e: any) { if (missingColumn(e)) return { ok: false, error: NO_REGISTER }; throw e }
  const phones = new Map<string, string>(), ids = new Map<string, string>()
  for (const d of have) {
    const p = normPhone(d.phone); if (p) phones.set(p, d.name)
    const x = clean(d.register?.driver_id).toUpperCase(); if (x) ids.set(x, d.name)
  }
  const added: NonNullable<AddAnswer['added']> = [], refused: NonNullable<AddAnswer['refused']> = []
  for (let i = 0; i < rows.length; i++) {
    const line = Number.isInteger(Number(rows[i]?.line)) ? Number(rows[i].line) : i + 1
    const c = checkRow(rows[i])
    const who = { line, driver_id: clean(rows[i]?.driver_id), name: niceName(rows[i]?.name) }
    if (!c.ok) { refused.push({ ...who, error: c.error }); continue }
    const r = c.row
    if (phones.has(c.phone)) { refused.push({ ...who, error: `same phone as ${phones.get(c.phone)}` }); continue }
    if (ids.has(r.driver_id.toUpperCase())) { refused.push({ ...who, error: `same Driver ID as ${ids.get(r.driver_id.toUpperCase())}` }); continue }
    // 1) the driver row, without a login yet
    let id = ''
    try {
      id = String(rowsOf(await db.execute(sql`
        insert into drivers (name, phone, vehicle_model, vehicle_plate, status, register)
        values (${r.name}, ${'+' + c.phone}, ${r.vehicle_make}, ${plateOf(r)}, 'active', ${JSON.stringify(registerJson(r))}::jsonb)
        returning id`))[0]?.id ?? '')
    } catch (e: any) {
      if (missingColumn(e)) return { ok: false, error: NO_REGISTER, added, refused }
      refused.push({ ...who, error: /duplicate|unique/i.test(String(e?.message)) ? 'this phone is already in the drivers table' : 'not saved' }); continue
    }
    if (!UUID_RE.test(id)) { refused.push({ ...who, error: 'not saved' }); continue }
    // 2) his login — always a NEW login (an old unused one with this address is cleared first); 3) linked with AK's own
    //    link_driver_login(), then checked: the driver must be linked to exactly the login just made
    const password = newPassword()
    let made = await admin.create(loginEmail(c.phone), password)
    let inUse = false
    if ('exists' in made && made.exists) {
      const f = await freeOldLogin(loginEmail(c.phone), admin)
      if (f === 'freed') made = await admin.create(loginEmail(c.phone), password)
      inUse = f === 'in_use'
    }
    let linked = false, said = ''
    if ('id' in made) {
      try { const l = await linkLogin(id, c.phone, made.id); linked = l.ok; said = l.said } catch (e: any) { linked = false; said = String(e?.message ?? '') }
      if (!linked) {
        await db.execute(sql`update drivers set auth_user_id = null where id = ${id}::uuid`).catch(() => {})
        await admin.remove(made.id)                                              // never leave a login that belongs to nobody
      }
    }
    if (!linked) {
      await db.execute(sql`delete from drivers where id = ${id}::uuid and auth_user_id is null`).catch(() => {})   // he has no rides yet
      refused.push({ ...who, error: 'id' in made ? `login made but not linked (${said || 'no answer'}) — nothing was kept, try again`
        : inUse ? 'this phone is already the app login of another driver or of ops'
        : made.exists ? 'an old app login with this phone could not be cleared — try again' : made.error })
      driverLog('add', { by, driver_id: r.driver_id, step: 'id' in made ? 'link' : 'login' }, false)
      continue
    }
    phones.set(c.phone, r.name); ids.set(r.driver_id.toUpperCase(), r.name)
    added.push({ line, id, driver_id: r.driver_id, name: r.name, phone: '+' + c.phone, password })
    driverLog('add', { by, id, driver_id: r.driver_id })                                // never the password
  }
  return { ok: added.length > 0 || refused.length === 0, message: `${added.length} added, ${refused.length} not added`, added, refused,
    ...(added.length === 0 && refused.length ? { error: refused.length === 1 ? refused[0].error : 'no driver was added' } : {}) }
}

// ─── edit ────────────────────────────────────────────────────
export async function opsUpdateDriver(driverId: string, input: unknown, by: string, admin: LoginAdmin | null = supabaseLoginAdmin()):
  Promise<{ ok: boolean; error?: string; message?: string; login_moved?: boolean }> {
  if (!UUID_RE.test(driverId)) return { ok: false, error: 'driver_id must be the driver id' }
  const c = checkRow(input)
  if (!c.ok) return { ok: false, error: c.error }
  let all: DriverRow[]
  try { all = await allDrivers() } catch (e: any) { if (missingColumn(e)) return { ok: false, error: NO_REGISTER }; throw e }
  const d = all.find(x => x.id === driverId)
  if (!d) return { ok: false, error: 'driver not found' }
  if (!live(d)) return { ok: false, error: 'this driver was removed' }
  const r = c.row
  const other = all.filter(x => live(x) && x.id !== driverId)
  const samePhone = other.find(x => normPhone(x.phone) === c.phone)
  if (samePhone) return { ok: false, error: `same phone as ${samePhone.name}` }
  const sameId = other.find(x => clean(x.register?.driver_id).toUpperCase() === r.driver_id.toUpperCase())
  if (sameId) return { ok: false, error: `same Driver ID as ${sameId.name}` }
  const phoneChanged = normPhone(d.phone) !== c.phone
  // the login first: if it cannot move, nothing changes and his old number still works
  if (phoneChanged && d.auth_user_id) {
    if (!admin) return { ok: false, error: 'The server cannot change app logins (SUPABASE_URL / key not set).' }
    let moved = await admin.setEmail(d.auth_user_id, loginEmail(c.phone))
    if ('error' in moved && moved.exists) {
      const f = await freeOldLogin(loginEmail(c.phone), admin)
      if (f === 'freed') moved = await admin.setEmail(d.auth_user_id, loginEmail(c.phone))
      else if (f === 'in_use') return { ok: false, error: 'the new phone is already the app login of another driver or of ops' }
    }
    if ('error' in moved) return { ok: false, error: moved.exists ? 'an old app login with the new phone could not be cleared — try again' : moved.error }
  }
  try {
    await db.execute(sql`update drivers set name = ${r.name}, phone = ${'+' + c.phone}, vehicle_model = ${r.vehicle_make}, vehicle_plate = ${plateOf(r)},
      register = coalesce(register, '{}'::jsonb) || ${JSON.stringify(registerJson(r))}::jsonb where id = ${driverId}::uuid`)
  } catch (e: any) {
    if (phoneChanged && d.auth_user_id && admin) await admin.setEmail(d.auth_user_id, loginEmail(normPhone(d.phone)))   // put the login back
    driverLog('update', { by, id: driverId }, false)
    return { ok: false, error: 'not saved' }
  }
  driverLog('update', { by, id: driverId, phone_changed: phoneChanged })
  return { ok: true, message: phoneChanged && d.auth_user_id ? 'saved — he now logs in with the new phone' : 'saved', login_moved: phoneChanged && !!d.auth_user_id }
}

// ─── suspend / activate / remove ─────────────────────────────
/** His coming rides lose their driver. Returns how many, and how many ops must place BY HAND:
 *  every non-commute ride (the engine does not ring a ride a second time), and the commute rides the planner leaves
 *  alone — today, and tomorrow once it is 17:00 in Dubai (the same rule as dayBelongsToEngine() in commutePlanner.ts). */
async function releaseRides(driverId: string): Promise<{ released: number; today: number }> {
  const rows = rowsOf(await db.execute(sql`
    update bookings set driver_id = null,
        status = case when status in ('assigned','confirmed') then 'scheduled' else status end,
        plan_reason = null, planned_at = now(), awaiting_driver_since = null, ops_alerted_at = null
      where driver_id = ${driverId}::uuid and scheduled_for > now() and status in ${OPEN_SQL}
      returning id, (coalesce(group_ref, '') not like 'RS%'
                     or (scheduled_for at time zone 'Asia/Dubai')::date <= (now() at time zone 'Asia/Dubai')::date
                     or ((scheduled_for at time zone 'Asia/Dubai')::date = (now() at time zone 'Asia/Dubai')::date + 1
                         and extract(hour from (now() at time zone 'Asia/Dubai')) >= 17)) as today`))
  if (rows.length) {
    const list = sql.join(rows.map((r: any) => sql`${String(r.id)}::uuid`), sql`, `)
    await db.execute(sql`update assignment_offers set status = 'superseded' where booking_id in (${list}) and status = 'pending'`).catch(() => {})
  }
  await db.execute(sql`update assignment_offers set status = 'superseded' where driver_id = ${driverId}::uuid and status = 'pending'`).catch(() => {})   // offers still ringing on his phone
  return { released: rows.length, today: rows.filter((r: any) => r.today === true || r.today === 't').length }
}

export async function opsDriverStatus(driverId: string, status: string, by: string, admin: LoginAdmin | null = supabaseLoginAdmin()):
  Promise<{ ok: boolean; error?: string; message?: string; released?: number; today?: number }> {
  if (!UUID_RE.test(driverId)) return { ok: false, error: 'driver_id must be the driver id' }
  if (!['active', 'suspended', 'removed'].includes(status)) return { ok: false, error: 'status must be active, suspended or removed' }
  let d: DriverRow | undefined
  try { d = (await allDrivers()).find(x => x.id === driverId) } catch (e: any) { if (missingColumn(e)) return { ok: false, error: NO_REGISTER }; throw e }
  if (!d) return { ok: false, error: 'driver not found' }
  if (!live(d)) return { ok: false, error: 'this driver was removed — add him again to bring him back' }
  if (d.status === status) return { ok: true, message: `already ${status}`, released: 0, today: 0 }

  if (status === 'active') {
    await db.execute(sql`update drivers set status = 'active' where id = ${driverId}::uuid`)
    driverLog('status', { by, id: driverId, to: 'active' })
    return { ok: true, message: 'active again — he gets rides and his app works', released: 0, today: 0 }
  }
  const busy = rowsOf(await db.execute(sql`select 1 from bookings where driver_id = ${driverId}::uuid and status in ${UNDER_WAY_SQL} limit 1`))
  if (busy.length) return { ok: false, error: 'he has a ride under way — try again when it is finished' }

  if (status === 'suspended') {
    await db.execute(sql`update drivers set status = 'suspended' where id = ${driverId}::uuid`)
    const rel = await releaseRides(driverId)
    driverLog('status', { by, id: driverId, to: 'suspended', ...rel })
    return { ok: true, message: `suspended — ${rel.released} coming ride${rel.released === 1 ? ' needs' : 's need'} another driver`, ...rel }
  }
  // removed: the row first (if the database refuses, nothing else happens), then his login
  const note = JSON.stringify({ removed_phone: d.phone ?? '', removed_at: new Date().toISOString(), removed_by: by })
  try {
    await db.execute(sql`update drivers set status = 'removed', phone = ${'removed:' + driverId},
      register = coalesce(register, '{}'::jsonb) || ${note}::jsonb where id = ${driverId}::uuid`)
  } catch (e: any) { driverLog('status', { by, id: driverId, to: 'removed', step: 'row' }, false); return { ok: false, error: 'not removed (the database refused)' } }
  let loginLeft = false
  if (d.auth_user_id) {
    const gone = admin ? await admin.remove(d.auth_user_id) : { error: 'no key' }
    if ('error' in gone) loginLeft = true                                       // he is refused everywhere anyway: a driver who is not 'active' cannot use the app
    else await db.execute(sql`update drivers set auth_user_id = null where id = ${driverId}::uuid`)
  }
  await db.execute(sql`delete from driver_devices where driver_id = ${driverId}::uuid`).catch(() => {})
  const rel = await releaseRides(driverId)
  driverLog('status', { by, id: driverId, to: 'removed', login_left: loginLeft, ...rel }, !loginLeft)
  return { ok: true, message: `removed — ${rel.released} coming ride${rel.released === 1 ? ' needs' : 's need'} another driver`
    + (loginLeft ? '. His app login could not be deleted — delete it in Supabase → Authentication (it no longer works).' : ''), ...rel }
}

// ============================================================
// GOZY — the WhatsApp number that gets the ops alerts, changeable from the Command Center
// Part of apps/api/src/web/opsRoutes.ts   (21 Nov 2026 — Command Center task 8.1, approved by AK)
//
// Until now the number lived only in the server configuration
// (OPS_WHATSAPP_NUMBER). Every sender reads that variable at the moment it
// sends (opsAlert.ts, dispatch/scheduler.ts, dispatch/driver-assigner.ts), so
// nothing in those files changes: the number ops saved (gozy_settings
// 'ops_whatsapp_number') is simply copied into that variable — when the server
// starts, once a minute, and at once when ops save a new one.
// No saved number (or an empty one) → the number from the server configuration,
// exactly as before.
// ============================================================

const OPS_NUMBER_KEY = 'ops_whatsapp_number'
const startNumber = process.env.OPS_WHATSAPP_NUMBER                                                    // exactly what the server was opsNumberStarted with (may be unset)
const fromServer = String(startNumber || process.env.OPS_WHATSAPP || '').trim()                        // the number that was in force at start
/** Written the way the server configuration writes it (with or without the +), so every reader sees the form it knows. */
const shape = (digits: string): string => (fromServer.startsWith('+') ? `+${digits}` : digits)

/** +971 50 123 4567, 050 123 4567, 00971501234567 → 971501234567. '' = not a phone number. */
export function normOpsNumber(input: unknown): string {
  let d = String(input ?? '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (d.startsWith('0')) d = '971' + d.slice(1)
  return d.length >= 9 && d.length <= 15 ? d : ''
}

/** Reads the saved number and puts the number in force where every sender looks. Returns it. Never throws. */
export async function applyOpsNumber(): Promise<{ phone: string; source: 'settings' | 'server' | 'none' }> {
  let saved = ''
  try { saved = normOpsNumber(rowsOf(await db.execute(sql`select value from gozy_settings where key = ${OPS_NUMBER_KEY}`))[0]?.value) }
  catch { return currentOpsNumber() }                                    // settings not readable → leave things as they are
  if (saved) process.env.OPS_WHATSAPP_NUMBER = shape(saved)
  else if (startNumber === undefined) delete process.env.OPS_WHATSAPP_NUMBER       // nothing saved → exactly as the server was opsNumberStarted
  else process.env.OPS_WHATSAPP_NUMBER = startNumber
  return { phone: saved || normOpsNumber(fromServer) || fromServer, source: saved ? 'settings' : fromServer ? 'server' : 'none' }
}

/** The number in force right now (no database read). */
export function currentOpsNumber(): { phone: string; source: 'settings' | 'server' | 'none' } {
  const now = String(process.env.OPS_WHATSAPP_NUMBER || process.env.OPS_WHATSAPP || '').trim()
  if (!now) return { phone: '', source: 'none' }
  return { phone: normOpsNumber(now) || now, source: normOpsNumber(now) === normOpsNumber(fromServer) && !!fromServer ? 'server' : 'settings' }
}

/** Ops save a new number in the Command Center. In force at once on this server, within a minute on the others. */
export async function saveOpsNumber(input: unknown, by: string): Promise<{ ok: boolean; error?: string; message?: string; phone?: string; source?: string }> {
  const phone = normOpsNumber(input)
  if (!phone) return { ok: false, error: 'That is not a phone number. Write it like +971 50 123 4567.' }
  try {
    await db.execute(sql`insert into gozy_settings (key, value, note) values (${OPS_NUMBER_KEY}, ${phone}, 'WhatsApp number that gets the ops alerts (digits). Set in the Command Center → Settings.')
      on conflict (key) do update set value = excluded.value, updated_at = now()`)
  } catch (e: any) {
    console.error('[opsNumber] not saved:', e?.message)
    return { ok: false, error: 'Not saved (the settings could not be written).' }
  }
  const now = await applyOpsNumber()
  try { trace.event({ stage: 'net', name: 'ops_number_changed', payload: { by, ends_with: phone.slice(-4) } }) } catch { /* never blocks */ }
  console.log(`🔔 [opsNumber] changed by ${by} → …${phone.slice(-4)}`)
  return { ok: now.phone === phone, phone: now.phone, source: now.source, message: `Alerts now go to +${phone}`, ...(now.phone === phone ? {} : { error: 'Saved, but not in force yet — try again in a minute.' }) }
}

let opsNumberStarted = false
/** Start once: apply now, then every minute (so a second server follows a change made on the first). */
export function startOpsNumberRefresh(): void {
  if (opsNumberStarted) return
  opsNumberStarted = true
  void applyOpsNumber()
  setInterval(() => { void applyOpsNumber() }, 60_000).unref?.()
}
