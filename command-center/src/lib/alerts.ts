// ─── Shared live-alert derivation ───────────────────────────────────────────
// Single source of truth for the LIVE alerts computed from current booking
// state. Used by the Command top bar / alert queue (useCommandData) AND the
// Performance "open alerts by level" summary, so their counts always agree.

import { Booking, DriverConflict, Alert, IncidentLevel } from '../types'
import { getRoute, shortAddress } from './utils'

// "Origin → Destination" short route from waypoints
function routeOf(wp: Booking['waypoints']): string {
  const r = getRoute(wp)
  return `${shortAddress(r.origin)} → ${shortAddress(r.dest)}`
}

export function deriveAlerts(
  bookings:  Booking[],
  conflicts: DriverConflict[],
): Alert[] {
  const alerts: Alert[] = []
  const nowMs  = Date.now()

  // Unassigned rides
  bookings
    .filter(b => !b.driver_id && b.status !== 'completed' && b.status !== 'cancelled' && b.status !== 'reset')
    .forEach(b => {
      const minsToPickup = Math.round((new Date(b.scheduled_for).getTime() - nowMs) / 60000)
      alerts.push({
        id:          `unassigned-${b.id}`,
        type:        'unassigned_ride',
        level:       1 as IncidentLevel,
        title:       'Unassigned ride',
        subtitle:    `${b.subscribers?.name ?? '?'} · ${minsToPickup > 0 ? minsToPickup + 'm to pickup' : 'now'}`,
        time:        b.scheduled_for,
        pickupAt:    b.scheduled_for,
        personName:  b.subscribers?.name ?? '—',
        route:       routeOf(b.waypoints),
        actionLabel: 'Schedule driver',
        actionRoute: '/dispatch',
        bookingId:   b.id,
        subscriberId: b.subscriber_id,
      })
    })

  // Late drivers — assigned but past scheduled_for + 10min and not yet in progress
  bookings
    .filter(b =>
      b.driver_id &&
      // Only a CONFIRMED driver can be "late". An unconfirmed (scheduled) trip past
      // pickup is a miss/never-confirmed case, not a late driver — handled elsewhere.
      b.status === 'assigned' &&
      new Date(b.scheduled_for).getTime() < nowMs - 10 * 60000
    )
    .forEach(b => {
      const minsLate = Math.round((nowMs - new Date(b.scheduled_for).getTime()) / 60000)
      const level    = minsLate >= 20 ? 1 : 2
      alerts.push({
        id:          `late-${b.id}`,
        type:        minsLate >= 20 ? 'driver_late_critical' : 'driver_late_urgent',
        level:       level as IncidentLevel,
        title:       `Driver late +${minsLate} min`,
        subtitle:    `${b.drivers?.name ?? '?'} → ${b.subscribers?.name ?? '?'}`,
        time:        b.scheduled_for,
        pickupAt:    b.scheduled_for,
        personName:  b.subscribers?.name ?? '—',
        route:       `${b.drivers?.name ?? '—'} · ${routeOf(b.waypoints)}`,
        actionLabel: minsLate >= 20 ? 'Replace driver' : 'Call driver',
        actionRoute: '/dispatch',
        bookingId:   b.id,
        driverId:    b.driver_id ?? undefined,
      })
    })

  // Driver not activated — 30 min before pickup
  bookings
    .filter(b => {
      // Only CONFIRMED trips can be "not activated". A scheduled (unconfirmed) trip
      // near pickup is expected until the driver confirms — not an alert.
      if (!b.driver_id || b.status !== 'assigned') return false
      const minsTo = Math.round((new Date(b.scheduled_for).getTime() - nowMs) / 60000)
      return minsTo >= 0 && minsTo <= 30
    })
    .forEach(b => {
      alerts.push({
        id:          `notactivated-${b.id}`,
        type:        'not_activated',
        level:       2 as IncidentLevel,
        title:       'Driver not activated',
        subtitle:    `${b.drivers?.name ?? '?'} · ${Math.round((new Date(b.scheduled_for).getTime() - nowMs) / 60000)}m to pickup`,
        time:        b.scheduled_for,
        pickupAt:    b.scheduled_for,
        personName:  b.subscribers?.name ?? '—',
        route:       `${b.drivers?.name ?? '—'} · ${routeOf(b.waypoints)}`,
        actionLabel: 'Call driver',
        actionRoute: '/dispatch',
        bookingId:   b.id,
        driverId:    b.driver_id ?? undefined,
      })
    })

  // Conflicts from driver_conflicts table
  conflicts.forEach(c => {
    const level: IncidentLevel =
      c.urgency === 'urgent_same_day'  ? 1 :
      c.urgency === 'urgent_tomorrow'  ? 2 : 3

    const typeLabel =
      c.urgency === 'urgent_same_day'  ? 'Same-day cancellation' :
      c.urgency === 'urgent_tomorrow'  ? 'Tomorrow cancellation' :
                                         'Future cancellation'

    alerts.push({
      id:          `conflict-${c.id}`,
      type:        c.urgency === 'urgent_same_day' ? 'same_day_cancel' :
                   c.urgency === 'urgent_tomorrow' ? 'tomorrow_cancel' : 'future_cancel',
      level,
      title:       typeLabel,
      subtitle:    `${c.drivers?.name ?? '?'} · ${c.bookings?.subscribers?.name ?? '?'}`,
      time:        c.flagged_at,
      pickupAt:    c.bookings?.scheduled_for,
      personName:  c.bookings?.subscribers?.name ?? '—',
      route:       c.bookings?.waypoints ? routeOf(c.bookings.waypoints) : undefined,
      actionLabel: level === 1 ? 'Find replacement' : 'Plan replacement',
      actionRoute: '/dispatch',
    })
  })

  // Sort: L1 first, then L2, L3, L4 — then by time
  return alerts.sort((a, b) =>
    a.level !== b.level
      ? a.level - b.level
      : new Date(a.time).getTime() - new Date(b.time).getTime()
  )
}

// Count live alerts per level (1–4). Used by the Performance open-alerts summary.
export function countAlertsByLevel(alerts: Alert[]): Record<IncidentLevel, number> {
  const out = { 1: 0, 2: 0, 3: 0, 4: 0 } as Record<IncidentLevel, number>
  for (const a of alerts) out[a.level]++
  return out
}
