// ============================================================
// GOZY BUSINESS — CUSTOMER PORTAL DATA (Admin)   (plan 1.18, 1.27, 1.29, 1.32; step 4)
// File: apps/api/src/business/portalData.ts
//
// Own company only (Admin login). Everything under /api/portal/*:
//   dashboard · trips (list, cancel) · tokens (month, per user, ledger) · invoices ·
//   places (offices read-only, shared places add/archive) · company settings · package
// People (add / edit / Excel / QR) are in portalPeople.ts.
// ============================================================

import type { Context, Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { portalAdmin, Admin } from './portalPeople'
import { companyMonth } from './ledger'
import { cancelTrip, cancelQuote } from './trips'
import { ensureTripMessages } from './tripMessages'
import { TRIP_LIST, tripOut, dayRange, todayDubai } from './opsApi'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const one = async (q: any) => rowsOf(await db.execute(q))[0] ?? null
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_RE = /^\d{4}-\d{2}$/

async function dashboard(a: Admin) {
  const [from, to] = dayRange(todayDubai())
  const pkg = await one(sql`select base_tokens, team_vehicles, executive_vehicles, token_price_aed from company_packages
    where company_id = ${a.companyId}::uuid and status = 'active' limit 1`)
  const month = await companyMonth(a.companyId)
  const trips = await one(sql`
    select count(*)::int as total, count(*) filter (where status = 'completed')::int as completed,
           count(*) filter (where journey_started_at is not null and status not in ('completed','cancelled','no_show'))::int as on_trip,
           count(*) filter (where status in ('scheduled','assigned','confirmed') and journey_started_at is null)::int as upcoming,
           count(*) filter (where status = 'cancelled')::int as cancelled
      from bookings where company_id = ${a.companyId}::uuid
       and scheduled_for >= ${from}::timestamptz at time zone 'UTC' and scheduled_for < ${to}::timestamptz at time zone 'UTC'`)
  // live cars serving this company right now (dedicated + on a company trip)
  const cars = rowsOf(await db.execute(sql`
    select v.plate, v.vehicle_type, v.make_model, d.name as driver,
           exists (select 1 from vehicle_dedications vd where vd.vehicle_id = v.id and vd.company_id = ${a.companyId}::uuid
                    and (vd.to_date is null or vd.to_date >= current_date)) as dedicated,
           (select b.booking_ref from bookings b where b.vehicle_id = v.id and b.company_id = ${a.companyId}::uuid and b.en_route_at is not null
              and b.status not in ('completed','cancelled','no_show','reset') limit 1) as on_trip,
           exists (select 1 from driver_vehicle_assignments x where x.vehicle_id = v.id and x.ended_at is null) as on_shift
      from vehicles v left join driver_vehicle_assignments a on a.vehicle_id = v.id and a.ended_at is null left join drivers d on d.id = a.driver_id
     where exists (select 1 from vehicle_dedications vd where vd.vehicle_id = v.id and vd.company_id = ${a.companyId}::uuid and (vd.to_date is null or vd.to_date >= current_date))
        or exists (select 1 from bookings b where b.vehicle_id = v.id and b.company_id = ${a.companyId}::uuid and b.en_route_at is not null
                    and b.status not in ('completed','cancelled','no_show','reset'))`))
  const next = rowsOf(await db.execute(sql`${TRIP_LIST} where b.company_id = ${a.companyId}::uuid
      and b.status in ('scheduled','assigned','confirmed') and b.scheduled_for >= (now() at time zone 'UTC') - interval '1 hour'
      order by b.scheduled_for limit 10`)).map(tripOut)
  const people = await one(sql`select count(*) filter (where status = 'active')::int as active, count(*) filter (where status = 'invited')::int as invited
      from users where company_id = ${a.companyId}::uuid`)
  return {
    company: { name: a.companyName, accountId: a.accountId },
    package: pkg ? { baseTokens: Number(pkg.base_tokens), teamCars: pkg.team_vehicles, executiveCars: pkg.executive_vehicles, tokenPrice: Number(pkg.token_price_aed) } : null,
    month: { ...month, left: Math.max(0, month.base - month.used), pct: month.base ? Math.round(month.used / month.base * 100) : 0 },
    today: trips, cars, next, people,
  }
}

async function trips(a: Admin, q: { from?: string; to?: string; status?: string; user?: string }) {
  const fromDay = q.from && DAY_RE.test(q.from) ? q.from : todayDubai()
  const toDay = q.to && DAY_RE.test(q.to) ? q.to : fromDay
  const [from] = dayRange(fromDay), [, to] = dayRange(toDay)
  const rows = rowsOf(await db.execute(sql`${TRIP_LIST}
    where b.company_id = ${a.companyId}::uuid and b.scheduled_for >= ${from}::timestamptz at time zone 'UTC' and b.scheduled_for < ${to}::timestamptz at time zone 'UTC'
      and (${q.user ?? ''} = '' or u.gozy_id = ${q.user ?? ''})
    order by b.scheduled_for limit 1000`)).map(tripOut).map(t => ({ ...t, driver: t.driver ? { name: t.driver.name } : null, estTokens: undefined }))
  return q.status ? rows.filter(t => t.phase === q.status || t.status === q.status) : rows
}

async function tokens(a: Admin, month?: string) {
  const m = month && MONTH_RE.test(month) ? `${month}-01` : null
  const sum = await companyMonth(a.companyId, m ?? undefined)
  const byUser = rowsOf(await db.execute(sql`
    select u.gozy_id, u.full_name, count(distinct l.booking_id)::int as trips, coalesce(sum(l.tokens), 0)::float as tokens, coalesce(sum(l.km), 0)::float as km
      from company_token_ledger l join users u on u.id = l.user_id
     where l.company_id = ${a.companyId}::uuid and l.month = coalesce(${m}::date, date_trunc('month', now() at time zone 'Asia/Dubai')::date)
     group by u.gozy_id, u.full_name order by tokens desc`))
  const byReason = rowsOf(await db.execute(sql`
    select reason, coalesce(sum(tokens), 0)::float as tokens, count(*)::int as n from company_token_ledger
     where company_id = ${a.companyId}::uuid and month = coalesce(${m}::date, date_trunc('month', now() at time zone 'Asia/Dubai')::date)
     group by reason order by tokens desc`))
  const rows = rowsOf(await db.execute(sql`
    select l.created_at, l.reason, l.tokens::float as tokens, l.km::float as km, b.booking_ref, u.full_name
      from company_token_ledger l left join bookings b on b.id = l.booking_id left join users u on u.id = l.user_id
     where l.company_id = ${a.companyId}::uuid and l.month = coalesce(${m}::date, date_trunc('month', now() at time zone 'Asia/Dubai')::date)
     order by l.created_at desc limit 500`))
  return { month: m ?? todayDubai().slice(0, 7) + '-01', ...sum, byUser, byReason, rows }
}

const SETTINGS: Record<string, string> = {
  legalName: 'legal_name', trn: 'trn', address: 'address', phone: 'phone', billingEmail: 'billing_email',
  contactName: 'contact_name', contactRole: 'contact_role', contactEmail: 'contact_email', contactPhone: 'contact_phone',
}

export function registerPortalDataRoutes(app: Hono): void {
  const guard = async (c: Context): Promise<Admin | Response> => (await portalAdmin(c)) ?? c.json({ error: 'Please log in as an Admin of your company.' }, 401)
  const body = async (c: Context) => (await c.req.json().catch(() => ({}))) as any

  app.get('/api/portal/dashboard', async c => { const a = await guard(c); if (a instanceof Response) return a; return c.json(await dashboard(a)) })
  app.get('/api/portal/trips', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    return c.json(await trips(a, { from: c.req.query('from'), to: c.req.query('to'), status: c.req.query('status'), user: c.req.query('user') }))
  })
  app.get('/api/portal/trips/:id/cancel-quote', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const t = await one(sql`select id from bookings where id = ${c.req.param('id')}::uuid and company_id = ${a.companyId}::uuid`)
    return t ? c.json({ tokens: await cancelQuote(t.id) }) : c.json({ error: 'Trip not found.' }, 404)
  })
  app.post('/api/portal/trips/:id/cancel', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const t = await one(sql`select id, journey_started_at from bookings where id = ${c.req.param('id')}::uuid and company_id = ${a.companyId}::uuid`)
    if (!t) return c.json({ error: 'Trip not found.' }, 404)
    if (t.journey_started_at) return c.json({ error: 'This trip has already started.' }, 400)
    const r = await cancelTrip(t.id, 'admin')
    try { const { sendText } = await import('../tripChat/send')
      const u = await one(sql`select u.whatsapp, b.booking_ref from bookings b join users u on u.id = b.user_id where b.id = ${t.id}::uuid`)
      if (!r.already && u?.whatsapp) await sendText(u.whatsapp.replace(/\D/g, ''), `❌ Trip ${u.booking_ref} was cancelled by your company Admin.`)
    } catch { /* message is best effort */ }
    await ensureTripMessages(t.id)
    return c.json(r)
  })
  app.get('/api/portal/tokens', async c => { const a = await guard(c); if (a instanceof Response) return a; return c.json(await tokens(a, c.req.query('month'))) })
  app.get('/api/portal/invoices', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    return c.json(rowsOf(await db.execute(sql`select invoice_no, month, base_tokens::float, carry_over_in::float, used_tokens::float, above_normal_tokens::float,
      above_high_tokens::float, extra_km::float, extra_km_tokens::float, token_price_aed::float, amount_aed::float, vat_aed::float, total_aed::float, status, sent_at, paid_at
      from invoices where company_id = ${a.companyId}::uuid order by month desc`)))
  })
  app.get('/api/portal/places', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    return c.json(rowsOf(await db.execute(sql`select id, code, kind, label, address_text, status from company_places
      where company_id = ${a.companyId}::uuid and status = 'active' order by kind, code nulls last, label`)))
  })
  app.post('/api/portal/places', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const b = await body(c)
    if (!String(b.label ?? '').trim() || !String(b.address ?? '').trim()) return c.json({ error: 'Name and address are needed.' }, 400)
    // Admins add shared places; offices are set up with the Gozy team (they are mapped to a site)
    return c.json(await one(sql`insert into company_places (company_id, kind, label, address_text)
      values (${a.companyId}::uuid, 'shared', ${String(b.label).trim()}, ${String(b.address).trim()}) returning id`), 201)
  })
  app.delete('/api/portal/places/:id', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    await db.execute(sql`update company_places set status = 'archived' where id = ${c.req.param('id')}::uuid and company_id = ${a.companyId}::uuid and kind = 'shared'`)
    return c.json({ ok: true })
  })
  app.get('/api/portal/settings', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const co = await one(sql`select account_id, name, legal_name, trn, address, phone, emirate, billing_email, contact_name, contact_role,
      contact_email, contact_phone, email_domains from companies where id = ${a.companyId}::uuid`)
    const pkg = await one(sql`select base_tokens, team_vehicles, executive_vehicles, token_price_aed::float, starts_on from company_packages
      where company_id = ${a.companyId}::uuid and status = 'active'`)
    return c.json({ company: co, package: pkg })
  })
  app.patch('/api/portal/settings', async c => {
    const a = await guard(c); if (a instanceof Response) return a
    const b = await body(c)
    for (const [k, col] of Object.entries(SETTINGS)) {
      if (b[k] === undefined) continue
      await db.execute(sql`update companies set ${sql.raw(col)} = ${b[k] === '' ? null : String(b[k])} where id = ${a.companyId}::uuid`)
    }
    return c.json({ ok: true })
  })
}

export const _test = { dashboard, trips, tokens }
