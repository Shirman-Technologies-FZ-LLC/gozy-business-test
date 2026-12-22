// 0.5 (AK 20 Dec 2026): Business card kit — words on the 5 cards and the texts under them.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { buildCardSvg } from '../src/templates/preBookingRenderer'
import { buildConfirmedCardSvg } from '../src/templates/confirmedCardRenderer'
import { buildArrivalCardSvg } from '../src/templates/arrivalCardRenderer'
import { buildBoardingPassSvg } from '../src/templates/boardingPassRenderer'
import { buildRoutineCardSvg } from '../src/templates/routineCardRenderer'
import { TRIP_BTN, backToButton, waitTokens, waitLine, tripLine, tokenWords, etaBody, nextGoing, WAIT_CANCELLED, isAsap, ASAP_LABEL } from '../src/business/tripTexts'

const SRC = join(__dirname, '../src')
const rows = [{ label: 'Pickup', address: 'Dubai Mall' }, { label: 'Drop-off', address: 'Bay Square' }] as any
const driver = { name: 'Test Driver One', carLine: 'BYD Atto 3 · White', plate: 'TEST A 11111' }
const strip = (svg: string) => svg.replace(/href="data:[^"]+"/g, '')   // text only, no embedded images
const NEVER = /\bRIDES?\b|\b[Rr]ides?\b|MAIN DRIVER|YOUR DRIVER|[Tt]okens?\b|BALANCE|VALID UNTIL|habibi/

describe('0.5 Business cards', () => {
  it('yellow', () => {
    const s = strip(buildCardSvg({ header: { label: 'TODAY', timeEmoji: '', timeText: '5:30 PM' }, gozyId: 'DC950-4668', rows, buttons: [] } as any))
    expect(s).toContain('Tap Confirm below to book your trip.')
    expect(s).not.toMatch(NEVER)
  })
  it('green', () => {
    const s = strip(buildConfirmedCardSvg({ when_label: 'Today · 5:30 PM', rows, driver, bookingRef: 'A4821', gozyId: 'DC950-4668' } as any))
    expect(s).toContain('TRIP CONFIRMED'); expect(s).toContain('DRIVER:')
    expect(s).not.toMatch(NEVER)
  })
  it('T-15', () => {
    const s = strip(buildArrivalCardSvg({ etaMinutes: 15, driver, bookingRef: 'A4821', gozyId: 'DC950-4668' } as any))
    expect(s).toContain('DRIVER:'); expect(s).toContain('Track Driver live')
    expect(s).not.toMatch(NEVER)
  })
  it('complete: THIS TRIP tokens · km + COMPANY; waiting line; no balance / expiry / seal (AK 21 Dec)', () => {
    const base = { destination: 'Huawei Office', arrivedLabel: '5:58 PM', tripRides: '1 token', tripKm: '6 km',
      balanceRides: '21', balanceKm: '283', expiryLabel: '1 Jan 2027', billedTo: 'ACME Trading', founding: true, bookingRef: 'A4821', gozyId: 'DC950-4668' } as any
    const one = strip(buildBoardingPassSvg({ ...base, totalTokens: '1' }))
    expect(one).toContain('TRIP COMPLETE'); expect(one).toContain('THIS TRIP'); expect(one).toContain('>token<'); expect(one).toContain('ACME Trading')
    expect(one).not.toContain('283'); expect(one).not.toContain('2027'); expect(one).not.toContain('FOUNDING'); expect(one).not.toMatch(/BALANCE|VALID UNTIL/)
    const wait = strip(buildBoardingPassSvg({ ...base, totalTokens: '2.5', breakdown: [{ label: 'Waiting 1 h 10 min', value: '1.5 tokens' }, { label: 'Trip', value: '1 token' }] }))
    expect(wait).toContain('2.5'); expect(wait).toContain('>tokens<'); expect(wait).toContain('Waiting 1 h 10 min'); expect(wait).toContain('1.5 tokens')
  })
  it('schedule: trips, no tokens', () => {
    const legs = [{ timeLabel: '08:30 AM', places: [{ kind: 'pickup', address: 'JLT' }, { kind: 'dropoff', address: 'Bay Square' }] },
                  { timeLabel: '06:00 PM', places: [{ kind: 'pickup', address: 'Bay Square' }, { kind: 'dropoff', address: 'JLT' }] }] as any
    const one = strip(buildRoutineCardSvg({ daysMask: [true, false, false, false, false, false, false], startLabel: 'Monday 21 Dec 2026', scheduleType: 'schedule', legs, ridesPerWeek: '2' } as any))
    expect(one).toContain('2 trips'); expect(one).toContain('TRIP 1'); expect(one).not.toMatch(NEVER)
    const wk = strip(buildRoutineCardSvg({ daysMask: [true, true, true, true, true, false, false], startLabel: 'Mon 21 Dec', scheduleType: 'routine', legs, ridesPerWeek: '12.5', ridesPerDay: '2.5' } as any))
    expect(wk).toContain('10 trips / week'); expect(wk).not.toMatch(NEVER)
  })
  it('slogan is "go easy & cozy" on every card', () => {
    expect(readFileSync(join(SRC, 'templates/gozyCardKit.ts'), 'utf8')).toMatch(/SLOGAN_ASPECT = 6\.712/)
    expect(readFileSync(join(SRC, 'templates/routineCardRenderer.ts'), 'utf8')).toMatch(/TEAL_SLOGAN_RATIO = 6\.712/)
  })
  it('texts under the cards: no cancel rules or charges', () => {
    const t = (f: string) => readFileSync(join(SRC, f), 'utf8')
    expect(t('confirmedCard.ts')).toContain("const body = 'Your trip is booked ✅'")
    expect(t('preBookingButtons.ts')).toContain("let text = 'Cancel this trip?'")
    expect(t('preBookingButtons.ts')).not.toMatch(/No charge|It was \$\{/)
    expect(t('routineButtons.ts')).toContain("'Your schedule is set ✅'")
    expect(t('routineButtons.ts')).toContain('const text = `Cancel the whole ${what} (${rides})?`')
    expect(t('routineButtons.ts')).not.toMatch(/Free cancellation|Nothing is charged|No charge/)
    expect(t('completionCard.ts')).toContain("'Your feedback helps us improve ⭐'")
    // in-trip messages (AK 21 Dec): no charge or waiting lines, no old slogan
    const tc = t('tripChat/texts.ts'), jn = t('tripChat/journey.ts')
    expect(tc).toContain("return 'Driver has arrived ✅'")
    expect(tc).toContain("export const RIDE_STARTED = 'Your trip has started ✅\\nGozy is here if you need anything.'")
    expect(tc).not.toMatch(/\$\{REMOVE_FREE\}/)
    expect(jn).not.toMatch(/\$\{STOP_HALF\}|CHANGE_HALF : CHANGE_FREE/)
  })

  it('ASAP yellow card: NOW · ASAP when pickup is within 5 min (AK 21 Dec)', () => {
    const now = Date.now()
    expect(isAsap(new Date(now + 60_000), now)).toBe(true)
    expect(isAsap(new Date(now + 30 * 60_000), now)).toBe(false)
    const s = strip(buildCardSvg({ header: { label: 'Confirm your trip', timeEmoji: '', timeText: ASAP_LABEL }, gozyId: 'DC950-4668', rows, buttons: [] } as any))
    expect(s).toContain('>NOW<'); expect(s).toContain('>ASAP<'); expect(s).toContain('CONFIRM YOUR TRIP')
  })
  it('new trip texts and buttons (AK 21 Dec)', () => {
    const units = (t: string) => t.length                       // JS length = UTF-16 units, WhatsApp limit 20
    for (const t of Object.values(TRIP_BTN)) expect(units(t)).toBeLessThanOrEqual(20)
    expect(units(backToButton('Dubai International Financial Centre'))).toBeLessThanOrEqual(20)
    expect(backToButton('Home')).toBe('↩️ Back to Home'); expect(backToButton('Dubai Mall')).toBe('↩️ Dubai Mall')
    expect(waitTokens(70)).toBe(1.5); expect(waitTokens(30)).toBe(0.5); expect(waitTokens(31)).toBe(1); expect(waitTokens(0)).toBe(0)
    expect(waitLine(70, 1.5)).toEqual({ label: 'Waiting 1 h 10 min', value: '1.5 tokens' })
    expect(tripLine(1)).toEqual({ label: 'Trip', value: '1 token' }); expect(tokenWords(0.5)).toBe('0.5 token')
    expect(etaBody(8, 'Dubai Mall', 'Dubai Mall → Huawei Office')).toBe('Driver is on the way 🚗\nPickup in about *8 min* · Dubai Mall → Huawei Office 📍')
    expect(nextGoing('Bay Avenue')).toBe('Next: going to *Bay Avenue* ✅')
    expect(WAIT_CANCELLED).toBe('Wait cancelled ✅ Let us know whenever you need a car.')
  })
})
