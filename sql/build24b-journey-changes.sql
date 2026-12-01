-- ============================================================
-- GOZY — Build 24b — changes during the ride (Change address · Add stop)
-- 11 Oct 2026. Additive and idempotent. Run ONCE in the Supabase SQL editor
-- BEFORE the code goes live. Safe to re-run. Nothing existing is altered.
--
-- journey_changes: one row per change the customer starts. Saved FIRST, then
-- applied to the booking in one transaction. Same pattern as pending_bookings.
-- ============================================================

create table if not exists public.journey_changes (
  id                 uuid primary key default gen_random_uuid(),
  booking_id         uuid not null references public.bookings(id) on delete cascade,
  phone              text not null,                 -- digits only
  kind               text not null check (kind in ('address','stop')),
  state              text not null default 'pick_target'
                     check (state in ('pick_target','await_place','await_position','await_confirm',
                                      'applying','applied','cancelled','expired','failed')),
  target_index       int,                           -- address: which waypoint is replaced
  insert_index       int,                           -- stop: where the new waypoint goes
  place              jsonb,                         -- the new waypoint (place name + address + pin)
  route_fingerprint  text,                          -- waypoints as they were when the card was shown
  charge             numeric(3,1) not null default 0,
  error              text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  applied_at         timestamptz,
  driver_notified_at timestamptz,
  notify_claimed_at  timestamptz,                   -- lease: one task tells the driver at a time
  notify_attempts    int not null default 0
);
alter table public.journey_changes add column if not exists notify_claimed_at timestamptz;

-- One open change per booking and per phone: a new tap replaces the old one.
create unique index if not exists journey_changes_open_booking_uq
  on public.journey_changes (booking_id)
  where state in ('pick_target','await_place','await_position','await_confirm','applying');
create unique index if not exists journey_changes_open_phone_uq
  on public.journey_changes (phone)
  where state in ('pick_target','await_place','await_position','await_confirm','applying');
create index if not exists journey_changes_booking_idx on public.journey_changes (booking_id);
create index if not exists journey_changes_notify_idx
  on public.journey_changes (applied_at) where state = 'applied' and driver_notified_at is null;

alter table public.journey_changes enable row level security;
revoke all on public.journey_changes from anon, authenticated;
grant all on public.journey_changes to service_role;

-- Checks (expect: 0 rows, table exists)
select 'journey_changes' as t, count(*) from public.journey_changes;
