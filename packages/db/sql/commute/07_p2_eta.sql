-- ============================================================
-- GOZY — P2.6 ETA + LATE ALERT: columns   (31 Oct 2026)
-- File: packages/db/sql/commute/07_p2_eta.sql
-- Run once in the Supabase SQL editor BEFORE pushing the P2.6 code. Safe to run twice. Additive only.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- what Google says at the 3 checks (drop-off / 20 min / 10 min before pickup), shown in the Command Center
alter table bookings add column if not exists eta_minutes     integer;        -- minutes from the driver's live position to the pickup
alter table bookings add column if not exists eta_at          timestamptz;    -- when he is expected at the pickup
alter table bookings add column if not exists eta_checked_at  timestamptz;
alter table bookings add column if not exists eta_source      text;           -- google | no_gps | no_key
alter table bookings add column if not exists late_alerted_at timestamptz;    -- ops told once ("running late")
alter table bookings add column if not exists not_left_alerted_at timestamptz; -- ops told once ("hasn't left")
alter table bookings add column if not exists eta_checkpoint   integer;        -- last timed Google check done: 20 or 10 (min before pickup)

-- drivers' live position (written by the driver app; added here only in case the columns are missing)
alter table drivers add column if not exists last_lat      numeric(10,7);
alter table drivers add column if not exists last_lng      numeric(10,7);
alter table drivers add column if not exists last_seen_at  timestamptz;

-- a new driver on the ride = a fresh ETA, fresh alerts, fresh taps (whoever changes it: ops, planner, Command Center)
alter table bookings add column if not exists arrived_at timestamptz;   -- normally already there
create or replace function gozy_eta_reset_trg() returns trigger language plpgsql as $$
begin
  if new.driver_id is distinct from old.driver_id then
    new.eta_minutes := null; new.eta_at := null; new.eta_checked_at := null; new.eta_source := null;
    new.eta_checkpoint := null; new.late_alerted_at := null; new.not_left_alerted_at := null;
    new.en_route_at := null; new.arrived_at := null;          -- the old driver's taps are not the new driver's
  end if;
  return new;
end $$;
drop trigger if exists gozy_eta_reset on bookings;
create trigger gozy_eta_reset before update of driver_id on bookings for each row execute function gozy_eta_reset_trg();

create index if not exists bookings_driver_time_idx on bookings (driver_id, scheduled_for);

insert into gozy_settings (key, value, note) values
  ('eta_late_margin_min', '5',  'Ops are alerted when the driver is expected to arrive later than this many minutes BEFORE the pickup')
on conflict (key) do nothing;
delete from gozy_settings where key = 'eta_window_min';   -- not used by the confirmed design

commit;

-- CHECK: select key, value from gozy_settings order by key;   → 4 rows (eta_late_margin_min, plan_days_ahead, plan_enabled, plan_margin_min)
