-- ============================================================
-- GOZY — DCM: weekend TIME RANGE per driver   (14 Nov 2026 — AK: "no slots on Sat/Sun, a time range")
-- File: packages/db/sql/commute/17_dcm_weekend.sql
-- Run once in the Supabase SQL editor, after 16_dcm_weeks.sql. Safe to run twice. Additive.
--
-- On Saturday and Sunday a driver's shift (W) gets a time range: from_min – to_min (minutes of the day,
-- e.g. 600 – 1080 = 10:00 – 18:00). Inside it he can get on-demand and schedule rides.
--   • W row with a range      → only pickups from "from" up to (not including) "to"
--   • W row without a range   → the whole day (rows entered before this file keep working as before)
--   • no W row that day       → not on that day (once his week is entered — as for Mon–Fri)
-- Mon–Fri (M / A / E) do not change.
-- ============================================================

begin;
set local lock_timeout = '5s';

alter table driver_shifts add column if not exists from_min smallint;
alter table driver_shifts add column if not exists to_min   smallint;
alter table driver_shifts drop constraint if exists driver_shifts_weekend_range;
alter table driver_shifts add constraint driver_shifts_weekend_range check (
  (from_min is null and to_min is null)
  or (shift = 'W' and from_min between 0 and 1439 and to_min between 1 and 1440 and from_min < to_min));

-- is this driver on shift for this pickup? (week-aware, + the weekend range)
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
           and s.shift = gozy_shift_of(p_at)
           and (s.from_min is null
                or ((extract(hour from p_at at time zone 'Asia/Dubai') * 60 + extract(minute from p_at at time zone 'Asia/Dubai'))
                    >= s.from_min
                and (extract(hour from p_at at time zone 'Asia/Dubai') * 60 + extract(minute from p_at at time zone 'Asia/Dubai'))
                    < s.to_min)))
$$;

commit;

-- CHECK (run after):
--   select count(*) from driver_shifts where shift = 'W';    → weekend rows (any range set later on DCM → Driver shifts)
