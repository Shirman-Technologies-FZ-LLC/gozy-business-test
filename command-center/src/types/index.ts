// ─── Booking ──────────────────────────────────────────────────────────────────

export type BookingStatus =
  | 'scheduled' | 'confirmed' | 'assigned' | 'in_progress' | 'delayed'
  | 'activated' | 'on_the_way' | 'arrived'
  | 'journey_started' | 'waiting' | 'back_in_car' | 'completed' | 'reset' | 'cancelled'

export type BookingType =
  | 'recurring' | 'day_before' | 'on_demand' | 'event_triggered'
  | 'routine' | 'schedule'   // materialized group trips (Routine RS####, Schedule S####)

export interface Waypoint {
  seq:     number
  address: string
  lat?:    number
  lng?:    number
  type:    'origin' | 'destination' | 'stop'
}

export interface Booking {
  id:               string
  driver_id:        string | null
  subscriber_id:    string
  status:           BookingStatus
  booking_type:     BookingType
  scheduled_for:    string
  waypoints:        Waypoint[] | string
  // Reference + Routine/Schedule ledger link (present on all bookings via select('*')).
  // group_ref/occurrence_id are only set on materialized routine/schedule trips.
  booking_ref?:     string | null   // A#### / RS####-NN / S####-NN
  group_ref?:       string | null   // RS#### (routine) / S#### (schedule); null for on-demand
  occurrence_id?:   string | null   // back-link to schedule_occurrences.id
  effective_status?: string | null  // shared state from bookings_state view (needs_driver/delayed/in_progress/upcoming/completed/cancelled)
  driver_lat?:      number | null
  driver_lng?:      number | null
  driver_updated_at?: string | null
  journey_started_at?: string | null   // set when the driver taps "Begin ride"
  completed_at?:    string | null
  en_route_at?:     string | null   // driver tapped "On the way"
  arrived_at?:      string | null   // driver tapped "Arrived" at the pickup
  km_estimated?:    number | null   // routine template km (integer), rarely set on on-demand rides
  estimated_km?:    number | string | null   // booked route km written by the WhatsApp flow (decimal → may arrive as a string)
  km_actual?:       number | null   // billed km, written at completion
  rides_declared?:  number | string | null   // tokens booked (1 + 0.5 per stop); decimal → may arrive as a string
  rides_deducted?:  number | string | null   // tokens charged at completion
  // ── P2.6 on-time check (backend etaWatch) ──
  eta_at?:              string | null   // expected arrival at the pickup
  eta_minutes?:         number | null
  eta_checked_at?:      string | null
  eta_source?:          string | null   // google:dropoff | google:20 | google:10 | at_pickup | no_gps | no_route
  late_alerted_at?:     string | null   // "running late" sent to ops
  not_left_alerted_at?: string | null   // "hasn't left" sent to ops
  drivers?:         Pick<Driver, 'name' | 'vehicle_plate' | 'vehicle_model'>
  subscribers?:     Pick<Subscriber, 'name' | 'phone'> & Partial<Pick<Subscriber, 'main_driver_id' | 'backup_driver_2_id' | 'backup_driver_3_id'>>
}

// ─── Driver ───────────────────────────────────────────────────────────────────

export type DriverStatus = 'active' | 'inactive' | 'suspended' | 'removed'

export interface Driver {
  id:             string
  name:           string
  phone:          string
  vehicle_model:  string
  vehicle_plate:  string
  status:         DriverStatus
  zone_id?:       string | null
  register?:      Record<string, unknown> | null   // the driver register columns (SQL 18), empty for drivers added before it
}

// ─── Subscriber ──────────────────────────────────────────────────────────────

export type SubscriberStatus = 'active' | 'grace_period' | 'lapsed' | 'cancelled'

export interface Subscriber {
  id:                string
  name:              string
  phone:             string
  package_id?:       string
  rides_remaining?:  number
  km_remaining?:     number
  status:            SubscriberStatus
  high_ltv_flag?:    boolean
  media_risk_flag?:  boolean
  consecutive_quiet_weeks?: number
  created_at?:       string
  // real subscriber fields (arrive via select('*'))
  email?:            string | null
  package_start?:    string | null   // date
  package_expiry?:   string | null   // date — the real expiry shown on the profile
  main_driver_id?:     string | null   // the customer's regular driver
  backup_driver_2_id?: string | null   // first fallback if main can't take a trip
  backup_driver_3_id?: string | null   // second fallback
  member_ref?:         string | null   // U####
  tokens_remaining?:   number | string | null   // the balance (rides_remaining mirrors it)
}

// ─── Driver Conflict ─────────────────────────────────────────────────────────

export type ConflictUrgency = 'urgent_same_day' | 'urgent_tomorrow' | 'normal'
export type ConflictStatus  = 'pending' | 'resolved' | 'dismissed'

export interface DriverConflict {
  id:           string
  booking_id:   string
  driver_id:    string
  reason?:      string
  urgency:      ConflictUrgency
  status:       ConflictStatus
  flagged_at:   string
  resolved_at?: string | null
  drivers?:     Pick<Driver, 'name' | 'vehicle_model' | 'vehicle_plate'>
  bookings?:    {
    scheduled_for: string
    waypoints:     Waypoint[] | string
    subscribers?:  Pick<Subscriber, 'name'>
  }
}

// ─── Incident ─────────────────────────────────────────────────────────────────

export type IncidentType     = 'driver' | 'subscriber' | 'system' | 'capacity'
export type IncidentLevel    = 1 | 2 | 3 | 4
export type IncidentStatus   = 'open' | 'in_progress' | 'resolved'

export interface Incident {
  id:              string
  type:            IncidentType
  level:           IncidentLevel
  title:           string
  subscriber_id?:  string | null
  driver_id?:      string | null
  booking_id?:     string | null
  status:          IncidentStatus
  ops_notes?:      string | null
  created_at:      string
  resolved_at?:    string | null
  resolved_by?:    string | null
  subscribers?:    Pick<Subscriber, 'name' | 'phone'>
  drivers?:        Pick<Driver, 'name' | 'vehicle_plate'>
  bookings?:       Pick<Booking, 'scheduled_for' | 'waypoints'>
}

// ─── Alert ────────────────────────────────────────────────────────────────────

export type AlertType =
  | 'unassigned_ride'
  | 'driver_no_show'
  | 'driver_late_critical'
  | 'driver_late_urgent'
  | 'same_day_cancel'
  | 'tomorrow_cancel'
  | 'future_cancel'
  | 'not_activated'
  | 'system_failure'
  | 'cluster_capacity'
  | 'not_confirmed'   // tomorrow's routine trip still unconfirmed before the 17:00 gate (1.4a)
  | 'driver_not_left' // P2.6: no "On the way" tap by the must-leave time (1.9)
  | 'driver_running_late' // P2.6: Google ETA later than pickup − 5 min (1.9)

export interface Alert {
  id:            string
  type:          AlertType
  level:         IncidentLevel
  title:         string
  subtitle:      string
  time:          string
  actionLabel:   string
  secondaryLabel?: string   // optional second button (1.9: "Open trip")
  actionRoute?:  string
  bookingId?:    string
  driverId?:     string
  subscriberId?: string
  // ── extra fields for richer alert cards (Task #6) ──
  pickupAt?:     string   // ISO scheduled pickup time — drives the clock + countdown
  personName?:  string   // subscriber name for this trip
  route?:        string   // "Origin → Destination" short route
}

// ─── System Health ────────────────────────────────────────────────────────────

export type HealthStatus = 'healthy' | 'degraded' | 'down'

export interface SystemHealth {
  api:       HealthStatus
  whatsapp:  HealthStatus
  bullmq:    HealthStatus
  supabase:  HealthStatus
  lastSync:  string
}

// ─── Stats ────────────────────────────────────────────────────────────────────

// Today's trips broken down by the six shared dot-states (see lib/tripState).
export interface TripStatusCounts {
  needs_driver: number
  delayed:      number
  ongoing:      number
  upcoming:     number
  done:         number
  cancelled:    number
}

export interface CommandStats {
  activeRides:       number
  scheduledToday:    number
  l1Alerts:          number
  l2Alerts:          number
  unassignedRides:   number
  pendingConflicts:  number
  statusCounts:      TripStatusCounts
}
