// ============================================================
// GOZY — TRIP CHAT — every customer-facing line in one place (Build 24a)
// File: apps/api/src/tripChat/texts.ts
//
// Wording locked by AK on 9 Oct 2026 (Gozy_Driver_Chat_LOCKED_A_to_D).
// WhatsApp button titles: max 20 UTF-16 units — an emoji counts as 2.
// ============================================================

export const BTN = {
  viewLocation: '📍 Driver location',      // 18 — link button on the T-15 (AK, 10 Oct; small "l" 20 Nov); WhatsApp adds ↗ itself
  writeDriver:  '💬 Write to driver',      // 18 — reply button
  cancelRide:   '❌ Cancel trip',           // 13 (AK, 20 Nov)
  backToGozy:   '↩️ Back to Gozy',          // 15
  reply:        '💬 Reply',                 // 8
  imComing:     "👍 I'm coming",            // 13  (24a-2)
  need5:        '⏱️ Need 5 min',           // 13  (24a-2)
  changeAddress: '✏️ Change address',      // 17  (D — journey changes, 24b)
  addStop:      '➕ Add stop',              // 11  (D — journey changes, 24b)
  removeStop:   '➖ Remove stop',           // 13  (24b fix 3 — only when a stop is still ahead)
} as const

/** Message after Write to driver / Reply: the channel is open. */
export function connectedText(driverFirst: string): string {
  return `🚗 You are connected with Driver ${driverFirst}. Write or send photos, he’ll see it.`
}

/** Driver line in the customer's chat. */
export function driverLine(driverFirst: string, body: string): string {
  return `🚗 ${driverFirst}: ${body}`
}

export const GOZY_HERE        = 'Gozy here 👋 How can I help?'
export const RIDE_FINISHED    = 'That trip is finished, so the chat with Driver is closed. Anything I can help with?'
export const NOT_DELIVERED    = (driverFirst: string) => `Your message to ${driverFirst} didn’t go through. Try again, or tap ↩️ Back to Gozy.`
export const TYPE_OR_PHOTO    = 'Please type your message or send a photo 🙏 (voice notes and files don’t reach the driver).'
export const PHOTO_NOT_SHOWN  = (driverFirst: string) => `🚗 ${driverFirst} sent a photo, but it couldn’t be shown here.`
export const CANCEL_TAP_HINT  = ' Tap *Yes, cancel* to confirm.'   // appended to the cancel quote while connected
export const TRY_AGAIN        = 'Couldn’t connect you just now — tap Write to driver again in a moment 🙏'
export const DRIVER_CHANGED   = 'Driver for this trip has changed. When the new driver writes to you, tap 💬 Reply. Anything else, I’m here.'
/** One memory line for the AI when a chat closes (the AI never saw the chat itself). */
export function closedMemoryLine(bookingId: string): string {
  return `[System: the customer chatted with their driver about trip ${bookingId.slice(0, 8)}; that chat is closed now. Nothing is pending from it.]`
}

/** T-15 body (under the card). routeLabel like "Home → Dubai Mall"; may be empty. */
export function t15Body(pickupTime: string, routeLabel: string): string {
  // AK 20 Nov: the same words as the template `t15_driver_card` — "Driver is on the way 🚗 / Pickup at *07:45 AM* · Home → Office 📍"
  const route = routeLabel && routeLabel.trim() ? ` · ${routeLabel.trim()}` : ''
  return `Driver is on the way 🚗\nPickup at *${pickupTime}*${route} 📍`
}
/** T-15 message 2 (AK, 10 Oct): the two reply buttons under the card. */
export function t15FallbackBody(): string {
  return '🚗 You can connect with Driver here. Write or send photos, he’ll see it.'
}

/** The single word that closes the channel from the customer side (quiet backup). */
export function isGozyWord(text: string): boolean {
  const t = (text || '').trim().toLowerCase().replace(/[.!?\s]+$/g, '')
  return t === 'gozy'
}

/** 24a-2 · C — driver tapped Arrived. carLine like "White Tesla Model 3", plate like "L-87231" (either may be empty). */
/**
 * Arrival message in Gozy's voice (AK, 11 Oct). The wait line comes from
 * waitLine(): free until (later of pickup / arrival) + free minutes — the
 * same rule as the wait charge and the driver-app timer.
 */
export function waitLine(freeUntil: string | null, driverLate: boolean): string {
  if (driverLate) return '⏱️ No waiting charge for this trip.'
  return freeUntil ? `Free waiting until *${freeUntil}*` : ''          // AK 20 Nov: short ("07:55 AM")
}
/** AK 20 Nov (review 3.5): "Driver has arrived ✅ / Free waiting until *07:55 AM*" — the driver, car and plate are on the card above. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function arrivedText(wait = ''): string {
  return 'Driver has arrived ✅'   // Gozy Business (AK 21 Dec): no waiting rule shown to the user
}
/** 24a-2 · D — driver tapped Start journey (locked by AK), with ✏️ Change address · ➕ Add stop. On-demand rides only. */
export const RIDE_STARTED = 'Your trip has started ✅\nGozy is here if you need anything.'   // AK 21 Dec
/** Commute ride (AK 20 Nov, review 3.6): NO message — a 🚗 mark on the "Driver has arrived" message.
 *  Only when the mark cannot be put (no arrival message, or WhatsApp refuses it) this short line goes out. */
export const RIDE_STARTED_MARK = '🚗'
export const RIDE_STARTED_SHORT = 'Your trip has started ✅'
/** Commute ride under way (AK 20 Nov, review 3.7): the ONE answer to any request to change or cancel THAT ride. */
export const RIDE_IN_PROGRESS = 'Sorry, this trip is already in progress 🙏\nIt cannot be changed or cancelled.'
/** Until 24b is built, a tap on Change address / Add stop answers this. */
export const JOURNEY_CHANGE_SOON = 'Journey changes are coming soon. For now, tell Driver directly 🙏'

/** After ↩️ Back to Gozy (AK, 11 Oct): confirm it and offer the way back. */
export const BACK_TO_GOZY_TEXT = '↩️ You are back with Gozy. Tap below anytime to talk to Driver again.'

// ── Build 24b — journey changes (locked 11 Oct 2026) ─────────────
export const JBTN = {
  keepCurrent: 'Keep current',
  confirm:     'Confirm',
  tryAgain:    'Try again',
  cancel:      'Cancel',
  choose:      'Choose',
  keepIt:      'Keep it',
} as const
export function askNewPlace(nowGoingTo: string): string {
  return `Where should we go instead? 📍\nType the place or send a location.\n\nNow going to: *${nowGoingTo}*`
}
export function askStopPlace(routeLine: string, hasStops: boolean): string {
  return hasStops
    ? `Where should we stop? 📍\nType the place or send a location.\n\nRoute now: ${routeLine}`
    : `Where should we stop? 📍\nType the place or send a location.\n\nThen on to: ${routeLine}`
}
export const WHICH_ONE = 'Which one do you want to change?'
export const NOT_FOUND = 'I couldn\'t find that place. Try a landmark or building name, or send a location 📍'
/** Address fix (AK, 13 Oct 2026) — same rules as booking: an area or only a road is not exact. */
export function rideAreaText(words: string): string {
  return `Thank you! 🙏 *${words}* is quite a big area 🗺️\nCould you please share the building name, a location pin 📍 or a Google Maps link? This helps Driver go to the exact spot.`
}
export function rideBranchesText(words: string, branches?: Array<{ name: string; area?: string; km?: number }>): string {
  const bs = (branches ?? []).slice(0, 3)
  if (!bs.length) return `Thank you! 🙏 There are several *${words}* places.\nCould you please share which area it is in, a location pin 📍 or a Google Maps link?`
  // #7 (fix 2, AK 13 Oct): only Google's real branches, nearest first — no list.
  const cut = (x: string, n: number) => (x.length > n ? x.slice(0, n - 1) + '…' : x)
  const lines = bs.map((b, i) => `${i + 1}. ${cut(b.name, 60)}${b.area && b.area.toLowerCase() !== b.name.toLowerCase() ? ` — ${cut(b.area, 70)}` : ''}${b.km != null ? ` (${b.km} km)` : ''}`).join('\n')
  return `Thank you! 🙏 There are several *${cut(words, 60)}* places. Which one would you like?\n${lines}\nJust reply with the number, or send a location pin 📍.`.slice(0, 1000)
}
/** #5 (fix 2): Google could only guess the street address → a pin, never the guess. */
export function rideStreetText(): string {
  return `Thank you! 🙏 I couldn't find the exact spot of this address on the map 🏡\nCould you please share a location pin 📍 (or the building name / a Google Maps link)? This helps Driver go to the exact spot.`
}
export function rideRoadText(words: string): string {
  return `Thank you! 🙏 I found *${words}*, but not the exact spot on it 🛣️\nCould you please share the building name, a location pin 📍 or a Google Maps link? This helps Driver go to the exact spot.`
}
export const CHANGE_FREE = 'First change is free ✅'
export const CHANGE_HALF = 'This change costs 0.5 token 🎟️ (charged at the end)'
export const STOP_HALF   = 'Each stop costs 0.5 token 🎟️ (charged at the end)'
/** Done lines use the booking-card rows (AK, 11 Oct): line 1 name, line 2 place name + address. */
export function addressDone(driverFirst: string, nowGoingTo: string, address = ''): string {
  return `✅ Done. ${driverFirst} has the new address.\nNow going to: *${nowGoingTo}*${address ? `\n${address}` : ''}`
}
export function stopDone(driverFirst: string, stopName: string, routeLine: string, isNext = true, address = ''): string {
  return isNext
    ? `✅ Stop added. ${driverFirst} will stop at *${stopName}* first.${address ? `\n${address}` : ''}\nRoute now: ${routeLine}`
    : `✅ Stop added: *${stopName}*${address ? `\n${address}` : ''}\nRoute now: ${routeLine}`
}
// ── Remove stop (AK, 11 Oct: free) ──
export const WHICH_STOP_REMOVE  = 'Which stop should we remove?'
export const REMOVE_FREE        = 'Removing a stop is free ✅'
export function removeCard(name: string, address: string, routeAfter: string): string {
  return `Remove stop: *${name}*?\n${address}\nRoute after: ${routeAfter}`   // no charge line (AK 21 Dec)
}
export function stopRemoved(routeLine: string): string { return `✅ Stop removed.\nRoute now: ${routeLine}` }
export const STOPS_KEPT         = 'No change 👍 Your stops stay as they are.'
export const NO_STOP_TO_REMOVE  = 'There’s no stop left to remove on this trip.'
export const STOP_REACHED_REMOVE = 'The driver already reached that stop, so it can’t be removed.'

/** Under the confirm card when the place has more than one entrance (same doors as the booking card). */
export function otherEntranceHint(example: string): string {
  return example ? `Other entrance? Just type it (e.g. "${example}").` : 'Other entrance? Just type it.'
}
export function keptCurrent(nowGoingTo: string): string { return `No change 👍 Still going to *${nowGoingTo}*.` }
export function noStopAdded(nowGoingTo: string): string { return `No stop added 👍 Still going to *${nowGoingTo}*.` }
export const RIDE_FINISHED_NO_CHANGE = 'This trip has already finished, so it can\'t be changed.'
export const NOT_STARTED_NO_CHANGE   = 'Changes open once your trip has started 🚗'
export const STOP_REACHED            = 'That stop has already been reached, so it can\'t be changed. Tap ✏️ Change address to pick another.'
export const STOP_REACHED_ADD        = 'The driver already reached that stop, so the new stop can\'t go there. Tap ➕ Add stop to try again.'
export const RIDE_FINISHED_NO_STOP   = 'This trip has already finished, so a stop can\'t be added.'
export const CARD_NOT_ACTIVE         = 'That card is no longer active. Tap ✏️ Change address or ➕ Add stop again 🙏'
export const TAP_CONFIRM             = 'Tap *Confirm* above to apply the change 👆'
export const TAP_BELOW               = 'Please tap one of the buttons above 👆'
export const ROUTE_MOVED             = 'The route changed in the meantime. Please tap the button again 🙏'
export const CHANGE_FAILED           = 'Sorry, I couldn\'t save that change — nothing was changed. Please try again in a moment 🙏'
export function positionQuestion(newName: string, stopName: string): string {
  return `Stop first at *${newName}*, or after *${stopName}*?`
}
export function positionListQuestion(newName: string): string { return `Where should *${newName}* go?` }

/** Fixed lines the quick buttons send to the driver (24a-2). */
export const QUICK = {
  im_coming: 'Customer is coming now.',
  need5:     'Customer needs 5 more minutes.',
} as const
