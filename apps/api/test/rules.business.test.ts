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
