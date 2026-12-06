// Gate 4 — the three apps' APIs: login by code (Admin, Gozy team, Driver), driver app trip steps,
// Command Center (overview, assign, companies), customer portal (dashboard, trips, tokens, settings), month end.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { Hono } from 'hono'
import { sentTo } from './helpers/fakeWhatsApp'

let pg: ReturnType<typeof postgres>
let app: Hono
const tok: Record<string, string> = {}

async function call(method: string, url: string, body?: any, token?: string) {
  const r = await app.request(url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                                     body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json().catch(() => null) as any }
}
async function login(kind: string, login: string) {
  const a = await call('POST', '/api/auth/code', { kind, login })
  expect(a.body.testCode).toMatch(/^\d{6}$/)
  const v = await call('POST', '/api/auth/verify', { kind, login, code: a.body.testCode })
  expect(v.status).toBe(200)
  return v.body.token as string
}

beforeAll(async () => {
  pg = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} })
  app = new Hono()
  ;(await import('../src/business/auth')).registerAuthRoutes(app)
  ;(await import('../src/business/portalPeople')).registerPortalPeopleRoutes(app)
  ;(await import('../src/business/portalData')).registerPortalDataRoutes(app)
  ;(await import('../src/business/driverApi')).registerDriverRoutes(app)
  ;(await import('../src/business/opsApi')).registerOpsRoutes(app)
  await pg`update company_places set lat = 25.1857, lng = 55.2650 where label = 'ACME HQ'`
  await pg`update company_places set lat = 25.1985, lng = 55.2796 where label = 'Dubai Mall main entrance'`
})
afterAll(async () => { await pg.end() })

describe('login by code', () => {
  it('unknown login gets the same answer and no code', async () => {
    const r = await call('POST', '/api/auth/code', { kind: 'admin', login: 'nobody@acme.test' })
    expect(r.status).toBe(200); expect(r.body.testCode).toBeUndefined()
  })
  it('wrong code refused; 3 wrong → that code is dead', async () => {
    const a = await call('POST', '/api/auth/code', { kind: 'admin', login: 'layla@acme.test' })
    const wrong = a.body.testCode === '000000' ? '111111' : '000000'
    for (let i = 0; i < 3; i++) expect((await call('POST', '/api/auth/verify', { kind: 'admin', login: 'layla@acme.test', code: wrong })).status).toBe(401)
    expect((await call('POST', '/api/auth/verify', { kind: 'admin', login: 'layla@acme.test', code: a.body.testCode })).status).toBe(401)
  })
  it('Admin by email, Gozy team by email, Driver by phone; a non-admin user cannot log in to the portal', async () => {
    tok.admin = await login('admin', 'layla@acme.test')
    tok.ops = await login('ops', 'ops@gozy.test')
    tok.driver = await login('driver', '+971 50 000 0015')
    const r = await call('POST', '/api/auth/code', { kind: 'admin', login: 'ravi@acme.test' })
    expect(r.body.testCode).toBeUndefined()
  })
  it('a session of one kind does not open another app', async () => {
    expect((await call('GET', '/api/ops/b/overview', undefined, tok.admin)).status).toBe(401)
    expect((await call('GET', '/api/driver/trips', undefined, tok.ops)).status).toBe(401)
    expect((await call('GET', '/api/portal/dashboard', undefined, tok.driver)).status).toBe(401)
    expect((await call('GET', '/api/portal/dashboard', undefined, 'gz.forged.token')).status).toBe(401)
  })
})

describe('driver app: shift + one trip', () => {
  let tripId = ''
  it('start shift with the in-car QR', async () => {
    await pg`update driver_vehicle_assignments set ended_at = now() where ended_at is null`
    const qr = (await pg`select qr_code from vehicles where plate = 'TEST A 11111'`)[0].qr_code
    expect((await call('POST', '/api/driver/shift/start', { qr: 'NOPE' }, tok.driver)).status).toBe(400)
    const r = await call('POST', '/api/driver/shift/start', { qr }, tok.driver)
    expect(r.body.car.plate).toBe('TEST A 11111')
    expect((await call('GET', '/api/driver/me', undefined, tok.driver)).body.car.plate).toBe('TEST A 11111')
  })
  it('a trip booked for Maria is assigned to this driver and shows in the app', async () => {
    const h = await import('../src/business/handler')
    const who = await import('../src/business/whoIsWriting')
    const u = await who.findBusinessUser('971500000013')
    await h.handleBusinessInbound('971500000013', u!, { text: 'from the office to Dubai Mall in 3 hours'.replace('3 hours', '150 min') })
    await h.handleBusinessInbound('971500000013', u!, { buttonId: 'bk_confirm' })
    const trips = (await call('GET', '/api/driver/trips', undefined, tok.driver)).body
    const t = trips.find((x: any) => x.phase === 'new')
    expect(t.user.name).toBe('Maria Santos'); expect(t.company).toBe('ACME Trading (TEST)'); expect(t.pickup.place_name).toBe('ACME HQ')
    tripId = t.id
  })
  it('steps in order; out of order refused; safe twice', async () => {
    const step = (a: string, b?: any) => call('POST', `/api/driver/trips/${tripId}/${a}`, b, tok.driver)
    expect((await step('ack')).body.trip.phase).toBe('acknowledged')
    expect((await step('begin')).status).toBe(400)
    expect((await step('start')).body.trip.phase).toBe('to_pickup')
    expect((await step('arrive')).body.trip.phase).toBe('at_pickup')
    expect((await step('no_show')).body.error).toMatch(/Please wait \d+ more min/)
    expect((await step('begin')).body.trip.phase).toBe('driving')
    await call('POST', '/api/driver/location', { lat: 25.19, lng: 55.27, heading: 90, speed: 10 }, tok.driver)
    expect((await pg`select count(*)::int as n from driver_locations where booking_id = ${tripId}`)[0].n).toBe(1)
    const done = await step('complete')
    expect(done.body.trip.phase).toBe('completed')
    expect((await step('complete')).status).toBe(200)
    const l = await pg`select reason, tokens::float as t from company_token_ledger where booking_id = ${tripId}`
    expect(l).toEqual([{ reason: 'short_trip', t: 0.5 }])
    const msgs = (await sentTo('971500000013')).map(m => m.text)
    expect(msgs.some(x => x.startsWith('🏁 Trip complete'))).toBe(true)
  })
  it('another driver cannot touch the trip', async () => {
    const t2 = await login('driver', '+971500000016')
    expect((await call('POST', `/api/driver/trips/${tripId}/ack`, undefined, t2)).status).toBe(400)
  })
})

describe('Command Center', () => {
  let newCo = ''
  it('overview, trips, drivers, cars, hubs', async () => {
    const o = (await call('GET', '/api/ops/b/overview', undefined, tok.ops)).body
    expect(o.cars.total).toBeGreaterThanOrEqual(3); expect(o.companies.active).toBeGreaterThanOrEqual(1)
    expect(Array.isArray((await call('GET', '/api/ops/b/trips', undefined, tok.ops)).body)).toBe(true)
    expect((await call('GET', '/api/ops/b/drivers', undefined, tok.ops)).body.find((d: any) => d.plate === 'TEST A 11111').name).toBe('Test Driver One')
    expect((await call('GET', '/api/ops/b/vehicles', undefined, tok.ops)).body.length).toBeGreaterThanOrEqual(3)
    expect((await call('GET', '/api/ops/b/hubs', undefined, tok.ops)).body.sites.length).toBeGreaterThanOrEqual(2)
  })
  it('add a company with package, office and first Admin; package must fit dedicated cars', async () => {
    expect((await call('POST', '/api/ops/b/companies', { name: 'X', baseTokens: 100, teamVehicles: 1 }, tok.ops)).body.errors[0]).toMatch(/200 tokens per team car/)
    const r = await call('POST', '/api/ops/b/companies', { name: 'Beta Logistics (TEST)', emirate: 'Sharjah', baseTokens: 400, teamVehicles: 2,
      emailDomains: ['beta.test'], office: { label: 'Beta HQ', address: 'Al Majaz, Sharjah', siteCode: 'DS01' },
      admin: { givenName: 'Noor', familyName: 'Aziz', email: 'noor@beta.test', whatsapp: '+971500000099' } }, tok.ops)
    expect(r.status).toBe(201); expect(r.body.accountId).toMatch(/^SC\d{3}$/)
    newCo = r.body.id
    const d = (await call('GET', `/api/ops/b/companies/${newCo}`, undefined, tok.ops)).body
    expect(d.places[0].code).toBe(`${r.body.accountId}-O01`); expect(d.people[0].role).toBe('admin')
    expect(await login('admin', 'noor@beta.test')).toMatch(/^gz\./)
  })
  it('manual assign beats the engine; ops cancel is free and the user is told', async () => {
    const maria = (await pg`select id, company_id from users where whatsapp = '+971500000013'`)[0]
    const b = (await pg`insert into bookings (company_id, user_id, booked_by_user_id, waypoints, scheduled_for, status, tracking_token)
      values (${maria.company_id}, ${maria.id}, ${maria.id}, ${JSON.stringify([{ type: 'pickup', place_name: 'ACME HQ' }, { type: 'destination', place_name: 'Dubai Mall' }])}::jsonb,
              (now() at time zone 'UTC') + interval '5 hours', 'scheduled', ${'t-' + Date.now()}) returning id`)[0]
    await pg`update bookings set booking_ref = business_next_booking_ref() where id = ${b.id}`
    const drv = (await pg`select id from drivers where phone = '+971500000016'`)[0]
    expect((await call('POST', `/api/ops/b/trips/${b.id}/assign`, { driverId: drv.id }, tok.ops)).body.ok).toBe(true)
    const row = (await pg`select driver_id, acknowledged_at from bookings where id = ${b.id}`)[0]
    expect(row.driver_id).toBe(drv.id); expect(row.acknowledged_at).not.toBeNull()
    const c = await call('POST', `/api/ops/b/trips/${b.id}/cancel`, undefined, tok.ops)
    expect(c.body).toEqual({ already: false, tokens: 0 })
    expect((await sentTo('971500000013')).some(m => /was cancelled by the Gozy team/.test(m.text))).toBe(true)
  })
})

describe('customer portal', () => {
  it('dashboard: package, month tokens, today, people', async () => {
    const d = (await call('GET', '/api/portal/dashboard', undefined, tok.admin)).body
    expect(d.company.name).toBe('ACME Trading (TEST)'); expect(d.package.baseTokens).toBe(1000)
    expect(d.month.used).toBeGreaterThan(0); expect(d.people.active).toBeGreaterThanOrEqual(5)
  })
  it('trips of the own company only, tokens by user, settings', async () => {
    const t = (await call('GET', '/api/portal/trips', undefined, tok.admin)).body
    expect(t.length).toBeGreaterThan(0); expect(t.every((x: any) => x.company.name === 'ACME Trading (TEST)')).toBe(true)
    const k = (await call('GET', '/api/portal/tokens', undefined, tok.admin)).body
    expect(k.byUser.find((x: any) => x.full_name === 'Maria Santos').tokens).toBeGreaterThan(0)
    expect((await call('PATCH', '/api/portal/settings', { billingEmail: 'ap@acme.test' }, tok.admin)).body.ok).toBe(true)
    expect((await call('GET', '/api/portal/settings', undefined, tok.admin)).body.company.billing_email).toBe('ap@acme.test')
  })
  it('shared places: add and archive; offices stay', async () => {
    const r = await call('POST', '/api/portal/places', { label: 'Client site JLT', address: 'Cluster X, JLT, Dubai' }, tok.admin)
    expect(r.status).toBe(201)
    await call('DELETE', `/api/portal/places/${r.body.id}`, undefined, tok.admin)
    const p = (await call('GET', '/api/portal/places', undefined, tok.admin)).body
    expect(p.some((x: any) => x.label === 'Client site JLT')).toBe(false); expect(p.filter((x: any) => x.kind === 'office').length).toBe(2)
  })
})

describe('month end', () => {
  it('one invoice per company per month; carry-over max 10%', async () => {
    const inv = await import('../src/business/invoices')
    const m = new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 7)
    await pg`update company_packages set starts_on = '2026-01-01'`
    const r1 = await inv.runMonthEnd(m), r2 = await inv.runMonthEnd(m)
    expect(r1.invoices).toBeGreaterThanOrEqual(1); expect(r2.invoices).toBe(0)
    const i = (await pg`select i.invoice_no, i.base_tokens::float as base, i.total_aed::float as total from invoices i join companies c on c.id = i.company_id where c.join_code = 'TEST-ACME'`)[0]
    expect(i.invoice_no).toMatch(new RegExp(`^INV-DC\\d{3}-${m.slice(2, 4)}${m.slice(5, 7)}$`))
    expect(i.total).toBe(1000 * 60 * 1.05)
    const carry = (await pg`select tokens::float as t from company_token_ledger l join companies c on c.id = l.company_id where c.join_code = 'TEST-ACME' and reason = 'carry_over'`)
    expect(carry).toEqual([{ t: 100 }])
  })
})

describe('login code limits', () => {
  it('max 5 codes per 15 minutes per login', async () => {
    const codes: Array<string | undefined> = []
    for (let i = 0; i < 6; i++) codes.push((await call('POST', '/api/auth/code', { kind: 'ops', login: 'ops@gozy.test' })).body.testCode)
    expect(codes.slice(-1)[0]).toBeUndefined()
  })
})
