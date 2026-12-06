CREATE TABLE "access_profiles" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"work_trips" boolean DEFAULT true NOT NULL,
	"personal_trips" boolean DEFAULT false NOT NULL,
	"days" integer[] DEFAULT '{1,2,3,4,5,6,7}' NOT NULL,
	"hours_from" time,
	"hours_to" time,
	"places_scope" text DEFAULT 'any' NOT NULL,
	"vehicle_type" text DEFAULT 'any' NOT NULL,
	"dedicated_car" boolean DEFAULT false NOT NULL,
	"book_for_others" boolean DEFAULT false NOT NULL,
	"many_cars" boolean DEFAULT false NOT NULL,
	"routines" boolean DEFAULT true NOT NULL,
	"can_approve" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_user_id" uuid
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"table_name" text,
	"record_id" uuid,
	"old_value" jsonb,
	"new_value" jsonb,
	"notes" text,
	"created_at" timestamp DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"driver_id" uuid,
	"status" text DEFAULT 'scheduled',
	"waypoints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rides_declared" numeric(3, 1) DEFAULT '1.0',
	"rides_deducted" numeric(3, 1),
	"km_estimated" integer,
	"km_actual" numeric(6, 1),
	"km_odometer" integer,
	"moove_dispatch_id" text,
	"share_booking_id" uuid,
	"is_shared" boolean DEFAULT false,
	"slot_code" text,
	"tracking_token" text,
	"scheduled_for" timestamp,
	"dispatched_at" timestamp,
	"completed_at" timestamp,
	"journey_started_at" timestamp with time zone,
	"balance_deducted_at" timestamp with time zone,
	"cascade_queued_at" timestamp with time zone,
	"reset_count" integer DEFAULT 0,
	"created_at" timestamp DEFAULT now(),
	"booking_type" text,
	"recurring_booking_id" uuid,
	"driver_lat" numeric(10, 7),
	"driver_lng" numeric(10, 7),
	"green_card_at" timestamp with time zone,
	"group_ref" text,
	"driver_updated_at" timestamp with time zone,
	"company_id" uuid,
	"user_id" uuid,
	"booked_by_user_id" uuid,
	"task_id" uuid,
	"team_ref" text,
	"is_come" boolean DEFAULT false NOT NULL,
	"vehicle_type" text,
	"vehicle_id" uuid,
	"outside_access" boolean DEFAULT false NOT NULL,
	"outside_access_reason" text,
	CONSTRAINT "bookings_tracking_token_unique" UNIQUE("tracking_token")
);
--> statement-breakpoint
CREATE TABLE "calendar_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"access_token" text NOT NULL,
	"refresh_token" text,
	"token_expiry" timestamp,
	"scope" text,
	"granted_at" timestamp DEFAULT now(),
	"last_synced_at" timestamp,
	"created_at" timestamp DEFAULT now(),
	CONSTRAINT "calendar_tokens_subscriber_id_unique" UNIQUE("subscriber_id")
);
--> statement-breakpoint
CREATE TABLE "checkout_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"package_id" uuid NOT NULL,
	"plan_key" text NOT NULL,
	"invite_code" text,
	"tier" text DEFAULT 'founding' NOT NULL,
	"discount_pct" integer DEFAULT 0 NOT NULL,
	"amount_list" integer NOT NULL,
	"amount_final" integer NOT NULL,
	"currency" text DEFAULT 'AED' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"stripe_session_id" text,
	"stripe_payment_intent" text,
	"stripe_customer_id" text,
	"stripe_invoice_id" text,
	"email" text,
	"name_from_stripe" text,
	"paid_at" timestamp with time zone,
	"valid_from" date,
	"valid_until" date,
	"subscriber_id" uuid,
	"otp_phone" text,
	"otp_attempts" integer DEFAULT 0 NOT NULL,
	"otp_sent_at" timestamp with time zone,
	"zoho_invoice_number" text,
	"applied_at" timestamp with time zone,
	"member_ref" text,
	"client_ip" text,
	"activation_code" text,
	"activated_at" timestamp with time zone,
	"contact_name" text,
	"marketing_email" boolean,
	"kind" text DEFAULT 'package' NOT NULL,
	"pack_key" text,
	"pack_qty" integer,
	"topup_tokens" integer,
	"topup_km" integer,
	"start_chosen_at" timestamp with time zone,
	"ops_alerted_at" timestamp with time zone,
	"client_ref" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "checkout_sessions_stripe_session_id_unique" UNIQUE("stripe_session_id")
);
--> statement-breakpoint
CREATE TABLE "clusters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"zone_id" uuid,
	"name" text NOT NULL,
	"max_subscribers" integer DEFAULT 16 NOT NULL,
	"status" text DEFAULT 'forming' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "companies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"legal_name" text,
	"trn" text,
	"address" text,
	"emirate" text,
	"phone" text,
	"billing_email" text,
	"contact_name" text,
	"contact_role" text,
	"contact_email" text,
	"contact_phone" text,
	"email_domains" text[] DEFAULT '{}' NOT NULL,
	"join_code" text,
	"account_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "companies_join_code_unique" UNIQUE("join_code"),
	CONSTRAINT "companies_account_id_unique" UNIQUE("account_id")
);
--> statement-breakpoint
CREATE TABLE "company_packages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"base_tokens" integer NOT NULL,
	"token_price_aed" numeric(10, 2) DEFAULT '60' NOT NULL,
	"team_vehicles" integer DEFAULT 0 NOT NULL,
	"executive_vehicles" integer DEFAULT 0 NOT NULL,
	"km_pool" integer GENERATED ALWAYS AS (base_tokens * 20) STORED,
	"starts_on" date DEFAULT now() NOT NULL,
	"ends_on" date,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "company_places" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"code" text,
	"site_id" uuid,
	"label" text NOT NULL,
	"address_text" text NOT NULL,
	"lat" numeric(10, 7),
	"lng" numeric(10, 7),
	"place_id" uuid,
	"pickup_ap_id" uuid,
	"dropoff_ap_id" uuid,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_places_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "company_token_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" uuid,
	"booking_id" uuid,
	"month" date DEFAULT date_trunc('month', now() at time zone 'Asia/Dubai')::date NOT NULL,
	"reason" text NOT NULL,
	"tokens" numeric(8, 1) NOT NULL,
	"km" numeric(8, 1),
	"note" text,
	"created_by" text DEFAULT 'system' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"phone" text NOT NULL,
	"subscriber_id" uuid,
	"state" text DEFAULT 'active',
	"context_window" jsonb DEFAULT '[]'::jsonb,
	"last_message_at" timestamp DEFAULT now(),
	"created_at" timestamp DEFAULT now(),
	CONSTRAINT "conversations_phone_unique" UNIQUE("phone")
);
--> statement-breakpoint
CREATE TABLE "corridor_timing" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"corridor_id" uuid,
	"day_type" text NOT NULL,
	"direction" text NOT NULL,
	"duration_normal" integer NOT NULL,
	"duration_peak" integer NOT NULL,
	"buffer_minutes" integer DEFAULT 15 NOT NULL,
	"last_updated_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "corridors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"origin_zone_id" uuid,
	"destination_zone_id" uuid,
	"name" text,
	"direction" text DEFAULT 'both' NOT NULL,
	"peak_time" time,
	"primary_driver_id" uuid,
	"backup_driver_id" uuid,
	"status" text DEFAULT 'inactive' NOT NULL,
	"subscriber_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dispatches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"booking_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"booking_type" text NOT NULL,
	"status" text DEFAULT 'assigned' NOT NULL,
	"assigned_at" timestamp DEFAULT now() NOT NULL,
	"activated_at" timestamp,
	"en_route_at" timestamp,
	"arrived_at" timestamp,
	"pickup_at" timestamp,
	"completed_at" timestamp,
	"ride_km" numeric(6, 1),
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "driver_locations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"booking_id" uuid,
	"lat" numeric(10, 7) NOT NULL,
	"lng" numeric(10, 7) NOT NULL,
	"speed_kmh" numeric(5, 1),
	"heading" integer,
	"recorded_at" timestamp NOT NULL,
	"received_at" timestamp DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "driver_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"driver_id" uuid NOT NULL,
	"booking_id" uuid,
	"date" date NOT NULL,
	"departure_time" time NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"assignment_reason" text,
	"week_start_date" date,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "driver_vehicle_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"driver_id" uuid NOT NULL,
	"vehicle_id" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"set_by" text DEFAULT 'driver_app' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "drivers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"phone" text,
	"moove_driver_id" text,
	"gozy_rating" numeric(3, 2) DEFAULT '5.00',
	"moove_rating" numeric(3, 2),
	"total_gozy_rides" integer DEFAULT 0,
	"status" text DEFAULT 'active',
	"inducted_at" date,
	"vehicle_plate" text,
	"vehicle_model" text,
	"vehicle_correction_factor" numeric(4, 3) DEFAULT '1.000',
	"created_at" timestamp DEFAULT now(),
	"zone_id" uuid,
	CONSTRAINT "drivers_phone_unique" UNIQUE("phone"),
	CONSTRAINT "drivers_moove_driver_id_unique" UNIQUE("moove_driver_id")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"event_name" text NOT NULL,
	"event_datetime" timestamp NOT NULL,
	"event_location" text,
	"effective_destination" text,
	"parse_confidence" numeric(4, 3),
	"source" text NOT NULL,
	"image_url" text,
	"status" text DEFAULT 'pending_confirmation' NOT NULL,
	"customer_confirmed_at" timestamp,
	"nudge_sent_24h_at" timestamp,
	"nudge_sent_6h_at" timestamp,
	"booking_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gozy_accounts" (
	"account" text PRIMARY KEY NOT NULL,
	"city" text NOT NULL,
	"type" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "guest_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"token_limit" numeric(10, 1),
	"valid_from" date DEFAULT now() NOT NULL,
	"valid_to" date,
	"granted_by_user_id" uuid,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hubs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text,
	"name" text NOT NULL,
	"emirate" text DEFAULT 'Dubai' NOT NULL,
	"address_text" text,
	"lat" numeric(10, 7),
	"lng" numeric(10, 7),
	"parking_spots" integer,
	"charging" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hubs_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"level" integer NOT NULL,
	"title" text NOT NULL,
	"subscriber_id" uuid,
	"driver_id" uuid,
	"booking_id" uuid,
	"status" text DEFAULT 'open',
	"ops_notes" text,
	"created_at" timestamp DEFAULT now(),
	"resolved_at" timestamp,
	"resolved_by" text
);
--> statement-breakpoint
CREATE TABLE "invite_codes" (
	"code" text PRIMARY KEY NOT NULL,
	"tier" text DEFAULT 'founding' NOT NULL,
	"discount_pct" integer DEFAULT 12 NOT NULL,
	"discounts" jsonb,
	"prices" jsonb,
	"status" text DEFAULT 'active' NOT NULL,
	"used_by" uuid,
	"used_at" timestamp with time zone,
	"checkout_session_id" uuid,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_no" text,
	"company_id" uuid NOT NULL,
	"month" date NOT NULL,
	"base_tokens" numeric(10, 1) NOT NULL,
	"carry_over_in" numeric(10, 1) DEFAULT '0' NOT NULL,
	"used_tokens" numeric(10, 1) DEFAULT '0' NOT NULL,
	"above_normal_tokens" numeric(10, 1) DEFAULT '0' NOT NULL,
	"above_high_tokens" numeric(10, 1) DEFAULT '0' NOT NULL,
	"token_price_aed" numeric(10, 2) DEFAULT '60' NOT NULL,
	"high_token_price_aed" numeric(10, 2),
	"extra_km" numeric(10, 1) DEFAULT '0' NOT NULL,
	"extra_km_tokens" numeric(10, 1) DEFAULT '0' NOT NULL,
	"amount_aed" numeric(12, 2) DEFAULT '0' NOT NULL,
	"vat_aed" numeric(12, 2) DEFAULT '0' NOT NULL,
	"total_aed" numeric(12, 2) DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"sent_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_invoice_no_unique" UNIQUE("invoice_no")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"subscriber_id" uuid,
	"direction" text NOT NULL,
	"role" text NOT NULL,
	"content" text,
	"whatsapp_msg_id" text,
	"tool_name" text,
	"tool_result" jsonb,
	"sent_at" timestamp DEFAULT now(),
	"created_at" timestamp DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "packages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"price_aed" numeric(8, 2),
	"rides_per_month" integer NOT NULL,
	"km_per_month" integer NOT NULL,
	"max_members" integer DEFAULT 1,
	"features" jsonb DEFAULT '{}'::jsonb,
	"is_active" boolean DEFAULT true,
	"created_at" timestamp DEFAULT now(),
	CONSTRAINT "packages_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "pending_bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"waypoints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scheduled_for" timestamp with time zone,
	"when_label" text,
	"is_multi_stop" boolean DEFAULT false,
	"rides_declared" numeric(3, 1) DEFAULT '1.0',
	"km_estimated" integer,
	"booking_type" text,
	"cache_id" uuid,
	"whatsapp_message_id" text,
	"status" text DEFAULT 'awaiting_confirmation' NOT NULL,
	"booking_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "prospects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text,
	"phone" text NOT NULL,
	"email" text,
	"source" text DEFAULT 'waitlisted',
	"referral_code" text,
	"referred_by" uuid,
	"state" text DEFAULT 'waitlisted',
	"admitted_at" timestamp,
	"admission_token" text,
	"token_expires_at" timestamp,
	"waitlisted_at" timestamp DEFAULT now(),
	"converted_at" timestamp,
	"notes" text,
	"created_at" timestamp DEFAULT now(),
	"area" text,
	"preferred_plan" text,
	"country_code" text,
	"confirmed_at" timestamp,
	"member_ref" text,
	"gozy_account" text,
	CONSTRAINT "prospects_phone_unique" UNIQUE("phone"),
	CONSTRAINT "prospects_admission_token_unique" UNIQUE("admission_token")
);
--> statement-breakpoint
CREATE TABLE "recurring_bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"slot_code" text NOT NULL,
	"waypoints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recurrence_rule" text NOT NULL,
	"is_active" boolean DEFAULT true,
	"next_booking_at" timestamp,
	"created_at" timestamp DEFAULT now(),
	"status" text DEFAULT 'active' NOT NULL,
	"day_of_week" integer,
	"pickup_time" time,
	"rides_declared" numeric(5, 1),
	"km_estimated" integer,
	"company_id" uuid,
	"user_id" uuid,
	"booked_by_user_id" uuid,
	"vehicle_type" text
);
--> statement-breakpoint
CREATE TABLE "ride_resets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"original_booking_id" uuid NOT NULL,
	"new_booking_id" uuid,
	"trigger_type" text NOT NULL,
	"trigger_location" text,
	"penalty_rides" numeric(3, 1) DEFAULT '0',
	"queued_at" timestamp DEFAULT now(),
	"confirmed_at" timestamp,
	"expired_at" timestamp,
	"same_driver_retained" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text,
	"name" text NOT NULL,
	"emirate" text DEFAULT 'Dubai' NOT NULL,
	"hub_id" uuid,
	"address_text" text,
	"lat" numeric(10, 7),
	"lng" numeric(10, 7),
	"parking_spots" integer,
	"charging" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sites_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "stop_timers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"booking_id" uuid NOT NULL,
	"stop_index" integer NOT NULL,
	"arrived_at" timestamp NOT NULL,
	"departed_at" timestamp,
	"wait_minutes" numeric(5, 1),
	"free_minutes" integer DEFAULT 10 NOT NULL,
	"billable_minutes" numeric(5, 1),
	"extra_charges" numeric(5, 1),
	"status" text DEFAULT 'waiting' NOT NULL,
	"billing_previewed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"booking_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"address" text,
	"lat" numeric(10, 7),
	"lng" numeric(10, 7),
	"proximity_detected_at" timestamp,
	"stop_confirmed_at" timestamp,
	"departure_at" timestamp,
	"wait_free_mins" integer DEFAULT 10,
	"wait_charged_mins" integer DEFAULT 0,
	"rides_penalty" numeric(3, 1) DEFAULT '0',
	"reset_triggered" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "subscriber_corridors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"corridor_id" uuid,
	"preferred_window" text,
	"days_active" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "subscriber_places" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"label" text NOT NULL,
	"place_type" text,
	"address_text" text NOT NULL,
	"lat" numeric(10, 7),
	"lng" numeric(10, 7),
	"last_used_at" timestamp,
	"created_at" timestamp DEFAULT now(),
	"place_id" uuid,
	"place_name" text,
	"pickup_ap_id" uuid,
	"dropoff_ap_id" uuid
);
--> statement-breakpoint
CREATE TABLE "subscribers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"email" text,
	"package_id" uuid,
	"rides_remaining" numeric(5, 1) DEFAULT '0',
	"km_remaining" integer DEFAULT 0,
	"package_start" date,
	"package_expiry" date,
	"status" text DEFAULT 'pending_payment',
	"referral_code" text,
	"referred_by" uuid,
	"preferred_driver_ids" jsonb DEFAULT '[]'::jsonb,
	"calendar_provider" text,
	"calendar_consent_at" timestamp,
	"calendar_status" text,
	"cluster_id" uuid,
	"preferred_dispatch_time_am" time,
	"preferred_dispatch_time_pm" time,
	"home_lat" numeric(10, 7),
	"home_lng" numeric(10, 7),
	"home_address" text,
	"consent_at" timestamp,
	"created_at" timestamp DEFAULT now(),
	"image_parsing_disabled" boolean DEFAULT false NOT NULL,
	"title" text,
	"tier" text,
	"stripe_customer_id" text,
	"checkout_session_id" uuid,
	"marketing_email_at" timestamp,
	"member_ref" text,
	"billing_name" text,
	"gozy_account" text,
	"gozy_member" integer,
	"customer_type" text,
	"any_day_rides" boolean DEFAULT false NOT NULL,
	CONSTRAINT "subscribers_phone_unique" UNIQUE("phone"),
	CONSTRAINT "subscribers_referral_code_unique" UNIQUE("referral_code")
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text,
	"company_id" uuid NOT NULL,
	"requested_by_user_id" uuid,
	"channel" text NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'communication' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tasks_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "user_places" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"label" text NOT NULL,
	"address_text" text NOT NULL,
	"lat" numeric(10, 7),
	"lng" numeric(10, 7),
	"place_id" uuid,
	"pickup_ap_id" uuid,
	"dropoff_ap_id" uuid,
	"last_used_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"gozy_id" text,
	"company_id" uuid NOT NULL,
	"role" text DEFAULT 'user' NOT NULL,
	"given_name" text NOT NULL,
	"family_name" text,
	"full_name" text GENERATED ALWAYS AS (trim(given_name || ' ' || coalesce(family_name, ''))) STORED,
	"gender" text,
	"whatsapp" text,
	"work_email" text,
	"job_title" text,
	"employee_no" text,
	"base_office_id" uuid,
	"status" text DEFAULT 'invited' NOT NULL,
	"invited_via" text,
	"invited_by_user_id" uuid,
	"activated_at" timestamp with time zone,
	"login_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_gozy_id_unique" UNIQUE("gozy_id"),
	CONSTRAINT "users_login_id_unique" UNIQUE("login_id")
);
--> statement-breakpoint
CREATE TABLE "vehicles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plate" text NOT NULL,
	"vehicle_type" text NOT NULL,
	"make_model" text,
	"color" text,
	"seats" integer DEFAULT 4 NOT NULL,
	"partner" text,
	"qr_code" text DEFAULT upper(substr(md5(random()::text || clock_timestamp()::text), 1, 10)) NOT NULL,
	"hub_id" uuid,
	"site_id" uuid,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vehicles_plate_unique" UNIQUE("plate"),
	CONSTRAINT "vehicles_qr_code_unique" UNIQUE("qr_code")
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"source" text DEFAULT 'stripe' NOT NULL,
	"type" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "zones" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"geo_polygon" jsonb,
	"status" text DEFAULT 'inactive' NOT NULL,
	"subscriber_count" integer DEFAULT 0 NOT NULL,
	"driver_count" integer DEFAULT 0 NOT NULL,
	"activation_threshold" integer DEFAULT 8 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "access_profiles" ADD CONSTRAINT "access_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_profiles" ADD CONSTRAINT "access_profiles_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_booked_by_user_id_users_id_fk" FOREIGN KEY ("booked_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_tokens" ADD CONSTRAINT "calendar_tokens_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD CONSTRAINT "checkout_sessions_package_id_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."packages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD CONSTRAINT "checkout_sessions_invite_code_invite_codes_code_fk" FOREIGN KEY ("invite_code") REFERENCES "public"."invite_codes"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD CONSTRAINT "checkout_sessions_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clusters" ADD CONSTRAINT "clusters_zone_id_zones_id_fk" FOREIGN KEY ("zone_id") REFERENCES "public"."zones"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_packages" ADD CONSTRAINT "company_packages_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_places" ADD CONSTRAINT "company_places_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_places" ADD CONSTRAINT "company_places_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_token_ledger" ADD CONSTRAINT "company_token_ledger_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_token_ledger" ADD CONSTRAINT "company_token_ledger_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_token_ledger" ADD CONSTRAINT "company_token_ledger_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "corridor_timing" ADD CONSTRAINT "corridor_timing_corridor_id_corridors_id_fk" FOREIGN KEY ("corridor_id") REFERENCES "public"."corridors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "corridors" ADD CONSTRAINT "corridors_origin_zone_id_zones_id_fk" FOREIGN KEY ("origin_zone_id") REFERENCES "public"."zones"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "corridors" ADD CONSTRAINT "corridors_destination_zone_id_zones_id_fk" FOREIGN KEY ("destination_zone_id") REFERENCES "public"."zones"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_locations" ADD CONSTRAINT "driver_locations_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_locations" ADD CONSTRAINT "driver_locations_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_vehicle_assignments" ADD CONSTRAINT "driver_vehicle_assignments_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_vehicle_assignments" ADD CONSTRAINT "driver_vehicle_assignments_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drivers" ADD CONSTRAINT "drivers_zone_id_zones_id_fk" FOREIGN KEY ("zone_id") REFERENCES "public"."zones"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_grants" ADD CONSTRAINT "guest_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_grants" ADD CONSTRAINT "guest_grants_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_grants" ADD CONSTRAINT "guest_grants_granted_by_user_id_users_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_codes" ADD CONSTRAINT "invite_codes_used_by_subscribers_id_fk" FOREIGN KEY ("used_by") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_bookings" ADD CONSTRAINT "pending_bookings_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_bookings" ADD CONSTRAINT "pending_bookings_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_referred_by_subscribers_id_fk" FOREIGN KEY ("referred_by") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_bookings" ADD CONSTRAINT "recurring_bookings_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_bookings" ADD CONSTRAINT "recurring_bookings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_bookings" ADD CONSTRAINT "recurring_bookings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_bookings" ADD CONSTRAINT "recurring_bookings_booked_by_user_id_users_id_fk" FOREIGN KEY ("booked_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ride_resets" ADD CONSTRAINT "ride_resets_original_booking_id_bookings_id_fk" FOREIGN KEY ("original_booking_id") REFERENCES "public"."bookings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ride_resets" ADD CONSTRAINT "ride_resets_new_booking_id_bookings_id_fk" FOREIGN KEY ("new_booking_id") REFERENCES "public"."bookings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stops" ADD CONSTRAINT "stops_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriber_corridors" ADD CONSTRAINT "subscriber_corridors_corridor_id_corridors_id_fk" FOREIGN KEY ("corridor_id") REFERENCES "public"."corridors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriber_places" ADD CONSTRAINT "subscriber_places_subscriber_id_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscribers" ADD CONSTRAINT "subscribers_package_id_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."packages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_places" ADD CONSTRAINT "user_places_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_base_office_id_company_places_id_fk" FOREIGN KEY ("base_office_id") REFERENCES "public"."company_places"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_invited_by_user_id_users_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;