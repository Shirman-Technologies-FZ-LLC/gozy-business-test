// Gate 4 — portal data: people (B3.2). Admin login only, own company only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'http'
import { Hono } from 'hono'
import ExcelJS from 'exceljs'

const LAYLA_LOGIN = '00000000-0000-0000-0000-00000000a002'
const TOKEN = 'layla-token-0123456789abcdefgh'
let srv: http.Server
let app: Hono

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const t = (req.headers.authorization || '').split(' ')[1]
    if (req.url?.startsWith('/auth/v1/user') && t === TOKEN) { res.end(JSON.stringify({ id: LAYLA_LOGIN })); return }
    res.statusCode = 401; res.end('{}')
  })
  await new Promise<void>(r => srv.listen(5599, () => r()))
  process.env.SUPABASE_URL = 'http://localhost:5599'
  process.env.SUPABASE_SECRET_KEY = 'k'
  const { registerPortalPeopleRoutes } = await import('../src/business/portalPeople')
  app = new Hono(); registerPortalPeopleRoutes(app)
})
afterAll(() => { srv.close() })

const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
async function call(method: string, url: string, body?: any, headers: any = H) {
  const r = await app.request(url, { method, headers, body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined })
  const ct = r.headers.get('content-type') ?? ''
  return { status: r.status, body: ct.includes('json') ? await r.json() : await r.arrayBuffer(), ct }
}

describe('portal people', () => {
  it('needs an Admin login', async () => {
    expect((await call('GET', '/api/portal/people', undefined, {})).status).toBe(401)
    expect((await call('GET', '/api/portal/people', undefined, { Authorization: 'Bearer wrong-token-0123456789abc' })).status).toBe(401)
  })
  it('lists only the own company', async () => {
    const r = await call('GET', '/api/portal/people')
    expect(r.status).toBe(200)
    const names = r.body.map((p: any) => p.given_name)
    expect(names).toContain('Layla'); expect(names).not.toContain('Sara'); expect(names).not.toContain('Omar Other')
  })
  it('adds a person with checks', async () => {
    const bad = await call('POST', '/api/portal/people', { givenName: '', workEmail: 'nope', gender: 'x', role: 'boss' })
    expect(bad.status).toBe(400); expect(bad.body.errors.length).toBe(4)
    const ok = await call('POST', '/api/portal/people', { givenName: 'Nora', familyName: 'Ali', gender: 'female', workEmail: 'nora@acme.test',
      whatsapp: '050 777 1234', baseOffice: 'ACME HQ', access: { vehicleType: 'team_only', hoursFrom: '07:00', hoursTo: '20:00' } })
    expect(ok.status).toBe(201); expect(ok.body.gozyId).toMatch(/^DC\d{3}-\d{4}$/)
    const dup = await call('POST', '/api/portal/people', { givenName: 'X', workEmail: 'NORA@acme.test' })
    expect(dup.status).toBe(400)
    const one = await call('POST', '/api/portal/people', { givenName: 'Y', workEmail: 'y@acme.test', access: { hoursFrom: '07:00' } })
    expect(one.body.errors).toContain('Give both hours (from and to), or none for 24/7')
  })
  it('edits, blocks, unblocks (never-activated person goes back to invited), cannot block self', async () => {
    const list = (await call('GET', '/api/portal/people')).body
    const nora = list.find((p: any) => p.work_email === 'nora@acme.test')
    expect(nora.status).toBe('invited'); expect(nora.vehicle_type).toBe('team_only')
    expect((await call('PATCH', `/api/portal/people/${nora.gozy_id}`, { status: 'blocked' })).status).toBe(200)
    expect((await call('PATCH', `/api/portal/people/${nora.gozy_id}`, { status: 'active', access: { dedicatedCar: true } })).status).toBe(200)
    const n2 = (await call('GET', '/api/portal/people')).body.find((p: any) => p.work_email === 'nora@acme.test')
    expect(n2.status).toBe('invited'); expect(n2.dedicated_car).toBe(true)
    const me = (await call('GET', '/api/portal/me')).body
    expect((await call('PATCH', `/api/portal/people/${me.gozyId}`, { status: 'blocked' })).status).toBe(400)
    expect((await call('PATCH', `/api/portal/people/XX000-0000`, { status: 'blocked' })).status).toBe(404)
  })
  it('Excel template + upload with a result per row', async () => {
    const t = await call('GET', '/api/portal/people/template.xlsx')
    expect(t.ct).toMatch(/spreadsheetml/)
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('People')
    ws.addRow(['Given name', 'Family name', 'Gender', 'Work email', 'WhatsApp', 'Role', 'Base office', 'Job title', 'Employee no'])
    ws.addRow(['Ravi', 'Kumar', 'male', 'ravi@company.com', '+971501234567', 'user', 'X', '', ''])         // template example → skipped
    ws.addRow(['Ali', 'Hassan', 'male', 'ali@acme.test', '0501112233', 'executive', 'ACME Warehouse', 'Ops', '7'])
    ws.addRow(['', '', '', 'bad-email', '', '', '', '', ''])
    const fd = new FormData(); fd.append('file', new Blob([new Uint8Array(await wb.xlsx.writeBuffer() as any)]), 'p.xlsx')
    const r = await call('POST', '/api/portal/people/upload', fd, { Authorization: H.Authorization })
    expect(r.body.added).toBe(1); expect(r.body.failed).toBe(1)
  })
  it('company QR + activation email', async () => {
    const q = await call('GET', '/api/portal/company/qr.png'); expect(q.ct).toBe('image/png')
    const e = await call('GET', '/api/portal/company/activation-email')
    expect(e.body.whatsappLink).toMatch(/wa\.me\/\d+\?text=Hi%20Gozy%2C%20activate%20%C2%B7%20DC\d{3}/)
  })
})
