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
