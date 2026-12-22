// ============================================================
// GOZY BUSINESS — trip texts and buttons confirmed by AK, 21 Dec 2026
// (mockup: Gozy_Business_Trip_cards_final.html). One place for the words;
// each flow uses them when its plan task is built:
//   ASAP → 1.6 + 1.8 · finish card → 1.11 · Come pick me up → 1.12 · Wait for me → 1.13
// Users never see charges or rules; tokens only on the finish card.
// WhatsApp button titles: max 20 UTF-16 units (an emoji counts as 2).
// ============================================================

export const TRIP_BTN = {
  rate:         '⭐ Rate your trip',     // finish card
  waitForMe:    '⏳ Wait for me',        // finish card
  comePickMeUp: '🚗 Come pick me up',    // wait message
  cancelWait:   '✖️ Cancel wait',        // wait message
  carNow:       '🚗 Car now',            // Driver already left
  sendLocation: '📍 Send location',      // where to next
  office:       '🏢 Office',             // where to next (user's base office)
} as const

/** "↩️ Back to <last trip's pickup place>". WhatsApp allows 20 units per button (emoji = 2):
 *  "↩️ Back to " takes 11, so a longer name drops "Back to" → "↩️ Dubai Mall", then shortens with "…". */
export function backToButton(placeName: string): string {
  const name = placeName.trim()
  const full = `↩️ Back to ${name}`
  if (full.length <= 20) return full
  const room = 20 - '↩️ '.length
  return '↩️ ' + (name.length <= room ? name : name.slice(0, room - 1).trimEnd() + '…')
}

/** Pickup within this many minutes = "now" → the yellow card says NOW · ASAP (AK 21 Dec). */
export const ASAP_WINDOW_MIN = 5
export const ASAP_LABEL = 'Now, ASAP'
export function isAsap(when: Date, now = Date.now()): boolean {
  return when.getTime() - now <= ASAP_WINDOW_MIN * 60_000
}

/** Text under the finish card. */
export const FINISH_BODY = 'Your feedback helps us improve ⭐'

/** ⏳ Wait for me — Driver still there. */
export const waitStarted = (place: string) => `Driver will wait for you at *${place}* ✅`
/** ✖️ Cancel wait. */
export const WAIT_CANCELLED = 'Wait cancelled ✅ Let us know whenever you need a car.'
/** ⏳ Wait for me — Driver already left. */
export const DRIVER_LEFT = 'Driver has already left 🙏\nNeed a car now?'

/** Driver card body when the pickup is now (ASAP / Car now / Come pick me up): ETA from the system. */
export function etaBody(minutes: number, place: string, routeLabel = ''): string {
  const route = routeLabel.trim() ? routeLabel.trim() : place
  return `Driver is on the way 🚗\nPickup in about *${Math.max(1, Math.round(minutes))} min* · ${route} 📍`
}
/** Driver card body after 🚗 Come pick me up. */
export function comingBody(minutes: number, place: string): string {
  return `Driver is coming 🚗\nPickup in about *${Math.max(1, Math.round(minutes))} min* · ${place} 📍`
}

/** Where to next (after Come pick me up). The user can also just write an address or send a pin. */
export const WHERE_NEXT = 'Where to next?\nWrite the address or send a pin 📍'
/** Text above WhatsApp's own Send location button. */
export const SHARE_PLACE = 'Please share the place 📍'
/** Under the yellow card for the next trip. */
export const NEXT_TRIP_BODY = 'Your next trip is ready 👆\nPlease kindly tap *Confirm* to book.'
/** After Confirm on the next-trip yellow card (Driver is already coming). */
export const nextGoing = (place: string) => `Next: going to *${place}* ✅`
/** After Cancel on the next-trip yellow card (Driver keeps coming). */
export const NEXT_CANCELLED = 'OK 👍 Tell me where to next.'

/** Finish card token lines (B4: waiting +0.5 per 30 min started). */
export function waitLine(minutes: number, tokens: number): { label: string; value: string } {
  const h = Math.floor(minutes / 60), m = minutes % 60
  const t = h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`
  return { label: `Waiting ${t}`, value: tokenWords(tokens) }
}
export function tripLine(tokens: number): { label: string; value: string } {
  return { label: 'Trip', value: tokenWords(tokens) }
}
export function tokenWords(n: number): string {
  const v = Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10)
  return `${v} ${n <= 1 ? 'token' : 'tokens'}`
}
/** Waiting tokens: 0.5 per 30 min started (B4, Stay with me / Wait for me). */
export function waitTokens(minutes: number): number {
  return minutes <= 0 ? 0 : Math.ceil(minutes / 30) * 0.5
}
