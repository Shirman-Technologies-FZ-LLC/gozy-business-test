-- ============================================================
-- GOZY — P2.5 PLANNER: columns it needs   (31 Oct 2026)
-- File: packages/db/sql/commute/06_p2_planner.sql
-- Run once in the Supabase SQL editor BEFORE pushing the P2.5 code. Safe to run twice.
-- Additive only.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- customer's driver team: main_driver_id (exists) + backup_driver_2_id / backup_driver_3_id (exist, used by the
-- 17:00 cascade) = backup 1 / backup 2. Only a marker is added: who set the team.
alter table subscribers add column if not exists backup_driver_2_id uuid;   -- normally already there
alter table subscribers add column if not exists backup_driver_3_id uuid;
alter table subscribers add column if not exists driver_team_set_by text not null default 'auto';   -- auto | ops

-- ride clusters (added 4 Sep as empty columns; added here too in case they are missing)
alter table bookings add column if not exists pickup_zone_id     integer;
alter table bookings add column if not exists dropoff_zone_id    integer;
alter table bookings add column if not exists pickup_cluster_id  integer;
alter table bookings add column if not exists dropoff_cluster_id integer;
alter table bookings add column if not exists declined_by uuid[];       -- normally already there (assignment engine)
alter table bookings add column if not exists awaiting_driver_since timestamptz;
alter table bookings add column if not exists ops_alerted_at timestamptz;
-- what the planner decided for this ride
alter table bookings add column if not exists plan_reason text;        -- kept | main | backup1 | backup2 | nearest | none | ops (placed by hand: never moved)
alter table bookings add column if not exists planned_at  timestamptz;
create index if not exists bookings_plan_idx on bookings (scheduled_for) where group_ref is not null;

-- settings the team can change without a deploy
create table if not exists gozy_settings (
  key        text primary key,
  value      text not null,
  note       text,
  updated_at timestamptz not null default now()
);
insert into gozy_settings (key, value, note) values
  ('plan_margin_min', '20', 'Driver must be planned to arrive this many minutes before the pickup (AK: 20)'),
  ('plan_days_ahead', '8',  'How many days ahead the planner keeps chains up to date'),
  ('plan_enabled',    'on', 'off = the planner only reads and alerts, never assigns')
on conflict (key) do nothing;
alter table gozy_settings enable row level security;
do $$ begin
  if exists (select 1 from pg_proc where proname = 'is_ops')
     and not exists (select 1 from pg_policies where schemaname='public' and tablename='gozy_settings' and policyname='ops_all') then
    create policy ops_all on gozy_settings for all to authenticated using (is_ops()) with check (is_ops());
  end if;
end $$;

commit;

-- CHECK: select * from gozy_settings;   → 3 rows
