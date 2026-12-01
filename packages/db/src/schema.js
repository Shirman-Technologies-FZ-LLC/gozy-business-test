"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.audit_log = exports.messages = exports.conversations = exports.prospects = exports.calendar_tokens = exports.ride_resets = exports.recurring_bookings = exports.driver_locations = exports.stops = exports.bookings = exports.drivers = exports.subscribers = exports.packages = void 0;
const pg_core_1 = require("drizzle-orm/pg-core");
// ── 1. PACKAGES ──────────────────────────────────────────────
exports.packages = (0, pg_core_1.pgTable)('packages', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    name: (0, pg_core_1.text)('name').notNull().unique(),
    price_aed: (0, pg_core_1.decimal)('price_aed', { precision: 8, scale: 2 }),
    rides_per_month: (0, pg_core_1.integer)('rides_per_month').notNull(),
    km_per_month: (0, pg_core_1.integer)('km_per_month').notNull(),
    max_members: (0, pg_core_1.integer)('max_members').default(1),
    features: (0, pg_core_1.jsonb)('features').default({}),
    is_active: (0, pg_core_1.boolean)('is_active').default(true),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 2. SUBSCRIBERS ───────────────────────────────────────────
exports.subscribers = (0, pg_core_1.pgTable)('subscribers', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    name: (0, pg_core_1.text)('name').notNull(),
    phone: (0, pg_core_1.text)('phone').notNull().unique(),
    email: (0, pg_core_1.text)('email'),
    package_id: (0, pg_core_1.uuid)('package_id').references(() => exports.packages.id),
    rides_remaining: (0, pg_core_1.decimal)('rides_remaining', { precision: 5, scale: 1 }).default('0'),
    km_remaining: (0, pg_core_1.integer)('km_remaining').default(0),
    package_start: (0, pg_core_1.date)('package_start'),
    package_expiry: (0, pg_core_1.date)('package_expiry'),
    status: (0, pg_core_1.text)('status').default('pending_payment'),
    // pending_payment / active / active_pending_setup / suspended / lapsed
    referral_code: (0, pg_core_1.text)('referral_code').unique(),
    referred_by: (0, pg_core_1.uuid)('referred_by'),
    // preferred_driver_ids: empty during pilot, populated when cluster assignment is tested
    preferred_driver_ids: (0, pg_core_1.jsonb)('preferred_driver_ids').default([]),
    calendar_provider: (0, pg_core_1.text)('calendar_provider'),
    calendar_consent_at: (0, pg_core_1.timestamp)('calendar_consent_at'),
    calendar_status: (0, pg_core_1.text)('calendar_status'),
    cluster_id: (0, pg_core_1.uuid)('cluster_id'),
    // cluster FK added when clusters table is built in later phase
    preferred_dispatch_time_am: (0, pg_core_1.time)('preferred_dispatch_time_am'),
    preferred_dispatch_time_pm: (0, pg_core_1.time)('preferred_dispatch_time_pm'),
    home_lat: (0, pg_core_1.decimal)('home_lat', { precision: 10, scale: 7 }),
    home_lng: (0, pg_core_1.decimal)('home_lng', { precision: 10, scale: 7 }),
    home_address: (0, pg_core_1.text)('home_address'),
    consent_at: (0, pg_core_1.timestamp)('consent_at'),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 3. DRIVERS ───────────────────────────────────────────────
exports.drivers = (0, pg_core_1.pgTable)('drivers', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    name: (0, pg_core_1.text)('name').notNull(),
    phone: (0, pg_core_1.text)('phone').unique(),
    moove_driver_id: (0, pg_core_1.text)('moove_driver_id').unique(),
    gozy_rating: (0, pg_core_1.decimal)('gozy_rating', { precision: 3, scale: 2 }).default('5.00'),
    moove_rating: (0, pg_core_1.decimal)('moove_rating', { precision: 3, scale: 2 }),
    total_gozy_rides: (0, pg_core_1.integer)('total_gozy_rides').default(0),
    status: (0, pg_core_1.text)('status').default('active'),
    // active / suspended / under_review
    inducted_at: (0, pg_core_1.date)('inducted_at'),
    vehicle_plate: (0, pg_core_1.text)('vehicle_plate'),
    vehicle_model: (0, pg_core_1.text)('vehicle_model'),
    vehicle_correction_factor: (0, pg_core_1.decimal)('vehicle_correction_factor', { precision: 4, scale: 3 }).default('1.000'),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 4. BOOKINGS ──────────────────────────────────────────────
exports.bookings = (0, pg_core_1.pgTable)('bookings', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    subscriber_id: (0, pg_core_1.uuid)('subscriber_id').notNull().references(() => exports.subscribers.id),
    driver_id: (0, pg_core_1.uuid)('driver_id').references(() => exports.drivers.id),
    status: (0, pg_core_1.text)('status').default('scheduled'),
    // scheduled / confirmed / active / completed / cancelled / reset
    waypoints: (0, pg_core_1.jsonb)('waypoints').notNull().default([]),
    rides_declared: (0, pg_core_1.decimal)('rides_declared', { precision: 3, scale: 1 }).default('1.0'),
    rides_deducted: (0, pg_core_1.decimal)('rides_deducted', { precision: 3, scale: 1 }),
    km_estimated: (0, pg_core_1.integer)('km_estimated'),
    km_actual: (0, pg_core_1.integer)('km_actual'),
    km_odometer: (0, pg_core_1.integer)('km_odometer'),
    moove_dispatch_id: (0, pg_core_1.text)('moove_dispatch_id'),
    share_booking_id: (0, pg_core_1.uuid)('share_booking_id'),
    is_shared: (0, pg_core_1.boolean)('is_shared').default(false),
    slot_code: (0, pg_core_1.text)('slot_code'),
    tracking_token: (0, pg_core_1.text)('tracking_token').unique(),
    // gozy.ai/track/[tracking_token] — generated at dispatch
    scheduled_for: (0, pg_core_1.timestamp)('scheduled_for'),
    dispatched_at: (0, pg_core_1.timestamp)('dispatched_at'),
    completed_at: (0, pg_core_1.timestamp)('completed_at'),
    reset_count: (0, pg_core_1.integer)('reset_count').default(0),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 5. STOPS ─────────────────────────────────────────────────
exports.stops = (0, pg_core_1.pgTable)('stops', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    booking_id: (0, pg_core_1.uuid)('booking_id').notNull().references(() => exports.bookings.id),
    sequence: (0, pg_core_1.integer)('sequence').notNull(),
    address: (0, pg_core_1.text)('address'),
    lat: (0, pg_core_1.decimal)('lat', { precision: 10, scale: 7 }),
    lng: (0, pg_core_1.decimal)('lng', { precision: 10, scale: 7 }),
    proximity_detected_at: (0, pg_core_1.timestamp)('proximity_detected_at'),
    stop_confirmed_at: (0, pg_core_1.timestamp)('stop_confirmed_at'),
    departure_at: (0, pg_core_1.timestamp)('departure_at'),
    wait_free_mins: (0, pg_core_1.integer)('wait_free_mins').default(10),
    wait_charged_mins: (0, pg_core_1.integer)('wait_charged_mins').default(0),
    rides_penalty: (0, pg_core_1.decimal)('rides_penalty', { precision: 3, scale: 1 }).default('0'),
    reset_triggered: (0, pg_core_1.boolean)('reset_triggered').default(false),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 6. DRIVER_LOCATIONS ──────────────────────────────────────
exports.driver_locations = (0, pg_core_1.pgTable)('driver_locations', {
    id: (0, pg_core_1.bigserial)('id', { mode: 'number' }).primaryKey(),
    driver_id: (0, pg_core_1.uuid)('driver_id').notNull().references(() => exports.drivers.id),
    booking_id: (0, pg_core_1.uuid)('booking_id').references(() => exports.bookings.id),
    lat: (0, pg_core_1.decimal)('lat', { precision: 10, scale: 7 }).notNull(),
    lng: (0, pg_core_1.decimal)('lng', { precision: 10, scale: 7 }).notNull(),
    speed_kmh: (0, pg_core_1.decimal)('speed_kmh', { precision: 5, scale: 1 }),
    heading: (0, pg_core_1.integer)('heading'),
    recorded_at: (0, pg_core_1.timestamp)('recorded_at').notNull(),
    received_at: (0, pg_core_1.timestamp)('received_at').defaultNow(),
});
// ── 7. RECURRING_BOOKINGS ────────────────────────────────────
exports.recurring_bookings = (0, pg_core_1.pgTable)('recurring_bookings', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    subscriber_id: (0, pg_core_1.uuid)('subscriber_id').notNull().references(() => exports.subscribers.id),
    slot_code: (0, pg_core_1.text)('slot_code').notNull(),
    waypoints: (0, pg_core_1.jsonb)('waypoints').notNull().default([]),
    recurrence_rule: (0, pg_core_1.text)('recurrence_rule').notNull(),
    is_active: (0, pg_core_1.boolean)('is_active').default(true),
    next_booking_at: (0, pg_core_1.timestamp)('next_booking_at'),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 8. RIDE_RESETS ───────────────────────────────────────────
exports.ride_resets = (0, pg_core_1.pgTable)('ride_resets', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    original_booking_id: (0, pg_core_1.uuid)('original_booking_id').notNull().references(() => exports.bookings.id),
    new_booking_id: (0, pg_core_1.uuid)('new_booking_id').references(() => exports.bookings.id),
    trigger_type: (0, pg_core_1.text)('trigger_type').notNull(),
    // no_show / stop_breach
    trigger_location: (0, pg_core_1.text)('trigger_location'),
    // pickup / stop_1 / stop_2 etc
    penalty_rides: (0, pg_core_1.decimal)('penalty_rides', { precision: 3, scale: 1 }).default('0'),
    // TODO: update default when penalty confirmed
    queued_at: (0, pg_core_1.timestamp)('queued_at').defaultNow(),
    confirmed_at: (0, pg_core_1.timestamp)('confirmed_at'),
    expired_at: (0, pg_core_1.timestamp)('expired_at'),
    same_driver_retained: (0, pg_core_1.boolean)('same_driver_retained').default(false),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 9. CALENDAR_TOKENS ───────────────────────────────────────
exports.calendar_tokens = (0, pg_core_1.pgTable)('calendar_tokens', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    subscriber_id: (0, pg_core_1.uuid)('subscriber_id').notNull().unique().references(() => exports.subscribers.id),
    provider: (0, pg_core_1.text)('provider').notNull(),
    // google / microsoft
    access_token: (0, pg_core_1.text)('access_token').notNull(),
    // AES-256 encrypted at app layer before storing
    refresh_token: (0, pg_core_1.text)('refresh_token'),
    token_expiry: (0, pg_core_1.timestamp)('token_expiry'),
    scope: (0, pg_core_1.text)('scope'),
    granted_at: (0, pg_core_1.timestamp)('granted_at').defaultNow(),
    last_synced_at: (0, pg_core_1.timestamp)('last_synced_at'),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 10. PROSPECTS ────────────────────────────────────────────
exports.prospects = (0, pg_core_1.pgTable)('prospects', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    name: (0, pg_core_1.text)('name'),
    phone: (0, pg_core_1.text)('phone').notNull().unique(),
    email: (0, pg_core_1.text)('email'),
    source: (0, pg_core_1.text)('source').default('waitlisted'),
    // ops_invited / referral / organic / waitlisted
    referral_code: (0, pg_core_1.text)('referral_code'),
    referred_by: (0, pg_core_1.uuid)('referred_by').references(() => exports.subscribers.id),
    state: (0, pg_core_1.text)('state').default('waitlisted'),
    // waitlisted / admitted / converted / expired / declined
    admitted_at: (0, pg_core_1.timestamp)('admitted_at'),
    admission_token: (0, pg_core_1.text)('admission_token').unique(),
    token_expires_at: (0, pg_core_1.timestamp)('token_expires_at'),
    waitlisted_at: (0, pg_core_1.timestamp)('waitlisted_at').defaultNow(),
    converted_at: (0, pg_core_1.timestamp)('converted_at'),
    notes: (0, pg_core_1.text)('notes'),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 11. CONVERSATIONS ────────────────────────────────────────
exports.conversations = (0, pg_core_1.pgTable)('conversations', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    phone: (0, pg_core_1.text)('phone').notNull().unique(),
    subscriber_id: (0, pg_core_1.uuid)('subscriber_id').references(() => exports.subscribers.id),
    state: (0, pg_core_1.text)('state').default('active'),
    // active / closed
    context_window: (0, pg_core_1.jsonb)('context_window').default([]),
    // rolling 72-hour message history for Claude
    last_message_at: (0, pg_core_1.timestamp)('last_message_at').defaultNow(),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 12. MESSAGES ─────────────────────────────────────────────
exports.messages = (0, pg_core_1.pgTable)('messages', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    conversation_id: (0, pg_core_1.uuid)('conversation_id').notNull().references(() => exports.conversations.id),
    subscriber_id: (0, pg_core_1.uuid)('subscriber_id').references(() => exports.subscribers.id),
    direction: (0, pg_core_1.text)('direction').notNull(),
    // inbound / outbound
    role: (0, pg_core_1.text)('role').notNull(),
    // user / assistant / tool
    content: (0, pg_core_1.text)('content'),
    whatsapp_msg_id: (0, pg_core_1.text)('whatsapp_msg_id'),
    tool_name: (0, pg_core_1.text)('tool_name'),
    tool_result: (0, pg_core_1.jsonb)('tool_result'),
    sent_at: (0, pg_core_1.timestamp)('sent_at').defaultNow(),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
// ── 13. AUDIT_LOG ────────────────────────────────────────────
exports.audit_log = (0, pg_core_1.pgTable)('audit_log', {
    id: (0, pg_core_1.bigserial)('id', { mode: 'number' }).primaryKey(),
    actor_id: (0, pg_core_1.text)('actor_id').notNull(),
    // ops user ID or 'system'
    action: (0, pg_core_1.text)('action').notNull(),
    table_name: (0, pg_core_1.text)('table_name'),
    record_id: (0, pg_core_1.uuid)('record_id'),
    old_value: (0, pg_core_1.jsonb)('old_value'),
    new_value: (0, pg_core_1.jsonb)('new_value'),
    notes: (0, pg_core_1.text)('notes'),
    created_at: (0, pg_core_1.timestamp)('created_at').defaultNow(),
});
