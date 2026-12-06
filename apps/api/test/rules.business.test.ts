// Gate 2 — pure rules (no database).
import { describe, it, expect } from 'vitest'
import { normalisePhone, notServedReply, NOT_SERVED } from '../src/business/whoIsWriting'

describe('phone numbers: one form for every way of writing', () => {
  it.each([
    ['+971 50 123 4567', '971501234567'], ['971501234567', '971501234567'], ['0501234567', '971501234567'],
    ['00971501234567', '971501234567'], ['+65 8033 3615', '6580333615'], ['', ''],
  ])('%s → %s', (raw, want) => expect(normalisePhone(raw)).toBe(want))
})

describe('people Gozy cannot serve yet get one fixed reply', () => {
  const u: any = { givenName: 'Ravi', status: 'active', company: { status: 'active' } }
  it('unknown number', () => expect(notServedReply(null)).toBe(NOT_SERVED.unknown))
  it('blocked', () => expect(notServedReply({ ...u, status: 'blocked' })).toBe(NOT_SERVED.blocked))
  it('not activated', () => expect(notServedReply({ ...u, status: 'invited' })).toBe(NOT_SERVED.notActivated('Ravi')))
  it('company paused', () => expect(notServedReply({ ...u, company: { status: 'paused' } })).toBe(NOT_SERVED.paused))
  it('active → normal flow', () => expect(notServedReply(u)).toBeNull())
  it('blocked wins over paused', () => expect(notServedReply({ ...u, status: 'blocked', company: { status: 'paused' } })).toBe(NOT_SERVED.blocked))
})

// ── B4 token rules (business/rules.ts) ──
import { tripTokens, waitTokens, cancelTokens, noShowTokens, interEmirateTokens, kmBand, monthBill, emirateAt, emirateFromText } from '../src/business/rules'
import { simpleRead, readWhen } from '../src/business/brain'
import { whenLabel, clock } from '../src/business/texts'

describe('B4.1 trip tokens', () => {
  const base = { pickupEmirate: 'Dubai' as const, dropoffEmirate: 'Dubai' as const, stops: 0, airportPickup: false }
  it.each([
    [{ ...base, km: 3 }, 0.5], [{ ...base, km: 7.1 }, 1], [{ ...base, km: 45 }, 1], [{ ...base, km: null }, 1],
    [{ ...base, km: 3, stops: 1 }, 1.5], [{ ...base, km: 20, stops: 2 }, 2],
    [{ ...base, km: 30, airportPickup: true }, 2], [{ ...base, km: 3, airportPickup: true }, 2],
    [{ ...base, dropoffEmirate: 'Sharjah' as const, km: 25 }, 2], [{ ...base, dropoffEmirate: 'Abu Dhabi' as const, km: 140 }, 3],
    [{ ...base, pickupEmirate: 'Sharjah' as const, dropoffEmirate: 'Ajman' as const, km: 12 }, 1],
    [{ ...base, pickupEmirate: 'Abu Dhabi' as const, dropoffEmirate: 'Ras Al Khaimah' as const, km: 250 }, 5],
    [{ ...base, dropoffEmirate: 'Abu Dhabi' as const, km: 140, airportPickup: true }, 3],
    [{ ...base, km: 10, extraPickups: 2 }, 2],
  ])('%j → %s', (i, want) => expect(tripTokens(i as any).tokens).toBe(want))
  it('km bands', () => expect([25, 26, 90, 91, 160, 161, 220, 221].map(kmBand)).toEqual([1, 2, 2, 3, 3, 4, 4, 5]))
  it('Dubai hub table both ways', () => expect([interEmirateTokens('Sharjah', 'Dubai', 99), interEmirateTokens('Dubai', 'Dubai', 99)]).toEqual([2, 0]))
})

describe('B4.2 waiting, cancel, no-show', () => {
  it.each([
    ['pickup', 20, 0], ['pickup', 21, 0.5], ['pickup', 50, 0.5], ['pickup', 51, 1], ['stop', 10, 0], ['stop', 11, 0.5],
    ['airport', 40, 0], ['airport', 41, 0.5], ['stay_with_me', 1, 0.5], ['stay_with_me', 31, 1],
  ])('%s %s min → %s', (k, m, t) => expect(waitTokens(k as any, m as number)).toBe(t))
  it('cancel', () => expect([cancelTokens({ driverOnTheWay: false, pickupIsCompanyOffice: false }), cancelTokens({ driverOnTheWay: true, pickupIsCompanyOffice: false }),
    cancelTokens({ driverOnTheWay: true, pickupIsCompanyOffice: true })]).toEqual([0, 0.5, 0]))
  it('no-show', () => expect([noShowTokens({ pickupIsCompanyOffice: false }), noShowTokens({ pickupIsCompanyOffice: true })]).toEqual([1, 0]))
})

describe('B4.5 month', () => {
  it('within base, km pool, carry-over max 10%', () => {
    const r = monthBill({ baseTokens: 1000, carryIn: 0, usedTokens: 800, usedKm: 15000, price: 60, highPrice: null })
    expect(r).toMatchObject({ kmPool: 20000, extraKm: 0, aboveNormal: 0, aboveHigh: 0, carryOut: 100, amount: 60000, vat: 3000, total: 63000 })
  })
  it('extra km → tokens; above base: first 20% normal price, rest high price', () => {
    const r = monthBill({ baseTokens: 1000, carryIn: 0, usedTokens: 1200, usedKm: 20100, price: 60, highPrice: 80 })
    expect(r).toMatchObject({ extraKm: 100, extraKmTokens: 5, aboveNormal: 200, aboveHigh: 5, carryOut: 0, amount: 60000 + 200 * 60 + 5 * 80 })
  })
})

describe('places, emirates, time words', () => {
  it('emirate from coordinates / text', () => {
    expect([emirateAt(25.1972, 55.2744), emirateAt(25.3463, 55.4209), emirateAt(24.4539, 54.3773), emirateAt(25.405, 55.513)])
      .toEqual(['Dubai', 'Sharjah', 'Abu Dhabi', 'Ajman'])
    expect(emirateFromText('Al Majaz, Sharjah - United Arab Emirates')).toBe('Sharjah')
  })
  const NOW = 'Sunday 2026-12-06 19:30'
  it.each([
    ['now', 'now'], ['in 30 min', '2026-12-06 20:00'], ['tomorrow 9am', '2026-12-07 09:00'], ['at 8:15 pm', '2026-12-06 20:15'],
    ['at 7am', '2026-12-07 07:00'], ['today at 14:30', '2026-12-06 14:30'], ['to the mall', null],
  ])('"%s" → %s', (t, want) => expect(readWhen(t, NOW)).toBe(want))
  it('reads a whole request', () => {
    expect(simpleRead('from the office to Dubai Mall via ENOC in 30 min', { nowDubai: NOW }))
      .toMatchObject({ intent: 'book', pickup: 'the office', dropoff: 'Dubai Mall', stops: ['ENOC'], when: '2026-12-06 20:00' })
    expect(simpleRead('cancel A1234', { nowDubai: NOW })).toEqual({ intent: 'cancel', booking_ref: 'A1234' })
  })
  it('labels in Dubai time, AM/PM, day names', () => {
    const now = new Date('2026-12-06T15:30:00Z')     // 7:30 PM Dubai
    expect(clock(new Date('2026-12-06T04:05:00Z'))).toBe('8:05 AM')
    expect(whenLabel(new Date('2026-12-06T16:00:00Z'), now)).toBe('Today 8:00 PM')
    expect(whenLabel(new Date('2026-12-07T05:00:00Z'), now)).toBe('Tomorrow 9:00 AM')
    expect(whenLabel(new Date('2026-12-09T05:00:00Z'), now)).toBe('Wednesday 9 Dec, 9:00 AM')
  })
})
