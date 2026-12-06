// Gate 4 — journey B3.2 / B3.6.1: activation by company QR → work email → code → missing questions → profile card + tips.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { sentTo, clearSent } from './helpers/fakeWhatsApp'

let pg: ReturnType<typeof postgres>
let acc = ''
let act: typeof import('../src/business/activation')

const text = (t: string) => ({ type: 'text', text: { body: t } })
const tap = (id: string) => ({ type: 'interactive', interactive: { button_reply: { id } } })
const pick = (id: string) => ({ type: 'interactive', interactive: { list_reply: { id } } })
async function say(phone: string, m: any) { await act.handleBusinessActivation(phone, m) }
async function last(phone: string) { const s = await sentTo(phone); return s[s.length - 1] }
async function testCode(phone: string): Promise<string> {
  const s = await sentTo(phone); const m = /Test code: (\d{6})/.exec(s[s.length - 1]?.text ?? '')
  if (!m) throw new Error('no test code shown'); return m[1]
}

beforeAll(async () => {
  pg = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} })
  acc = (await pg`select account_id from companies where join_code = 'TEST-ACME'`)[0].account_id
  act = await import('../src/business/activation')
  await clearSent()
})
afterAll(async () => { await pg.end() })

describe('activation — new person, no list (company domain)', () => {
  const P = '971555100001'
  it('unknown company code', async () => {
    await say(P, text('Hi Gozy, activate · DC000'))
    expect((await last(P)).text).toMatch(/couldn't find this company code/)
  })
  it('asks for the work email, refuses a foreign one, accepts the company domain', async () => {
    expect(await act.isBusinessActivation(P, text(`Hi Gozy, activate · ${acc}`))).toBe(true)
    await say(P, text(`Hi Gozy, activate · ${acc}`))
    expect((await last(P)).text).toMatch(/Please share your work email/)
    expect(await act.isBusinessActivation(P, text('hello'))).toBe(true)          // open activation catches every message
    await say(P, text('hello'))
    expect((await last(P)).text).toMatch(/Please type your work email/)
    await say(P, text('sam@gmail.com'))
    expect((await last(P)).text).toMatch(/is not ACME Trading \(TEST\)'s/)
    await say(P, text('Sam.Lee@ACME.test'))
    expect((await last(P)).text).toMatch(/We sent a 6-digit code to s\*\*\*@acme\.test/)
  })
  it('wrong code twice, then the right one', async () => {
    const code = await testCode(P)
    const wrong = code === '111111' ? '222222' : '111111'
    await say(P, text(wrong)); expect((await last(P)).text).toBe('That code is not right. Please try again.')
    await say(P, text(wrong)); expect((await last(P)).text).toBe('That code is not right. Please try again.')
    await say(P, text(code))
    const s = await sentTo(P)
    expect(s.some(m => m.text === 'Verified ✅ Welcome to Gozy.')).toBe(true)
    expect((await last(P)).text).toBe("What's your full name?")
  })
  it('asks only the missing details, then profile card + tips', async () => {
    await say(P, text('sam lee'))
    const g = await last(P); expect(g.text).toBe('Thanks, Sam. Please choose:'); expect(g.buttons).toEqual(['Male', 'Female'])
    await say(P, tap('bact_gender_male'))
    const o = await last(P); expect(o.text).toBe('Which is your base office?'); expect(o.rows).toEqual(['ACME HQ', 'ACME Warehouse'])
    const [wh] = await pg`select id from company_places where label = 'ACME Warehouse'`
    await say(P, pick(`bact_office_${wh.id}`))
    const s = await sentTo(P)
    expect(s.some(m => m.kind === 'image' && m.text === "You're all set ✅")).toBe(true)
    expect((await last(P)).text).toMatch(/Just write what you need/)
    expect((await last(P)).text).toMatch(/Your base office: ACME Warehouse\./)
    const [u] = await pg`select full_name, gender, status, role, invited_via, whatsapp from users where lower(work_email) = 'sam.lee@acme.test'`
    expect(u).toMatchObject({ full_name: 'Sam Lee', gender: 'male', status: 'active', role: 'user', invited_via: 'qr', whatsapp: '+' + P })
    expect(await act.isBusinessActivation(P, text('office at 9'))).toBe(false)     // done → normal flow again
  })
  it('activating again → already set up + profile card', async () => {
    await say(P, text(`activate · ${acc}`))
    const s = await sentTo(P)
    expect(s[s.length - 2].text).toBe("You're already set up ✅ Hi Sam!")
    expect(s[s.length - 1].kind).toBe('image')
  })
})

describe('activation — person already on the list', () => {
  const P = '971555100002'
  it('no questions when the Admin gave everything', async () => {
    await say(P, text(`Hi Gozy, activate · ${acc}`))
    await say(P, text('maria@acme.test'))
    await say(P, text(await testCode(P)))
    const s = await sentTo(P)
    expect(s.some(m => m.text === 'Verified ✅ Welcome to Gozy, Maria.')).toBe(true)
    expect(s.some(m => /full name|Please choose|base office\?/.test(m.text))).toBe(false)
    const [u] = await pg`select whatsapp, status from users where lower(work_email) = 'maria@acme.test'`
    expect(u).toMatchObject({ whatsapp: '+' + P, status: 'active' })
  })
})

describe('activation — edge cases', () => {
  it('3 wrong codes lock for 10 minutes', async () => {
    const P = '971555100003'
    await say(P, text(`activate ${acc}`)); await say(P, text('ahmed@acme.test'))
    const code = await testCode(P); const w = code === '000000' ? '999999' : '000000'
    await say(P, text(w)); await say(P, text(w)); await say(P, text(w))
    expect((await last(P)).text).toMatch(/write to me again in 10 minutes/)
    await say(P, text(code))
    expect((await last(P)).text).toMatch(/Please wait a few minutes/)
  })
  it('blocked person on the list is told access is on hold', async () => {
    const P = '971555100004'
    await pg`update users set status = 'blocked' where lower(work_email) = 'omar@acme.test'`
    await say(P, text(`activate · ${acc}`)); await say(P, text('omar@acme.test'))
    expect((await last(P)).text).toBe('Your access is on hold. Please check with your company.')
    await pg`update users set status = 'active' where lower(work_email) = 'omar@acme.test'`
  })
  it('a number already used by another live account cannot take over someone', async () => {
    const P = '971500000011'   // Omar's number (test data)
    const [omar] = await pg`select whatsapp from users where lower(work_email) = 'omar@acme.test'`
    expect(omar.whatsapp).toBe('+971500000011')
    await say(P, text(`activate · ${acc}`))
    const s = await sentTo(P)
    expect(s[s.length - 2].text).toMatch(/already set up/)                        // same company → already set up + card
    expect(s[s.length - 1].kind).toBe('image')
  })
})
