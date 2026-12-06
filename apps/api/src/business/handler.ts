// ============================================================
// GOZY BUSINESS — WHATSAPP CONVERSATION   (plan 1.9–1.12, 1.14)
// File: apps/api/src/business/handler.ts
//
// Every message from an ACTIVE company user comes here (B2C code is not used for them).
//   message → brain.read (AI: structured request only) → code: places, time, access,
//   quote, confirm card, booking, dispatch, cancel, status, list.
// One open trip draft per user (business_drafts). Buttons are idempotent: a second tap on
// Confirm finds no draft and does nothing.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { sendText, sendReplyButtons } from '../tripChat/send'
import { trace } from '../trace'
import { BusinessUser } from './whoIsWriting'
import { brain, Reading, dubaiNow, parseDubai, DUBAI_OFFSET_MS } from './brain'
import { findPlace, placeFromPin, Place } from './geo'
import { TripDraft, quote, createTrip, pickupInstant, upcomingTrips, tripByRef, cancelQuote, cancelTrip, tripById, TripRow, changeTrip, draftOfTrip, openComeTrip, setDestination } from './trips'
import { checkAccess } from './accessCheck'
import { assignTrip, ASSIGN_AHEAD_MIN } from './dispatch'
import { findColleague } from './people'
import { createRoutine, generateRoutineTrips, daysLabel, myRoutines, endRoutine, RT } from './routines'
import { BT, whenLabel, clock, trackUrl } from './texts'
import { ensureTripMessages } from './tripMessages'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

interface DraftData extends TripDraft {
  history?: Array<{ role: 'user' | 'gozy'; text: string }>
  pendingCancel?: string | null
  forUserId?: string | null          // booking for a colleague
  forName?: string | null
  editing?: { id: string; ref: string } | null   // changing a booked trip
  routineDays?: number[] | null      // building a routine
  people?: Array<{ id: string; name: string }> | null   // team trip: colleagues in the same car(s)
  cars?: number | null               // many cars at once
}
type Step = 'collect' | 'confirm' | 'cancel_confirm'
interface Draft { data: DraftData; step: Step }

export const BTN = { confirm: 'bk_confirm', change: 'bk_change', drop: 'bk_drop', cancelYes: 'bc_yes', cancelNo: 'bc_no' }

// ── draft storage ────────────────────────────────────────────
async function loadDraft(userId: string): Promise<Draft> {
  const r = rowsOf(await db.execute(sql`select data, step, updated_at from business_drafts where user_id = ${userId}::uuid`))[0]
  if (!r) return { data: {}, step: 'collect' }
  // a draft left for 6 hours is forgotten (history kept)
  const stale = Date.now() - new Date(r.updated_at).getTime() > 6 * 3600_000
  const data = typeof r.data === 'string' ? JSON.parse(r.data) : r.data
  return stale ? { data: { history: data.history ?? [] }, step: 'collect' } : { data, step: r.step }
}
async function saveDraft(u: BusinessUser, phone: string, d: Draft): Promise<void> {
  d.data.history = (d.data.history ?? []).slice(-10)
  await db.execute(sql`
    insert into business_drafts (user_id, phone, data, step, updated_at) values (${u.userId}::uuid, ${phone}, ${JSON.stringify(d.data)}::jsonb, ${d.step}, now())
    on conflict (user_id) do update set data = excluded.data, step = excluded.step, phone = excluded.phone, updated_at = now()`)
}
function clearTrip(d: Draft): Draft { return { data: { history: d.data.history ?? [] }, step: 'collect' } }

// ── replies (recorded in the short history the AI sees) ──────
function say(d: Draft, text: string) { (d.data.history ??= []).push({ role: 'gozy', text: text.slice(0, 300) }) }
async function reply(to: string, d: Draft, text: string) { say(d, text); await sendText(to, text) }
async function buttons(to: string, d: Draft, text: string, b: Array<{ id: string; title: string }>) { say(d, text); await sendReplyButtons(to, text, b) }

// ── entry point ──────────────────────────────────────────────
export interface Inbound { text?: string | null; buttonId?: string | null; pin?: { lat: number; lng: number; name?: string | null; address?: string | null } | null }

export async function handleBusinessInbound(phone: string, who: BusinessUser, msg: Inbound): Promise<void> {
  const d = await loadDraft(who.userId)
  try {
    await db.execute(sql`update users set last_inbound_at = now() where id = ${who.userId}::uuid`)
    if (msg.buttonId) await onButton(phone, who, d, msg.buttonId)
    else if (msg.pin) await onPin(phone, who, d, msg.pin)
    else if (msg.text?.trim()) await onText(phone, who, d, msg.text.trim())
  } catch (e: any) {
    console.error('[business] handler failed:', e?.message ?? e)
    trace.event({ stage: 'error', name: 'business_handler', error: String(e?.message ?? e) })
    await reply(phone, d, BT.busy)
  } finally {
    await saveDraft(who, phone, d)
  }
}

async function onButton(phone: string, u: BusinessUser, d: Draft, id: string) {
  if (id === BTN.confirm) return d.step === 'confirm' ? book(phone, u, d) : undefined     // second tap: nothing
  if (id === BTN.change) { d.step = 'collect'; return reply(phone, d, BT.editHint) }
  if (id === BTN.drop) { if (d.step === 'confirm') { Object.assign(d, clearTrip(d)); return reply(phone, d, BT.notBooked) } return }
  if (id.startsWith(BTN.cancelYes)) return d.step === 'cancel_confirm' ? doCancel(phone, u, d) : undefined
  if (id.startsWith('rt_')) return onDayCard(phone, u, d, id)
  if (id === BTN.cancelNo) { if (d.step === 'cancel_confirm') { d.data.pendingCancel = null; d.step = 'collect'; return reply(phone, d, 'OK, the trip stays as it is ✅') } return }
}

async function onPin(phone: string, u: BusinessUser, d: Draft, pin: NonNullable<Inbound['pin']>) {
  const p = await placeFromPin(pin.lat, pin.lng, pin.name, pin.address)
  ;(d.data.history ??= []).push({ role: 'user', text: `[location pin: ${p.label}]` })
  if (!d.data.pickup) d.data.pickup = p
  else if (!d.data.dropoff) d.data.dropoff = p
  else d.data.dropoff = p
  d.step = 'collect'
  await next(phone, u, d)
}

async function onText(phone: string, u: BusinessUser, d: Draft, text: string) {
  const places = await placeNames(u)
  const upcoming = (await upcomingTrips(u.userId, 5)).map(t => ({ ref: t.ref, when: whenLabel(t.scheduledFor), from: t.from, to: t.to }))
  const r = await brain.read(text, {
    nowDubai: dubaiNow(), givenName: u.givenName, companyName: u.company.name, places,
    draft: d.step === 'collect' && !hasAny(d.data) ? null : publicDraft(d.data), history: d.data.history ?? [], upcoming,
  })
  ;(d.data.history ??= []).push({ role: 'user', text: text.slice(0, 300) })

  switch (r.intent) {
    case 'yes':
      if (d.step === 'confirm') return book(phone, u, d)
      if (d.step === 'cancel_confirm') return doCancel(phone, u, d)
      return hasAny(d.data) ? next(phone, u, d) : reply(phone, d, BT.hello(u.givenName))
    case 'no':
      if (d.step === 'confirm') { Object.assign(d, clearTrip(d)); return reply(phone, d, BT.notBooked) }
      if (d.step === 'cancel_confirm') { d.data.pendingCancel = null; d.step = 'collect'; return reply(phone, d, 'OK, the trip stays as it is ✅') }
      if (hasAny(d.data)) { Object.assign(d, clearTrip(d)); return reply(phone, d, BT.notBooked) }
      return reply(phone, d, 'OK 🙂')
    case 'cancel': return askCancel(phone, u, d, r.booking_ref ?? null)
    case 'status': return status(phone, u, d, r.booking_ref ?? null)
    case 'my_trips': return listTrips(phone, u, d)
    case 'my_routines': return listRoutines(phone, u, d)
    case 'stop_routine': return stopRoutine(phone, u, d, r.routine_code ?? null)
    case 'change': {
      if (!r.booking_ref && (d.step === 'confirm' || hasAny(d.data)) && !d.data.editing) return applyBooking(phone, u, d, r)
      const t = await pickTrip(u, r.booking_ref ?? null)
      if (t === 'many') return listTrips(phone, u, d, BT.whichTrip)
      if (!t) return reply(phone, d, r.booking_ref ? BT.tripNotFound(r.booking_ref) : BT.noTrips)
      if (t.enRoute || t.started || ['cancelled', 'completed', 'no_show'].includes(t.status)) return reply(phone, d, BT.cannotChangeNow(t.ref))
      const loaded = await draftOfTrip(t.id)
      if (!loaded) return reply(phone, d, BT.tripNotFound(t.ref))
      d.data = { history: d.data.history, ...loaded.draft, editing: { id: t.id, ref: t.ref }, forUserId: loaded.forUserId, forName: loaded.forName }
      if (!r.pickup && !r.dropoff && !r.when && !r.stops?.length && !r.vehicle) { d.step = 'collect'; return reply(phone, d, BT.editHint) }
      return applyBooking(phone, u, d, { ...r, booking_ref: null })
    }
    case 'book': return applyBooking(phone, u, d, r)
    case 'help': return reply(phone, d, r.reply?.trim() || BT.help)
    default:
      if (hasAny(d.data) && d.step === 'collect') return next(phone, u, d)
      return reply(phone, d, r.reply?.trim() || BT.hello(u.givenName))
  }
}

function hasAny(x: DraftData) { return !!(x.pickup || x.dropoff || x.when || x.stops?.length || x.editing) }
function publicDraft(x: DraftData) {
  return { pickup: x.pickup?.label ?? null, dropoff: x.dropoff?.label ?? null, stops: (x.stops ?? []).map(s => s.label), when: x.when ?? null,
           vehicle: x.vehicle ?? null, for: x.forName ?? null, changing_trip: x.editing?.ref ?? null }
}

async function placeNames(u: BusinessUser): Promise<string[]> {
  const r = rowsOf(await db.execute(sql`
    select label from company_places where company_id = ${u.company.id}::uuid and status = 'active'
    union all select label from user_places where user_id = ${u.userId}::uuid and status = 'active'`))
  return r.map(x => String(x.label))
}

// ── building the trip ────────────────────────────────────────
async function applyBooking(phone: string, u: BusinessUser, d: Draft, r: Reading) {
  if (d.step !== 'collect') d.step = 'collect'
  const ctx = { userId: u.userId, companyId: u.company.id, baseOfficeId: u.baseOfficeId }
  // "come" trip waiting for its destination: a bare destination goes to that trip
  if (r.dropoff && !r.pickup && !r.when && !r.come && !hasAny(d.data)) {
    const open = await openComeTrip(u.userId)
    if (open) {
      const p = await findPlace(r.dropoff, ctx)
      if (!p) return reply(phone, d, BT.notFound(r.dropoff))
      await setDestination(open.id, p)
      return reply(phone, d, BT.destinationSet(open.ref, p.label))
    }
  }
  // a whole new request (both places, or "send me a car") starts a fresh trip — nothing old is carried over by mistake
  if (!d.data.editing && (r.come || (r.pickup && r.dropoff))) d.data = { history: d.data.history }
  if (r.come && !r.dropoff && !d.data.editing) d.data.come = true
  const resolve = async (words: string | null | undefined): Promise<Place | 'missing' | null> => {
    if (!words?.trim()) return null
    return (await findPlace(words, ctx)) ?? 'missing'
  }
  for (const [key, words] of [['pickup', r.pickup], ['dropoff', r.dropoff]] as const) {
    const p = await resolve(words)
    if (p === 'missing') return reply(phone, d, BT.notFound(words!))
    if (p) d.data[key] = p
  }
  if (r.stops?.length) {
    const st: Place[] = []
    for (const w of r.stops) { const p = await resolve(w); if (p === 'missing') return reply(phone, d, BT.notFound(w)); if (p) st.push(p) }
    d.data.stops = st
  }
  if (r.for_person && !d.data.editing) {
    if (!u.access?.bookForOthers) return reply(phone, d, BT.onlyYourself)
    const f = await findColleague(u.company.id, r.for_person)
    if (f.kind === 'none') return reply(phone, d, BT.noPerson(r.for_person))
    if (f.kind === 'many') return reply(phone, d, BT.whichPerson(r.for_person, f.names))
    if (f.user.status !== 'active') return reply(phone, d, BT.personNotActive(f.user.fullName))
    if (f.user.id !== u.userId) { d.data.forUserId = f.user.id; d.data.forName = f.user.fullName }
  }
  if (r.people?.length && !d.data.editing) {
    if (!u.access?.bookForOthers) return reply(phone, d, BT.onlyYourself)
    const team: Array<{ id: string; name: string }> = []
    for (const name of r.people) {
      const f = await findColleague(u.company.id, name)
      if (f.kind === 'none') return reply(phone, d, BT.noPerson(name))
      if (f.kind === 'many') return reply(phone, d, BT.whichPerson(name, f.names))
      if (f.user.status !== 'active') return reply(phone, d, BT.personNotActive(f.user.fullName))
      if (f.user.id !== u.userId && !team.some(t => t.id === f.user.id)) team.push({ id: f.user.id, name: f.user.fullName })
    }
    d.data.people = team
  }
  if (r.cars && r.cars > 1 && !d.data.editing) {
    if (!u.access?.manyCars) return reply(phone, d, BT.manyCarsNotAllowed)
    d.data.cars = Math.min(20, r.cars)
  }
  if (r.routine_days?.length && !d.data.editing) {
    if (u.access && !u.access.routines) return reply(phone, d, BT.noRoutineAccess)
    d.data.routineDays = [...new Set(r.routine_days.filter(x => x >= 1 && x <= 7))].sort()
  }
  if (d.data.come && !d.data.pickup) d.data.pickup = await lastDropOrOffice(u)
  if (r.when) d.data.when = r.when
  if (r.vehicle) d.data.vehicle = r.vehicle
  if (r.flight_no) d.data.flightNo = r.flight_no
  if (r.note) d.data.note = r.note
  return next(phone, u, d)
}

/** Ask for the next missing thing, or show the confirm card. */
async function next(phone: string, u: BusinessUser, d: Draft) {
  const x = d.data
  if (!x.pickup) return reply(phone, d, BT.askPickup)
  if (x.come && !x.dropoff) return comeCard(phone, u, d)
  if (!x.dropoff) return reply(phone, d, BT.askDropoff)
  if (!x.when) return reply(phone, d, x.routineDays?.length ? BT.routineNeedsTime : BT.askWhen)
  if (x.routineDays?.length && x.when === 'now') { x.when = null; return reply(phone, d, BT.routineNeedsTime) }
  const at = pickupInstant(x.when)
  if (!at) { x.when = null; return reply(phone, d, BT.askWhen) }
  if (x.when !== 'now' && at.getTime() < Date.now() - 2 * 60_000 && !x.routineDays?.length) { x.when = null; return reply(phone, d, BT.pastTime) }

  const vehicle = await vehicleFor(u, x)
  const denied = await accessDenied(u, x, at, vehicle)
  if (denied) return reply(phone, d, denied)
  d.step = 'confirm'
  if (x.routineDays?.length) {
    const rAccess = await checkAccess(x.forUserId ?? u.userId, { routine: true })
    if (!rAccess.allowed) { d.step = 'collect'; return reply(phone, d, rAccess.reason ?? BT.noRoutineAccess) }
    return buttons(phone, d, BT.routineCard({ days: daysLabel(x.routineDays), time: clock(at), from: x.pickup.label, to: x.dropoff.label,
      car: vehicle === 'executive' ? 'Executive car' : 'Team car', forName: x.forName }),
      [{ id: BTN.confirm, title: 'Confirm' }, { id: BTN.change, title: 'Change' }, { id: BTN.drop, title: 'Cancel' }])
  }
  const carName = vehicle === 'executive' ? 'Executive car' : 'Team car'
  const nCars = carsNeeded(x)
  let card = BT.confirmCard({
    when: x.when === 'now' ? 'Now' : whenLabel(at), from: x.pickup.label, to: x.dropoff.label, stops: (x.stops ?? []).map(s => s.label),
    car: nCars > 1 ? `${nCars} × ${carName}` : carName, note: x.note, flight: x.flightNo, forName: x.forName, change: x.editing?.ref ?? null,
  })
  if (x.people?.length) card += `\n${BT.teamLine([u.fullName, ...x.people.map(p => p.name)])}`
  return buttons(phone, d, card, [{ id: BTN.confirm, title: 'Confirm' }, { id: BTN.change, title: 'Change' }, { id: BTN.drop, title: 'Cancel' }])
}

export function chooseVehicle(u: Pick<BusinessUser, 'access'>, asked: 'team' | 'executive' | null): 'team' | 'executive' {
  const v = u.access?.vehicleType ?? 'any'
  if (v === 'executive_only') return 'executive'
  if (v === 'team_only') return asked ?? 'team'          // asking for executive → access check says no, with the reason
  if (v === 'executive_first') return asked ?? 'executive'
  return asked ?? 'team'
}

/** The car type follows the RIDER's access (a colleague's when booking for them). */
async function vehicleFor(u: BusinessUser, x: DraftData): Promise<'team' | 'executive'> {
  if (!x.forUserId) return chooseVehicle(u, x.vehicle ?? null)
  const r = rowsOf(await db.execute(sql`select vehicle_type from access_profiles where user_id = ${x.forUserId}::uuid`))[0]
  return chooseVehicle({ access: { vehicleType: r?.vehicle_type ?? 'any' } as any }, x.vehicle ?? null)
}

/** null = allowed; otherwise the one line to tell the user. Booker (for others) and rider are both checked. */
async function accessDenied(u: BusinessUser, x: DraftData, at: Date, vehicle: 'team' | 'executive'): Promise<string | null> {
  const req = { pickupAt: at, vehicleType: vehicle,
    pickupCompanyPlace: x.pickup!.kind === 'office' || x.pickup!.kind === 'shared', dropoffCompanyPlace: x.dropoff!.kind === 'office' || x.dropoff!.kind === 'shared' }
  if (x.forUserId) {
    const mine = await checkAccess(u.userId, { forOthers: true })
    if (!mine.allowed) return mine.reason ?? BT.onlyYourself
  }
  const a = await checkAccess(x.forUserId ?? u.userId, req)
  if (a.allowed) return null
  trace.event({ stage: 'net', name: 'business_access_denied', payload: { rule: a.rule, forOther: !!x.forUserId } })
  return (x.forUserId && a.reason) ? `${x.forName}: ${a.reason}` : (a.reason ?? BT.busy)
}

// ── "come": a car comes to the user, destination later (B3). Always goes ahead; outside access → flagged. ──
async function lastDropOrOffice(u: BusinessUser): Promise<Place | null> {
  const last = rowsOf(await db.execute(sql`select waypoints->-1 as w from bookings where user_id = ${u.userId}::uuid and status = 'completed'
    and completed_at > (now() at time zone 'UTC') - interval '12 hours' and not coalesce((waypoints->-1->>'later')::boolean, false)
    order by completed_at desc limit 1`))[0]?.w
  if (last?.address) return { label: last.place_name ?? last.address, address: last.address, lat: last.lat ?? null, lng: last.lng ?? null,
                              emirate: last.emirate ?? null, kind: last.kind ?? 'google', officeId: last.office_id ?? null }
  return findPlace('office', { userId: u.userId, companyId: u.company.id, baseOfficeId: u.baseOfficeId })
}
async function comeCard(phone: string, u: BusinessUser, d: Draft) {
  const x = d.data
  if (!x.when) x.when = 'now'
  const at = pickupInstant(x.when) ?? new Date()
  const vehicle = await vehicleFor(u, x)
  d.step = 'confirm'
  return buttons(phone, d, BT.comeCard({ when: x.when === 'now' ? 'Now' : whenLabel(at), from: x.pickup!.label, car: vehicle === 'executive' ? 'Executive car' : 'Team car' }),
    [{ id: BTN.confirm, title: 'Confirm' }, { id: BTN.change, title: 'Change' }, { id: BTN.drop, title: 'Cancel' }])
}
async function bookCome(phone: string, u: BusinessUser, d: Draft) {
  const x = d.data
  const at = pickupInstant(x.when ?? 'now') ?? new Date()
  const vehicle = await vehicleFor(u, x)
  const a = await checkAccess(u.userId, { pickupAt: at, vehicleType: vehicle, pickupCompanyPlace: x.pickup!.kind === 'office' || x.pickup!.kind === 'shared' })
  const q = await quote({ ...x, dropoff: x.pickup })
  const trip = await createTrip({ companyId: u.company.id, userId: u.userId, bookedByUserId: u.userId, draft: { ...x, dropoff: null }, vehicleType: vehicle,
                                  quote: { ...q, tokens: 1, km: null }, outsideAccess: a.allowed ? null : (a.rule ?? 'outside access') })
  Object.assign(d, clearTrip(d))
  if (trip.scheduledFor.getTime() - Date.now() <= ASSIGN_AHEAD_MIN * 60_000) await assignTrip(trip.bookingId)
  await reply(phone, d, BT.comeBooked(trip.ref))
  await ensureTripMessages(trip.bookingId)
}

async function book(phone: string, u: BusinessUser, d: Draft) {
  const x = d.data
  if (x.come && !x.dropoff && x.pickup) return bookCome(phone, u, d)
  if (!x.pickup || !x.dropoff || !x.when) { d.step = 'collect'; return next(phone, u, d) }
  const vehicle = await vehicleFor(u, x)
  const at = pickupInstant(x.when)!
  // check again at the moment of booking (the card may be old)
  const denied = await accessDenied(u, x, at, vehicle)
  if (denied) { d.step = 'collect'; return reply(phone, d, denied) }
  if (x.routineDays?.length) {
    const hhmm = clock(at)
    const t24 = new Date(at.getTime() + DUBAI_OFFSET_MS).toISOString().slice(11, 16)
    const rt = await createRoutine({ companyId: u.company.id, userId: x.forUserId ?? u.userId, bookedBy: u.userId, days: x.routineDays, time: t24,
                                     pickup: x.pickup, dropoff: x.dropoff, vehicle })
    const days = daysLabel(x.routineDays)
    Object.assign(d, clearTrip(d))
    await reply(phone, d, BT.routineSet(rt.code, days, hhmm))
    await generateRoutineTrips()
    return
  }
  const q = await quote(x)
  if (x.editing) {
    const ch = await changeTrip(x.editing.id, x, vehicle, q)
    const ref = x.editing.ref
    Object.assign(d, clearTrip(d))
    if ('error' in ch) return reply(phone, d, BT.cannotChangeNow(ref))
    if (ch.at.getTime() - Date.now() <= ASSIGN_AHEAD_MIN * 60_000) await assignTrip(x.editing.id)
    await reply(phone, d, BT.changed(ref, whenLabel(ch.at)))
    await ensureTripMessages(x.editing.id)
    return
  }
  if (carsNeeded(x) > 1 || x.people?.length) return bookGroup(phone, u, d, vehicle, q)
  const riderId = x.forUserId ?? u.userId
  const trip = await createTrip({ companyId: u.company.id, userId: riderId, bookedByUserId: u.userId, draft: x, vehicleType: vehicle, quote: q,
                                  taskTitle: x.forUserId ? `Trip for ${x.forName}` : null })
  const forName = x.forName
  Object.assign(d, clearTrip(d))
  const label = x.when === 'now' ? 'Pickup now' : whenLabel(trip.scheduledFor)
  let car = null
  if (trip.scheduledFor.getTime() - Date.now() <= ASSIGN_AHEAD_MIN * 60_000) car = await assignTrip(trip.bookingId)
  if (forName) {
    await reply(phone, d, BT.bookedFor(trip.ref, label, forName))
    const rider = rowsOf(await db.execute(sql`select whatsapp from users where id = ${riderId}::uuid`))[0]
    if (rider?.whatsapp) await sendText(String(rider.whatsapp).replace(/\D/g, ''), BT.bookedForYou(u.fullName, trip.ref, label, x.pickup.label, x.dropoff.label))
  } else {
    await reply(phone, d, car ? BT.booked(trip.ref, label) : BT.bookedNoDriverYet(trip.ref, label))
  }
  await ensureTripMessages(trip.bookingId)            // driver card right away when a car was found
}

// ── team trip / many cars (B3: max 4 people per car; 1 token per car) ──
function carsNeeded(x: DraftData): number {
  const people = 1 + (x.people?.length ?? 0)
  return Math.max(x.cars ?? 1, Math.ceil(people / 4))
}
async function bookGroup(phone: string, u: BusinessUser, d: Draft, vehicle: 'team' | 'executive', q: Awaited<ReturnType<typeof quote>>) {
  const x = d.data
  const n = carsNeeded(x)
  const riders = [{ id: x.forUserId ?? u.userId, name: x.forName ?? u.fullName }, ...(x.people ?? [])]
  const per = Math.ceil(riders.length / n)
  const title = x.people?.length ? `Team trip · ${riders.length} people` : `${n} cars`
  const refs: string[] = []; const ids: string[] = []
  let taskId: string | null = null
  for (let i = 0; i < n; i++) {
    const group = riders.slice(i * per, (i + 1) * per)
    const lead = group[0] ?? riders[0]
    const trip = await createTrip({ companyId: u.company.id, userId: lead.id, bookedByUserId: u.userId, draft: x, vehicleType: vehicle, quote: q,
                                    taskTitle: i === 0 ? title : null })
    if (i === 0) taskId = rowsOf(await db.execute(sql`select task_id from bookings where id = ${trip.bookingId}::uuid`))[0]?.task_id ?? null
    else if (taskId) await db.execute(sql`update bookings set task_id = ${taskId}::uuid where id = ${trip.bookingId}::uuid`)
    for (const p of group) await db.execute(sql`insert into business_trip_people (booking_id, user_id) values (${trip.bookingId}::uuid, ${p.id}::uuid) on conflict do nothing`)
    refs.push(trip.ref); ids.push(trip.bookingId)
  }
  if (n > 1) await db.execute(sql`update bookings set team_ref = ${refs[0]} where id = any(${'{' + ids.join(',') + '}'}::uuid[])`)
  const task = taskId ? String(rowsOf(await db.execute(sql`select code from tasks where id = ${taskId}::uuid`))[0]?.code ?? '') : null
  const label = x.when === 'now' ? 'Pickup now' : whenLabel(pickupInstant(x.when)!)
  const from = x.pickup!.label, to = x.dropoff!.label
  Object.assign(d, clearTrip(d))
  for (const id of ids) if (pickupInstant(x.when)!.getTime() - Date.now() <= ASSIGN_AHEAD_MIN * 60_000) await assignTrip(id)
  await reply(phone, d, BT.bookedMany(refs, label, task))
  for (let i = 0; i < ids.length; i++) {
    const others = rowsOf(await db.execute(sql`select u.whatsapp from business_trip_people p join users u on u.id = p.user_id
      where p.booking_id = ${ids[i]}::uuid and u.id <> ${u.userId}::uuid and u.whatsapp is not null`))
    for (const o of others) await sendText(String(o.whatsapp).replace(/\D/g, ''), BT.teamForYou(u.fullName, refs[i], label, from, to))
    await ensureTripMessages(ids[i])
  }
}

// ── cancel ───────────────────────────────────────────────────
async function pickTrip(u: BusinessUser, ref: string | null): Promise<TripRow | null | 'many'> {
  if (ref) return tripByRef(u.userId, ref)
  const list = await upcomingTrips(u.userId, 5)
  if (list.length === 1) return list[0]
  return list.length ? 'many' : null
}

async function askCancel(phone: string, u: BusinessUser, d: Draft, ref: string | null) {
  if (!ref && d.step === 'confirm') { Object.assign(d, clearTrip(d)); return reply(phone, d, BT.notBooked) }
  const t = await pickTrip(u, ref)
  if (t === 'many') return listTrips(phone, u, d, BT.whichTrip)
  if (!t) return reply(phone, d, ref ? BT.tripNotFound(ref) : BT.noTrips)
  if (t.started) return reply(phone, d, BT.cannotCancelStarted(t.ref))
  if (['cancelled', 'completed'].includes(t.status)) return reply(phone, d, BT.cancelled(t.ref))
  const cost = await cancelQuote(t.id)
  d.data.pendingCancel = t.id
  d.step = 'cancel_confirm'
  return buttons(phone, d, BT.cancelAsk(t.ref, whenLabel(t.scheduledFor), cost), [{ id: BTN.cancelYes, title: 'Yes, cancel' }, { id: BTN.cancelNo, title: 'Keep it' }])
}

async function doCancel(phone: string, u: BusinessUser, d: Draft) {
  const id = d.data.pendingCancel
  d.data.pendingCancel = null
  d.step = 'collect'
  if (!id) return
  const t = await tripById(id)
  if (!t || (t.userId !== u.userId && !(await bookedBy(id, u.userId)))) return
  const r = await cancelTrip(id, 'user')
  return reply(phone, d, r.already && t.started ? BT.cannotCancelStarted(t.ref) : BT.cancelled(t.ref))
}
async function bookedBy(id: string, userId: string) {
  return rowsOf(await db.execute(sql`select 1 from bookings where id = ${id}::uuid and booked_by_user_id = ${userId}::uuid`)).length > 0
}

// ── status / list ────────────────────────────────────────────
function stateOf(t: TripRow): string {
  if (t.started) return 'On the way to the destination 🚗'
  if (t.arrived) return `Driver ${t.driverName ?? ''} has arrived 📍`.replace('  ', ' ')
  if (t.enRoute) return `Driver ${t.driverName ?? ''} is on the way 🚗 · ${t.car ?? ''} ${t.plate ?? ''}`.trim()
  if (t.driverName) return `Driver: ${t.driverName} · ${t.car ?? ''} ${t.plate ?? ''}`.trim()
  return 'Booked ✅ Driver details come before the trip.'
}

async function status(phone: string, u: BusinessUser, d: Draft, ref: string | null) {
  const t = ref ? await tripByRef(u.userId, ref) : (await upcomingTrips(u.userId, 1))[0] ?? null
  if (!t) return reply(phone, d, ref ? BT.tripNotFound(ref) : BT.noTrips)
  let text = BT.statusLine({ ref: t.ref, when: whenLabel(t.scheduledFor), state: stateOf(t) })
  if (t.enRoute && t.trackingToken) text += `\n${trackUrl(t.trackingToken)}`
  return reply(phone, d, text)
}

async function listTrips(phone: string, u: BusinessUser, d: Draft, head?: string) {
  const list = await upcomingTrips(u.userId, 5)
  if (!list.length) return reply(phone, d, BT.noTrips)
  const lines = list.map(t => `*${t.ref}* · ${whenLabel(t.scheduledFor)}\n${t.from} → ${t.to}`)
  return reply(phone, d, (head ? head + '\n\n' : '') + BT.tripsList(lines))
}


// ── routines ─────────────────────────────────────────────────
async function listRoutines(phone: string, u: BusinessUser, d: Draft) {
  const list = await myRoutines(u.userId)
  if (!list.length) return reply(phone, d, BT.noRoutines)
  return reply(phone, d, BT.routinesList(list.map(r => `*${r.code}* · ${daysLabel(r.days)} · ${clock(new Date(Date.UTC(2026, 0, 1, ...String(r.hhmm).split(':').map(Number) as [number, number]) - DUBAI_OFFSET_MS))}\n${r.from_label} → ${r.to_label}`)))
}
async function stopRoutine(phone: string, u: BusinessUser, d: Draft, code: string | null) {
  const list = await myRoutines(u.userId)
  const r = code ? list.find(x => x.code === code.toUpperCase()) : list.length === 1 ? list[0] : null
  if (!r) return reply(phone, d, list.length ? BT.whichRoutine : BT.noRoutines)
  const n = await endRoutine(r.id)
  return reply(phone, d, BT.routineStopped(r.code, n))
}
async function onDayCard(phone: string, u: BusinessUser, d: Draft, id: string) {
  const [kind, bookingId] = id.split(':')
  const t = bookingId ? await tripById(bookingId) : null
  if (!t || (t.userId !== u.userId && !(await bookedBy(t.id, u.userId)))) return
  if (kind === RT.ok) return reply(phone, d, BT.dayOk)
  if (['cancelled', 'completed'].includes(t.status)) return reply(phone, d, BT.cancelled(t.ref))
  if (kind === RT.skip) { await cancelTrip(t.id, 'user'); return reply(phone, d, BT.daySkipped(t.ref)) }
  if (kind === RT.change) {
    const loaded = await draftOfTrip(t.id)
    if (!loaded) return
    d.data = { history: d.data.history, ...loaded.draft, when: null, editing: { id: t.id, ref: t.ref }, forUserId: loaded.forUserId, forName: loaded.forName }
    d.step = 'collect'
    return reply(phone, d, BT.dayChange(t.ref))
  }
}

// keep for tests
export const _test = { loadDraft, chooseVehicle, clock, parseDubai, DUBAI_OFFSET_MS }
