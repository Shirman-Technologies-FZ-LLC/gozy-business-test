-- ============================================================
-- GOZY — DCM (Driver Customer Mapping): what the four pages and planner v2 need   (12 Nov 2026)
-- File: packages/db/sql/commute/15_dcm.sql
-- Run once in the Supabase SQL editor BEFORE pushing the DCM backend. Safe to run twice.
-- Additive only. Nothing changes for customers or drivers when this is run:
--   AK, 12 Nov: there is ONE planner — the DCM planner (planner_version = 2) — from the moment the DCM backend is deployed.
--   Shifts (AK, 12 Nov — no switch): a driver whose shifts are entered in DCM → Availability only works in them;
--   a driver with no shifts entered yet works in every block, as today.
--
-- 1. driver_shifts, driver_dcm — the roster: which blocks a driver accepted per weekday (+ "swaps weekly")
-- 2. gozy_shift_of(time)      — Morning / Afternoon / Evening / Weekend for a pickup time (Dubai)
-- 3. gozy_driver_on_shift()   — one question the planner and the 17:00 gate ask
-- 4. pilot_month              — missed rides per driver per month (decides the reward)
-- 5. settings                 — planner v2 rules, rates, targets
-- 6. access for the Command Center login (ops only)
-- ============================================================

begin;
set local lock_timeout = '5s';

-- ── 1. roster ───────────────────────────────────────────────
-- weekday: 0 = Sunday … 6 = Saturday (the same numbering as driver_days_off.weekday).
-- M / A / E on Monday–Friday, W (weekend block) on Saturday and Sunday.
create table if not exists driver_shifts (
  driver_id   uuid     not null references drivers(id) on delete cascade,
  weekday     smallint not null check (weekday between 0 and 6),
  shift       text     not null check (shift in ('M','A','E','W')),
  created_by  text     not null default 'ops',
  created_at  timestamptz not null default now(),
  primary key (driver_id, weekday, shift),
  constraint driver_shifts_weekend check ((shift = 'W') = (weekday in (0, 6)))
);
-- one row per driver for DCM-only facts (the drivers table itself is not touched)
create table if not exists driver_dcm (
  driver_id    uuid primary key references drivers(id) on delete cascade,
  swaps_weekly boolean not null default false,      -- mornings one week, evenings the next (earnings only)
  updated_at   timestamptz not null default now()
);

-- ── 2. which block is a pickup time in? ─────────────────────
-- Slots: Morning 06:45 07:45 08:45 · Afternoon 13:30 14:30 15:45 · Evening 17:30 18:30 19:30.
-- Any other time falls into the block around it. Saturday and Sunday are the weekend block.
create or replace function gozy_shift_of(p_at timestamptz) returns text
language sql stable as $$
  select case
    when extract(dow from t) in (0, 6) then 'W'
    when t::time < time '11:30' then 'M'
    when t::time < time '16:45' then 'A'
    else 'E' end
  from (select p_at at time zone 'Asia/Dubai' as t) x
$$;

-- ── 3. is this driver on shift for this pickup? ─────────────
-- No shifts entered for him yet → true (he works in every block, as before): an empty roster can never leave rides without drivers.
-- (Once 16_dcm_weeks.sql has run, that file owns this function — it is then left alone here.)
do $do$
begin
  if to_regclass('public.driver_week') is null then
    execute $f$
      create or replace function gozy_driver_on_shift(p_driver uuid, p_at timestamptz) returns boolean
      language sql stable as $$
        select not exists (select 1 from driver_shifts s where s.driver_id = p_driver)
            or exists (
              select 1 from driver_shifts s
               where s.driver_id = p_driver
                 and s.weekday = extract(dow from p_at at time zone 'Asia/Dubai')::int
                 and s.shift = gozy_shift_of(p_at))
      $$
    $f$;
  end if;
end $do$;

-- ── 4. missed rides per driver per month ────────────────────
create table if not exists pilot_month (
  driver_id   uuid not null references drivers(id) on delete cascade,
  month       date not null check (extract(day from month) = 1),   -- first day of the month
  missed      integer not null default 0 check (missed >= 0),      -- accepted rides he did not do
  note        text,
  updated_by  text,
  updated_at  timestamptz not null default now(),
  primary key (driver_id, month)
);

-- ── 5. settings (never overwrites a value that is already there) ──
insert into gozy_settings (key, value, note) values
  ('planner_version',               '2',     'DCM: 2 = the planner (familiar faces, closest after each drop-off, roster) · 1 = the old planner, emergency only'),
  ('roster_edited_at',              '',      'DCM: when ops last changed a shift in Availability — the planner waits 10 minutes after it'),
  ('plan_early_min',                '5',     'DCM planner v2: driver planned at the door this many minutes before the pickup (green)'),
  ('plan_late_max_min',             '10',    'DCM planner v2: when nobody can be early, up to this many minutes after the pickup is allowed (amber)'),
  ('max_drivers_per_customer_week', '4',     'DCM: a customer should not see more than this many different drivers in a week'),
  ('crew_weeks',                    '4',     'DCM: her crew = drivers who drove her in the last N weeks'),
  ('max_day_hours',                 '8',     'DCM: COLOUR ONLY — a driver''s day longer than this is shown red on the Board and in Availability; the planner does not limit it'),
  ('ride_boarding_min',             '3',     'DCM: minutes added to every ride for boarding'),
  ('ride_stop_min',                 '6',     'DCM: minutes added per stop'),
  ('slots_filled_target_lo',        '80',    'DCM headline: slots filled, target band from (percent)'),
  ('slots_filled_target_hi',        '90',    'DCM headline: slots filled, target band to (percent)'),
  ('trip_revenue_aed',              '55',    'DCM: revenue per trip'),
  ('rta_fee_aed',                   '5',     'DCM: RTA fee per trip'),
  ('pilot_fee_pct',                 '50',    'DCM: service fee on the pilot ride rate (percent)'),
  ('pilot_reward_pct',              '20',    'DCM: completion reward on the pilot ride rate (percent), paid when no ride was missed'),
  ('pilot_missed_allowed',          '0',     'DCM: missed rides in a month that still earn the reward'),
  ('pilot_rate_m',                  '44.29', 'DCM: pilot ride rate, morning'),
  ('pilot_rate_a',                  '48.57', 'DCM: pilot ride rate, afternoon'),
  ('pilot_rate_e',                  '58.57', 'DCM: pilot ride rate, evening'),
  ('pilot_rate_w',                  '50',    'DCM: pilot ride rate, weekend'),
  ('weekend_rides_per_block',       '1.5',   'DCM: expected rides in one weekend block (projection only)'),
  ('km_pool_per_ride',              '20',    'DCM: km covered per ride'),
  ('km_excess_aed',                 '2',     'DCM: paid per passenger km above the pool'),
  ('cost_budget_aed',               '52',    'DCM Financials: cost budget per trip (pilot total + RTA fee)')
on conflict (key) do nothing;
-- an earlier copy of this file stored 1 here: the DCM planner is the planner now
update gozy_settings set value = '2' where key = 'planner_version' and value = '1';

-- ── 6. access for the Command Center (ops login only) ───────
alter table driver_shifts enable row level security;
alter table driver_dcm    enable row level security;
alter table pilot_month   enable row level security;

do $$
declare
  t text;
begin
  if not exists (select 1 from pg_proc where proname = 'is_ops') then
    raise notice 'is_ops() not found — policies skipped';
    return;
  end if;

  -- read + write: the pages edit these
  foreach t in array array['driver_shifts', 'driver_dcm', 'pilot_month', 'driver_days_off', 'gozy_settings'] loop
    if to_regclass('public.' || t) is not null then
      if not (select relrowsecurity from pg_class where oid = to_regclass('public.' || t)) then
        raise notice 'DCM: % has no row level security — no access granted (tell Claude)', t;
        continue;
      end if;
      if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'dcm_ops_all') then
        execute format('create policy dcm_ops_all on %I for all to authenticated using (is_ops()) with check (is_ops())', t);
      end if;
      if t = 'gozy_settings' then
        execute format('grant select, update on %I to authenticated', t);   -- change a value, never add or remove a key
      else
        execute format('grant select, insert, update, delete on %I to authenticated', t);
      end if;
    end if;
  end loop;

  -- read only, ops: the log of ops actions and the booked slot of a ride
  foreach t in array array['plan_actions', 'schedule_occurrences'] loop
    if to_regclass('public.' || t) is not null then
      if (select relrowsecurity from pg_class where oid = to_regclass('public.' || t))
         and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'dcm_ops_read') then
        execute format('create policy dcm_ops_read on %I for select to authenticated using (is_ops())', t);
      end if;
      if (select relrowsecurity from pg_class where oid = to_regclass('public.' || t)) then
        execute format('grant select on %I to authenticated', t);
      end if;
    end if;
  end loop;

  -- read only, reference data (area names and drive times)
  foreach t in array array['gozy_clusters', 'gozy_cluster_distances'] loop
    if to_regclass('public.' || t) is not null then
      if (select relrowsecurity from pg_class where oid = to_regclass('public.' || t))
         and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and cmd in ('SELECT', 'ALL') and 'authenticated' = any(roles)) then
        execute format('create policy dcm_read on %I for select to authenticated using (true)', t);
      end if;
      execute format('grant select on %I to authenticated', t);
    end if;
  end loop;
end $$;

commit;

-- CHECK (run after):
--   select key, value from gozy_settings where key in ('planner_version','plan_early_min','plan_late_max_min') order by key;
--     → plan_early_min 5 · plan_late_max_min 10 · planner_version 2
--   select gozy_shift_of('2026-11-16T07:45:00+04:00'), gozy_shift_of('2026-11-16T15:45:00+04:00'),
--          gozy_shift_of('2026-11-16T18:30:00+04:00'), gozy_shift_of('2026-11-14T10:00:00+04:00');
--     → M · A · E · W
--
-- SWITCHES (normally pressed in DCM → Availability; each is one line here):
--   update gozy_settings set value = 'off' where key = 'plan_enabled';       -- dry run: the planner only says what it would do
--   update gozy_settings set value = 'on'  where key = 'plan_enabled';       -- end the dry run
-- EMERGENCY ONLY — the old planner (do not run this file again afterwards, it would switch back to 2):
--   update gozy_settings set value = '1' where key = 'planner_version';
