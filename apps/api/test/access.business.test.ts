// Gate 2 — access check (B3.7.8): Gozy only follows what the Admin set.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'

let pg: ReturnType<typeof postgres>
let ids: Record<string, string> = {}
const check = async (who: string, req: any) => (await pg`select public.business_access_check(${ids[who]}::uuid, ${req}::jsonb) as j`)[0].j

beforeAll(async () => {
  pg = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} })
  for (const r of await pg`select given_name, id from users where status <> 'archived'`) ids[r.given_name] = r.id
})
afterAll(async () => { await pg.end() })

describe('access check', () => {
  it.each([
    ['Layla', {}, true, null],
    ['Ravi', { pickup_at: '2026-12-08T23:00:00+04:00' }, false, 'Trips after 10 PM are not in your access. Please ask your Admin.'],
    ['Ravi', { pickup_at: '2026-12-08T06:30:00+04:00' }, false, 'Trips before 7 AM are not in your access. Please ask your Admin.'],
    ['Ravi', { pickup_at: '2026-12-08T21:59:00+04:00' }, true, null],
    ['Ravi', { pickup_at: '2026-12-08T09:00:00+04:00', vehicle_type: 'executive' }, false, 'Executive cars are not in your access. Please ask your Admin.'],
    ['Omar', { vehicle_type: 'team' }, false, 'Team cars are not in your access. Please ask your Admin.'],
    ['Ahmed', { pickup_company_place: true, dropoff_company_place: true }, true, null],
    ['Ahmed', { pickup_company_place: true, dropoff_company_place: false }, false, 'Trips outside company places are not in your access. Please ask your Admin.'],
    ['Ahmed', { pickup_company_place: true }, true, null],
    ['Maria', { trip_type: 'personal' }, false, 'Personal trips are not in your access. Please ask your Admin.'],
    ['Maria', { for_others: true }, false, 'Booking for others is not in your access. Please ask your Admin.'],
    ['Maria', { many_cars: true }, false, 'Booking many cars at once is not in your access. Please ask your Admin.'],
    ['Layla', { for_others: true, many_cars: true }, true, null],
    ['John', { tokens: 11 }, false, 'Your trip tokens are used up. Please ask your host.'],
    ['John', { tokens: 1 }, true, null],
  ])('%s %j → allowed %s', async (who, req, allowed, reason) => {
    const j = await check(who as string, req)
    expect(j.allowed).toBe(allowed)
    expect(j.reason).toBe(reason)
  })

  it('blocked user and paused company are not allowed (own replies)', async () => {
    await pg`update users set status = 'blocked' where id = ${ids.Ravi}`
    expect((await check('Ravi', {})).rule).toBe('blocked')
    await pg`update users set status = 'active' where id = ${ids.Ravi}`
    const [c] = await pg`select company_id from users where id = ${ids.Layla}`
    await pg`update companies set status = 'paused' where id = ${c.company_id}`
    expect((await check('Layla', {})).rule).toBe('company_not_active')
    await pg`update companies set status = 'active' where id = ${c.company_id}`
  })

  it('days of the week', async () => {
    await pg`update access_profiles set days = '{1,2,3,4,5}' where user_id = ${ids.Maria}`
    const j = await check('Maria', { pickup_at: '2026-12-12T09:00:00+04:00' })   // Saturday
    expect(j.reason).toBe('Trips on Saturday are not in your access. Please ask your Admin.')
    await pg`update access_profiles set days = '{1,2,3,4,5,6,7}' where user_id = ${ids.Maria}`
  })
})
