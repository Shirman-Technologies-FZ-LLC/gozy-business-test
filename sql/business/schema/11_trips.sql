-- Gozy Business — 1.6–1.17 — trips on WhatsApp: the trip being built, Business trip fields,
-- one rider lookup for every trip message, company ledger idempotency, dedicated cars.
-- Applied by the server on start. Safe to run twice. Only adds; B2C rows are not changed.

-- ── 1. the trip a user is building on WhatsApp (one open draft per user) ──
create table if not exists public.business_drafts (
  user_id     uuid primary key references public.users(id),
  phone       text not null,
  data        jsonb not null default '{}'::jsonb,   -- pickup, dropoff, stops, when, vehicle, for…
  step        text not null default 'collect',       -- collect · confirm · cancel_confirm
  updated_at  timestamptz not null default now()
);

-- ── 2. Business fields on bookings ──
alter table public.bookings add column if not exists est_tokens        numeric(6,1);   -- tokens expected (code, B4)
alter table public.bookings add column if not exists est_km            numeric(7,1);
alter table public.bookings add column if not exists pickup_is_office  boolean not null default false;  -- cancel / no-show free
alter table public.bookings add column if not exists airport_pickup    boolean not null default false;
alter table public.bookings add column if not exists flight_no         text;
alter table public.bookings add column if not exists note              text;
alter table public.bookings add column if not exists stay_with_me      boolean not null default false;
alter table public.bookings add column if not exists acknowledged_at   timestamptz;     -- driver tapped "Got it"
alter table public.bookings add column if not exists business_assigned_at timestamptz;  -- when the engine gave it to the driver
alter table public.bookings add column if not exists cancelled_by      text;            -- user · admin · ops · system
alter table public.bookings add column if not exists cancel_tokens     numeric(4,1);

-- ── 3. booking codes for Business trips (B2C rule: A + 4 digits, random) ──
-- The Supabase trigger may already set booking_ref; this is only used when it did not.
create or replace function public.business_next_booking_ref() returns text language plpgsql as $f$
declare candidate text; tries int := 0;
begin
  loop
    candidate := 'A' || lpad(floor(random() * 10000)::int::text, 4, '0');
    exit when not exists (select 1 from public.bookings where booking_ref = candidate);
    tries := tries + 1;
    if tries > 300 then candidate := 'A' || lpad(floor(random() * 100000)::int::text, 5, '0'); exit; end if;
  end loop;
  return candidate;
end $f$;

-- ── 4. ledger: the same charge can never be written twice ──
alter table public.company_token_ledger add column if not exists ref text;
create unique index if not exists company_token_ledger_once
  on public.company_token_ledger (booking_id, reason, coalesce(ref, ''))
  where booking_id is not null;

-- ── 5. users: last message time (24-hour WhatsApp window) ──
alter table public.users add column if not exists last_inbound_at timestamptz;

-- ── 6. dedicated cars: a car kept for one company in a time range ──
create table if not exists public.vehicle_dedications (
  id          uuid primary key default gen_random_uuid(),
  vehicle_id  uuid not null references public.vehicles(id),
  company_id  uuid not null references public.companies(id),
  from_date   date not null default current_date,
  to_date     date,                                     -- empty = running
  created_at  timestamptz not null default now()
);
create index if not exists vehicle_dedications_company on public.vehicle_dedications (company_id);

-- ── 7. who travels on a trip — ONE lookup for B2C and Business ──
-- Every trip message (driver assigned, 15-min card, arrived, completed, chat) reads the
-- phone and name here, so the same code serves a subscriber trip and a company trip.
create or replace view public.trip_riders as
select b.id                                   as booking_id,
       coalesce(u.whatsapp, s.phone)          as phone,
       coalesce(u.full_name, s.name)          as name,
       coalesce(u.given_name, split_part(coalesce(s.name, ''), ' ', 1)) as given_name,
       b.company_id, b.user_id, b.subscriber_id,
       (b.company_id is not null)             as is_business
  from public.bookings b
  left join public.users u       on u.id = b.user_id
  left join public.subscribers s on s.id = b.subscriber_id;

-- ── 8. what the user was already told about a trip (each message once) ──
create table if not exists public.business_trip_events (
  booking_id  uuid not null references public.bookings(id),
  kind        text not null,                -- driver:<id> · tracking · arrived · cancelled · completed · ops_no_car
  sent_at     timestamptz not null default now(),
  primary key (booking_id, kind)
);
