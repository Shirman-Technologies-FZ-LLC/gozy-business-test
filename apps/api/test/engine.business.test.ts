// 0.2 — a company user is linked to the Gozy brain (hidden record, same id as the user);
// trips the brain books carry company_id + user_id; company users are never refused for tokens.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'

let pg: ReturnType<typeof postgres>
beforeAll(async () => { pg = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} }) })
afterAll(async () => { await pg.end() })

describe('company user ↔ Gozy brain', () => {
  it('record made with the same id, phone digits, Gozy ID and account; safe twice', async () => {
    const who = await import('../src/business/whoIsWriting')
    const er = await import('../src/business/engineRecord')
    const u = (await who.findBusinessUser('971500000011'))!
    await pg`insert into subscribers (name, phone) values ('Old B2C customer', '971500000011') on conflict do nothing`
    await er.ensureEngineRecord(u, '971500000011'); await er.ensureEngineRecord(u, '+971500000011')
    const rows = await pg`select id, name, phone from subscribers where phone = '971500000011'`
    expect(rows).toEqual([{ id: u.userId, name: 'Omar Saeed', phone: '971500000011' }])
    expect((await pg`select count(*)::int as n from subscribers where phone = 'b2c:971500000011'`)[0].n).toBe(1)
    expect(await er.isCompanyUser(u.userId)).toBe(true)
    expect(await er.isCompanyUser((await pg`select id from subscribers where phone = 'b2c:971500000011'`)[0].id)).toBe(false)
  })
  it('a trip booked by the brain gets company_id, user_id and booked_by', async () => {
    const u = (await pg`select id, company_id from users where whatsapp = '+971500000011'`)[0]
    const b = (await pg`insert into bookings (subscriber_id, waypoints, scheduled_for, status) values (${u.id}, '[]'::jsonb, now(), 'scheduled')
                        returning company_id, user_id, booked_by_user_id`)[0]
    expect(b).toEqual({ company_id: u.company_id, user_id: u.id, booked_by_user_id: u.id })
  })
  it('a B2C trip is not touched', async () => {
    const s = (await pg`select id from subscribers where phone = 'b2c:971500000011'`)[0]
    const b = (await pg`insert into bookings (subscriber_id, waypoints, scheduled_for, status) values (${s.id}, '[]'::jsonb, now(), 'scheduled')
                        returning company_id, user_id`)[0]
    expect(b).toEqual({ company_id: null, user_id: null })
  })
})

describe('0.3 — what the Gozy AI knows about a company user, and the access gate', () => {
  it('context: first name, company, role, base office, company places, access — no phone, email, Gozy ID or tokens', async () => {
    const { businessContextFor } = await import('../src/business/brainContext')
    const ravi = (await pg`select id from users where whatsapp = '+971500000012'`)[0].id
    const c = (await businessContextFor(ravi))!
    expect(c).toMatch(/Call them: Ravi/); expect(c).toMatch(/Company: ACME Trading/); expect(c).toMatch(/Role: User/)
    expect(c).toMatch(/Base office: ACME HQ/); expect(c).toMatch(/ACME Warehouse \(office\)/); expect(c).toMatch(/Dubai Mall main entrance \(shared place\)/)
    expect(c).toMatch(/team car only · 07:00–22:00/)
    expect(c).not.toMatch(/971500000012|ravi@acme\.test|DC\d{3}-\d{4}/)
    expect(c).not.toMatch(/Balance:|tokens_remaining/)
    const b2c = (await pg`select id from subscribers where phone like 'b2c:%' limit 1`)[0].id
    expect(await businessContextFor(b2c)).toBeNull()
  })
  it('gate: outside hours → fixed reason; inside hours → allowed; B2C → untouched', async () => {
    const { businessAccessBlock } = await import('../src/business/accessGate')
    const ravi = (await pg`select id from users where whatsapp = '+971500000012'`)[0].id
    const at = (h: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + 2); d.setUTCHours(h - 4, 0, 0, 0); return d }   // Dubai hour h
    const days = (await pg`select days from access_profiles where user_id = ${ravi}`)[0].days
    await pg`update access_profiles set days = '{1,2,3,4,5,6,7}' where user_id = ${ravi}`
    try {
      const no = await businessAccessBlock(ravi, { pickupAt: at(23) })
      expect(no?.reason).toBe('access:hours'); expect(no?.message.length).toBeGreaterThan(10)
      expect(await businessAccessBlock(ravi, { pickupAt: at(10) })).toBeNull()
    } finally { await pg`update access_profiles set days = ${days} where user_id = ${ravi}` }
    const b2c = (await pg`select id from subscribers where phone like 'b2c:%' limit 1`)[0].id
    expect(await businessAccessBlock(b2c, { pickupAt: at(23) })).toBeNull()
  })
  it('gate: "company places only" user — a place near a company office counts, any other place is refused', async () => {
    const { businessAccessBlock } = await import('../src/business/accessGate')
    const ahmed = (await pg`select id from users where whatsapp = '+971500000014'`)[0]?.id
      ?? (await pg`select u.id from users u join access_profiles a on a.user_id = u.id where a.places_scope = 'company_places' limit 1`)[0].id
    await pg`update company_places set lat = 25.1857, lng = 55.2650 where label = 'ACME HQ'`
    await pg`update company_places set lat = 25.1290, lng = 55.2240 where label = 'ACME Warehouse'`
    const d = new Date(Date.now() + 3 * 3600_000)
    expect(await businessAccessBlock(ahmed, { pickupAt: d, pickup: { lat: 25.1858, lng: 55.2651 }, dropoff: { lat: 25.1291, lng: 55.2241 } })).toBeNull()
    const r = await businessAccessBlock(ahmed, { pickupAt: d, pickup: { lat: 25.1858, lng: 55.2651 }, dropoff: { lat: 25.118, lng: 55.200 } })
    expect(r?.reason).toBe('access:places')
  })
})

describe('0.3 fix — places outside the company list are searched, not asked', () => {
  it('context tells the AI to search any other place by the user\'s words', async () => {
    const { businessContextFor } = await import('../src/business/brainContext')
    const ravi = (await pg`select id from users where whatsapp = '+971500000012'`)[0].id
    expect((await businessContextFor(ravi))!).toMatch(/ANY OTHER PLACE[\s\S]*call resolve_addresses with the name EXACTLY as the user said it[\s\S]*Never ask for an exact address/)
  })
})
