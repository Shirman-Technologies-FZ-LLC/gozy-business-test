// ============================================================
// GOZY BUSINESS — EVERY FIXED TEXT THE USER SEES ON WHATSAPP (trips)
// File: apps/api/src/business/texts.ts
// Rules (BUILD_RULES 7): polite, short, "trip" (never ride), "Driver" (not "your driver"),
// AM/PM, day names. Tokens never on booking cards; after the trip only km + tokens used.
// ============================================================

import { DUBAI_OFFSET_MS } from './brain'

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "8:30 AM" */
export function clock(at: Date): string {
  const d = new Date(at.getTime() + DUBAI_OFFSET_MS)
  let h = d.getUTCHours(); const m = d.getUTCMinutes(); const ap = h >= 12 ? 'PM' : 'AM'
  h = h % 12 || 12
  return `${h}:${String(m).padStart(2, '0')} ${ap}`
}
/** "Today 8:30 AM" · "Tomorrow 8:30 AM" · "Monday 8 Dec, 8:30 AM" */
export function whenLabel(at: Date, now = new Date()): string {
  const d = new Date(at.getTime() + DUBAI_OFFSET_MS), n = new Date(now.getTime() + DUBAI_OFFSET_MS)
  const day = (x: Date) => Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())
  const diff = Math.round((day(d) - day(n)) / 86400_000)
  if (diff === 0) return `Today ${clock(at)}`
  if (diff === 1) return `Tomorrow ${clock(at)}`
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${clock(at)}`
}

export const tokensWord = (n: number) => `${n % 1 === 0 ? n : n.toFixed(1)} token${n === 1 ? '' : 's'}`

export const BT = {
  hello: (given: string) => `Hi ${given} 👋 Where would you like to go? You can write it like "from the office to Dubai Mall at 3 PM".`,
  askPickup: 'Where should Driver pick you up?',
  askDropoff: 'Where are you going?',
  askWhen: 'When should Driver pick you up? You can say "now" or a time like "tomorrow 8:30 AM".',
  notFound: (words: string) => `I couldn't find "${words}". Please write the place name with the area, or share a location pin 📍.`,
  pastTime: 'That time has already passed. When should Driver pick you up?',
  confirmCard: (x: { when: string; from: string; to: string; stops: string[]; car: string; note?: string | null; flight?: string | null; forName?: string | null; change?: string | null }) =>
    (x.change ? `🟡 *Please confirm the change · ${x.change}*\n\n` : `🟡 *Please confirm your trip*\n\n`) + (x.forName ? `👤 For ${x.forName}\n` : '') + `🕒 ${x.when}\n📍 ${x.from}\n` +
    x.stops.map(s => `➕ ${s}\n`).join('') +
    `🏁 ${x.to}\n🚘 ${x.car}` + (x.flight ? `\n✈️ ${x.flight}` : '') + (x.note ? `\n📝 ${x.note}` : ''),
  booked: (ref: string, when: string) => `✅ Trip booked · *${ref}*\n${when}. I'll send you the driver and car details shortly.`,
  bookedNoDriverYet: (ref: string, when: string) => `✅ Trip booked · *${ref}*\n${when}. I'll send you the driver and car details before the trip.`,
  notBooked: 'OK, nothing was booked. Write to me any time 🙂',
  bookedFor: (ref: string, when: string, name: string) => `✅ Trip booked for ${name} · *${ref}*\n${when}. ${name} gets the same messages on WhatsApp.`,
  bookedForYou: (booker: string, ref: string, when: string, from: string, to: string) => `👋 ${booker} booked a trip for you · *${ref}*\n🕒 ${when}\n📍 ${from} → ${to}\nI'll send you the driver and car details.`,
  onlyYourself: 'You can book trips only for yourself. Please ask your Admin if you need to book for others.',
  whichPerson: (name: string, list: string[]) => `I found more than one "${name}": ${list.join(', ')}. Please write the full name.`,
  noPerson: (name: string) => `I couldn't find "${name}" in your company. Please write the full name, or ask your Admin to add them.`,
  personNotActive: (name: string) => `${name} hasn't activated Gozy yet, so I can't send them the trip details. Please ask them to scan the company QR first.`,
  changed: (ref: string, when: string) => `✅ Trip ${ref} is changed · ${when}. I'll send the driver details again if they change.`,
  cannotChangeNow: (ref: string) => `Driver is already on the way for trip ${ref}, so it can't be changed now. You can cancel it and book a new one.`,
  editHint: 'Sure. What would you like to change? (place, time or car)',
  driverCard: (x: { ref: string; when: string; from: string; to: string; driver: string; car: string; plate: string }) =>
    `🟢 *Trip confirmed · ${x.ref}*\n\n🕒 ${x.when}\n📍 ${x.from} → ${x.to}\n👤 Driver: ${x.driver}\n🚘 ${x.car} · ${x.plate}`,
  tracking: (url: string) => `🚗 Driver is on the way. Track the car here:\n${url}`,
  arrived: (place: string, freeMin: number) => `📍 Driver has arrived at ${place}. Free waiting time: ${freeMin} min.`,
  completed: (x: { ref: string; km: number; tokens: number }) => `🏁 Trip complete · ${x.ref}\n${x.km} km · ${tokensWord(x.tokens)} used. Thank you!`,
  cancelAsk: (ref: string, when: string, tokens: number) =>
    `Cancel trip *${ref}* (${when})?` + (tokens > 0 ? `\nDriver is already on the way, so cancelling uses ${tokensWord(tokens)}.` : '\nCancelling now is free.'),
  cancelled: (ref: string) => `❌ Trip ${ref} is cancelled.`,
  noShow: (ref: string) => `Driver waited at the pickup but couldn't find you, so trip ${ref} was closed as a no-show. Write to me to book again.`,
  cancelledByGozy: (ref: string) => `❌ Trip ${ref} was cancelled by the Gozy team. Sorry for the trouble — write to me to book again.`,
  cannotCancelStarted: (ref: string) => `Trip ${ref} has already started, so it can't be cancelled. Driver can end it at any stop.`,
  noTrips: "You have no upcoming trips. Where would you like to go?",
  tripsList: (lines: string[]) => `Your upcoming trips:\n\n${lines.join('\n')}`,
  whichTrip: 'Which trip? Please write the trip code, like A1234.',
  tripNotFound: (ref: string) => `I couldn't find trip ${ref}.`,
  statusLine: (x: { ref: string; when: string; state: string }) => `*${x.ref}* · ${x.when}\n${x.state}`,
  routineCard: (x: { days: string; time: string; from: string; to: string; car: string; forName?: string | null }) =>
    `🟡 *Please confirm your routine*\n\n` + (x.forName ? `👤 For ${x.forName}\n` : '') + `🔁 ${x.days} · ${x.time}\n📍 ${x.from}\n🏁 ${x.to}\n🚘 ${x.car}`,
  routineSet: (code: string, days: string, time: string) => `✅ Routine *${code}* is set: ${days} at ${time}.\nI book each trip 7 days ahead and send you a day card the evening before.`,
  routineNeedsTime: 'What time should Driver pick you up on those days?',
  noRoutines: 'You have no routines. You can write, for example, "every weekday at 8 AM from home to the office".',
  routinesList: (lines: string[]) => `Your routines:\n\n${lines.join('\n')}\n\nTo stop one, write "stop routine RS1234".`,
  routineStopped: (code: string, n: number) => `Routine ${code} is stopped.` + (n ? ` ${n} booked trip${n === 1 ? ' was' : 's were'} cancelled (free).` : ''),
  whichRoutine: 'Which routine? Please write its code, like RS1234.',
  noRoutineAccess: 'Routines are not switched on for you. Please ask your Admin.',
  dayOk: 'Great, see you tomorrow ✅',
  daySkipped: (ref: string) => `Tomorrow's trip ${ref} is cancelled. The routine goes on as usual.`,
  dayChange: (ref: string) => `What time tomorrow for ${ref}?`,
  comeCard: (x: { when: string; from: string; car: string }) => `🟡 *Please confirm — a car comes to you*\n\n🕒 ${x.when}\n📍 ${x.from}\n🏁 You tell Driver (or me) where to go\n🚘 ${x.car}`,
  comeBooked: (ref: string) => `✅ Car booked · *${ref}*. When you know where you're going, just write it here (or tell Driver).`,
  destinationSet: (ref: string, to: string) => `✅ Destination for ${ref}: ${to}. Driver has it.`,
  manyCarsNotAllowed: 'Booking several cars at once is not switched on for you. Please ask your Admin.',
  teamLine: (names: string[]) => `👥 ${names.join(', ')}`,
  carsLine: (n: number, car: string) => `🚘 ${n} × ${car}`,
  bookedMany: (refs: string[], when: string, task: string | null) => `✅ ${refs.length === 1 ? 'Team trip booked' : `${refs.length} cars booked`}${task ? ` · task ${task}` : ''}\n${refs.map(r => `*${r}*`).join(' · ')}\n${when}. I'll send the driver details for each car.`,
  teamForYou: (booker: string, ref: string, when: string, from: string, to: string) => `👋 ${booker} added you to a team trip · *${ref}*\n🕒 ${when}\n📍 ${from} → ${to}`,
  help: 'I book company trips for you. Just write where and when, like "office to DXB T3 at 6 PM". You can also write "my trips" or "cancel A1234".',
  changeHow: (ref: string) => `To change trip ${ref}, please cancel it and book the new one. Cancelling now is free.`,
  notAllowed: (reason: string) => reason,
  busy: 'Sorry, something went wrong on my side. Please try again in a minute.',
  noCarNow: 'All cars are busy at that time. I booked the trip and the Gozy team is finding a car for you now.',
}

export function trackUrl(token: string): string {
  return `${process.env.APP_BASE_URL ?? 'https://business-api-test.gozy.ai'}/track/${token}`
}
