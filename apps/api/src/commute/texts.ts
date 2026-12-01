// ============================================================
// GOZY — COMMUTE ONBOARDING TEXTS  (B2, confirmed by AK 29–30 Oct 2026)
// File: apps/api/src/commute/texts.ts   (NEW)
// Every customer-facing line of the commute setup. The AI never writes these.
// Source: Gozy_Commute_B2_Onboarding_CONFIRMED_29Oct2026.md
// ============================================================

import { callName } from '../callName'

export const BTN_SET = 'cm_set'         // [🚗 Set my commute]
export const BTN_LATER = 'cm_later'     // [Later]
export const SET_TITLE = '🚗 Set my commute'
export const LATER_TITLE = 'Later'
export const CARD_LATER_TITLE = '🕒 Later'   // [🕒 Later] on every yellow commute card (AK, 19 Nov)

// T9 (AK 8 Nov 2026): after [Set my commute] home and office are asked ONE at a time, then the work hours.
export const SETUP_START = `Let's set up your weekday commute 🚗`
// AK 19 Nov (review 1.5): one clear question, an example with a different Friday, no buttons.
export const WORK_TIMES_ASK = `🕘 What time do you *start* and *finish* work?\nExample: 9 AM – 6 PM, Friday until 1 PM`
export const SETUP_TIMES_ASK = `🚗 *Let's set up your commute plan*\n${WORK_TIMES_ASK}`
/** "Could you please share your 🏠 *home* location? …" */
export function placeAsk(place: 'home' | 'office'): string {
  return `Could you please share your ${place === 'home' ? '🏠' : '🏢'} *${place}* location?\nYou can send a place name, an address or a location pin 📍`
}
/** "🏠 Home saved ✅ Thank you!" */
export const PLACE_SAVED = (place: 'home' | 'office') => place === 'home' ? '🏠 Home saved ✅ Thank you!' : '🏢 Office saved ✅ Thank you!'
/** gozy asked for home / office in the setup (the next place is asked only then). */
export const SETUP_ASK_RE = /share your (?:🏠|🏢) \*(?:home|office)\* location|please send your \*(?:home|office)\*/   // + the old ask (chats open at deploy)
export const LATER_REPLY = `No problem 👍 Whenever you're ready, just tell gozy when you start and finish work.`
export const ALREADY_SET = `Your commute plan is already set ✅ To see it, just ask "my plan".`

// AK 19 Nov: the 3 rules are PRINTED on every yellow card (templates/routineCardRenderer.ts COMMUTE_CARD_RULES);
// the messages under the cards carry no rule lines.
export const YELLOW_BODY = `Your commute plan is ready 👆\nPlease kindly tap *Confirm* to start.`
/** The standard text under EVERY green commute card. */
export const GREEN_BODY = `Your commute plan is set ✅\n🔔 We send a check-in card before rides.\n💬 For any change, please message me.`
/** 4th line, under the FIRST green card only. */
export const TIP = `📍 Tip: you can save other addresses as you need (school, gym, etc.)`
/** A change of the plan (a yellow card for next week, sent after the customer asked for a change). */
export const CHANGE_BODY = `Your new plan is ready 👆\nPlease kindly confirm the change 🙏`
// [🕒 Later] replies — nothing changes, the card stays and can still be confirmed.
export const CARD_LATER_FIRST = `Sure 👍 Your plan is saved. Tap *Confirm* on the card when you want to start.`
export const CARD_LATER_SAT = `No problem 👍\nPlease kindly confirm *by Sunday 6 PM* 🙏`
export const CARD_LATER_CHANGE = `No problem 👍\nYour plan stays the same until you confirm.`

export const EDIT_ASK = 'Sure 😊 What would you like to change?'
/** T9: [✏️ Edit] — no list, the customer just writes the change (plan_commute). */
export const EDIT_WRITE = `${EDIT_ASK}\nJust write it, for example:\n• "Choose another time slot: 7:30 AM"\n• "Friday finish at 1 PM"\n• "Add a stop at school"`
export const TIMES_ASK = 'Which pickup time would you like? Morning or evening, one at a time.'
export const DAYS_ASK = `Which days or rides don't you need? Just write it, for example:\n• no Wednesdays\n• no Friday evening\n• Monday and Thursday off`
export const STOP_ASK = `Send the stop: a pin, a name or an address, and tell me morning or evening 📍\nFor example:\n"Dubai American Academy, morning"`
export const PLACE_ASK = 'Which one, home or office? Send the new pin or address 📍'
/** T12 school rule (AK 8 Nov 2026): a school is never the start or the end of a plan ride. */
export const SCHOOL_REFUSAL = `Sorry, gozy rides can't start or end at a school — an adult must be in the car 🙏 You can add the school as a stop on the way, e.g. home → school → office.`
export const EXPIRED = 'That plan card has expired. Just tell gozy when you start and finish work and I’ll send a fresh one 🙂'
export const TAKEN = (t: string) => `Sorry, ${t} just filled up. Here's your plan with the closest open time 👆`

export const KM_HEADS_UP = (monthKm: number, pkgKm: number) =>
  `Heads-up: this plan uses about ${monthKm.toLocaleString('en-US')} km a month, and your package has ${pkgKm.toLocaleString('en-US')} km. You can top up anytime at gozy.ai`

export const REMINDER = (name: string) =>
  `Hi ${callName(name)} 🙏 Your package starts tomorrow. Shall we set your commute plan now? It takes one minute.`

/** The message after the 2 cards, with [🚗 Set my commute] [Later] (T9, AK 8 Nov 2026). */
export function welcomeMessage(name: string, founding: boolean): string {
  const first = founding
    ? `Welcome to gozy, ${callName(name)} 🎉 Thank you for being one of our founding members 🙏`
    : `Welcome to gozy, ${callName(name)} 🎉`
  return [
    first, '',
    `*gozy is easy* ✨`,
    `Talk to gozy like your own *driver* 🚘 or *assistant* 🤵`,
    `✍️ Text or 🎤 voice note, both work`, '',
    `🚗 *Weekdays: your commute plan*`,
    `To set up your commute plan, say:`,
    `"Gozy, set up my commute plan"`, '',
    `🌴 *Weekends and holidays: on-demand rides*`,
    `To book a ride (1 hour before), say:`,
    `"Gozy, Saturday 10 AM, home to Dubai Mall"`, '',
    `📍 *Locations*`,
    `Send a place name, an address or a location pin`, '',
    `💬 *Any questions*`,
    `Just ask me directly 🙂`,
  ].join('\n')
}

/** Start of the setup while a place is still missing: home first, then office (one at a time). */
export function placesAsk(missing: Array<'home' | 'office'>): string {
  return `${SETUP_START}\n${placeAsk(missing[0])}`
}

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "2026-11-04" → "Wed 4 Nov" */
export function dayLabel(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`)
  return `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MO[d.getUTCMonth()]}`
}
export const START_MOVED = (startYmd: string, lastYmd: string) =>
  `Done ✅ Your package now starts *${dayLabel(startYmd)}*. Last day: *${dayLabel(lastYmd)}*.`
export const START_ALREADY = (startYmd: string) =>
  `Your package already started on *${dayLabel(startYmd)}*, so the start date can't be changed now. Our team is happy to help if something is wrong 🙏`
export const START_TOO_LATE = (ymd: string) => `Your package can start at the latest on *${dayLabel(ymd)}*. Which day should it start? 🙂`
export const START_BAD_DATE = 'Which day should your package start? Please tell me a date from today on 🙂'

// ── B3 weekly cycle (confirmed by AK 1 Nov 2026: Gozy_B3_Weekly_Cycle_CONFIRMED_01Nov2026.md) ──
export const WEEK_SAT_BODY = `Your plan for next week is ready 👆\nPlease kindly confirm *by Sunday 6 PM* 🙏\nOtherwise we'll keep the same plan.`
export const WEEK_BODY = CHANGE_BODY   // a change card for next week (AK, 19 Nov)
/** Green card caption. On Sat/Sun: "… See you Monday 🚗" (the first ride day of the week). */
/** Green card caption: the ONE standard text on every green commute card (AK, 19 Nov). firstDay is no longer used. */
export const WEEK_SET = (_firstDay: string | null) => GREEN_BODY
/** "What is my plan?" — under the green card (AK 19 Nov). */
export const MY_PLAN_BODY = 'Here is your commute plan 👆'
export const WEEK_ALREADY_SET = `Your commute plan for next week is already set ✅ To see it, just ask "my plan".`
export const WEEK_STARTED = `That week has already started, so its plan can't change now 🙂 Tell me the change again and I'll send the card for next week.`

// check-in card (one ride at a time)
// AK 19–20 Nov: day names (never "tomorrow / today"), "commute" and "booked"; the words are built by CODE from the ride.
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** "Monday morning commute" — weekday of the ride (Dubai); morning < 12:00, afternoon 12:00–16:59, evening ≥ 17:00. */
export function commuteRideName(scheduledFor: Date): string {
  const d = new Date(scheduledFor.getTime() + 4 * 3600_000)
  const h = d.getUTCHours()
  return `${DAY_NAMES[d.getUTCDay()]} ${h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening'} commute`
}
export const CHECKIN_BODY = (scheduledFor: Date) => `*${commuteRideName(scheduledFor)}* is booked ✅\nPlease kindly check in before your ride 🙏`
export const CHECKIN_TITLE = '✅ Check in'
export const CHECKIN_CANCEL_TITLE = '❌ Cancel'
/** when = "Mon 7 Dec, 07:45 AM" */
export const CHECKED_IN = (when: string) => `Checked in ✅\nDriver will arrive on *${when}*`
// ❌ Cancel on the check-in card while it is FREE (AK 19–20 Nov): no question, cancelled at once, [↩️ Undo] for 5 minutes.
export const UNDO_TITLE = '↩️ Undo'
export const CANCELLED_FREE = (ref: string, when: string) => `Your ride *${ref}* is cancelled ❌\n*${when}* · Free cancellation`
export const UNDONE = (ref: string, when: string) => `Your ride *${ref}* is back ✅\n*${when}*`
export const UNDO_TOO_LATE = `Sorry, this ride can no longer be brought back 🙏`
export const ALREADY_CHECKED_IN = `You're already checked in ✅`
export const CHECKIN_GONE = (status: string) => status === 'cancelled' ? 'This ride was cancelled.' : 'This ride is already done ✅'

// weekdays are for the commute (Commute Flex)
export const WEEKDAY_REFUSAL = `Sorry, weekday rides are only\nfor your commute plan 🙏\nOther rides can be booked on\nweekends and public holidays.`
export const BEFORE_START = (startYmd: string) => `Your package starts on *${dayLabel(startYmd)}* 🙂 You can book rides from that day.`

// reminders (texts from 28 Oct)
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const shortDate = (ymd: string) => { const d = new Date(`${ymd}T12:00:00Z`); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}` }
// AK 20 Nov: one general text for every package (the same words as the template `package_ending`).
export const packageEndDate = shortDate
export const PACKAGE_ENDING = (who: string, lastYmd: string) =>
  `Hi ${who} 🙏 It's our honour to be part of your journey. Your package is valid until ${shortDate(lastYmd)}. Please kindly renew early to keep your rides going without a break.`
export const MANAGE_TITLE = 'Manage subscription'
export const TOKENS_SHORT = (who: string, balance: string) =>
  `Hi ${who} 🙏 Your tokens are running short for your planned rides. Balance: ${balance}. You can top up anytime here.`   // AK 20 Nov: general (= template `tokens_short`)
