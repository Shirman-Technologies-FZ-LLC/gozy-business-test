// ============================================================
// GOZY BUSINESS — COMMAND CENTER API (Gozy team)   (plan step 3: 3.1–3.8, 1.33)
// File: apps/api/src/business/opsApi.ts
//
// Login: business/auth.ts kind ops. Everything under /api/ops/b/*.
//   overview · trips (list, assign, auto-assign, cancel) · drivers (list, add, car) ·
//   cars · hubs · sites · companies (list, add with package + first Admin, edit, offices,
//   dedicated cars) · ledger · invoices
// The Gozy team always wins over the engine (manual assign is final, no acknowledge timer).
// ============================================================

import type { Context, Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { trace } from '../trace'
import { sessionOf, Session } from './auth'
import { assignTrip, candidates } from './dispatch'
import { cancelTrip, asUtc } from './trips'
import { ensureTripMessages } from './tripMessages'
import { companyMonth } from './ledger'
import { EMIRATES } from './rules'
import { runMonthEnd } from './invoices'
import QRCode from 'qrcode'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const one = async (q: any) => rowsOf(await db.execute(q))[0] ?? null
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE = /^[0-9a-f-]{36}$/i

/** Dubai day → [from, to) as UTC ISO strings. */
export function dayRange(day: string): [string, string] {
  const from = new Date(`${day}T00:00:00+04:00`)
  return [from.toISOString(), new Date(from.getTime() + 86400_000).toISOString()]
}
export function todayDubai(): string { return new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10) }

export const TRIP_LIST = sql`
  select b.id, b.booking_ref as ref, b.status, b.scheduled_for, b.waypoints, b.vehicle_type, b.est_tokens, b.rides_deducted as tokens_used,
         b.km_actual, b.en_route_at, b.arrived_at, b.journey_started_at, b.completed_at, b.acknowledged_at, b.cancelled_by, b.note, b.flight_no,
         b.is_come, b.outside_access, b.outside_access_reason, b.group_ref, t.code as task_code, bb.full_name as booked_by,
         c.id as company_id, c.name as company, c.account_id, u.full_name as user_name, u.gozy_id, u.whatsapp as user_phone,
         d.id as driver_id, d.name as driver, d.phone as driver_phone, v.plate, v.make_model
    from bookings b join companies c on c.id = b.company_id left join users u on u.id = b.user_id
    left join drivers d on d.id = b.driver_id left join vehicles v on v.id = b.vehicle_id
    left join tasks t on t.id = b.task_id left join users bb on bb.id = b.booked_by_user_id and bb.id <> b.user_id`

export function tripOut(r: any) {
  const wp: any[] = Array.isArray(r.waypoints) ? r.waypoints : JSON.parse(r.waypoints ?? '[]')
  const phase = r.status === 'cancelled' ? 'cancelled' : r.status === 'completed' ? 'completed' : r.status === 'no_show' ? 'no_show'
    : r.journey_started_at ? 'on_trip' : r.arrived_at ? 'at_pickup' : r.en_route_at ? 'on_the_way' : r.driver_id ? (r.acknowledged_at ? 'acknowledged' : 'assigned') : 'no_driver'
  return {
    id: r.id, ref: r.ref, status: r.status, phase, at: asUtc(r.scheduled_for).toISOString(),
    from: wp.find(w => w.type === 'pickup')?.place_name ?? '', to: wp.find(w => w.type === 'destination')?.place_name ?? '',
    stops: wp.filter(w => w.type === 'stop').map(w => w.place_name), vehicleType: r.vehicle_type,
    estTokens: r.est_tokens != null ? Number(r.est_tokens) : null, tokensUsed: r.tokens_used != null && r.status === 'completed' ? Number(r.tokens_used) : null,
    km: r.km_actual != null ? Number(r.km_actual) : null, cancelledBy: r.cancelled_by, note: r.note, flightNo: r.flight_no,
    come: !!r.is_come, outsideAccess: r.outside_access ? (r.outside_access_reason ?? 'yes') : null, routine: r.group_ref ?? null, task: r.task_code ?? null, bookedBy: r.booked_by ?? null,
    company: { id: r.company_id, name: r.company, accountId: r.account_id }, user: { name: r.user_name, gozyId: r.gozy_id, phone: r.user_phone },
    driver: r.driver_id ? { id: r.driver_id, name: r.driver, phone: r.driver_phone } : null, car: r.plate ? { plate: r.plate, model: r.make_model } : null,
  }
}

async function overview() {
  const [from, to] = dayRange(todayDubai())
  const cars = await one(sql`
    select count(*)::int as total,
           count(*) filter (where exists (select 1 from driver_vehicle_assignments a where a.vehicle_id = v.id and a.ended_at is null))::int as on_shift,
           count(*) filter (where exists (select 1 from bookings b where b.vehicle_id = v.id and b.en_route_at is not null
                                           and b.status not in ('completed','cancelled','no_show','reset')))::int as on_trip,
           count(*) filter (where v.status = 'maintenance')::int as maintenance
      from vehicles v where v.status <> 'archived'`)
  const trips = await one(sql`
    select count(*)::int as total,
           count(*) filter (where status = 'completed')::int as completed,
           count(*) filter (where status = 'cancelled')::int as cancelled,
           count(*) filter (where status = 'no_show')::int as no_show,
           count(*) filter (where driver_id is null and status = 'scheduled')::int as no_driver,
           count(*) filter (where journey_started_at is not null and status not in ('completed','cancelled','no_show'))::int as on_trip
      from bookings where company_id is not null
       and scheduled_for >= ${from}::timestamptz at time zone 'UTC' and scheduled_for < ${to}::timestamptz at time zone 'UTC'`)
  const soon = rowsOf(await db.execute(sql`${TRIP_LIST} where b.company_id is not null and b.driver_id is null and b.status = 'scheduled'
      and b.scheduled_for < (now() at time zone 'UTC') + interval '3 hours' order by b.scheduled_for limit 20`)).map(tripOut)
  const companies = await one(sql`select count(*) filter (where status = 'active')::int as active, count(*)::int as total from companies`)
  return { day: todayDubai(), cars: { ...cars, free: Math.max(0, cars.on_shift - cars.on_trip) }, trips, needsDriver: soon, companies }
}

async function listTrips(q: { day?: string; status?: string; companyId?: string; search?: string }) {
  const day = q.day && DAY_RE.test(q.day) ? q.day : todayDubai()
  const [from, to] = dayRange(day)
  const rows = rowsOf(await db.execute(sql`${TRIP_LIST}
    where b.company_id is not null and b.scheduled_for >= ${from}::timestamptz at time zone 'UTC' and b.scheduled_for < ${to}::timestamptz at time zone 'UTC'
      and (${q.companyId ?? null}::uuid is null or b.company_id = ${q.companyId ?? null}::uuid)
      and (${q.search ?? ''} = '' or b.booking_ref ilike ${'%' + (q.search ?? '') + '%'} or u.full_name ilike ${'%' + (q.search ?? '') + '%'})
    order by b.scheduled_for limit 500`)).map(tripOut)
  return q.status ? rows.filter(t => t.phase === q.status || t.status === q.status) : rows
}

async function manualAssign(tripId: string, driverId: string, ops: Session) {
  const car = await one(sql`select vehicle_id from driver_vehicle_assignments where driver_id = ${driverId}::uuid and ended_at is null limit 1`)
  const r = rowsOf(await db.execute(sql`
    update bookings set driver_id = ${driverId}::uuid, vehicle_id = ${car?.vehicle_id ?? null}, status = 'assigned',
                        business_assigned_at = now(), acknowledged_at = now()     -- the Gozy team decided: no acknowledge timer
     where id = ${tripId}::uuid and company_id is not null and status in ('scheduled','assigned','confirmed') and en_route_at is null
     returning id`))
  if (!r.length) return { error: 'This trip can no longer be changed (started, finished or cancelled).' }
  trace.event({ stage: 'net', name: 'ops_assign', payload: { tripId, driverId, by: ops.name } })
  await ensureTripMessages(tripId)
  return { ok: true }
}

async function drivers() {
  return rowsOf(await db.execute(sql`
    select d.id, d.name, d.phone, coalesce(d.status, 'active') as status, v.id as vehicle_id, v.plate, v.vehicle_type, a.started_at as shift_since,
           (select b.booking_ref from bookings b where b.driver_id = d.id and b.en_route_at is not null
              and b.status not in ('completed','cancelled','no_show','reset') limit 1) as on_trip,
           (select count(*)::int from bookings b where b.driver_id = d.id and b.company_id is not null and b.status not in ('completed','cancelled','no_show','reset')) as open_trips
      from drivers d left join driver_vehicle_assignments a on a.driver_id = d.id and a.ended_at is null left join vehicles v on v.id = a.vehicle_id
     order by d.name`))
}

async function companies() {
  return rowsOf(await db.execute(sql`
    select c.id, c.account_id, c.name, c.emirate, c.status, c.contact_name, c.contact_email, c.contact_phone, c.join_code,
           p.base_tokens, p.team_vehicles, p.executive_vehicles, p.token_price_aed,
           (select count(*)::int from users u where u.company_id = c.id and u.status = 'active') as active_users,
           (select count(*)::int from users u where u.company_id = c.id and u.status = 'invited') as invited_users,
           (select coalesce(sum(tokens), 0)::float from company_token_ledger l where l.company_id = c.id and l.reason <> 'carry_over'
              and l.month = date_trunc('month', now() at time zone 'Asia/Dubai')::date) as used_tokens
      from companies c left join company_packages p on p.company_id = c.id and p.status = 'active' order by c.name`))
}

interface NewCompany {
  name: string; legalName?: string; emirate?: string; address?: string; billingEmail?: string; trn?: string
  contactName?: string; contactRole?: string; contactEmail?: string; contactPhone?: string; emailDomains?: string[]
  baseTokens: number; teamVehicles?: number; executiveVehicles?: number; tokenPrice?: number
  office?: { label: string; address: string; siteCode?: string }
  admin?: { givenName: string; familyName?: string; email: string; whatsapp?: string; gender?: 'male' | 'female' }
}

async function addCompany(x: NewCompany) {
  const errors: string[] = []
  if (!x.name?.trim()) errors.push('Company name is needed.')
  if (!(Number(x.baseTokens) > 0)) errors.push('Monthly tokens must be more than 0.')
  const emirate = x.emirate && EMIRATES.includes(x.emirate as any) ? x.emirate : 'Dubai'
  const tv = Number(x.teamVehicles ?? 0), ev = Number(x.executiveVehicles ?? 0)
  if (tv * 200 + ev * 400 > Number(x.baseTokens)) errors.push('Dedicated cars need 200 tokens per team car and 400 per executive car.')
  if (x.admin && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(x.admin.email ?? '')) errors.push('Admin email is not valid.')
  if (errors.length) return { errors }
  const domains = (x.emailDomains ?? []).map(d => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean)
  const c = await one(sql`
    insert into companies (name, legal_name, emirate, address, billing_email, trn, contact_name, contact_role, contact_email, contact_phone, email_domains, join_code)
    values (${x.name.trim()}, ${x.legalName ?? null}, ${emirate}, ${x.address ?? null}, ${x.billingEmail ?? null}, ${x.trn ?? null},
            ${x.contactName ?? null}, ${x.contactRole ?? null}, ${x.contactEmail ?? null}, ${x.contactPhone ?? null},
            ${'{' + domains.map(d => `"${d.replace(/"/g, '')}"`).join(',') + '}'}::text[], null)
    returning id, account_id`)
  await db.execute(sql`insert into company_packages (company_id, base_tokens, team_vehicles, executive_vehicles, token_price_aed)
    values (${c.id}::uuid, ${Number(x.baseTokens)}, ${tv}, ${ev}, ${Number(x.tokenPrice ?? 60)})`)
  let officeId: string | null = null
  if (x.office?.label && x.office.address) {
    const site = x.office.siteCode ? await one(sql`select id from sites where code = ${x.office.siteCode}`) : null
    officeId = (await one(sql`insert into company_places (company_id, kind, label, address_text, site_id)
      values (${c.id}::uuid, 'office', ${x.office.label}, ${x.office.address}, ${site?.id ?? null}) returning id`)).id
  }
  if (x.admin) {
    await db.execute(sql`insert into users (company_id, role, given_name, family_name, gender, work_email, whatsapp, base_office_id, status, invited_via)
      values (${c.id}::uuid, 'admin', ${x.admin.givenName}, ${x.admin.familyName ?? null}, ${x.admin.gender ?? null}, ${x.admin.email.toLowerCase()},
              ${x.admin.whatsapp ? '+' + x.admin.whatsapp.replace(/\D/g, '') : null}, ${officeId}, 'active', 'list')`)
    await db.execute(sql`update access_profiles set book_for_others = true, many_cars = true
      where user_id = (select id from users where company_id = ${c.id}::uuid and role = 'admin' limit 1)`)
  }
  return { id: c.id, accountId: c.account_id }
}

const COMPANY_FIELDS: Record<string, string> = {
  name: 'name', legalName: 'legal_name', address: 'address', billingEmail: 'billing_email', trn: 'trn', contactName: 'contact_name',
  contactRole: 'contact_role', contactEmail: 'contact_email', contactPhone: 'contact_phone', status: 'status',
}

export function registerOpsRoutes(app: Hono): void {
  const guard = async (c: Context): Promise<Session | Response> => (await sessionOf(c, 'ops')) ?? c.json({ error: 'Please log in (Gozy team).' }, 401)
  const body = async (c: Context) => (await c.req.json().catch(() => ({}))) as any
  const R = (path: string) => `/api/ops/b${path}`

  app.get(R('/overview'), async c => { const s = await guard(c); if (s instanceof Response) return s; return c.json(await overview()) })
  app.get(R('/trips'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    return c.json(await listTrips({ day: c.req.query('day'), status: c.req.query('status'), companyId: c.req.query('company') || undefined, search: c.req.query('q') || '' }))
  })
  app.get(R('/trips/:id/candidates'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    return c.json(await candidates((c.req.param('id') as string)))
  })
  app.post(R('/trips/:id/assign'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    if (!UUID_RE.test(String(b.driverId ?? ''))) return c.json({ error: 'Choose a driver.' }, 400)
    const r = await manualAssign((c.req.param('id') as string), b.driverId, s)
    return 'error' in r ? c.json(r, 400) : c.json(r)
  })
  app.post(R('/trips/:id/auto-assign'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const r = await assignTrip((c.req.param('id') as string))
    if (r) await ensureTripMessages((c.req.param('id') as string))
    return r ? c.json({ ok: true, driver: r.driverName, plate: r.plate, why: r.why }) : c.json({ error: 'No free car of this type right now.' }, 400)
  })
  app.post(R('/trips/:id/cancel'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const r = await cancelTrip((c.req.param('id') as string), 'ops')
    await ensureTripMessages((c.req.param('id') as string))
    return c.json(r)
  })

  app.get(R('/drivers'), async c => { const s = await guard(c); if (s instanceof Response) return s; return c.json(await drivers()) })
  app.post(R('/drivers'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    const phone = String(b.phone ?? '').replace(/\D/g, '')
    if (!String(b.name ?? '').trim() || phone.length < 9) return c.json({ error: 'Name and phone are needed.' }, 400)
    const r = await one(sql`insert into drivers (name, phone, status) values (${String(b.name).trim()}, ${'+' + phone}, 'active')
      on conflict (phone) do update set name = excluded.name, status = 'active' returning id`)
    return c.json({ id: r.id }, 201)
  })
  app.patch(R('/drivers/:id'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    if (b.status && !['active', 'inactive'].includes(b.status)) return c.json({ error: 'Status is active or inactive.' }, 400)
    await db.execute(sql`update drivers set name = coalesce(${b.name ?? null}, name), status = coalesce(${b.status ?? null}, status) where id = ${(c.req.param('id') as string)}::uuid`)
    return c.json({ ok: true })
  })
  app.post(R('/drivers/:id/car'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c), id = (c.req.param('id') as string)
    await db.execute(sql`update driver_vehicle_assignments set ended_at = now() where (driver_id = ${id}::uuid or vehicle_id = ${b.vehicleId ?? null}::uuid) and ended_at is null`)
    if (b.vehicleId) await db.execute(sql`insert into driver_vehicle_assignments (driver_id, vehicle_id, set_by) values (${id}::uuid, ${b.vehicleId}::uuid, 'ops')`)
    return c.json({ ok: true })
  })

  // cars, hubs, sites
  app.get(R('/vehicles'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    return c.json(rowsOf(await db.execute(sql`
      select v.id, v.plate, v.vehicle_type, v.make_model, v.color, v.seats, v.partner, v.qr_code, v.status, h.code as hub, si.code as site,
             d.name as driver, (select string_agg(co.name, ', ') from vehicle_dedications vd join companies co on co.id = vd.company_id
                                 where vd.vehicle_id = v.id and (vd.to_date is null or vd.to_date >= current_date)) as dedicated_to
        from vehicles v left join hubs h on h.id = v.hub_id left join sites si on si.id = v.site_id
        left join driver_vehicle_assignments a on a.vehicle_id = v.id and a.ended_at is null left join drivers d on d.id = a.driver_id
       order by v.status, v.plate`)))
  })
  app.post(R('/vehicles'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    if (!b.plate || !['team', 'executive'].includes(b.vehicleType)) return c.json({ error: 'Plate and car type (team / executive) are needed.' }, 400)
    const r = await one(sql`insert into vehicles (plate, vehicle_type, make_model, color, seats, partner, hub_id, site_id)
      values (${String(b.plate).trim().toUpperCase()}, ${b.vehicleType}, ${b.makeModel ?? null}, ${b.color ?? null}, ${Number(b.seats ?? 4)}, ${b.partner ?? null},
              (select id from hubs where code = ${b.hub ?? ''}), (select id from sites where code = ${b.site ?? ''}))
      on conflict (plate) do nothing returning id, qr_code`)
    return r ? c.json(r, 201) : c.json({ error: 'This plate already exists.' }, 400)
  })
  app.patch(R('/vehicles/:id'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    if (b.status && !['active', 'maintenance', 'archived'].includes(b.status)) return c.json({ error: 'Unknown status.' }, 400)
    await db.execute(sql`update vehicles set status = coalesce(${b.status ?? null}, status),
      site_id = case when ${b.site !== undefined} then (select id from sites where code = ${b.site ?? ''}) else site_id end,
      hub_id = case when ${b.hub !== undefined} then (select id from hubs where code = ${b.hub ?? ''}) else hub_id end
      where id = ${(c.req.param('id') as string)}::uuid`)
    return c.json({ ok: true })
  })
  app.get(R('/vehicles/:id/qr.png'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const v = await one(sql`select qr_code from vehicles where id = ${(c.req.param('id') as string)}::uuid`)
    if (!v) return c.json({ error: 'Not found' }, 404)
    const png = await QRCode.toBuffer(String(v.qr_code), { width: 600, margin: 2 })
    return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } })
  })
  app.get(R('/hubs'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    return c.json({
      hubs: rowsOf(await db.execute(sql`select id, code, name, emirate, address_text, parking_spots, charging, status from hubs order by code`)),
      sites: rowsOf(await db.execute(sql`select s.id, s.code, s.name, s.emirate, s.address_text, s.parking_spots, s.status, h.code as hub,
        (select string_agg(cp.code || ' ' || cp.label, ', ') from company_places cp where cp.site_id = s.id and cp.status = 'active') as offices
        from sites s left join hubs h on h.id = s.hub_id order by s.code`)),
    })
  })
  app.post(R('/hubs'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    if (!b.name) return c.json({ error: 'Name is needed.' }, 400)
    return c.json(await one(sql`insert into hubs (name, emirate, address_text, parking_spots, charging)
      values (${b.name}, ${b.emirate ?? 'Dubai'}, ${b.address ?? null}, ${b.parkingSpots ?? null}, ${!!b.charging}) returning id, code`), 201)
  })
  app.post(R('/sites'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    if (!b.name) return c.json({ error: 'Name is needed.' }, 400)
    return c.json(await one(sql`insert into sites (name, emirate, hub_id, address_text, parking_spots)
      values (${b.name}, ${b.emirate ?? 'Dubai'}, (select id from hubs where code = ${b.hub ?? ''}), ${b.address ?? null}, ${b.parkingSpots ?? null}) returning id, code`), 201)
  })

  // companies
  app.get(R('/companies'), async c => { const s = await guard(c); if (s instanceof Response) return s; return c.json(await companies()) })
  app.post(R('/companies'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const r = await addCompany(await body(c))
    return 'errors' in r ? c.json(r, 400) : c.json(r, 201)
  })
  app.get(R('/companies/:id'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const id = (c.req.param('id') as string)
    const co = await one(sql`select c.*, p.base_tokens, p.team_vehicles, p.executive_vehicles, p.token_price_aed from companies c
      left join company_packages p on p.company_id = c.id and p.status = 'active' where c.id = ${id}::uuid`)
    if (!co) return c.json({ error: 'Not found' }, 404)
    return c.json({
      company: co, month: await companyMonth(id),
      places: rowsOf(await db.execute(sql`select cp.id, cp.code, cp.kind, cp.label, cp.address_text, cp.status, s.code as site
        from company_places cp left join sites s on s.id = cp.site_id where cp.company_id = ${id}::uuid order by cp.kind, cp.code nulls last, cp.label`)),
      people: rowsOf(await db.execute(sql`select gozy_id, full_name, role, status, whatsapp, work_email from users where company_id = ${id}::uuid order by role, full_name`)),
      dedicated: rowsOf(await db.execute(sql`select vd.id, v.plate, v.vehicle_type, vd.from_date, vd.to_date from vehicle_dedications vd
        join vehicles v on v.id = vd.vehicle_id where vd.company_id = ${id}::uuid order by vd.from_date desc`)),
      invoices: rowsOf(await db.execute(sql`select invoice_no, month, used_tokens, total_aed, status from invoices where company_id = ${id}::uuid order by month desc`)),
    })
  })
  app.patch(R('/companies/:id'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c), id = (c.req.param('id') as string)
    for (const [k, col] of Object.entries(COMPANY_FIELDS)) {
      if (b[k] === undefined) continue
      if (k === 'status' && !['active', 'paused', 'closed'].includes(b[k])) return c.json({ error: 'Status is active, paused or closed.' }, 400)
      await db.execute(sql`update companies set ${sql.raw(col)} = ${b[k]} where id = ${id}::uuid`)
    }
    if (b.baseTokens !== undefined || b.teamVehicles !== undefined || b.executiveVehicles !== undefined || b.tokenPrice !== undefined) {
      try {
        await db.execute(sql`update company_packages set base_tokens = coalesce(${b.baseTokens ?? null}, base_tokens),
          team_vehicles = coalesce(${b.teamVehicles ?? null}, team_vehicles), executive_vehicles = coalesce(${b.executiveVehicles ?? null}, executive_vehicles),
          token_price_aed = coalesce(${b.tokenPrice ?? null}, token_price_aed) where company_id = ${id}::uuid and status = 'active'`)
      } catch { return c.json({ error: 'Dedicated cars need 200 tokens per team car and 400 per executive car.' }, 400) }
    }
    return c.json({ ok: true })
  })
  app.post(R('/companies/:id/places'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    if (!['office', 'shared'].includes(b.kind) || !b.label || !b.address) return c.json({ error: 'Kind (office / shared), name and address are needed.' }, 400)
    return c.json(await one(sql`insert into company_places (company_id, kind, label, address_text, lat, lng, site_id)
      values (${(c.req.param('id') as string)}::uuid, ${b.kind}, ${b.label}, ${b.address}, ${b.lat ?? null}, ${b.lng ?? null}, (select id from sites where code = ${b.site ?? ''}))
      returning id, code`), 201)
  })
  app.patch(R('/places/:id'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    await db.execute(sql`update company_places set
      site_id = case when ${b.site !== undefined} then (select id from sites where code = ${b.site ?? ''}) else site_id end,
      status = coalesce(${b.status ?? null}, status), lat = coalesce(${b.lat ?? null}, lat), lng = coalesce(${b.lng ?? null}, lng)
      where id = ${(c.req.param('id') as string)}::uuid`)
    return c.json({ ok: true })
  })
  app.post(R('/companies/:id/dedicated'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    const b = await body(c)
    const v = await one(sql`select id from vehicles where upper(plate) = upper(${String(b.plate ?? '')})`)
    if (!v) return c.json({ error: 'Car not found.' }, 400)
    return c.json(await one(sql`insert into vehicle_dedications (vehicle_id, company_id, from_date, to_date)
      values (${v.id}::uuid, ${(c.req.param('id') as string)}::uuid, coalesce(${b.from ?? null}::date, current_date), ${b.to ?? null}::date) returning id`), 201)
  })
  app.post(R('/dedicated/:id/end'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    await db.execute(sql`update vehicle_dedications set to_date = current_date - 1 where id = ${(c.req.param('id') as string)}::uuid`)
    return c.json({ ok: true })
  })
  app.get(R('/ledger'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    return c.json(rowsOf(await db.execute(sql`select l.created_at, l.reason, l.tokens, l.km, l.ref, b.booking_ref, u.full_name, co.name as company
      from company_token_ledger l join companies co on co.id = l.company_id left join bookings b on b.id = l.booking_id left join users u on u.id = l.user_id
      where (${c.req.query('company') ?? null}::uuid is null or l.company_id = ${c.req.query('company') ?? null}::uuid)
      order by l.created_at desc limit 500`)))
  })
  app.post(R('/month-end'), async c => {
    const s = await guard(c); if (s instanceof Response) return s
    return c.json(await runMonthEnd((await body(c)).month))
  })
}

export const _test = { overview, listTrips, manualAssign, addCompany, drivers, companies }
