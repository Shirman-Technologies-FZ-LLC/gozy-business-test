import {
  pgTable, uuid, text, timestamp, date, time,
  decimal, integer, boolean, jsonb, bigserial,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'

// ── 1. PACKAGES ──────────────────────────────────────────────
export const packages = pgTable('packages', {
  id:              uuid('id').primaryKey().defaultRandom(),
  name:            text('name').notNull().unique(),
  price_aed:       decimal('price_aed', { precision: 8, scale: 2 }),
  rides_per_month: integer('rides_per_month').notNull(),
  km_per_month:    integer('km_per_month').notNull(),
  max_members:     integer('max_members').default(1),
  features:        jsonb('features').default({}),
  is_active:       boolean('is_active').default(true),
  created_at:      timestamp('created_at').defaultNow(),
})

// ── 2. SUBSCRIBERS ───────────────────────────────────────────
export const subscribers = pgTable('subscribers', {
  id:                         uuid('id').primaryKey().defaultRandom(),
  name:                       text('name').notNull(),
  phone:                      text('phone').notNull().unique(),
  email:                      text('email'),
  package_id:                 uuid('package_id').references(() => packages.id),
  rides_remaining:            decimal('rides_remaining', { precision: 5, scale: 1 }).default('0'),
  km_remaining:               integer('km_remaining').default(0),
  package_start:              date('package_start'),
  package_expiry:             date('package_expiry'),
  status:                     text('status').default('pending_payment'),
  // pending_payment / active / active_pending_setup / suspended / lapsed
  referral_code:              text('referral_code').unique(),
  referred_by:                uuid('referred_by'),
  // preferred_driver_ids: empty during pilot, populated when cluster assignment is tested
  preferred_driver_ids:       jsonb('preferred_driver_ids').default([]),
  calendar_provider:          text('calendar_provider'),
  calendar_consent_at:        timestamp('calendar_consent_at'),
  calendar_status:            text('calendar_status'),
  cluster_id:                 uuid('cluster_id'),
  // cluster FK added when clusters table is built in later phase
  preferred_dispatch_time_am: time('preferred_dispatch_time_am'),
  preferred_dispatch_time_pm: time('preferred_dispatch_time_pm'),
  home_lat:                   decimal('home_lat', { precision: 10, scale: 7 }),
  home_lng:                   decimal('home_lng', { precision: 10, scale: 7 }),
  home_address:               text('home_address'),
  consent_at:                 timestamp('consent_at'),
  created_at:                 timestamp('created_at').defaultNow(),
  image_parsing_disabled:     boolean('image_parsing_disabled').notNull().default(false),
  // ── web checkout (added 9 Sep 2026, all nullable — see 24. WEB CHECKOUT) ──
  title:                      text('title'),                 // Mr / Mrs / Ms / Dr — from /welcome
  tier:                       text('tier'),                  // 'founding' (referral later)
  stripe_customer_id:         text('stripe_customer_id'),
  checkout_session_id:        uuid('checkout_session_id'),   // the session that created this subscriber
  marketing_email_at:         timestamp('marketing_email_at'), // email opt-in timestamp; null = no consent
  // ── gozy ID (10 Sep 2026) — see 25. GOZY IDS. member_ref = DR83721-1 (set by trigger trg_assign_member_ref when null) ──
  member_ref:                 text('member_ref'),            // the person's gozy ID, e.g. DR83721-1 (unique)
  billing_name:               text('billing_name'),          // full name as typed on the card at the last payment (receipts / invoices)
  gozy_account:               text('gozy_account'),          // DR83721 (city letter + type letter + 5 random digits)
  gozy_member:                integer('gozy_member'),        // 1 = account holder, 2… = family / staff
  customer_type:              text('customer_type'),         // resident | company | tourist
  any_day_rides:              boolean('any_day_rides').notNull().default(false), // T2: skips the Commute Flex weekday + start-date rules (SQL 13)
})

// ── 3. DRIVERS ───────────────────────────────────────────────
export const drivers = pgTable('drivers', {
  id:                        uuid('id').primaryKey().defaultRandom(),
  name:                      text('name').notNull(),
  phone:                     text('phone').unique(),
  moove_driver_id:           text('moove_driver_id').unique(),
  gozy_rating:               decimal('gozy_rating', { precision: 3, scale: 2 }).default('5.00'),
  moove_rating:              decimal('moove_rating', { precision: 3, scale: 2 }),
  total_gozy_rides:          integer('total_gozy_rides').default(0),
  status:                    text('status').default('active'),
  // active / suspended / under_review
  inducted_at:               date('inducted_at'),
  vehicle_plate:             text('vehicle_plate'),
  vehicle_model:             text('vehicle_model'),
  vehicle_correction_factor: decimal('vehicle_correction_factor', { precision: 4, scale: 3 }).default('1.000'),
  created_at:                timestamp('created_at').defaultNow(),
  zone_id:                   uuid('zone_id').references(() => zones.id),
})

// ── 4. BOOKINGS ──────────────────────────────────────────────
export const bookings = pgTable('bookings', {
  id:                uuid('id').primaryKey().defaultRandom(),
  subscriber_id:     uuid('subscriber_id').notNull().references(() => subscribers.id),
  driver_id:         uuid('driver_id').references(() => drivers.id),
  status:            text('status').default('scheduled'),
  // scheduled / confirmed / active / completed / cancelled / reset
  waypoints:         jsonb('waypoints').notNull().default([]),
  rides_declared:    decimal('rides_declared', { precision: 3, scale: 1 }).default('1.0'),
  rides_deducted:    decimal('rides_deducted', { precision: 3, scale: 1 }),
  km_estimated:      integer('km_estimated'),
  km_actual:         decimal('km_actual', { precision: 6, scale: 1 }),
  km_odometer:       integer('km_odometer'),
  moove_dispatch_id: text('moove_dispatch_id'),
  share_booking_id:  uuid('share_booking_id'),
  is_shared:         boolean('is_shared').default(false),
  slot_code:         text('slot_code'),
  tracking_token:    text('tracking_token').unique(),
  // gozy.ai/track/[tracking_token] — generated at dispatch
  scheduled_for:     timestamp('scheduled_for'),
  dispatched_at:     timestamp('dispatched_at'),
  completed_at:      timestamp('completed_at'),
  journey_started_at: timestamp('journey_started_at', { withTimezone: true }),
  balance_deducted_at: timestamp('balance_deducted_at', { withTimezone: true }),
  cascade_queued_at: timestamp('cascade_queued_at', { withTimezone: true }),
  reset_count:       integer('reset_count').default(0),
  created_at:        timestamp('created_at').defaultNow(),
  booking_type:      text('booking_type'),
  recurring_booking_id: uuid('recurring_booking_id'),
  driver_lat:        decimal('driver_lat', { precision: 10, scale: 7 }),
  driver_lng:        decimal('driver_lng', { precision: 10, scale: 7 }),
  // Build 6 (22 Sep 2026) — when the green card was sent; the cancel rule's
  // 5 free minutes start here (same for on-demand and schedule rides).
  green_card_at:     timestamp('green_card_at', { withTimezone: true }),
  group_ref:         text('group_ref'),   // schedule/routine group this ride came from (column already in use by dispatch SQL)
  driver_updated_at: timestamp('driver_updated_at', { withTimezone: true }),
  // ── Gozy Business (Task 1.5, sql/business/05_trip_fields.sql) ──
  // DB: subscriber_id is now optional (Business trips have company + person instead);
  // kept .notNull() here until the B2C code paths are made Business-aware (task 2.1).
  company_id:            uuid('company_id').references(() => companies.id),
  user_id:               uuid('user_id').references(() => users.id),        // who travels
  booked_by_user_id:     uuid('booked_by_user_id').references(() => users.id), // who booked, if someone else
  task_id:               uuid('task_id').references(() => tasks.id),         // empty = own trip
  team_ref:              text('team_ref'),                                   // same for all cars of 1 team trip
  is_come:               boolean('is_come').notNull().default(false),        // "come" trip, destination later
  vehicle_type:          text('vehicle_type'),                               // team / executive (asked)
  vehicle_id:            uuid('vehicle_id').references(() => vehicles.id),   // car used
  outside_access:        boolean('outside_access').notNull().default(false),
  outside_access_reason: text('outside_access_reason'),
})

// ── 5. STOPS ─────────────────────────────────────────────────
export const stops = pgTable('stops', {
  id:                    uuid('id').primaryKey().defaultRandom(),
  booking_id:            uuid('booking_id').notNull().references(() => bookings.id),
  sequence:              integer('sequence').notNull(),
  address:               text('address'),
  lat:                   decimal('lat', { precision: 10, scale: 7 }),
  lng:                   decimal('lng', { precision: 10, scale: 7 }),
  proximity_detected_at: timestamp('proximity_detected_at'),
  stop_confirmed_at:     timestamp('stop_confirmed_at'),
  departure_at:          timestamp('departure_at'),
  wait_free_mins:        integer('wait_free_mins').default(10),
  wait_charged_mins:     integer('wait_charged_mins').default(0),
  rides_penalty:         decimal('rides_penalty', { precision: 3, scale: 1 }).default('0'),
  reset_triggered:       boolean('reset_triggered').default(false),
  created_at:            timestamp('created_at').defaultNow(),
})

// ── 6. DRIVER_LOCATIONS ──────────────────────────────────────
export const driver_locations = pgTable('driver_locations', {
  id:          bigserial('id', { mode: 'number' }).primaryKey(),
  driver_id:   uuid('driver_id').notNull().references(() => drivers.id),
  booking_id:  uuid('booking_id').references(() => bookings.id),
  lat:         decimal('lat', { precision: 10, scale: 7 }).notNull(),
  lng:         decimal('lng', { precision: 10, scale: 7 }).notNull(),
  speed_kmh:   decimal('speed_kmh', { precision: 5, scale: 1 }),
  heading:     integer('heading'),
  recorded_at: timestamp('recorded_at').notNull(),
  received_at: timestamp('received_at').defaultNow(),
})

// ── 7. RECURRING_BOOKINGS ────────────────────────────────────
export const recurring_bookings = pgTable('recurring_bookings', {
  id:              uuid('id').primaryKey().defaultRandom(),
  subscriber_id:   uuid('subscriber_id').notNull().references(() => subscribers.id),
  slot_code:       text('slot_code').notNull(),
  waypoints:       jsonb('waypoints').notNull().default([]),
  recurrence_rule: text('recurrence_rule').notNull(),
  is_active:       boolean('is_active').default(true),
  next_booking_at: timestamp('next_booking_at'),
  created_at:      timestamp('created_at').defaultNow(),
  status:          text('status').notNull().default('active'),
  day_of_week:     integer('day_of_week'),
  pickup_time:     time('pickup_time'),
  rides_declared:  decimal('rides_declared', { precision: 5, scale: 1 }),
  km_estimated:    integer('km_estimated'),
  // ── Gozy Business (Task 1.5) ── DB: subscriber_id now optional (see bookings note)
  company_id:      uuid('company_id').references(() => companies.id),
  user_id:         uuid('user_id').references(() => users.id),
  booked_by_user_id: uuid('booked_by_user_id').references(() => users.id),
  vehicle_type:    text('vehicle_type'),                               // team / executive
})

// ── 8. RIDE_RESETS ───────────────────────────────────────────
export const ride_resets = pgTable('ride_resets', {
  id:                   uuid('id').primaryKey().defaultRandom(),
  original_booking_id:  uuid('original_booking_id').notNull().references(() => bookings.id),
  new_booking_id:       uuid('new_booking_id').references(() => bookings.id),
  trigger_type:         text('trigger_type').notNull(),
  // no_show / stop_breach
  trigger_location:     text('trigger_location'),
  // pickup / stop_1 / stop_2 etc
  penalty_rides:        decimal('penalty_rides', { precision: 3, scale: 1 }).default('0'),
  queued_at:            timestamp('queued_at').defaultNow(),
  confirmed_at:         timestamp('confirmed_at'),
  expired_at:           timestamp('expired_at'),
  same_driver_retained: boolean('same_driver_retained').default(false),
  created_at:           timestamp('created_at').defaultNow(),
})

// ── 9. CALENDAR_TOKENS ───────────────────────────────────────
export const calendar_tokens = pgTable('calendar_tokens', {
  id:             uuid('id').primaryKey().defaultRandom(),
  subscriber_id:  uuid('subscriber_id').notNull().unique().references(() => subscribers.id),
  provider:       text('provider').notNull(),
  // google / microsoft
  access_token:   text('access_token').notNull(),
  // AES-256 encrypted at app layer before storing
  refresh_token:  text('refresh_token'),
  token_expiry:   timestamp('token_expiry'),
  scope:          text('scope'),
  granted_at:     timestamp('granted_at').defaultNow(),
  last_synced_at: timestamp('last_synced_at'),
  created_at:     timestamp('created_at').defaultNow(),
})

// ── 10. PROSPECTS ────────────────────────────────────────────
export const prospects = pgTable('prospects', {
  id:               uuid('id').primaryKey().defaultRandom(),
  name:             text('name'),
  phone:            text('phone').notNull().unique(),
  email:            text('email'),
  source:           text('source').default('waitlisted'),
  // ops_invited / referral / organic / waitlisted
  referral_code:    text('referral_code'),
  referred_by:      uuid('referred_by').references(() => subscribers.id),
  state:            text('state').default('waitlisted'),
  // waitlisted / admitted / converted / expired / declined
  admitted_at:      timestamp('admitted_at'),
  admission_token:  text('admission_token').unique(),
  token_expires_at: timestamp('token_expires_at'),
  waitlisted_at:    timestamp('waitlisted_at').defaultNow(),
  converted_at:     timestamp('converted_at'),
  notes:            text('notes'),
  created_at:       timestamp('created_at').defaultNow(),
  // ── website waitlist (added 9 Sep 2026, all nullable) ──
  area:             text('area'),            // zone cluster name or 'Other area in Dubai'
  preferred_plan:   text('preferred_plan'),  // explorer / signature / premium / not_sure
  country_code:     text('country_code'),    // e.g. +971
  confirmed_at:     timestamp('confirmed_at'), // WhatsApp confirmation sent
  member_ref:       text('member_ref'),        // gozy ID given at first contact (DR83721-1); kept when they become a member
  gozy_account:     text('gozy_account'),      // DR83721
})

// ── 11. CONVERSATIONS ────────────────────────────────────────
export const conversations = pgTable('conversations', {
  id:              uuid('id').primaryKey().defaultRandom(),
  phone:           text('phone').notNull().unique(),
  subscriber_id:   uuid('subscriber_id').references(() => subscribers.id),
  state:           text('state').default('active'),
  // active / closed
  context_window:  jsonb('context_window').default([]),
  // rolling 72-hour message history for Claude
  last_message_at: timestamp('last_message_at').defaultNow(),
  created_at:      timestamp('created_at').defaultNow(),
})

// ── 12. MESSAGES ─────────────────────────────────────────────
export const messages = pgTable('messages', {
  id:              uuid('id').primaryKey().defaultRandom(),
  conversation_id: uuid('conversation_id').notNull().references(() => conversations.id),
  subscriber_id:   uuid('subscriber_id').references(() => subscribers.id),
  direction:       text('direction').notNull(),
  // inbound / outbound
  role:            text('role').notNull(),
  // user / assistant / tool
  content:         text('content'),
  whatsapp_msg_id: text('whatsapp_msg_id'),
  tool_name:       text('tool_name'),
  tool_result:     jsonb('tool_result'),
  sent_at:         timestamp('sent_at').defaultNow(),
  created_at:      timestamp('created_at').defaultNow(),
})

// ── 13. AUDIT_LOG ────────────────────────────────────────────
export const audit_log = pgTable('audit_log', {
  id:         bigserial('id', { mode: 'number' }).primaryKey(),
  actor_id:   text('actor_id').notNull(),
  // ops user ID or 'system'
  action:     text('action').notNull(),
  table_name: text('table_name'),
  record_id:  uuid('record_id'),
  old_value:  jsonb('old_value'),
  new_value:  jsonb('new_value'),
  notes:      text('notes'),
  created_at: timestamp('created_at').defaultNow(),
})

// ── TYPE EXPORTS ─────────────────────────────────────────────
export type Package          = typeof packages.$inferSelect
export type Subscriber       = typeof subscribers.$inferSelect
export type Driver           = typeof drivers.$inferSelect
export type Booking          = typeof bookings.$inferSelect
export type Stop             = typeof stops.$inferSelect
export type DriverLocation   = typeof driver_locations.$inferSelect
export type RecurringBooking = typeof recurring_bookings.$inferSelect
export type RideReset        = typeof ride_resets.$inferSelect
export type CalendarToken    = typeof calendar_tokens.$inferSelect
export type Prospect         = typeof prospects.$inferSelect
export type Conversation     = typeof conversations.$inferSelect
export type Message          = typeof messages.$inferSelect
export type AuditLog         = typeof audit_log.$inferSelect

// ── 14. zones ────────────────────────────────────────────────
export const zones = pgTable('zones', {
  id:                   uuid('id').primaryKey().defaultRandom(),
  name:                 text('name').notNull(),
  geo_polygon:          jsonb('geo_polygon'),
  status:               text('status').notNull().default('inactive'),
  subscriber_count:     integer('subscriber_count').notNull().default(0),
  driver_count:         integer('driver_count').notNull().default(0),
  activation_threshold: integer('activation_threshold').notNull().default(8),
  created_at:           timestamp('created_at').notNull().defaultNow(),
})

export type Zone    = typeof zones.$inferSelect
export type NewZone = typeof zones.$inferInsert

// ── 15. clusters ─────────────────────────────────────────────
export const clusters = pgTable('clusters', {
  id:              uuid('id').primaryKey().defaultRandom(),
  zone_id:         uuid('zone_id').references(() => zones.id),
  name:            text('name').notNull(),
  max_subscribers: integer('max_subscribers').notNull().default(16),
  status:          text('status').notNull().default('forming'),
  created_at:      timestamp('created_at').notNull().defaultNow(),
})

export type Cluster    = typeof clusters.$inferSelect
export type NewCluster = typeof clusters.$inferInsert

// ── 16. corridors ────────────────────────────────────────────
export const corridors = pgTable('corridors', {
  id:                  uuid('id').primaryKey().defaultRandom(),
  origin_zone_id:      uuid('origin_zone_id').references(() => zones.id),
  destination_zone_id: uuid('destination_zone_id').references(() => zones.id),
  name:                text('name'),
  direction:           text('direction').notNull().default('both'),
  peak_time:           time('peak_time'),
  primary_driver_id:   uuid('primary_driver_id'),
  backup_driver_id:    uuid('backup_driver_id'),
  status:              text('status').notNull().default('inactive'),
  subscriber_count:    integer('subscriber_count').notNull().default(0),
  created_at:          timestamp('created_at').notNull().defaultNow(),
})

export type Corridor    = typeof corridors.$inferSelect
export type NewCorridor = typeof corridors.$inferInsert

// ── 17. subscriber_corridors ─────────────────────────────────
export const subscriber_corridors = pgTable('subscriber_corridors', {
  id:               uuid('id').primaryKey().defaultRandom(),
  subscriber_id:    uuid('subscriber_id').notNull(),
  corridor_id:      uuid('corridor_id').references(() => corridors.id),
  preferred_window: text('preferred_window'),
  days_active:      jsonb('days_active'),
  created_at:       timestamp('created_at').notNull().defaultNow(),
})

export type SubscriberCorridor    = typeof subscriber_corridors.$inferSelect
export type NewSubscriberCorridor = typeof subscriber_corridors.$inferInsert

// ── 18. driver_schedules ─────────────────────────────────────
export const driver_schedules = pgTable('driver_schedules', {
  id:                uuid('id').primaryKey().defaultRandom(),
  driver_id:         uuid('driver_id').notNull(),
  booking_id:        uuid('booking_id'),
  date:              date('date').notNull(),
  departure_time:    time('departure_time').notNull(),
  status:            text('status').notNull().default('scheduled'),
  assignment_reason: text('assignment_reason'),
  week_start_date:   date('week_start_date'),
  created_at:        timestamp('created_at').notNull().defaultNow(),
})

export type DriverSchedule    = typeof driver_schedules.$inferSelect
export type NewDriverSchedule = typeof driver_schedules.$inferInsert

// ── 19. dispatches ───────────────────────────────────────────
export const dispatches = pgTable('dispatches', {
  id:           uuid('id').primaryKey().defaultRandom(),
  booking_id:   uuid('booking_id').notNull(),
  driver_id:    uuid('driver_id').notNull(),
  booking_type: text('booking_type').notNull(),
  status:       text('status').notNull().default('assigned'),
  assigned_at:  timestamp('assigned_at').notNull().defaultNow(),
  activated_at: timestamp('activated_at'),
  en_route_at:  timestamp('en_route_at'),
  arrived_at:   timestamp('arrived_at'),
  pickup_at:    timestamp('pickup_at'),
  completed_at: timestamp('completed_at'),
  ride_km:      decimal('ride_km', { precision: 6, scale: 1 }),
  created_at:   timestamp('created_at').notNull().defaultNow(),
})

export type Dispatch    = typeof dispatches.$inferSelect
export type NewDispatch = typeof dispatches.$inferInsert

// ── 20. events ───────────────────────────────────────────────
export const events = pgTable('events', {
  id:                    uuid('id').primaryKey().defaultRandom(),
  subscriber_id:         uuid('subscriber_id').notNull(),
  event_name:            text('event_name').notNull(),
  event_datetime:        timestamp('event_datetime').notNull(),
  event_location:        text('event_location'),
  effective_destination: text('effective_destination'),
  parse_confidence:      decimal('parse_confidence', { precision: 4, scale: 3 }),
  source:                text('source').notNull(),
  image_url:             text('image_url'),
  status:                text('status').notNull().default('pending_confirmation'),
  customer_confirmed_at: timestamp('customer_confirmed_at'),
  nudge_sent_24h_at:     timestamp('nudge_sent_24h_at'),
  nudge_sent_6h_at:      timestamp('nudge_sent_6h_at'),
  booking_id:            uuid('booking_id'),
  created_at:            timestamp('created_at').notNull().defaultNow(),
})

export type Event    = typeof events.$inferSelect
export type NewEvent = typeof events.$inferInsert

// ── 21. stop_timers ──────────────────────────────────────────
export const stop_timers = pgTable('stop_timers', {
  id:                   uuid('id').primaryKey().defaultRandom(),
  booking_id:           uuid('booking_id').notNull(),
  stop_index:           integer('stop_index').notNull(),
  arrived_at:           timestamp('arrived_at').notNull(),
  departed_at:          timestamp('departed_at'),
  wait_minutes:         decimal('wait_minutes', { precision: 5, scale: 1 }),
  free_minutes:         integer('free_minutes').notNull().default(10),
  billable_minutes:     decimal('billable_minutes', { precision: 5, scale: 1 }),
  extra_charges:        decimal('extra_charges', { precision: 5, scale: 1 }),
  status:               text('status').notNull().default('waiting'),
  billing_previewed_at: timestamp('billing_previewed_at'),
  created_at:           timestamp('created_at').notNull().defaultNow(),
})

export type StopTimer    = typeof stop_timers.$inferSelect
export type NewStopTimer = typeof stop_timers.$inferInsert

// ── 22. corridor_timing ──────────────────────────────────────
export const corridor_timing = pgTable('corridor_timing', {
  id:               uuid('id').primaryKey().defaultRandom(),
  corridor_id:      uuid('corridor_id').references(() => corridors.id),
  day_type:         text('day_type').notNull(),
  direction:        text('direction').notNull(),
  duration_normal:  integer('duration_normal').notNull(),
  duration_peak:    integer('duration_peak').notNull(),
  buffer_minutes:   integer('buffer_minutes').notNull().default(15),
  last_updated_at:  timestamp('last_updated_at').notNull().defaultNow(),
  created_at:       timestamp('created_at').notNull().defaultNow(),
})

export type CorridorTiming    = typeof corridor_timing.$inferSelect
export type NewCorridorTiming = typeof corridor_timing.$inferInsert

// ── 23. subscriber_places ────────────────────────────────────
// Saved places per subscriber. Learned from bookings.
// Home and office collected at onboarding. Everything else learned naturally.
// No limit on number of places per subscriber.
export const subscriber_places = pgTable('subscriber_places', {
  id:            uuid('id').primaryKey().defaultRandom(),
  subscriber_id: uuid('subscriber_id').notNull().references(() => subscribers.id),
  label:         text('label').notNull(),
  // subscriber-chosen name: home, office, gym, mall, restaurant, etc.
  place_type:    text('place_type'),
  // common types: home / office / gym / mall / restaurant / kids_school / other
  address_text:  text('address_text').notNull(),
  lat:           decimal('lat', { precision: 10, scale: 7 }),
  lng:           decimal('lng', { precision: 10, scale: 7 }),
  last_used_at:  timestamp('last_used_at'),
  created_at:    timestamp('created_at').defaultNow(),
  // Build 6 (21 Sep 2026) — the Google place name (label stays the tag) and,
  // when the place has doors, this customer's own door for each direction.
  place_id:      uuid('place_id'),
  place_name:    text('place_name'),
  pickup_ap_id:  uuid('pickup_ap_id'),
  dropoff_ap_id: uuid('dropoff_ap_id'),
})

export type SubscriberPlace    = typeof subscriber_places.$inferSelect
export type NewSubscriberPlace = typeof subscriber_places.$inferInsert

// ── 24. incidents ─────────────────────────────────────────────
// Created by Claude when escalating to ops.
// Read in real time by the Ops Command Center at gozy.pro.
// Level: 1=critical / 2=urgent / 3=warning / 4=monitor
// Type: subscriber / driver / system / capacity
export const incidents = pgTable('incidents', {
  id:            uuid('id').primaryKey().defaultRandom(),
  type:          text('type').notNull(),
  level:         integer('level').notNull(),
  title:         text('title').notNull(),
  subscriber_id: uuid('subscriber_id').references(() => subscribers.id),
  driver_id:     uuid('driver_id').references(() => drivers.id),
  booking_id:    uuid('booking_id').references(() => bookings.id),
  status:        text('status').default('open'),
  // open / in_progress / resolved
  ops_notes:     text('ops_notes'),
  created_at:    timestamp('created_at').defaultNow(),
  resolved_at:   timestamp('resolved_at'),
  resolved_by:   text('resolved_by'),
})

export type Incident    = typeof incidents.$inferSelect
export type NewIncident = typeof incidents.$inferInsert

// ── 25. pending_bookings ─────────────────────────────────────
// Holds a resolved trip between the moment the pre-booking card
// is sent and the moment the customer taps Confirm / Edit / Cancel.
// NOT a real booking yet — nothing here deducts rides or dispatches.
// A row graduates into a real `bookings` row only on Confirm.
// Expires after 10 minutes (status becomes 'expired').
export const pending_bookings = pgTable('pending_bookings', {
  id:                  uuid('id').primaryKey().defaultRandom(),
  subscriber_id:       uuid('subscriber_id').notNull().references(() => subscribers.id),
  waypoints:           jsonb('waypoints').notNull().default([]),
  scheduled_for:       timestamp('scheduled_for', { withTimezone: true }),
  when_label:          text('when_label'),
  is_multi_stop:       boolean('is_multi_stop').default(false),
  rides_declared:      decimal('rides_declared', { precision: 3, scale: 1 }).default('1.0'),
  km_estimated:        integer('km_estimated'),
  booking_type:        text('booking_type'),
  cache_id:            uuid('cache_id'),
  whatsapp_message_id: text('whatsapp_message_id'),
  status:              text('status').notNull().default('awaiting_confirmation'),
  // awaiting_confirmation / confirmed / cancelled / expired / superseded
  booking_id:          uuid('booking_id').references(() => bookings.id),
  expires_at:          timestamp('expires_at', { withTimezone: true }).notNull(),
  created_at:          timestamp('created_at').defaultNow(),
})

export type PendingBooking    = typeof pending_bookings.$inferSelect
export type NewPendingBooking = typeof pending_bookings.$inferInsert


// ── 24. WEB CHECKOUT ─────────────────────────────────────────
// Added 9 Sep 2026 for gozy.ai /start → /pay → /welcome.
// Additive only: nothing above is altered. Written only by the API
// routes in apps/api/src/web/ (mounted behind WEB_CHECKOUT=on).

// One row per founding invite code (100 random 5-char codes, e.g. K7MQX).
// Discount applies to the holder's FIRST plan only; the code is
// retired (status = 'used') when that plan is paid.
export const invite_codes = pgTable('invite_codes', {
  code:                text('code').primaryKey(),                       // 5 chars, always upper-case
  tier:                text('tier').notNull().default('founding'),      // founding | referral (referral after pilot)
  discount_pct:        integer('discount_pct').notNull().default(12),
  discounts:           jsonb('discounts'),                              // B4: per package {"commute_flex":10,"gozy_family":15}; missing → discount_pct
  prices:              jsonb('prices'),                                 // special price per package {"commute_flex": 2} (whole AED, min 2); used instead of the % for that package
  status:              text('status').notNull().default('active'),      // active | used | disabled
  used_by:             uuid('used_by').references(() => subscribers.id),
  used_at:             timestamp('used_at', { withTimezone: true }),
  checkout_session_id: uuid('checkout_session_id'),                     // the session that used it
  notes:               text('notes'),                                   // who the code was given to (ops)
  created_at:          timestamp('created_at', { withTimezone: true }).defaultNow(),
})

// One row per visit to /pay. Holds the paid state until the OTP on
// /welcome creates the subscriber (subscribers.phone is required,
// so the subscriber cannot exist before the number is verified).
export const checkout_sessions = pgTable('checkout_sessions', {
  id:                    uuid('id').primaryKey().defaultRandom(),
  package_id:            uuid('package_id').notNull().references(() => packages.id),
  plan_key:              text('plan_key').notNull(),               // explorer | signature | premium (URL key)
  invite_code:           text('invite_code').references(() => invite_codes.code),   // B4: empty for top-ups (and renewals without a code)
  tier:                  text('tier').notNull().default('founding'),
  discount_pct:          integer('discount_pct').notNull().default(0),
  amount_list:           integer('amount_list').notNull(),          // whole AED, e.g. 2599
  amount_final:          integer('amount_final').notNull(),         // whole AED, e.g. 2287
  currency:              text('currency').notNull().default('AED'),
  status:                text('status').notNull().default('pending'),
  // pending → paid → verified (OTP done, subscriber created) | expired | refunded
  stripe_session_id:     text('stripe_session_id').unique(),
  stripe_payment_intent: text('stripe_payment_intent'),
  stripe_customer_id:    text('stripe_customer_id'),
  stripe_invoice_id:     text('stripe_invoice_id'),
  email:                 text('email'),                          // from Stripe after payment
  name_from_stripe:      text('name_from_stripe'),
  paid_at:               timestamp('paid_at', { withTimezone: true }),
  valid_from:            date('valid_from'),                     // = paid date
  valid_until:           date('valid_until'),                    // = paid date + 30 days
  subscriber_id:         uuid('subscriber_id').references(() => subscribers.id), // set at OTP
  otp_phone:             text('otp_phone'),                      // number the OTP was sent to (E.164)
  otp_attempts:          integer('otp_attempts').notNull().default(0),
  otp_sent_at:           timestamp('otp_sent_at', { withTimezone: true }),
  zoho_invoice_number:   text('zoho_invoice_number'),
  applied_at:            timestamp('applied_at', { withTimezone: true }), // when the plan was put on the subscriber (null = queued, waits for valid_from)
  member_ref:            text('member_ref'),                              // gozy ID of the buyer (DR83721-1), set at OTP
  client_ip:             text('client_ip'),
  // WhatsApp activation (ACTIVATION_MODE=whatsapp): the customer sends "activate <gozy id> · <code>" from their own number
  activation_code:       text('activation_code'),                          // 5 chars, one per payment, single use
  activated_at:          timestamp('activated_at', { withTimezone: true }),
  contact_name:          text('contact_name'),                             // "Mr Alishir" — title blended into the name (AK, 11 Sep)
  marketing_email:       boolean('marketing_email'),
  // B4 (SQL 01 + 11): package | renew | topup
  kind:                  text('kind').notNull().default('package'),
  pack_key:              text('pack_key'),                                 // topup: pack_5 | pack_10
  pack_qty:              integer('pack_qty'),
  topup_tokens:          integer('topup_tokens'),
  topup_km:              integer('topup_km'),
  start_chosen_at:       timestamp('start_chosen_at', { withTimezone: true }),   // start date picked on /welcome
  ops_alerted_at:        timestamp('ops_alerted_at', { withTimezone: true }),    // a paid top-up / renewal that needed ops (told once)
  client_ref:            text('client_ref'),                                     // the browser tab that opened it (reuse its own open payment only)
  created_at:            timestamp('created_at', { withTimezone: true }).defaultNow(),
  updated_at:            timestamp('updated_at', { withTimezone: true }).defaultNow(),
})

// Stripe (and later Zoho) webhook deliveries — unique event id so a
// retried delivery can never create a second subscriber or invoice.
export const webhook_events = pgTable('webhook_events', {
  event_id:    text('event_id').primaryKey(),
  source:      text('source').notNull().default('stripe'),
  type:        text('type').notNull(),
  received_at: timestamp('received_at', { withTimezone: true }).defaultNow(),
})

export type InviteCode         = typeof invite_codes.$inferSelect
export type NewInviteCode      = typeof invite_codes.$inferInsert
export type CheckoutSession    = typeof checkout_sessions.$inferSelect
export type NewCheckoutSession = typeof checkout_sessions.$inferInsert
export type WebhookEvent       = typeof webhook_events.$inferSelect

// ── 25. GOZY IDS ─────────────────────────────────────────────
// Registry of account numbers so a random number is never handed out twice.
// Format: city letter (D Dubai, A Abu Dhabi, S Sharjah) + type letter (R resident,
// C company, T tourist) + 5 random digits → DR83721. People on the account are
// DR83721-1 (holder), DR83721-2, … The number lives in subscribers.member_ref.
export const gozy_accounts = pgTable('gozy_accounts', {
  account:     text('account').primaryKey(),
  city:        text('city').notNull(),          // D / A / S
  type:        text('type').notNull(),          // R / C / T
  source:      text('source').notNull(),        // waitlist | checkout | backfill | ops
  created_at:  timestamp('created_at', { withTimezone: true }).defaultNow(),
})

// ══ GOZY BUSINESS ═══════════════════════════════════════════
// Task 1.1 (4 Dec 2026) — SQL: sql/business/01_companies.sql

// ── B1. companies ── one row per customer company
export const companies = pgTable('companies', {
  id:            uuid('id').primaryKey().defaultRandom(),
  name:          text('name').notNull(),
  legal_name:    text('legal_name'),
  trn:           text('trn'),
  address:       text('address'),
  emirate:       text('emirate'),
  phone:         text('phone'),
  billing_email: text('billing_email'),
  contact_name:  text('contact_name'),
  contact_role:  text('contact_role'),
  contact_email: text('contact_email'),
  contact_phone: text('contact_phone'),
  email_domains: text('email_domains').array().notNull().default(sql`'{}'`),
  join_code:     text('join_code').unique(),
  account_id:    text('account_id').unique(),   // DC482 — emirate letter + C + 3 random digits (DB sets)
  status:        text('status').notNull().default('active'),   // active / paused / closed
  created_at:    timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at:    timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B2. company_packages ── the monthly token contract (max 1 active per company)
// team vehicle = 200 tokens, executive = 400; km_pool = base_tokens × 20 (DB computes)
export const company_packages = pgTable('company_packages', {
  id:                 uuid('id').primaryKey().defaultRandom(),
  company_id:         uuid('company_id').notNull().references(() => companies.id),
  base_tokens:        integer('base_tokens').notNull(),
  token_price_aed:    decimal('token_price_aed', { precision: 10, scale: 2 }).notNull().default('60'),
  team_vehicles:      integer('team_vehicles').notNull().default(0),
  executive_vehicles: integer('executive_vehicles').notNull().default(0),
  km_pool:            integer('km_pool').generatedAlwaysAs(sql`base_tokens * 20`),
  starts_on:          date('starts_on').notNull().defaultNow(),
  ends_on:            date('ends_on'),                          // empty = running
  status:             text('status').notNull().default('active'), // active / ended
  created_at:         timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B3. company_places ── offices + shared places (users' private places live elsewhere)
// office → cancellation always free (B4). Never delete: status = archived.
export const company_places = pgTable('company_places', {
  id:            uuid('id').primaryKey().defaultRandom(),
  company_id:    uuid('company_id').notNull().references(() => companies.id),
  kind:          text('kind').notNull(),                 // office / shared
  code:          text('code').unique(),                  // DC482-O01, offices only (DB sets, in order) — 1.3
  site_id:       uuid('site_id').references((): AnyPgColumn => sites.id), // office → site (1.3)
  label:         text('label').notNull(),
  address_text:  text('address_text').notNull(),
  lat:           decimal('lat', { precision: 10, scale: 7 }),
  lng:           decimal('lng', { precision: 10, scale: 7 }),
  place_id:      uuid('place_id'),                       // places (Google place)
  pickup_ap_id:  uuid('pickup_ap_id'),                   // access_points
  dropoff_ap_id: uuid('dropoff_ap_id'),                  // access_points
  status:        text('status').notNull().default('active'), // active / archived
  created_at:    timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export type Company           = typeof companies.$inferSelect
export type NewCompany        = typeof companies.$inferInsert
export type CompanyPackage    = typeof company_packages.$inferSelect
export type NewCompanyPackage = typeof company_packages.$inferInsert
export type CompanyPlace      = typeof company_places.$inferSelect
export type NewCompanyPlace   = typeof company_places.$inferInsert

// Task 1.2 (4 Dec 2026) — SQL: sql/business/02_users.sql (+ 06_rename_users.sql)

// ── B4. users ── everyone in a company (people → users, 6 Dec). gozy_id = company account_id + 4 random digits (DB sets)
export const users = pgTable('users', {
  id:             uuid('id').primaryKey().defaultRandom(),
  gozy_id:        text('gozy_id').unique(),                    // DC482-3170
  company_id:     uuid('company_id').notNull().references(() => companies.id),
  role:           text('role').notNull().default('user'),      // admin / executive / user / guest
  given_name:     text('given_name').notNull(),
  family_name:    text('family_name'),
  full_name:      text('full_name').generatedAlwaysAs(sql`trim(given_name || ' ' || coalesce(family_name, ''))`),
  gender:         text('gender'),                              // male / female
  whatsapp:       text('whatsapp'),                            // 1 number = 1 person (not archived)
  work_email:     text('work_email'),
  job_title:      text('job_title'),
  employee_no:    text('employee_no'),
  base_office_id: uuid('base_office_id').references(() => company_places.id),
  status:         text('status').notNull().default('invited'), // invited / active / blocked / archived
  invited_via:    text('invited_via'),                         // list / qr / trip
  invited_by_user_id:     uuid('invited_by_user_id').references((): AnyPgColumn => users.id),
  activated_at:   timestamp('activated_at', { withTimezone: true }),
  login_id:       uuid('login_id').unique(),                    // Supabase Auth user → portal login (1.6)
  created_at:     timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at:     timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B5. access_profiles ── what the Admin allows, 1 per person (DB creates default on new person)
export const access_profiles = pgTable('access_profiles', {
  user_id:       uuid('user_id').primaryKey().references(() => users.id),
  work_trips:      boolean('work_trips').notNull().default(true),
  personal_trips:  boolean('personal_trips').notNull().default(false),
  days:            integer('days').array().notNull().default(sql`'{1,2,3,4,5,6,7}'`),        // 1 = Mon … 7 = Sun
  hours_from:      time('hours_from'),                         // empty = 24/7
  hours_to:        time('hours_to'),
  places_scope:    text('places_scope').notNull().default('any'),   // any / company_places
  vehicle_type:    text('vehicle_type').notNull().default('any'),   // executive_only / executive_first / team_only / any
  dedicated_car:   boolean('dedicated_car').notNull().default(false),
  book_for_others: boolean('book_for_others').notNull().default(false),
  many_cars:       boolean('many_cars').notNull().default(false),
  routines:        boolean('routines').notNull().default(true),
  can_approve:     boolean('can_approve').notNull().default(false),   // approval on hold
  updated_at:      timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updated_by_user_id:      uuid('updated_by_user_id').references(() => users.id),
})

// ── B6. guest_grants ── tokens given to a guest (empty token_limit = unlimited)
export const guest_grants = pgTable('guest_grants', {
  id:          uuid('id').primaryKey().defaultRandom(),
  user_id:   uuid('user_id').notNull().references(() => users.id),
  company_id:  uuid('company_id').notNull().references(() => companies.id),
  token_limit: decimal('token_limit', { precision: 10, scale: 1 }),
  valid_from:  date('valid_from').notNull().defaultNow(),
  valid_to:    date('valid_to'),
  granted_by_user_id:  uuid('granted_by_user_id').references(() => users.id),
  status:      text('status').notNull().default('active'),     // active / ended
  created_at:  timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B7. user_places ── private places, only that user sees them
export const user_places = pgTable('user_places', {
  id:            uuid('id').primaryKey().defaultRandom(),
  user_id:     uuid('user_id').notNull().references(() => users.id),
  label:         text('label').notNull(),
  address_text:  text('address_text').notNull(),
  lat:           decimal('lat', { precision: 10, scale: 7 }),
  lng:           decimal('lng', { precision: 10, scale: 7 }),
  place_id:      uuid('place_id'),
  pickup_ap_id:  uuid('pickup_ap_id'),
  dropoff_ap_id: uuid('dropoff_ap_id'),
  last_used_at:  timestamp('last_used_at', { withTimezone: true }),
  status:        text('status').notNull().default('active'),   // active / archived
  created_at:    timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export type User            = typeof users.$inferSelect
export type NewUser         = typeof users.$inferInsert
export type AccessProfile   = typeof access_profiles.$inferSelect
export type GuestGrant      = typeof guest_grants.$inferSelect
export type NewGuestGrant   = typeof guest_grants.$inferInsert
export type UserPlace       = typeof user_places.$inferSelect
export type NewUserPlace    = typeof user_places.$inferInsert

// Task 1.3 (6 Dec 2026) — SQL: sql/business/03_fleet.sql
// Codes in order (DB sets): hub DH01 · site DS01 · office DC482-O01 (on company_places)

// ── B8. hubs ── Gozy bases
export const hubs = pgTable('hubs', {
  id:            uuid('id').primaryKey().defaultRandom(),
  code:          text('code').unique(),                       // DH01
  name:          text('name').notNull(),
  emirate:       text('emirate').notNull().default('Dubai'),
  address_text:  text('address_text'),
  lat:           decimal('lat', { precision: 10, scale: 7 }),
  lng:           decimal('lng', { precision: 10, scale: 7 }),
  parking_spots: integer('parking_spots'),
  charging:      boolean('charging').notNull().default(false),
  status:        text('status').notNull().default('active'),  // active / archived
  created_at:    timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B9. sites ── where cars wait near offices; mapped to a hub (change any time)
export const sites = pgTable('sites', {
  id:            uuid('id').primaryKey().defaultRandom(),
  code:          text('code').unique(),                       // DS01
  name:          text('name').notNull(),
  emirate:       text('emirate').notNull().default('Dubai'),
  hub_id:        uuid('hub_id').references(() => hubs.id),
  address_text:  text('address_text'),
  lat:           decimal('lat', { precision: 10, scale: 7 }),
  lng:           decimal('lng', { precision: 10, scale: 7 }),
  parking_spots: integer('parking_spots'),
  charging:      boolean('charging').notNull().default(false),
  status:        text('status').notNull().default('active'),  // active / archived
  created_at:    timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B10. vehicles ── every car; mapped to hub and optional site (change any time)
export const vehicles = pgTable('vehicles', {
  id:           uuid('id').primaryKey().defaultRandom(),
  plate:        text('plate').notNull().unique(),
  vehicle_type: text('vehicle_type').notNull(),               // team / executive
  make_model:   text('make_model'),
  color:        text('color'),
  seats:        integer('seats').notNull().default(4),
  partner:      text('partner'),
  qr_code:      text('qr_code').notNull().unique().default(sql`upper(substr(md5(random()::text || clock_timestamp()::text), 1, 10))`),          // in-car QR (DB default random)
  hub_id:       uuid('hub_id').references(() => hubs.id),
  site_id:      uuid('site_id').references(() => sites.id),
  status:       text('status').notNull().default('active'),   // active / maintenance / archived
  created_at:   timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B11. driver_vehicle_assignments ── 1 driver = 1 car, 1 car = 1 driver at a time (open = ended_at null)
export const driver_vehicle_assignments = pgTable('driver_vehicle_assignments', {
  id:         uuid('id').primaryKey().defaultRandom(),
  driver_id:  uuid('driver_id').notNull().references(() => drivers.id),
  vehicle_id: uuid('vehicle_id').notNull().references(() => vehicles.id),
  started_at: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  ended_at:   timestamp('ended_at', { withTimezone: true }),
  set_by:     text('set_by').notNull().default('driver_app'), // driver_app / ops
})

export type Hub                      = typeof hubs.$inferSelect
export type Site                     = typeof sites.$inferSelect
export type Vehicle                  = typeof vehicles.$inferSelect
export type NewVehicle               = typeof vehicles.$inferInsert
export type DriverVehicleAssignment  = typeof driver_vehicle_assignments.$inferSelect

// Task 1.4 (6 Dec 2026) — SQL: sql/business/04_tokens_tasks_invoices.sql

// ── B12. company_token_ledger ── every token used; never edited/deleted (fix = 'correction' row)
export const company_token_ledger = pgTable('company_token_ledger', {
  id:         uuid('id').primaryKey().defaultRandom(),
  company_id: uuid('company_id').notNull().references(() => companies.id),
  user_id:  uuid('user_id').references(() => users.id),
  booking_id: uuid('booking_id').references(() => bookings.id),
  month:      date('month').notNull().default(sql`date_trunc('month', now() at time zone 'Asia/Dubai')::date`), // DB default: first day of month (Dubai)
  reason:     text('reason').notNull(),
  // trip / short_trip / airport / stop / waiting / stay_with_me / no_show / cancel / extra_km / carry_over / correction
  tokens:     decimal('tokens', { precision: 8, scale: 1 }).notNull(),
  km:         decimal('km', { precision: 8, scale: 1 }),
  note:       text('note'),
  created_by: text('created_by').notNull().default('system'),  // system / ops
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B13. tasks ── task board; code T-48213 (DB, random); status only moves forward
export const tasks = pgTable('tasks', {
  id:           uuid('id').primaryKey().defaultRandom(),
  code:         text('code').unique(),
  company_id:   uuid('company_id').notNull().references(() => companies.id),
  requested_by_user_id: uuid('requested_by_user_id').references(() => users.id),
  channel:      text('channel').notNull(),                      // whatsapp / email / portal
  title:        text('title').notNull(),
  status:       text('status').notNull().default('communication'),
  // communication → confirmed → pick_up → drop_off → completed / cancelled
  created_at:   timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at:   timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── B14. invoices ── 1 per company per month; invoice_no INV-DC482-2612 (DB)
export const invoices = pgTable('invoices', {
  id:                   uuid('id').primaryKey().defaultRandom(),
  invoice_no:           text('invoice_no').unique(),
  company_id:           uuid('company_id').notNull().references(() => companies.id),
  month:                date('month').notNull(),
  base_tokens:          decimal('base_tokens', { precision: 10, scale: 1 }).notNull(),
  carry_over_in:        decimal('carry_over_in', { precision: 10, scale: 1 }).notNull().default('0'),
  used_tokens:          decimal('used_tokens', { precision: 10, scale: 1 }).notNull().default('0'),
  above_normal_tokens:  decimal('above_normal_tokens', { precision: 10, scale: 1 }).notNull().default('0'),
  above_high_tokens:    decimal('above_high_tokens', { precision: 10, scale: 1 }).notNull().default('0'),
  token_price_aed:      decimal('token_price_aed', { precision: 10, scale: 2 }).notNull().default('60'),
  high_token_price_aed: decimal('high_token_price_aed', { precision: 10, scale: 2 }), // OPEN in B4
  extra_km:             decimal('extra_km', { precision: 10, scale: 1 }).notNull().default('0'),
  extra_km_tokens:      decimal('extra_km_tokens', { precision: 10, scale: 1 }).notNull().default('0'),
  amount_aed:           decimal('amount_aed', { precision: 12, scale: 2 }).notNull().default('0'),
  vat_aed:              decimal('vat_aed', { precision: 12, scale: 2 }).notNull().default('0'),
  total_aed:            decimal('total_aed', { precision: 12, scale: 2 }).notNull().default('0'),
  status:               text('status').notNull().default('draft'), // draft / sent / paid
  sent_at:              timestamp('sent_at', { withTimezone: true }),
  paid_at:              timestamp('paid_at', { withTimezone: true }),
  created_at:           timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export type LedgerEntry    = typeof company_token_ledger.$inferSelect
export type NewLedgerEntry = typeof company_token_ledger.$inferInsert
export type Task           = typeof tasks.$inferSelect
export type NewTask        = typeof tasks.$inferInsert
export type Invoice        = typeof invoices.$inferSelect
