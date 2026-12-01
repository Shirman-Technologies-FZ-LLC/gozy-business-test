// ============================================================
// GOZY — MESSAGE TEMPLATES (code-authored, never AI-authored)
// File: apps/api/src/messages.ts
//
// Every transactional / money / confirmation message is built
// here by fixed code. The AI never writes these — it only
// triggers the tool; the tool sends the template.
//
// Brand rules applied (from Voice & Tone + Journey docs):
//  • Quiet, Direct, Warm, Local. Short sentences.
//  • Most-useful-fact-first (time, place).
//  • "Booked." is the confirmation word.
//  • Math invisible when normal; multi-stop shows ride count.
//  • Balance never surfaced unprompted.
//  • Credit back to plan — never "refund".
// ============================================================

export interface Waypoint { type: string; address: string }

// Count intermediate stops (pickup & destination never counted).
function countStops(waypoints: Waypoint[]): number {
  return waypoints.filter(w => w.type === 'stop').length
}

// Ride cost formula — single source of truth.
// base 1.0 + 0.5 per intermediate stop.
export function ridesForWaypoints(waypoints: Waypoint[]): number {
  return 1.0 + countStops(waypoints) * 0.5
}

// ── 1. COST CONFIRMATION (before YES) ────────────────────────
// Single-stop: math invisible (no ride count).
// Multi-stop: shows the ride count (it's a choice with a cost).
export function costConfirmation(
  pickup: string,
  stops: string[],
  destination: string,
): string {
  const lines: string[] = [`Pickup: ${pickup}`]
  stops.forEach((s, i) => lines.push(`Stop ${i + 1}: ${s}`))
  lines.push(`Drop-off: ${destination}`)
  // Multi-stop shows the ride count (a choice with a cost).
  // Single-stop hides it — math is invisible when normal.
  if (stops.length > 0) {
    const rides = 1.0 + stops.length * 0.5
    lines.push('')
    lines.push(`That's ${rides} rides for the multi-stop.`)
  }
  lines.push('')
  lines.push('Reply YES to confirm.')
  return lines.join('\n')
}

// ── 2. BOOKING CONFIRMED (after YES) ─────────────────────────
export function bookingConfirmed(
  timeLabel: string,
  pickup: string,
  stopCount: number,
): string {
  if (stopCount > 0) {
    const rides = 1.0 + stopCount * 0.5
    return `Booked. ${timeLabel} from ${pickup}. ${rides} rides for the multi-stop. \u2705`
  }
  return `Booked. ${timeLabel} from ${pickup}. \u2705`
}

// ── 3. RIDE COMPLETE (arrival) ───────────────────────────────
export function rideComplete(km: number, ridesUsed: number): string {
  return [
    'You\u2019ve arrived at your destination. \u2705',
    `Distance: ${km} km`,
    `Trips used: ${ridesUsed}`,
    'Go easy, habibi.',
    '',
    'How was your ride? Reply 1\u20135, or tell us anything.',
  ].join('\n')
}

// ── 4. CANCELLATION ──────────────────────────────────────────
export function cancellation(whenLabel: string, afterDispatch: boolean): string {
  if (afterDispatch) {
    return `${whenLabel} is off. 1 ride used since the driver was already on the way. Book again whenever.`
  }
  return `${whenLabel} is off. Credited back to your plan. The rest is unchanged.`
}

// ── 5. LOW BALANCE (once per cycle, at 5 rides) ──────────────
export function lowBalance(ridesLeft: number, renewalDate: string): string {
  return `Heads up \u2014 ${ridesLeft} rides left this cycle. Reply TOPUP for +5 rides and +100 km at AED 400, or wait for renewal on ${renewalDate}.`
}
