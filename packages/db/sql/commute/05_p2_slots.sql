-- ============================================================
-- GOZY — P2.4 COMMUTE SLOTS   (31 Oct 2026)
-- File: packages/db/sql/commute/05_p2_slots.sql
-- Run once in the Supabase SQL editor. Safe to run twice.
--
-- The 9 fixed pickup times a commute customer can choose (AK, 31 Oct):
--   morning    06:30 · 07:30 · 08:30
--   afternoon  12:30 · 13:30 · 14:30
--   evening    16:30 · 17:30 · 18:30
-- Replaces the B1 placeholder grid (every 30 min): those rows are switched
-- off, not deleted. Whether a slot is OFFERED to a customer is decided by the
-- planner ("can a driver take it?", P2.5). `capacity` here is only an optional
-- hard cap ops may set per cluster / weekday / slot; empty = no cap.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- the table from B1 gets a third band and an optional cap
alter table slot_capacity drop constraint if exists slot_capacity_direction_check;
alter table slot_capacity add constraint slot_capacity_direction_check check (direction in ('morning','afternoon','evening'));
alter table slot_capacity alter column capacity drop not null;
alter table slot_capacity alter column capacity drop default;

-- old 30-min placeholders off
update slot_capacity set is_active = false
 where cluster_id is null and weekday is null
   and slot_time not in ('06:30','07:30','08:30','12:30','13:30','14:30','16:30','17:30','18:30');

-- the 9 slots (defaults for every cluster and weekday), no hard cap
insert into slot_capacity (cluster_id, weekday, direction, slot_time, capacity, is_active)
select null, null, d.band, d.t, null, true
  from (select 'morning'   as band, unnest(array['06:30','07:30','08:30']::time[]) as t
        union all select 'afternoon', unnest(array['12:30','13:30','14:30']::time[])
        union all select 'evening',   unnest(array['16:30','17:30','18:30']::time[])) d
 where not exists (select 1 from slot_capacity x where x.cluster_id is null and x.weekday is null and x.slot_time = d.t);
update slot_capacity set direction = case when slot_time < '12:00' then 'morning' when slot_time < '16:00' then 'afternoon' else 'evening' end,
                         is_active = true, capacity = null
 where cluster_id is null and weekday is null
   and slot_time in ('06:30','07:30','08:30','12:30','13:30','14:30','16:30','17:30','18:30');

-- one simple view for the team and the Command Center
create or replace view commute_slots as
  select direction as band, slot_time, to_char(slot_time, 'HH24:MI') as label
    from slot_capacity
   where cluster_id is null and weekday is null and is_active
   order by slot_time;

commit;

-- CHECK (run after) — expected 9 rows: 06:30 07:30 08:30 12:30 13:30 14:30 16:30 17:30 18:30
-- select * from commute_slots;
-- Hard cap example (max 3 customers at 08:30 in DIP on every weekday):
--   insert into slot_capacity (cluster_id, weekday, direction, slot_time, capacity) values (15, null, 'morning', '08:30', 3);
