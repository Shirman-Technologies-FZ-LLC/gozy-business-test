// Gate 4 — journeys B3.4–B3.6 (one trip): book on WhatsApp → confirm card → booked → car assigned →
// driver card → tracking → arrived → waiting → complete (ledger, km, tokens) · cancel · access refusals.
// AI is not called here (no key): the code reader handles these messages, exactly as when the AI is down.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { sentTo, clearSent } from './helpers/fakeWhatsApp'

let pg: ReturnType<typeof postgres>
let h: typeof import('../src/business/handler')
let msgs: typeof import('../src/business/tripMessages')
let who: typeof import('../src/business/whoIsWriting')

const MARIA = '971500000013', RAVI = '971500000012', AHMED = '971500000014', OMAR = '971500000011'
const HQ = { lat: 25.1857, lng: 55.2650 }, MALL = { lat: 25.1985, lng: 55.2796 }

async function say(phone: string, text: string) { const u = await who.findBusinessUser(phone); await h.handleBusinessInbound(phone, u!, { text }) }
async function tap(phone: string, buttonId: string) { const u = await who.findBusinessUser(phone); await h.handleBusinessInbound(phone, u!, { buttonId }) }
async function last(phone: string) { const s = await sentTo(phone); return s[s.length - 1] }
async function texts(phone: string) { return (await sentTo(phone)).map(m => m.text) }
const tripOf = async (ref: string) => (await pg`select * from bookings where booking_ref = ${ref}`)[0]
const refIn = (t: string) => /\*?(A\d{4,5})\*?/.exec(t)?.[1] ?? ''

beforeAll(async () => {
  pg = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} })
  // places with coordinates (no Google in tests); Ravi with 24/7 hours so the test does not depend on the clock
  await pg`update company_places set lat = ${HQ.lat}, lng = ${HQ.lng} where label = 'ACME HQ'`
  await pg`update company_places set lat = 25.1290, lng = 55.2240 where label = 'ACME Warehouse'`
  await pg`update company_places set lat = ${MALL.lat}, lng = ${MALL.lng} where label = 'Dubai Mall main entrance'`
  await pg`update company_places set lat = 25.2528, lng = 55.3644 where label like 'DXB Terminal 3%'`
  await pg`update access_profiles set hours_from = null, hours_to = null where user_id = (select id from users where whatsapp = '+971500000012')`
  // Test Driver One drives the team car at the HQ site; Two the executive car
  await pg`insert into driver_vehicle_assignments (driver_id, vehicle_id)
           select d.id, v.id from drivers d, vehicles v where d.phone = '+971500000015' and v.plate = 'TEST A 11111' on conflict do nothing`
  await pg`insert into driver_vehicle_assignments (driver_id, vehicle_id)
           select d.id, v.id from drivers d, vehicles v where d.phone = '+971500000016' and v.plate = 'TEST A 33333' on conflict do nothing`
  h = await import('../src/business/handler')
  msgs = await import('../src/business/tripMessages')
  who = await import('../src/business/whoIsWriting')
  await clearSent()
})
afterAll(async () => {
  await pg`update access_profiles set hours_from = '07:00', hours_to = '22:00' where user_id = (select id from users where whatsapp = '+971500000012')`
  await pg.end()
})

describe('one trip, start to end (Maria)', () => {
  let ref = ''
  it('greeting asks where to go', async () => {
    await say(MARIA, 'hi')
    expect((await last(MARIA)).text).toMatch(/^Hi Maria 👋 Where would you like to go/)
  })
  it('missing time → asks when', async () => {
    await say(MARIA, 'from the office to Dubai Mall')
    expect((await last(MARIA)).text).toMatch(/When should Driver pick you up/)
  })
  it('time given → confirm card with 3 buttons, no tokens on the card', async () => {
    await say(MARIA, 'in 40 min')
    const m = await last(MARIA)
    expect(m.text).toMatch(/Please confirm your trip/)
    expect(m.text).toMatch(/ACME HQ/); expect(m.text).toMatch(/Dubai Mall main entrance/); expect(m.text).toMatch(/Team car/)
    expect(m.text).not.toMatch(/token/i)
    expect(m.buttons).toEqual(['Confirm', 'Change', 'Cancel'])
  })
  it('Confirm → booked with an A-code, car assigned, driver card sent', async () => {
    await tap(MARIA, 'bk_confirm')
    const t = await texts(MARIA)
    const booked = t.find(x => x.startsWith('✅ Trip booked'))!
    ref = refIn(booked)
    expect(ref).toMatch(/^A\d{4}$/)
    const b = await tripOf(ref)
    expect(b.status).toBe('assigned')
    expect(Number(b.est_tokens)).toBe(0.5)                   // ~2.5 km in the same emirate → short trip
    expect(b.pickup_is_office).toBe(true)
    expect(t.some(x => x.startsWith(`🟢 *Trip confirmed · ${ref}*`) && x.includes('Test Driver One') && x.includes('TEST A 11111'))).toBe(true)
  })
  it('second tap on Confirm books nothing', async () => {
    const before = (await pg`select count(*)::int as n from bookings where company_id is not null`)[0].n
    await tap(MARIA, 'bk_confirm')
    expect((await pg`select count(*)::int as n from bookings where company_id is not null`)[0].n).toBe(before)
  })
  it('status and my trips', async () => {
    await say(MARIA, 'where is my driver')
    expect((await last(MARIA)).text).toMatch(new RegExp(`\\*${ref}\\*.*\\nDriver: Test Driver One`))
    await say(MARIA, 'my trips')
    expect((await last(MARIA)).text).toMatch(/Your upcoming trips/)
  })
  it('driver on the way → tracking link once; arrived → arrived message once', async () => {
    const b = await tripOf(ref)
    await pg`update bookings set en_route_at = now(), acknowledged_at = now() where id = ${b.id}`
    await msgs.ensureTripMessages(b.id); await msgs.ensureTripMessages(b.id)
    expect((await texts(MARIA)).filter(x => x.startsWith('🚗 Driver is on the way')).length).toBe(1)
    await pg`update bookings set arrived_at = now() where id = ${b.id}`
    await msgs.businessTick(); await msgs.businessTick()
    expect((await texts(MARIA)).filter(x => x.startsWith('📍 Driver has arrived at ACME HQ. Free waiting time: 20 min.')).length).toBe(1)
  })
  it('waiting at the company office is free', async () => {
    const b = await tripOf(ref)
    await pg`update bookings set arrived_at = now() - interval '70 minutes' where id = ${b.id}`
    await msgs.chargeWaiting()
    expect((await pg`select count(*)::int as n from company_token_ledger where booking_id = ${b.id}`)[0].n).toBe(0)
  })
  it('complete → ledger + km + tokens message', async () => {
    const b = await tripOf(ref)
    await pg`update bookings set journey_started_at = now(), status = 'completed', completed_at = now() where id = ${b.id}`
    const r = await msgs.completeBusinessTrip(b.id, 3.2)
    expect(r.tokens).toBe(0.5)
    const l = await pg`select reason, tokens::float as t, km::float as km from company_token_ledger where booking_id = ${b.id}`
    expect(l).toEqual([{ reason: 'short_trip', t: 0.5, km: 3.2 }])
    await msgs.completeBusinessTrip(b.id, 3.2)               // webhook fires twice → charged once
    expect((await pg`select count(*)::int as n from company_token_ledger where booking_id = ${b.id}`)[0].n).toBe(1)
    expect((await texts(MARIA)).filter(x => x === `🏁 Trip complete · ${ref}\n3.2 km · 0.5 tokens used. Thank you!`).length).toBe(1)
  })
})

describe('cancel', () => {
  let ref = ''
  it('book, then cancel before the driver is on the way → free', async () => {
    await say(MARIA, 'from Dubai Mall to the office tomorrow at 9am')
    await tap(MARIA, 'bk_confirm')
    ref = refIn((await texts(MARIA)).filter(x => x.startsWith('✅ Trip booked')).pop()!)
    await say(MARIA, `cancel ${ref}`)
    const ask = await last(MARIA)
    expect(ask.text).toMatch(/Cancelling now is free/); expect(ask.buttons).toEqual(['Yes, cancel', 'Keep it'])
    await tap(MARIA, 'bc_yes')
    expect((await last(MARIA)).text).toBe(`❌ Trip ${ref} is cancelled.`)
    const b = await tripOf(ref)
    expect(b.status).toBe('cancelled'); expect(b.cancelled_by).toBe('user')
    expect((await pg`select count(*)::int as n from company_token_ledger where booking_id = ${b.id}`)[0].n).toBe(0)
    await tap(MARIA, 'bc_yes')                                 // second tap: nothing
    expect((await last(MARIA)).text).toBe(`❌ Trip ${ref} is cancelled.`)
  })
  it('driver on the way, pickup not an office → 0.5 token', async () => {
    await say(MARIA, 'from Dubai Mall to the warehouse in 50 min')
    await tap(MARIA, 'bk_confirm')
    const r2 = refIn((await texts(MARIA)).filter(x => x.startsWith('✅ Trip booked')).pop()!)
    const b = await tripOf(r2)
    await pg`update bookings set en_route_at = now() where id = ${b.id}`
    await say(MARIA, `cancel ${r2}`)
    expect((await last(MARIA)).text).toMatch(/Driver is already on the way, so cancelling uses 0.5 tokens/)
    await say(MARIA, 'yes')
    const l = await pg`select reason, tokens::float as t from company_token_ledger where booking_id = ${b.id}`
    expect(l).toEqual([{ reason: 'cancel', t: 0.5 }])
  })
})

describe('waiting and no-show (B4.2)', () => {
  it('pickup not at an office: 20 min free, then 0.5 per started 30 min — written once', async () => {
    await say(MARIA, 'from Dubai Mall to the office in 45 min')
    await tap(MARIA, 'bk_confirm')
    const r = refIn((await texts(MARIA)).filter(x => x.startsWith('✅ Trip booked')).pop()!)
    const b = await tripOf(r)
    await pg`update bookings set en_route_at = now(), arrived_at = now() - interval '55 minutes' where id = ${b.id}`
    await msgs.chargeWaiting(); await msgs.chargeWaiting()
    const l = await pg`select ref, tokens::float as t from company_token_ledger where booking_id = ${b.id} order by ref`
    expect(l).toEqual([{ ref: 'pickup:1', t: 0.5 }, { ref: 'pickup:2', t: 0.5 }])
    expect(await msgs.chargeNoShow(b.id)).toBe(1)
  })
})

describe('dispatch', () => {
  it('executive user gets the executive car; another company\'s dedicated car is never used', async () => {
    await say(OMAR, 'from the office to Dubai Mall in 2 hours'.replace('2 hours', '90 min'))
    await tap(OMAR, 'bk_confirm')
    const r = refIn((await texts(OMAR)).filter(x => x.startsWith('✅ Trip booked')).pop()!)
    const b = await tripOf(r)
    expect(b.vehicle_type).toBe('executive')
    expect((await pg`select plate from vehicles where id = ${b.vehicle_id}`)[0].plate).toBe('TEST A 33333')
  })
  it('not acknowledged in 5 min → moved on (no other executive car → waits for the Gozy team)', async () => {
    const b = (await pg`select id from bookings where vehicle_type = 'executive' and status = 'assigned' limit 1`)[0]
    await pg`update bookings set business_assigned_at = now() - interval '6 minutes' where id = ${b.id}`
    await msgs.businessTick()
    const after = (await pg`select driver_id, status, declined_by from bookings where id = ${b.id}`)[0]
    expect(after.driver_id).toBeNull(); expect(after.status).toBe('scheduled'); expect(after.declined_by.length).toBe(1)
  })
})

describe('access refusals come from the Admin\'s settings', () => {
  it('team-only user asking for an executive car', async () => {
    await say(RAVI, 'executive car from the office to Dubai Mall in 30 min')
    expect((await last(RAVI)).text).toMatch(/executive/i)
    expect((await last(RAVI)).buttons).toEqual([])
  })
  it('company-places-only user going to a place outside the list', async () => {
    const geo = await import('../src/business/geo')
    const orig = geo.geo.search
    geo.geo.search = async () => [{ name: 'Mall of the Emirates', address: 'Al Barsha, Dubai', lat: 25.118, lng: 55.200 }]
    try {
      await say(AHMED, 'from the warehouse to Mall of the Emirates in 30 min')
      expect((await last(AHMED)).text).toMatch(/company places|Admin/i)
    } finally { geo.geo.search = orig }
  })
})

describe('places and rules', () => {
  it('unknown place → asks again with a pin hint', async () => {
    await say(MARIA, 'from the office to Narnia in 30 min')
    expect((await last(MARIA)).text).toBe('I couldn\'t find "Narnia". Please write the place name with the area, or share a location pin 📍.')
  })
  it('a location pin fills the next missing place', async () => {
    await say(MARIA, 'no')
    const u = await who.findBusinessUser(MARIA)
    await h.handleBusinessInbound(MARIA, u!, { pin: { lat: 25.2048, lng: 55.2708, name: 'Burj Plaza', address: 'Downtown Dubai, Dubai' } })
    expect((await last(MARIA)).text).toMatch(/Where are you going/)
  })
})

describe('book for a colleague (B3.9) and change a booked trip', () => {
  const LAYLA = '971500000010'
  it('a user without "book for others" cannot', async () => {
    await say(MARIA, 'from the office to Dubai Mall for Ravi in 2 hours'.replace('2 hours', '120 min'))
    expect((await last(MARIA)).text).toBe('You can book trips only for yourself. Please ask your Admin if you need to book for others.')
    await say(MARIA, 'no')
  })
  it('Admin books for Ravi: card says who; Ravi is told; one task holds the trip', async () => {
    await say(LAYLA, 'from the office to Dubai Mall for Ravi in 100 min')
    const card = await last(LAYLA)
    expect(card.text).toMatch(/👤 For Ravi Kumar/); expect(card.text).toMatch(/Team car/)
    await tap(LAYLA, 'bk_confirm')
    const booked = (await texts(LAYLA)).filter(x => x.startsWith('✅ Trip booked for Ravi Kumar')).pop()!
    const ref = refIn(booked)
    const b = await tripOf(ref)
    const ravi = (await pg`select id from users where whatsapp = '+971500000012'`)[0].id
    const layla = (await pg`select id from users where whatsapp = '+971500000010'`)[0].id
    expect(b.user_id).toBe(ravi); expect(b.booked_by_user_id).toBe(layla)
    const task = (await pg`select code, status, title from tasks where id = ${b.task_id}`)[0]
    expect(task.code).toMatch(/^T-\d{5}$/); expect(task.status).toBe('confirmed'); expect(task.title).toBe('Trip for Ravi Kumar')
    expect((await texts(RAVI)).some(x => x.startsWith(`👋 Layla Haddad booked a trip for you · *${ref}*`))).toBe(true)
    // both get the driver card
    if (b.driver_id) {
      expect((await texts(RAVI)).some(x => x.startsWith(`🟢 *Trip confirmed · ${ref}*`))).toBe(true)
      expect((await texts(LAYLA)).some(x => x.startsWith(`🟢 *Trip confirmed · ${ref}*`))).toBe(true)
    }
  })
  it('change the time of a booked trip → confirm card → changed; car found again', async () => {
    await say(MARIA, 'from the office to Dubai Mall tomorrow at 11am')
    await tap(MARIA, 'bk_confirm')
    const ref = refIn((await texts(MARIA)).filter(x => x.startsWith('✅ Trip booked')).pop()!)
    await say(MARIA, `change ${ref} to tomorrow at 2pm`)
    const card = await last(MARIA)
    expect(card.text).toMatch(new RegExp(`Please confirm the change · ${ref}`)); expect(card.text).toMatch(/Tomorrow 2:00 PM/)
    await tap(MARIA, 'bk_confirm')
    expect((await last(MARIA)).text).toMatch(new RegExp(`^✅ Trip ${ref} is changed · Tomorrow 2:00 PM`))
    const b = await tripOf(ref)
    expect(new Date(b.scheduled_for).toISOString().slice(11, 16)).toBe('10:00')   // 2 PM Dubai = 10:00 UTC
    expect((await pg`select count(*)::int as n from bookings where booking_ref = ${ref}`)[0].n).toBe(1)
  })
  it('cannot change once Driver is on the way', async () => {
    const b = (await pg`select booking_ref from bookings where company_id is not null and en_route_at is not null and status <> 'completed' and status <> 'cancelled' limit 1`)[0]
    if (!b) return
    const owner = (await pg`select u.whatsapp from bookings bk join users u on u.id = bk.user_id where bk.booking_ref = ${b.booking_ref}`)[0].whatsapp.replace(/\D/g, '')
    await say(owner, `change ${b.booking_ref} to tomorrow at 3pm`)
    expect((await last(owner)).text).toMatch(/can't be changed now/)
  })
})

describe('routines (B3.10)', () => {
  it('"every weekday at 8am from the office to Dubai Mall" → routine card → RS####, trips 7 days ahead coded RS####-NN', async () => {
    await say(MARIA, 'every weekday at 8am from the office to Dubai Mall')
    const card = await last(MARIA)
    expect(card.text).toMatch(/Please confirm your routine/); expect(card.text).toMatch(/Mon–Fri · 8:00 AM/)
    await tap(MARIA, 'bk_confirm')
    const set = (await last(MARIA)).text
    const code = /Routine \*(RS\d{4})\*/.exec(set)![1]
    const trips = await pg`select booking_ref, scheduled_for from bookings where group_ref = ${code} order by scheduled_for`
    expect(trips.length).toBeGreaterThanOrEqual(4); expect(trips.length).toBeLessThanOrEqual(6)
    expect(trips.map(t => t.booking_ref)).toEqual(trips.map((_, i) => `${code}-${String(i + 1).padStart(2, '0')}`))
    for (const t of trips) {
      const dub = new Date(new Date(t.scheduled_for).getTime() + 4 * 3600_000)
      expect(dub.getUTCHours()).toBe(8); expect([0, 6]).not.toContain(dub.getUTCDay())
    }
    const rt = await import('../src/business/routines')
    expect(await rt.generateRoutineTrips()).toBe(0)                 // safe to run again
  })
  it('day card at 8 PM: Skip tomorrow cancels only that trip; the day is never made again', async () => {
    const rt = await import('../src/business/routines')
    const code = (await pg`select code from business_routines order by created_at desc limit 1`)[0].code
    const first = (await pg`select id, booking_ref, scheduled_for from bookings where group_ref = ${code} order by scheduled_for limit 1`)[0]
    const eveningBefore = new Date(new Date(first.scheduled_for).getTime() + 4 * 3600_000)
    eveningBefore.setUTCDate(eveningBefore.getUTCDate() - 1); eveningBefore.setUTCHours(20, 30, 0, 0)
    const when = new Date(eveningBefore.getTime() - 4 * 3600_000)
    expect(await rt.sendDayCards(when)).toBeGreaterThanOrEqual(1)
    expect(await rt.sendDayCards(when)).toBe(0)
    const card = (await sentTo(MARIA)).filter(m => m.text.includes(first.booking_ref) && m.text.startsWith('🗓')).pop()!
    expect(card.buttons).toEqual(['OK', 'Change time', 'Skip tomorrow'])
    await tap(MARIA, `rt_skip:${first.id}`)
    expect((await last(MARIA)).text).toBe(`Tomorrow's trip ${first.booking_ref} is cancelled. The routine goes on as usual.`)
    expect((await pg`select status from bookings where id = ${first.id}`)[0].status).toBe('cancelled')
    await rt.generateRoutineTrips()
    expect((await pg`select count(*)::int as n from bookings where group_ref = ${code} and status <> 'cancelled' and scheduled_for::date = ${first.scheduled_for}::date`)[0].n).toBe(0)
  })
  it('my routines, stop routine → future trips cancelled for free', async () => {
    await say(MARIA, 'my routines')
    expect((await last(MARIA)).text).toMatch(/Your routines:/)
    const code = (await pg`select code from business_routines order by created_at desc limit 1`)[0].code
    await say(MARIA, `stop routine ${code}`)
    expect((await last(MARIA)).text).toMatch(new RegExp(`Routine ${code} is stopped\\. \\d+ booked trips? (was|were) cancelled \\(free\\)\\.`))
    expect((await pg`select count(*)::int as n from bookings where group_ref = ${code} and status not in ('cancelled')`)[0].n).toBe(0)
  })
})

describe('"come" — a car comes, destination later (B3)', () => {
  it('"send me a car at the office" → come card → booked; destination written later goes to that trip', async () => {
    await say(MARIA, 'send me a car at the office')
    const card = await last(MARIA)
    expect(card.text).toMatch(/a car comes to you/); expect(card.text).toMatch(/ACME HQ/)
    await tap(MARIA, 'bk_confirm')
    const ref = refIn((await last(MARIA)).text)
    expect((await last(MARIA)).text).toMatch(/When you know where you're going, just write it here/)
    const b = await tripOf(ref)
    expect(b.is_come).toBe(true)
    await say(MARIA, 'to Dubai Mall')
    expect((await last(MARIA)).text).toBe(`✅ Destination for ${ref}: Dubai Mall main entrance. Driver has it.`)
    const wp = (await tripOf(ref)).waypoints
    expect(wp[wp.length - 1].place_name).toBe('Dubai Mall main entrance')
  })
  it('outside the person\'s access it still goes ahead, flagged for the Admin', async () => {
    await pg`update access_profiles set days = '{}' where user_id = (select id from users where whatsapp = '+971500000014')`
    try {
      await say(AHMED, 'send me a car at the office')
      await tap(AHMED, 'bk_confirm')
      const ref = refIn((await last(AHMED)).text)
      const b = await tripOf(ref)
      expect(b.outside_access).toBe(true); expect(b.outside_access_reason).toBe('day')
    } finally { await pg`update access_profiles set days = '{1,2,3,4,5,6,7}' where user_id = (select id from users where whatsapp = '+971500000014')` }
  })
})

describe('team trip and many cars (B3.11 / B3.12)', () => {
  const LAYLA = '971500000010'
  it('team trip with Ravi and Maria: one car, everyone gets the messages', async () => {
    await say(LAYLA, 'team trip with Ravi and Maria from the office to Dubai Mall in 95 min')
    const card = await last(LAYLA)
    expect(card.text).toMatch(/👥 Layla Haddad, Ravi Kumar, Maria Santos/); expect(card.text).toMatch(/🚘 Team car/)
    await tap(LAYLA, 'bk_confirm')
    const done = (await last(LAYLA)).text
    expect(done).toMatch(/^✅ Team trip booked · task T-\d{5}/)
    const ref = refIn(done)
    const b = await tripOf(ref)
    expect((await pg`select count(*)::int as n from business_trip_people where booking_id = ${b.id}`)[0].n).toBe(3)
    expect((await texts(RAVI)).some(x => x.startsWith(`👋 Layla Haddad added you to a team trip · *${ref}*`))).toBe(true)
    expect((await texts(MARIA)).some(x => x.startsWith(`👋 Layla Haddad added you to a team trip · *${ref}*`))).toBe(true)
  })
  it('3 cars at once: 3 trips, one task, same team code; a user without "many cars" cannot', async () => {
    await say(LAYLA, '3 cars from the office to Dubai Mall in 100 min')
    expect((await last(LAYLA)).text).toMatch(/🚘 3 × Team car/)
    await tap(LAYLA, 'bk_confirm')
    const done = (await last(LAYLA)).text
    const refs = [...done.matchAll(/\*(A\d{4,5})\*/g)].map(m => m[1])
    expect(refs.length).toBe(3)
    const rows = await pg`select task_id, team_ref from bookings where booking_ref in ${pg(refs)}`
    expect(new Set(rows.map(r => r.task_id)).size).toBe(1); expect(new Set(rows.map(r => r.team_ref)).size).toBe(1)
    await say(MARIA, '2 cars from the office to Dubai Mall in 100 min')
    expect((await last(MARIA)).text).toBe('Booking several cars at once is not switched on for you. Please ask your Admin.')
    await say(MARIA, 'no')
  })
})
