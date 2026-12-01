-- ============================================================
-- GOZY — DCM: driver shifts PER WEEK   (12 Nov 2026 — AK: "calendar function to define weeks")
-- File: packages/db/sql/commute/16_dcm_weeks.sql
-- Run once in the Supabase SQL editor, after 15_dcm.sql. Safe to run twice. Additive.
--
-- Each week (Monday–Sunday) can have its own shifts per driver.
--   driver_week   — "this driver's shifts are defined for the week starting <Monday>"
--   driver_shifts — the shifts of that week (now with week_start)
-- A week with nothing defined for a driver follows his latest defined week before it,
-- so shifts are entered once and carry on until a later week is changed.
-- A driver with no week defined at all works in every shift, as before.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- ── 1. the week on every shift row ──────────────────────────
-- Rows entered before this file belong to the current week (and carry on from there).
alter table driver_shifts add column if not exists week_start date not null
  default (date_trunc('week', (now() at time zone 'Asia/Dubai'))::date);
alter table driver_shifts drop constraint if exists driver_shifts_week_monday;
alter table driver_shifts add constraint driver_shifts_week_monday check (extract(isodow from week_start) = 1);
alter table driver_shifts drop constraint if exists driver_shifts_pkey;
alter table driver_shifts add primary key (driver_id, week_start, weekday, shift);

-- ── 2. which weeks are defined for a driver ─────────────────
create table if not exists driver_week (
  driver_id   uuid not null references drivers(id) on delete cascade,
  week_start  date not null check (extract(isodow from week_start) = 1),   -- a Monday
  created_by  text not null default 'ops',
  created_at  timestamptz not null default now(),
  primary key (driver_id, week_start)
);
insert into driver_week (driver_id, week_start)
  select distinct driver_id, week_start from driver_shifts
on conflict do nothing;

-- A shift row always has its week marked (also when an older Command Center page writes it).
create or replace function gozy_driver_shift_week() returns trigger language plpgsql as $$
begin
  insert into driver_week (driver_id, week_start) values (new.driver_id, new.week_start) on conflict do nothing;
  return new;
end $$;
drop trigger if exists driver_shifts_week on driver_shifts;
create trigger driver_shifts_week before insert on driver_shifts for each row execute function gozy_driver_shift_week();

-- ── 3. is this driver on shift for this pickup? (week-aware) ─
-- His latest defined week on or before the week of the pickup decides. None defined → true (works in every shift).
-- (Once 17_dcm_weekend.sql has run, that file owns this function — it is then left alone here.)
do $do$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'driver_shifts' and column_name = 'from_min') then
    execute $f$
      create or replace function gozy_driver_on_shift(p_driver uuid, p_at timestamptz) returns boolean
      language sql stable as $$
        with w as (
          select max(week_start) as ws from driver_week
           where driver_id = p_driver
             and week_start <= date_trunc('week', (p_at at time zone 'Asia/Dubai'))::date)
        select (select ws from w) is null
            or exists (
              select 1 from driver_shifts s, w
               where s.driver_id = p_driver and s.week_start = w.ws
                 and s.weekday = extract(dow from p_at at time zone 'Asia/Dubai')::int
                 and s.shift = gozy_shift_of(p_at))
      $$
    $f$;
  end if;
end $do$;
-- ── 4. access for the Command Center (ops login only) ───────
alter table driver_week enable row level security;
do $$
begin
  if not exists (select 1 from pg_proc where proname = 'is_ops') then
    raise notice 'is_ops() not found — policy skipped';
    return;
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'driver_week' and policyname = 'dcm_ops_all') then
    create policy dcm_ops_all on driver_week for all to authenticated using (is_ops()) with check (is_ops());
  end if;
  grant select, insert, update, delete on driver_week to authenticated;
end $$;

commit;

-- CHECK (run after):
--   select count(*) as weeks_defined from driver_week;                       → 0 if no shifts were entered yet
--   select gozy_driver_on_shift(id, now()) from drivers limit 1;             → true for a driver with no week defined
