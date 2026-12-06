// ============================================================
// GOZY BUSINESS — PORTAL DATA: PEOPLE   (Build plan 1.5, 6 Dec 2026)
// File: apps/api/src/business/portalPeople.ts
//
// What the customer portal's People page uses. Every call needs the Admin's portal login:
//   header  Authorization: Bearer <Supabase login token>
// The token → Supabase user → users.login_id → an ACTIVE ADMIN → that company only.
//
//   GET    /api/portal/me                        who is logged in + company
//   GET    /api/portal/offices                   company offices (for the base-office choice)
//   GET    /api/portal/people                    everyone in the company (+ access)
//   POST   /api/portal/people                    add one person (status: invited)
//   PATCH  /api/portal/people/:gozyId            edit details / access / block / unblock / remove
//   GET    /api/portal/people/template.xlsx      the Excel template to fill
//   POST   /api/portal/people/upload             upload the filled Excel (multipart "file") → result per row
//   GET    /api/portal/company/qr.png            the company QR (WhatsApp "Hi Gozy, activate · DC950")
//   GET    /api/portal/company/activation-email  ready email text to send to everyone
//
// Nothing here sends WhatsApp or email: people activate through the company QR (1.3).
// ============================================================

import type { Hono, Context } from 'hono'
import { cors } from 'hono/cors'
import { readSession } from './auth'
import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import ExcelJS from 'exceljs'
import QRCode from 'qrcode'
import { normalisePhone } from './whoIsWriting'

const ORIGINS = (process.env.PORTAL_ORIGINS ?? 'http://localhost:5173')
  .split(',').map(s => s.trim()).filter(Boolean)
const WA_NUMBER = (process.env.GOZY_WA_NUMBER ?? '971556520110').replace(/\D/g, '')

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const one = async (q: any): Promise<any | null> => rowsOf(await db.execute(q))[0] ?? null

// ── who is logged in ────────────────────────────────────────
export interface Admin { userId: string; gozyId: string; name: string; companyId: string; accountId: string; companyName: string }
const cache = new Map<string, { until: number; admin: Admin | null }>()

export async function portalAdmin(c: Context): Promise<Admin | null> {
  const m = /^Bearer\s+([A-Za-z0-9._~+/=-]{20,4096})$/.exec(String(c.req.header('Authorization') ?? '').trim())
  if (!m) return null
  const token = m[1]
  // Gozy login (business/auth.ts): email / WhatsApp + code → signed session
  const own = readSession(token)
  if (own) {
    if (own.kind !== 'admin') return null
    const a = await one(sql`
      select us.id, us.gozy_id, us.full_name, c.id as company_id, c.account_id, c.name as company_name
        from public.users us join public.companies c on c.id = us.company_id
       where us.id = ${own.id}::uuid and us.role = 'admin' and us.status = 'active' and c.status = 'active' limit 1`)
    return a ? { userId: a.id, gozyId: a.gozy_id, name: a.full_name, companyId: a.company_id, accountId: a.account_id, companyName: a.company_name } : null
  }
  const hit = cache.get(token)
  if (hit && hit.until > Date.now()) return hit.admin
  const base = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '')
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key) return null
  let admin: Admin | null = null
  try {
    const r = await fetch(`${base}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000) })
    const u: any = r.ok ? await r.json() : null
    if (u?.id && /^[0-9a-f-]{36}$/i.test(String(u.id))) {
      const a = await one(sql`
        select us.id, us.gozy_id, us.full_name, c.id as company_id, c.account_id, c.name as company_name
        from public.users us join public.companies c on c.id = us.company_id
        where us.login_id = ${String(u.id)}::uuid and us.role = 'admin' and us.status = 'active' and c.status = 'active'
        limit 1`)
      if (a) admin = { userId: a.id, gozyId: a.gozy_id, name: a.full_name, companyId: a.company_id, accountId: a.account_id, companyName: a.company_name }
    }
  } catch (e: any) { console.warn('[portal] login check failed:', e?.message); return null }
  if (cache.size > 500) cache.clear()
  cache.set(token, { until: Date.now() + (admin ? 60_000 : 10_000), admin })
  return admin
}

// ── people: read ────────────────────────────────────────────
async function listPeople(companyId: string) {
  return rowsOf(await db.execute(sql`
    select u.gozy_id, u.given_name, u.family_name, u.full_name, u.gender, u.role, u.status,
           u.work_email, u.whatsapp, u.job_title, u.employee_no, u.invited_via, u.activated_at, u.created_at,
           cp.code as base_office_code, cp.label as base_office,
           a.work_trips, a.personal_trips, a.days, a.hours_from::text as hours_from, a.hours_to::text as hours_to,
           a.places_scope, a.vehicle_type, a.dedicated_car, a.book_for_others, a.many_cars, a.routines,
           g.token_limit as guest_tokens, g.valid_from as guest_from, g.valid_to as guest_to
    from public.users u
    left join public.company_places cp on cp.id = u.base_office_id
    left join public.access_profiles a on a.user_id = u.id
    left join lateral (select token_limit, valid_from, valid_to from public.guest_grants
                       where user_id = u.id and status = 'active' order by created_at desc limit 1) g on true
    where u.company_id = ${companyId} and u.status <> 'archived'
    order by u.status = 'active' desc, u.given_name nulls last, u.family_name`))
}

// ── people: write (one checker for the form AND every Excel row) ──
const ROLES = ['admin', 'executive', 'user', 'guest']
const GENDERS = ['male', 'female']
const VEHICLES = ['executive_only', 'executive_first', 'team_only', 'any']
const SCOPES = ['any', 'company_places']
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}$/i
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/

interface PersonInput {
  givenName?: string; familyName?: string; gender?: string; workEmail?: string; whatsapp?: string
  role?: string; baseOffice?: string; jobTitle?: string; employeeNo?: string
  access?: Partial<{ workTrips: boolean; personalTrips: boolean; days: number[]; hoursFrom: string | null; hoursTo: string | null
                     placesScope: string; vehicleType: string; dedicatedCar: boolean; bookForOthers: boolean; manyCars: boolean; routines: boolean }>
  guest?: { tokens?: number | null; from?: string; to?: string | null }
}

/** Checks + normalises. full = adding a new person (name, email, role required). Returns errors in plain words. */
async function checkPerson(companyId: string, p: PersonInput, full: boolean, selfGozyId?: string) {
  const errors: string[] = []
  const out: Record<string, any> = {}
  const str = (v: any) => (v === undefined || v === null ? undefined : String(v).trim())
  const given = str(p.givenName), family = str(p.familyName)
  if (full && !given) errors.push('Given name is missing')
  if (given !== undefined) out.given_name = given || null
  if (family !== undefined) out.family_name = family || null
  const gender = str(p.gender)?.toLowerCase()
  if (gender) { if (GENDERS.includes(gender)) out.gender = gender; else errors.push('Gender must be male or female') }
  const email = str(p.workEmail)?.toLowerCase()
  if (full && !email) errors.push('Work email is missing')
  if (email !== undefined) {
    if (email && !EMAIL_RE.test(email)) errors.push(`Work email "${email}" is not valid`)
    else if (email) {
      const dup = await one(sql`select gozy_id from public.users where company_id = ${companyId} and status <> 'archived'
                               and lower(work_email) = ${email} and gozy_id is distinct from ${selfGozyId ?? null} limit 1`)
      if (dup) errors.push(`Work email ${email} is already used by ${dup.gozy_id}`)
      else out.work_email = email
    }
  }
  const wa = str(p.whatsapp)
  if (wa !== undefined) {
    if (!wa) out.whatsapp = null
    else {
      const digits = normalisePhone(wa)
      if (digits.length < 8 || digits.length > 15) errors.push(`WhatsApp "${wa}" is not a valid number`)
      else {
        const dup = await one(sql`select gozy_id from public.users where status <> 'archived'
                                 and regexp_replace(coalesce(whatsapp, ''), '\\D', '', 'g') = ${digits}
                                 and gozy_id is distinct from ${selfGozyId ?? null} limit 1`)
        if (dup) errors.push(`WhatsApp ${wa} is already used by another Gozy account`)
        else out.whatsapp = '+' + digits
      }
    }
  }
  const role = str(p.role)?.toLowerCase()
  if (full && !role) out.role = 'user'
  if (role) { if (ROLES.includes(role)) out.role = role; else errors.push(`Role must be one of: ${ROLES.join(', ')}`) }
  const office = str(p.baseOffice)
  if (office) {
    const o = await one(sql`select id from public.company_places where company_id = ${companyId} and kind = 'office' and status = 'active'
                           and (upper(code) = upper(${office}) or lower(label) = lower(${office})) limit 1`)
    if (o) out.base_office_id = o.id; else errors.push(`Base office "${office}" not found (use the office code, e.g. DC950-O01, or its name)`)
  }
  if (p.jobTitle !== undefined) out.job_title = str(p.jobTitle) || null
  if (p.employeeNo !== undefined) out.employee_no = str(p.employeeNo) || null

  const acc: Record<string, any> = {}
  const a = p.access ?? {}
  for (const [k, col] of [['workTrips', 'work_trips'], ['personalTrips', 'personal_trips'], ['dedicatedCar', 'dedicated_car'],
                          ['bookForOthers', 'book_for_others'], ['manyCars', 'many_cars'], ['routines', 'routines']] as const) {
    if ((a as any)[k] !== undefined) acc[col] = !!(a as any)[k]
  }
  if (a.days !== undefined) {
    const d = (a.days ?? []).map(Number)
    if (!d.length || d.some(x => !(x >= 1 && x <= 7))) errors.push('Days must be 1 (Mon) … 7 (Sun)'); else acc.days = [...new Set(d)].sort()
  }
  for (const [k, col] of [['hoursFrom', 'hours_from'], ['hoursTo', 'hours_to']] as const) {
    const v = (a as any)[k]
    if (v !== undefined) { if (v === null || v === '') acc[col] = null; else if (TIME_RE.test(String(v))) acc[col] = String(v); else errors.push(`${k} must be HH:MM`) }
  }
  if (('hours_from' in acc) !== ('hours_to' in acc) || (acc.hours_from == null) !== (acc.hours_to == null)) {
    if ('hours_from' in acc || 'hours_to' in acc) errors.push('Give both hours (from and to), or none for 24/7')
  }
  if (a.placesScope !== undefined) { if (SCOPES.includes(String(a.placesScope))) acc.places_scope = a.placesScope; else errors.push('Places must be any or company_places') }
  if (a.vehicleType !== undefined) { if (VEHICLES.includes(String(a.vehicleType))) acc.vehicle_type = a.vehicleType; else errors.push(`Car type must be one of: ${VEHICLES.join(', ')}`) }
  return { errors, user: out, access: acc }
}

async function writeAccess(userId: string, acc: Record<string, any>, by: string) {
  const keys = Object.keys(acc)
  if (!keys.length) return
  await db.execute(sql`insert into public.access_profiles (user_id) values (${userId}) on conflict do nothing`)
  const sets = keys.map(k => k === 'days'
    ? sql`days = ${`{${(acc.days as number[]).join(',')}}`}::int[]`
    : sql`${sql.raw(k)} = ${acc[k]}`)
  await db.execute(sql`update public.access_profiles set ${sql.join(sets, sql`, `)}, updated_at = now(), updated_by_user_id = ${by} where user_id = ${userId}`)
}

async function writeGuest(companyId: string, userId: string, g: PersonInput['guest'], by: string) {
  if (!g) return
  await db.execute(sql`update public.guest_grants set status = 'ended' where user_id = ${userId} and status = 'active'`)
  await db.execute(sql`insert into public.guest_grants (user_id, company_id, token_limit, valid_from, valid_to, granted_by_user_id)
    values (${userId}, ${companyId}, ${g.tokens ?? null}, ${g.from ?? null}::date, ${g.to ?? null}::date, ${by})`)
}

async function addPerson(admin: Admin, p: PersonInput, via: 'list' = 'list') {
  const chk = await checkPerson(admin.companyId, p, true)
  if (chk.errors.length) return { ok: false as const, errors: chk.errors }
  const u = chk.user
  const created = await one(sql`
    insert into public.users (company_id, role, given_name, family_name, gender, work_email, whatsapp, job_title, employee_no,
                              base_office_id, status, invited_via, invited_by_user_id)
    values (${admin.companyId}, ${u.role ?? 'user'}, ${u.given_name ?? null}, ${u.family_name ?? null}, ${u.gender ?? null},
            ${u.work_email ?? null}, ${u.whatsapp ?? null}, ${u.job_title ?? null}, ${u.employee_no ?? null},
            ${u.base_office_id ?? null}, 'invited', ${via}, ${admin.userId})
    returning id, gozy_id`)
  await writeAccess(created.id, chk.access, admin.userId)
  if ((u.role ?? 'user') === 'guest') await writeGuest(admin.companyId, created.id, p.guest ?? {}, admin.userId)
  return { ok: true as const, gozyId: created.gozy_id as string }
}

async function editPerson(admin: Admin, gozyId: string, p: PersonInput & { status?: string }) {
  const cur = await one(sql`select id, role, status from public.users where gozy_id = ${gozyId} and company_id = ${admin.companyId} and status <> 'archived'`)
  if (!cur) return { ok: false as const, status: 404, errors: ['Person not found'] }
  const chk = await checkPerson(admin.companyId, p, false, gozyId)
  const st = p.status === undefined ? undefined : String(p.status).toLowerCase()
  // block / unblock / remove. Never delete: remove = archived. An invited person stays invited when "unblocked".
  if (st !== undefined) {
    if (!['blocked', 'active', 'archived'].includes(st)) chk.errors.push('Status must be blocked, active or archived')
    else if (cur.id === admin.userId && st !== 'active') chk.errors.push('You cannot block or remove yourself')
  }
  if (chk.errors.length) return { ok: false as const, status: 400, errors: chk.errors }
  const u: Record<string, any> = { ...chk.user }
  if (st === 'blocked' || st === 'archived') u.status = st
  if (st === 'active' && cur.status === 'blocked') {
    const was = await one(sql`select activated_at from public.users where id = ${cur.id}`)
    u.status = was?.activated_at ? 'active' : 'invited'
  }
  const keys = Object.keys(u)
  if (keys.length) {
    await db.execute(sql`update public.users set ${sql.join(keys.map(k => sql`${sql.raw(k)} = ${u[k]}`), sql`, `)} where id = ${cur.id}`)
  }
  await writeAccess(cur.id, chk.access, admin.userId)
  if (p.guest && (u.role ?? cur.role) === 'guest') await writeGuest(admin.companyId, cur.id, p.guest, admin.userId)
  return { ok: true as const }
}

// ── Excel ───────────────────────────────────────────────────
const COLS = ['Given name', 'Family name', 'Gender', 'Work email', 'WhatsApp', 'Role', 'Base office', 'Job title', 'Employee no']

async function templateXlsx(companyId: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('People')
  ws.addRow(COLS)
  ws.getRow(1).font = { bold: true }
  ws.addRow(['Ravi', 'Kumar', 'male', 'ravi@company.com', '+971501234567', 'user', 'DC950-O01', 'Sales Manager', '1042'])
  ws.getRow(2).font = { italic: true, color: { argb: 'FF888888' } }
  ws.columns.forEach(c => { c.width = 20 })
  const offices = rowsOf(await db.execute(sql`select code, label from public.company_places
    where company_id = ${companyId} and kind = 'office' and status = 'active' order by code`))
  const help = wb.addWorksheet('Help')
  help.addRow(['Row 2 on "People" is an example — replace it.'])
  help.addRow(['Required: Given name, Work email. Gender: male / female. Role: user / executive / admin / guest (empty = user).'])
  help.addRow(['Base office: one of the codes below (or its name).'])
  help.addRow([])
  help.addRow(['Office code', 'Office'])
  for (const o of offices) help.addRow([o.code, o.label])
  help.getColumn(1).width = 22; help.getColumn(2).width = 40
  return Buffer.from(await wb.xlsx.writeBuffer())
}

function cellText(v: any): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return String(v.text ?? v.result ?? (Array.isArray(v.richText) ? v.richText.map((t: any) => t.text).join('') : '') ?? '').trim()
  return String(v).trim()
}

async function uploadXlsx(admin: Admin, buf: Buffer) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as any)
  const ws = wb.worksheets[0]
  if (!ws) return { added: 0, failed: 0, rows: [] as any[] }
  const head = (ws.getRow(1).values as any[]).map(cellText).map(s => s.toLowerCase())
  const idx = (name: string) => head.indexOf(name.toLowerCase())
  const results: any[] = []
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const get = (name: string) => { const i = idx(name); return i > 0 ? cellText(row.getCell(i).value) : '' }
    const p: PersonInput = {
      givenName: get('Given name'), familyName: get('Family name'), gender: get('Gender'), workEmail: get('Work email'),
      whatsapp: get('WhatsApp'), role: get('Role') || 'user', baseOffice: get('Base office'), jobTitle: get('Job title'), employeeNo: get('Employee no'),
    }
    if (!Object.values(p).some(v => v && v !== 'user')) continue                                  // empty row
    if (p.workEmail?.toLowerCase() === 'ravi@company.com') continue                               // the template example
    const res = await addPerson(admin, p)
    results.push({ row: r, name: [p.givenName, p.familyName].filter(Boolean).join(' '), email: p.workEmail,
                   ...(res.ok ? { result: 'added', gozyId: res.gozyId } : { result: 'not added', errors: res.errors }) })
  }
  return { added: results.filter(x => x.result === 'added').length, failed: results.filter(x => x.result !== 'added').length, rows: results }
}

// ── company QR + activation email ───────────────────────────
const qrLink = (accountId: string) => `https://wa.me/${WA_NUMBER}?text=${encodeURIComponent(`Hi Gozy, activate · ${accountId}`)}`

function activationEmail(a: Admin) {
  return {
    subject: `${a.companyName} now uses Gozy for work trips`,
    text: [
      'Hi everyone,', '',
      `${a.companyName} now uses Gozy for work trips — just write on WhatsApp what you need, like to your own driver.`, '',
      'To start (1 minute):',
      '1. Scan the QR code below with your phone (or tap the link).',
      '2. WhatsApp opens with a ready message — send it.',
      '3. Share your work email and type the code Gozy emails you.', '',
      `Link: ${qrLink(a.accountId)}`, '',
      'Thank you',
    ].join('\n'),
    whatsappLink: qrLink(a.accountId),
  }
}

// ── routes ───────────────────────────────────────────────────
export function registerPortalPeopleRoutes(app: Hono): void {
  app.use('/api/portal/*', cors({ origin: ORIGINS, allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'], allowHeaders: ['Authorization', 'Content-Type'], maxAge: 600 }))

  const guard = async (c: Context): Promise<Admin | Response> => (await portalAdmin(c)) ?? c.json({ error: 'Please log in as an Admin of your company.' }, 401)

  app.get('/api/portal/me', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    return c.json({ gozyId: a.gozyId, name: a.name, company: { accountId: a.accountId, name: a.companyName } })
  })
  app.get('/api/portal/offices', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    return c.json(rowsOf(await db.execute(sql`select code, label, address_text from public.company_places
      where company_id = ${a.companyId} and kind = 'office' and status = 'active' order by code`)))
  })
  app.get('/api/portal/people', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    return c.json(await listPeople(a.companyId))
  })
  app.post('/api/portal/people', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const body = await c.req.json().catch(() => null)
    if (!body) return c.json({ errors: ['Send the person as JSON'] }, 400)
    const res = await addPerson(a, body)
    return res.ok ? c.json({ gozyId: res.gozyId }, 201) : c.json({ errors: res.errors }, 400)
  })
  app.patch('/api/portal/people/:gozyId', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const body = await c.req.json().catch(() => null)
    if (!body) return c.json({ errors: ['Send the changes as JSON'] }, 400)
    const res = await editPerson(a, c.req.param('gozyId'), body)
    return res.ok ? c.json({ ok: true }) : c.json({ errors: res.errors }, res.status as 400 | 404)
  })
  app.get('/api/portal/people/template.xlsx', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const buf = await templateXlsx(a.companyId)
    return new Response(new Uint8Array(buf), { headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="Gozy_people_${a.accountId}.xlsx"` } })
  })
  app.post('/api/portal/people/upload', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const form = await c.req.formData().catch(() => null)
    const file = form?.get('file')
    if (!file || typeof file === 'string') return c.json({ errors: ['Attach the Excel file as "file"'] }, 400)
    if (file.size > 5_000_000) return c.json({ errors: ['The file is too big (max 5 MB)'] }, 400)
    try { return c.json(await uploadXlsx(a, Buffer.from(await file.arrayBuffer()))) }
    catch (e: any) { return c.json({ errors: [`Could not read the Excel file: ${e?.message ?? e}`] }, 400) }
  })
  app.get('/api/portal/company/qr.png', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const png = await QRCode.toBuffer(qrLink(a.accountId), { width: 600, margin: 2 })
    return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png',
      'Content-Disposition': `inline; filename="Gozy_QR_${a.accountId}.png"` } })
  })
  app.get('/api/portal/company/activation-email', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    return c.json(activationEmail(a))
  })
}

// exported for tests
export const _test = { checkPerson, addPerson, editPerson, uploadXlsx, templateXlsx, listPeople, activationEmail }
