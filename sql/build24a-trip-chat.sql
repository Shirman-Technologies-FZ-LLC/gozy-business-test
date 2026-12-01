-- ============================================================
-- GOZY — Build 24a-1 — Driver chat on WhatsApp — database (9 Oct 2026)
-- Additive and idempotent. Run ONCE in the Supabase SQL editor BEFORE the
-- code goes live. Safe to re-run. Nothing existing is altered or dropped.
--
-- What it adds
--   trip_chat_sessions   who is connected to which driver right now (one open row per phone)
--   trip_chat_events     "sent once" ledger (arrival / started messages — used from 24a-2)
--   trip_messages        relay bookkeeping columns + WhatsApp message id (dedupe)
--   bookings.t15_sent_at the moment the T-15 message went out (chat window start; T-15 sent once)
--   bookings.t15_waiting_at  T-15 gate: card waits for the driver's Start tap
--   backfills            old driver test rows are marked relayed so NOTHING old is sent to customers
-- ============================================================
set search_path = public;

-- 1. Sessions ----------------------------------------------------------
create table if not exists public.trip_chat_sessions (
  id             uuid primary key default gen_random_uuid(),
  phone          text not null,                 -- bare digits, as 360dialog sends them
  booking_id     uuid not null references public.bookings(id) on delete cascade,
  driver_id      uuid not null,
  door           text not null,                 -- write_driver | reply_driver | arrival
  opened_at      timestamptz not null default now(),
  last_activity_at timestamptz not null default now(),
  closed_at      timestamptz,
  closed_reason  text
);
create unique index if not exists trip_chat_sessions_one_open
  on public.trip_chat_sessions (phone) where closed_at is null;
create index if not exists trip_chat_sessions_booking_idx
  on public.trip_chat_sessions (booking_id);

-- 2. Sent-once ledger ----------------------------------------------------
create table if not exists public.trip_chat_events (
  booking_id uuid not null references public.bookings(id) on delete cascade,
  kind       text not null,                      -- arrived | started
  sent_at    timestamptz not null default now(),
  note       text,                               -- skipped_… / failed: … (24a-2)
  primary key (booking_id, kind)
);
alter table public.trip_chat_events add column if not exists note text;
-- Past rides must never get a late "arrived" / "started" message (24a-2 poller).
insert into public.trip_chat_events (booking_id, kind)
  select id, 'arrived' from public.bookings where arrived_at is not null
  on conflict do nothing;
insert into public.trip_chat_events (booking_id, kind)
  select id, 'started' from public.bookings where journey_started_at is not null
  on conflict do nothing;

-- 3. trip_messages relay bookkeeping ------------------------------------
alter table public.trip_messages add column if not exists wa_message_id    text;
alter table public.trip_messages add column if not exists relay_claimed_at timestamptz;
alter table public.trip_messages add column if not exists relay_attempts   int not null default 0;
alter table public.trip_messages add column if not exists relay_next_at    timestamptz;
alter table public.trip_messages add column if not exists relay_status     text;
alter table public.trip_messages add column if not exists relay_error      text;
-- Which driver wrote the row (filled by the app later; until then the poller uses
-- the assignment time to drop rows from a replaced driver).
alter table public.trip_messages add column if not exists driver_id        uuid;
create unique index if not exists trip_messages_wa_message_id_uq
  on public.trip_messages (wa_message_id) where wa_message_id is not null;
create index if not exists trip_messages_driver_unrelayed_idx
  on public.trip_messages (created_at) where sender = 'driver' and relayed_at is null;

-- Everything written before today (driver app tests, Build 25–31) is history:
-- mark it relayed so the first poller tick sends nothing old to anybody.
-- (Rows from the last 15 minutes are left alone: a driver writing while this
-- script runs would otherwise lose that message.)
update public.trip_messages
   set relayed_at = now(), relay_status = 'backfill_pre_build24'
 where sender = 'driver' and relayed_at is null and relay_status is null
   and created_at < now() - interval '15 minutes';

-- 4. bookings: T-15 sent marker (chat window start) ----------------------
alter table public.bookings add column if not exists t15_sent_at timestamptz;
create index if not exists bookings_chat_window_idx
  on public.bookings (t15_sent_at) where t15_sent_at is not null and completed_at is null;
-- T-15 gate (AK, 9 Oct): driver had not tapped Start at T-15 → delay line sent,
-- card owed. Cleared the moment the card is queued (or 2 h after pickup).
alter table public.bookings add column if not exists t15_waiting_at timestamptz;
create index if not exists bookings_t15_waiting_idx
  on public.bookings (t15_waiting_at) where t15_waiting_at is not null;

-- 5. Access: the API uses the service role (bypasses RLS). Keep app clients out.
alter table public.trip_chat_sessions enable row level security;
alter table public.trip_chat_events   enable row level security;
revoke all on public.trip_chat_sessions from anon, authenticated;
revoke all on public.trip_chat_events   from anon, authenticated;
grant all on public.trip_chat_sessions to service_role;
grant all on public.trip_chat_events   to service_role;

-- 6. Checks
-- 6a. Expect: 2 tables listed, "old driver rows still unrelayed" = 0 (or only rows from the last 15 min).
select 'trip_chat_sessions' as t, count(*) from public.trip_chat_sessions
union all select 'trip_chat_events', count(*) from public.trip_chat_events
union all select 'old driver rows still unrelayed', count(*) from public.trip_messages where sender='driver' and relayed_at is null;
-- 6b. The API connects with the role in DATABASE_URL. It must be the owner (postgres)
--     or a role with rolbypassrls = true, otherwise RLS above would block the API.
--     Run this with the SAME user the API uses if it is not postgres; in the SQL editor
--     it shows the editor's role — tell Claude the result if it is not "postgres | true".
select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user;
