// ============================================================
// GOZY BUSINESS — LOGIN FOR PORTAL, COMMAND CENTER AND DRIVER APP
// File: apps/api/src/business/auth.ts
//
// One way for everyone, no passwords:
//   POST /api/auth/code    { kind, login }        → 6-digit code by WhatsApp (phone) or email
//   POST /api/auth/verify  { kind, login, code }  → { token, name, ... }
// kind = admin (company Admin: work email or WhatsApp) · ops (Gozy team: email) · driver (phone)
// TEST server (GOZY_ENV=test, no email sender): the code is also returned as `testCode` so the
// whole process can be tested without real email / SMS — same as activation (AK, 6 Dec).
// Code: 10 min, 3 wrong tries → a new code is needed. Session token: signed, 30 days.
// ============================================================

import { createHash, createHmac, randomInt, timingSafeEqual } from 'crypto'
import type { Context, Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { sendText } from '../tripChat/send'
import { sendEmail, emailIsSetUp } from './email'
import { normalisePhone } from './whoIsWriting'
import { trace } from '../trace'

export type LoginKind = 'admin' | 'ops' | 'driver'
export interface Session { kind: LoginKind; id: string; name: string; companyId?: string; exp: number }

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const CODE_MIN = 10, MAX_WRONG = 3, SESSION_DAYS = 30
const isTest = () => (process.env.GOZY_ENV ?? '').toLowerCase() === 'test'

function secret(): string {
  const s = process.env.AUTH_SECRET || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!s && !isTest() && process.env.NODE_ENV === 'production') throw new Error('AUTH_SECRET missing')
  return createHash('sha256').update(`gozy-business-session:${s || 'local-dev-only'}`).digest('hex')
}
const b64 = (s: string) => Buffer.from(s).toString('base64url')
const hashCode = (id: string, code: string) => createHash('sha256').update(`${id}:${code}`).digest('hex')

export function signSession(s: Omit<Session, 'exp'>, days = SESSION_DAYS): string {
  const body = b64(JSON.stringify({ ...s, exp: Date.now() + days * 86400_000 }))
  return `gz.${body}.${createHmac('sha256', secret()).update(body).digest('base64url')}`
}
export function readSession(token: string | null | undefined): Session | null {
  const m = /^gz\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(token ?? ''))
  if (!m) return null
  const want = createHmac('sha256', secret()).update(m[1]).digest()
  const got = Buffer.from(m[2], 'base64url')
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null
  try {
    const s = JSON.parse(Buffer.from(m[1], 'base64url').toString()) as Session
    return s.exp > Date.now() ? s : null
  } catch { return null }
}
export function bearer(c: Context): string | null {
  return /^Bearer\s+(\S+)$/.exec(String(c.req.header('Authorization') ?? '').trim())?.[1] ?? null
}
/** The logged-in session of this kind, or null. */
export async function sessionOf(c: Context, kind: LoginKind): Promise<Session | null> {
  const s = readSession(bearer(c))
  if (!s || s.kind !== kind) return null
  // still allowed? (blocked / archived since the login → out)
  const ok = kind === 'admin'
    ? rowsOf(await db.execute(sql`select 1 from users u join companies c on c.id = u.company_id
        where u.id = ${s.id}::uuid and u.role = 'admin' and u.status = 'active' and c.status = 'active'`)).length
    : kind === 'ops'
      ? rowsOf(await db.execute(sql`select 1 from ops_people where id = ${s.id}::uuid and status = 'active'`)).length
      : rowsOf(await db.execute(sql`select 1 from drivers where id = ${s.id}::uuid and coalesce(status, 'active') = 'active'`)).length
  return ok ? s : null
}

interface Subject { id: string; name: string; phone: string | null; email: string | null; companyId?: string }

async function findSubject(kind: LoginKind, login: string): Promise<Subject | null> {
  const l = login.trim()
  const isEmail = l.includes('@')
  const phone = normalisePhone(l)
  if (kind === 'admin') {
    const r = rowsOf(await db.execute(sql`
      select u.id, u.full_name as name, u.whatsapp, u.work_email, u.company_id from users u join companies c on c.id = u.company_id
       where u.role = 'admin' and u.status = 'active' and c.status = 'active'
         and (${isEmail} and lower(u.work_email) = lower(${l}) or (not ${isEmail} and regexp_replace(coalesce(u.whatsapp,''), '\\D', '', 'g') = ${phone}))
       limit 1`))[0]
    return r ? { id: r.id, name: r.name, phone: r.whatsapp, email: r.work_email, companyId: r.company_id } : null
  }
  if (kind === 'ops') {
    const r = rowsOf(await db.execute(sql`select id, name, phone, email from ops_people where status = 'active'
      and (lower(email) = lower(${l}) or (${!isEmail} and regexp_replace(coalesce(phone,''), '\\D', '', 'g') = ${phone})) limit 1`))[0]
    return r ? { id: r.id, name: r.name, phone: r.phone, email: r.email } : null
  }
  if (!phone) return null
  const r = rowsOf(await db.execute(sql`select id, name, phone from drivers where coalesce(status, 'active') = 'active'
    and regexp_replace(coalesce(phone,''), '\\D', '', 'g') = ${phone} limit 1`))[0]
  return r ? { id: r.id, name: r.name, phone: r.phone, email: null } : null
}

export async function requestCode(kind: LoginKind, login: string): Promise<{ sent: boolean; testCode?: string }> {
  const s = await findSubject(kind, login)
  if (!s) { trace.event({ stage: 'net', name: 'login_code_unknown', ok: false, payload: { kind } }); return { sent: true } }   // same answer: no account probing
  // max 5 codes per 15 min per login: with 3 tries per code, guessing is never practical
  const recent = Number(rowsOf(await db.execute(sql`select count(*)::int as n from login_codes
    where kind = ${kind} and subject_id = ${s.id}::uuid and created_at > now() - interval '15 minutes'`))[0]?.n ?? 0)
  if (recent >= 5) { trace.event({ stage: 'net', name: 'login_code_limit', ok: false, payload: { kind } }); return { sent: true } }
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
  await db.execute(sql`insert into login_codes (kind, subject_id, code_hash, expires_at)
    values (${kind}, ${s.id}::uuid, ${hashCode(s.id, code)}, now() + make_interval(mins => ${CODE_MIN}))`)
  const text = `Your Gozy login code is ${code}. It is valid for ${CODE_MIN} minutes. Never share it.`
  let delivered = false
  try {
    if (login.includes('@') && s.email) delivered = await sendEmail(s.email, 'Your Gozy login code', text)
    else if (s.phone) { await sendText(normalisePhone(s.phone), text); delivered = true }
  } catch (e: any) { console.warn('[auth] code not delivered:', e?.message) }
  trace.event({ stage: 'net', name: 'login_code', payload: { kind, delivered } })
  return isTest() ? { sent: true, testCode: code } : { sent: true }
}

export async function verifyCode(kind: LoginKind, login: string, code: string): Promise<{ token: string; session: Session } | { error: string }> {
  const s = await findSubject(kind, login)
  const bad = { error: 'That code is not right or has expired. Please ask for a new one.' }
  if (!s || !/^\d{6}$/.test(code.trim())) return bad
  const row = rowsOf(await db.execute(sql`select id, code_hash, wrong_tries from login_codes
    where kind = ${kind} and subject_id = ${s.id}::uuid and used_at is null and expires_at > now() order by created_at desc limit 1`))[0]
  if (!row || row.wrong_tries >= MAX_WRONG) return bad
  if (row.code_hash !== hashCode(s.id, code.trim())) {
    await db.execute(sql`update login_codes set wrong_tries = wrong_tries + 1 where id = ${row.id}::uuid`)
    return bad
  }
  await db.execute(sql`update login_codes set used_at = now() where id = ${row.id}::uuid`)
  const sess = { kind, id: s.id, name: s.name, companyId: s.companyId }
  const token = signSession(sess)
  return { token, session: readSession(token)! }
}

export function registerAuthRoutes(app: Hono): void {
  const KINDS = new Set(['admin', 'ops', 'driver'])
  app.post('/api/auth/code', async c => {
    const b: any = await c.req.json().catch(() => ({}))
    if (!KINDS.has(b?.kind) || !String(b?.login ?? '').trim()) return c.json({ error: 'Please enter your email or phone.' }, 400)
    const r = await requestCode(b.kind, String(b.login))
    return c.json({ ...r, message: 'If this login is registered, a 6-digit code is on its way.' })
  })
  app.post('/api/auth/verify', async c => {
    const b: any = await c.req.json().catch(() => ({}))
    if (!KINDS.has(b?.kind)) return c.json({ error: 'Unknown login type.' }, 400)
    const r = await verifyCode(b.kind, String(b.login ?? ''), String(b.code ?? ''))
    if ('error' in r) return c.json(r, 401)
    return c.json({ token: r.token, kind: r.session.kind, name: r.session.name })
  })
  void emailIsSetUp
}

export const _test = { findSubject, hashCode }
