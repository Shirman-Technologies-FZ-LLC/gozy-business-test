-- Minimal B2C tables the Business migrations reference (for fast, strict Business-only test databases).
create table if not exists public.subscribers (id uuid primary key default gen_random_uuid(), name text, phone text unique);
create table if not exists public.drivers (id uuid primary key default gen_random_uuid(), name text, phone text unique, status text);
create table if not exists public.bookings (id uuid primary key default gen_random_uuid(), subscriber_id uuid not null references public.subscribers(id),
  scheduled_for timestamp, booking_ref text, status text);
create table if not exists public.recurring_bookings (id uuid primary key default gen_random_uuid(), subscriber_id uuid not null references public.subscribers(id));
-- Real B2C bookings / drivers / stops columns used by Business trip code (copied from the live schema).
alter table public.bookings add column if not exists driver_id uuid references public.drivers(id);
alter table public.bookings add column if not exists waypoints jsonb not null default '[]'::jsonb;
alter table public.bookings add column if not exists rides_declared numeric(3,1) default 1.0;
alter table public.bookings add column if not exists rides_deducted numeric(3,1);
alter table public.bookings add column if not exists km_estimated integer;
alter table public.bookings add column if not exists km_actual numeric(6,1);
alter table public.bookings add column if not exists tracking_token text unique;
alter table public.bookings add column if not exists completed_at timestamp;
alter table public.bookings add column if not exists journey_started_at timestamptz;
alter table public.bookings add column if not exists en_route_at timestamptz;
alter table public.bookings add column if not exists arrived_at timestamptz;
alter table public.bookings add column if not exists booking_type text;
alter table public.bookings add column if not exists group_ref text;
alter table public.bookings add column if not exists recurring_booking_id uuid;
alter table public.bookings add column if not exists declined_by uuid[];
alter table public.bookings add column if not exists created_at timestamp default now();
alter table public.drivers add column if not exists vehicle_plate text;
alter table public.drivers add column if not exists vehicle_model text;
create table if not exists public.stops (id uuid primary key default gen_random_uuid(), booking_id uuid not null, sequence int not null,
  address text, lat numeric(10,7), lng numeric(10,7), proximity_detected_at timestamp, stop_confirmed_at timestamp, departure_at timestamp,
  wait_free_mins int default 10, rides_penalty numeric(3,1) default 0);
create table if not exists public.assignment_offers (id uuid primary key default gen_random_uuid(), booking_id uuid not null, driver_id uuid not null,
  stage text, status text not null default 'pending', expires_at timestamptz, created_at timestamptz default now());
create table if not exists public.gozy_settings (key text primary key, value text);
create table if not exists public.driver_locations (id bigserial primary key, driver_id uuid not null, booking_id uuid, lat numeric(10,7) not null,
  lng numeric(10,7) not null, speed_kmh numeric(5,1), heading int, recorded_at timestamp not null, received_at timestamp default now());
alter table public.bookings add column if not exists balance_deducted_at timestamptz;
alter table public.bookings add column if not exists cascade_queued_at timestamptz;
alter table public.subscribers add column if not exists status text default 'pending_payment';
alter table public.subscribers add column if not exists any_day_rides boolean not null default false;
alter table public.subscribers add column if not exists member_ref text;
alter table public.subscribers add column if not exists gozy_account text;
alter table public.subscribers add column if not exists main_driver_id uuid references public.drivers(id);
