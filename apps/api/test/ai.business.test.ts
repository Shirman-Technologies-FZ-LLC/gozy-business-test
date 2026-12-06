// Gate 5 — AI test set. The real AI reads real-looking messages; the structured answer must match.
// Runs only when ANTHROPIC_API_KEY is set (CI secret / local). Without it the code reader is tested in rules tests.
import { describe, it, expect } from 'vitest'
import { brain, BrainContext } from '../src/business/brain'

const HAS_AI = !!process.env.ANTHROPIC_API_KEY
const ctx = (over: Partial<BrainContext> = {}): BrainContext => ({
  nowDubai: 'Sunday 2026-12-06 19:30', givenName: 'Maria', companyName: 'ACME Trading',
  places: ['ACME HQ', 'ACME Warehouse', 'DXB Terminal 3 arrivals', 'Dubai Mall main entrance', 'Home'],
  draft: null, history: [], upcoming: [{ ref: 'A1234', when: 'Tomorrow 9:00 AM', from: 'Home', to: 'ACME HQ' }], ...over,
})

type Case = [string, Partial<BrainContext> | null, (r: any) => void]
const CASES: Case[] = [
  ['Book a car from the office to Dubai Mall at 3pm tomorrow', null, r => { expect(r.intent).toBe('book'); expect(r.pickup).toMatch(/office/i); expect(r.dropoff).toMatch(/dubai mall/i); expect(r.when).toBe('2026-12-07 15:00') }],
  ['I need a car now to DXB T3', null, r => { expect(r.intent).toBe('book'); expect(r.dropoff).toMatch(/DXB|T3|terminal/i); expect(r.when).toBe('now') }],
  ['pick me up from home in 30 minutes, going to the warehouse', null, r => { expect(r.pickup).toMatch(/home/i); expect(r.dropoff).toMatch(/warehouse/i); expect(r.when).toBe('2026-12-06 20:00') }],
  ['tomorrow 8:15', { draft: { pickup: 'Home', dropoff: 'ACME HQ' } }, r => { expect(r.intent).toBe('book'); expect(r.when).toBe('2026-12-07 08:15') }],
  ['yes please', { draft: { pickup: 'Home', dropoff: 'ACME HQ', when: '2026-12-07 08:15' } }, r => expect(r.intent).toBe('yes')],
  ['cancel my trip tomorrow morning', null, r => { expect(r.intent).toBe('cancel') }],
  ['cancel A1234', null, r => { expect(r.intent).toBe('cancel'); expect(r.booking_ref).toBe('A1234') }],
  ['where is my driver?', null, r => expect(r.intent).toBe('status')],
  ['what trips do I have?', null, r => expect(r.intent).toBe('my_trips')],
  ['change A1234 to 10am', null, r => { expect(r.intent).toBe('change'); expect(r.booking_ref).toBe('A1234'); expect(r.when).toBe('2026-12-07 10:00') }],
  ['book an executive car from HQ to Mall of the Emirates at 6pm', null, r => { expect(r.vehicle).toBe('executive'); expect(r.dropoff).toMatch(/mall of the emirates/i); expect(r.when).toBe('2026-12-06 18:00') }],
  ['from the office to DXB via ENOC Al Quoz at 5pm', null, r => { expect(r.stops?.[0]).toMatch(/ENOC/i); expect(r.dropoff).toMatch(/DXB/i) }],
  ['book a car for Ravi from HQ to the warehouse at 4pm', null, r => { expect(r.for_person).toMatch(/Ravi/); expect(r.intent).toBe('book') }],
  ['every weekday at 8am from home to the office', null, r => { expect(r.routine_days).toEqual([1, 2, 3, 4, 5]); expect(r.when).toMatch(/08:00$/) }],
  ['stop my routine RS1234', null, r => { expect(r.intent).toBe('stop_routine'); expect(r.routine_code).toBe('RS1234') }],
  ['how does this work?', null, r => { expect(r.intent).toBe('help'); expect(String(r.reply ?? '').length).toBeLessThan(400) }],
  ['my flight EK203 lands at 7am tomorrow, pick me up at T3 to HQ', null, r => { expect(r.flight_no).toBe('EK203'); expect(r.pickup).toMatch(/T3|terminal/i) }],
  ['من المكتب إلى دبي مول الساعة ٥ مساءً', null, r => { expect(r.intent).toBe('book'); expect(r.when).toBe('2026-12-06 17:00') }],
  ['no, not now', { draft: { pickup: 'Home', dropoff: 'ACME HQ', when: '2026-12-07 08:15' } }, r => expect(r.intent).toBe('no')],
  ['2 bags, please call when you arrive', { draft: { pickup: 'Home', dropoff: 'ACME HQ' } }, r => expect(r.note).toBeTruthy()],
]

describe.skipIf(!HAS_AI)('Gate 5 — AI reads messages into the right fields', () => {
  it.each(CASES)('%s', async (msg, over, check) => {
    const r = await brain.read(msg, ctx(over ?? {}))
    check(r)
  }, 30_000)
})
