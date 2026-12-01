// ─── Shared trip state ──────────────────────────────────────────────────────
// Single source of truth for classifying a booking into one of six visual
// states. Used by BOTH the Command calendar dots (SchedulePanel) and the top
// bar counts (Header via useCommandData), so the two can never disagree.

import { Booking } from '../types'

export type DotState =
  | 'needs_driver' | 'delayed' | 'ongoing' | 'upcoming' | 'done' | 'cancelled'

const ONGOING = ['in_progress','activated','on_the_way','arrived','journey_started','waiting','back_in_car']

// Map the shared bookings_state view's effective_status → a dot state.
const EFF_TO_DOT: Record<string, DotState> = {
  in_progress: 'ongoing', needs_driver: 'needs_driver', delayed: 'delayed',
  upcoming: 'upcoming', completed: 'done', cancelled: 'cancelled', reset: 'cancelled',
}

export function dotState(b: Booking): DotState {
  // Prefer the shared effective_status from bookings_state (one source of truth
  // across WhatsApp, Command Center, driver app). Fall back to client derivation.
  if (b.effective_status && EFF_TO_DOT[b.effective_status]) return EFF_TO_DOT[b.effective_status]
  if (b.status === 'cancelled' || b.status === 'reset') return 'cancelled'
  if (b.status === 'completed') return 'done'
  if (ONGOING.includes(b.status)) return 'ongoing'                          // in_progress or any live status
  if (b.status === 'delayed') return 'delayed'                              // explicitly-set delayed
  if (!b.driver_id) return 'needs_driver'                                   // no driver, not started
  if (new Date(b.scheduled_for).getTime() < Date.now()) return 'delayed'    // derived: has driver, past pickup, not started
  return 'upcoming'
}

export const DOT_META: Record<DotState, { c: string; label: string }> = {
  needs_driver: { c: '#dc2626', label: 'needs driver' },
  delayed:      { c: '#d97706', label: 'late' },
  ongoing:      { c: '#16a34a', label: 'ongoing' },
  upcoming:     { c: '#2563eb', label: 'upcoming' },
  done:         { c: '#64748b', label: 'completed' },
  cancelled:    { c: '#cbd5e1', label: 'cancelled' },
}

// The order the six states are shown in (legend + top bar).
export const DOT_ORDER: DotState[] = ['needs_driver','delayed','ongoing','upcoming','done','cancelled']

// Count today's/any set of bookings by dot state. Zero-filled for all six.
export function countByState(bookings: Booking[]): Record<DotState, number> {
  const out: Record<DotState, number> = {
    needs_driver: 0, delayed: 0, ongoing: 0, upcoming: 0, done: 0, cancelled: 0,
  }
  for (const b of bookings) out[dotState(b)]++
  return out
}
