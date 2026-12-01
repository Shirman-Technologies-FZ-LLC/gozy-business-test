-- ============================================================
-- GOZY — PRICES + COMMUTE FLEX SLOTS   (1 Nov 2026)
-- File: packages/db/sql/commute/10_prices_slots.sql
-- Run once in the Supabase SQL editor. Safe to run twice.
--
-- 1. List prices (AK, 1 Nov): Commute Flex 2,960 AED · Gozy Family 5,750 AED.
--    Discounts come from the invite code (per package — built with the website, B4).
-- 2. Commute Flex pickup times (AK, 1 Nov) — replace every older grid:
--      06:45 · 07:45 · 08:45   office drop            (morning)
--      15:45                   govt offices / school  (afternoon)
--      17:30 · 18:30 · 19:30   office return          (evening)
--    Old rows are switched OFF, not deleted. No hard cap (capacity empty):
--    whether a slot is offered is decided by the planner (a driver can take it).
--    Gozy Family's own list (+13:30, 14:30) comes with B5.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- ── 1. prices ───────────────────────────────────────────────
update packages set price_aed = 2960 where plan_key = 'commute_flex';
update packages set price_aed = 5750 where plan_key = 'gozy_family';

-- ── 2. slots ────────────────────────────────────────────────
-- the table allows a third band (afternoon) and an empty cap
alter table slot_capacity drop constraint if exists slot_capacity_direction_check;
alter table slot_capacity add constraint slot_capacity_direction_check check (direction in ('morning','afternoon','evening'));
alter table slot_capacity alter column capacity drop not null;
alter table slot_capacity alter column capacity drop default;

-- every other time off (default rows and any per-cluster rows)
update slot_capacity set is_active = false
 where is_active and slot_time not in ('06:45','07:45','08:45','15:45','17:30','18:30','19:30');

-- the 7 times for every cluster and weekday
insert into slot_capacity (cluster_id, weekday, direction, slot_time, capacity, is_active)
select null, null, d.band, d.t, null, true
  from (select 'morning' as band, unnest(array['06:45','07:45','08:45']::time[]) as t
        union all select 'afternoon', unnest(array['15:45']::time[])
        union all select 'evening',   unnest(array['17:30','18:30','19:30']::time[])) d
 where not exists (select 1 from slot_capacity x where x.cluster_id is null and x.weekday is null and x.slot_time = d.t);

-- rows that already existed (17:30, 18:30, 19:30 from the old grid): right band, on, no cap
update slot_capacity set direction = case when slot_time < '12:00' then 'morning' when slot_time < '17:00' then 'afternoon' else 'evening' end,
                         is_active = true, capacity = null
 where cluster_id is null and weekday is null
   and slot_time in ('06:45','07:45','08:45','15:45','17:30','18:30','19:30');

-- the list the bot reads
create or replace view commute_slots as
  select direction as band, slot_time, to_char(slot_time, 'HH24:MI') as label
    from slot_capacity
   where cluster_id is null and weekday is null and is_active
   order by slot_time;

commit;

-- ── CHECKS (run after) ──────────────────────────────────────
-- A. prices → commute_flex 2960 · gozy_family 5750
-- select plan_key, name, price_aed from packages where plan_key in ('commute_flex','gozy_family');
-- B. slots → 7 rows: 06:45 07:45 08:45 15:45 17:30 18:30 19:30
-- select * from commute_slots;
-- C. commute plans still on old times → expected 0 rows
-- select g.group_ref, to_char(r.pickup_time, 'HH24:MI') as time_now
--   from schedule_groups g join recurring_bookings r on r.group_ref = g.group_ref
--  where g.label = 'commute' and g.status = 'active'
--    and (r.valid_to is null or r.valid_to >= current_date)
--    and to_char(r.pickup_time, 'HH24:MI') not in ('06:45','07:45','08:45','15:45','17:30','18:30','19:30');
