-- ============================================================
-- GOZY — DCM TEST: ADD 10 test drivers + 20 test customers + one week of commute rides
-- File: packages/db/sql/commute/dcm_test_add.sql        (13 Nov 2026)
-- Run in the Supabase SQL editor. To take everything out again: dcm_test_remove.sql
--
-- WHICH WEEK: the Monday–Friday of the week after next (run on 13–15 Nov → Mon 23 – Fri 27 Nov).
--   Far enough that no customer card, no 5 PM driver check and no "driver hasn't left" alert
--   touches these rides — as long as dcm_test_remove.sql is run BEFORE the Saturday in front of that week.
--
-- WHAT IS ADDED (everything is marked TEST and has a fixed id, so the remove file finds exactly these rows)
--   • 10 drivers   "TEST Driver 01" … "10"   — no phone, no app → they never get a push
--   • 20 customers "TEST 01 Aisha" …         — no real phone   → they never get a WhatsApp
--   • 200 rides    Mon–Fri: 20 morning, 2 afternoon, 18 evening a day. Every ride has a test driver and fits (all green).
--   • shifts for the test drivers in that week (6 × Morning + Evening, 1 × Morning + Afternoon, 1 × Morning, 2 × Evening)
--   • the test drivers are on "day off" on every day OUTSIDE the test week → the planner can never
--     give them a real ride in a normal week.
-- NOT touched: any real driver, customer, ride, plan, token or setting.
-- All or nothing: if any line fails, nothing is added.
-- ============================================================

begin;
set local lock_timeout = '5s';
set local time zone 'UTC';

-- ── 0. the week + checks ────────────────────────────────────
create temp table dcm_t_week on commit drop as
  select ((date_trunc('week', (now() at time zone 'Asia/Dubai')))::date + 14) as mon;

do $$
begin
  if to_regclass('public.driver_week') is null then
    raise exception 'STOP — run 16_dcm_weeks.sql first. Nothing was added.';
  end if;
  if (select count(*) from gozy_clusters where cluster_id in (1,2,3,4,5,6,7,8,9,10,11,13,16)) <> 13 then
    raise exception 'STOP — the Dubai areas (gozy_clusters) are not as expected. Nothing was added.';
  end if;
  if exists (select 1 from drivers where id::text like 'd0000000-7e57-4000-8000-%')
     or exists (select 1 from subscribers where id::text like 'c0000000-7e57-4000-8000-%') then
    raise exception 'STOP — the test people are already there. Run dcm_test_remove.sql first. Nothing was added.';
  end if;
end $$;

-- ── 1. places (real Dubai areas, with their pin and their cluster) ──
create temp table dcm_t_place (code text primary key, name text, lat numeric, lng numeric, cluster int) on commit drop;
insert into dcm_t_place values
  ('jvc',  'Jumeirah Village Circle',    25.0601975, 55.2093505,  3),
  ('dic',  'Dubai Internet City',        25.1019499, 55.1624190,  1),
  ('mar',  'Dubai Marina',               25.0806173, 55.1397544,  1),
  ('jlt',  'Jumeirah Lake Towers',       25.0539573, 55.1568994,  1),
  ('grn',  'The Greens',                 25.0827504, 55.1679391,  1),
  ('qz1',  'Al Quoz 1',                  25.1682997, 55.2503941,  2),
  ('bar',  'Al Barsha 1',                25.1142675, 55.2056949,  2),
  ('us2',  'Umm Suqeim 2',               25.1499428, 55.2065891,  2),
  ('bby',  'Business Bay',               25.1815668, 55.2715102,  4),
  ('dtn',  'Downtown Dubai',             25.1949849, 55.2784141,  4),
  ('wtc',  'Trade Centre',               25.2206239, 55.2837584,  4),
  ('ju1',  'Jumeirah 1',                 25.2271285, 55.2535448,  5),
  ('sat',  'Al Satwa',                   25.2193700, 55.2728870,  5),
  ('oud',  'Oud Metha',                  25.2391260, 55.3129667,  6),
  ('kar',  'Al Karama',                  25.2489204, 55.3060551,  6),
  ('man',  'Mankhool',                   25.2455128, 55.2941351,  6),
  ('dhc',  'Dubai Healthcare City',      25.2378284, 55.3226439,  6),
  ('mut',  'Al Muteena',                 25.2740443, 55.3226439,  7),
  ('gar',  'Al Garhoud',                 25.2436289, 55.3474236,  8),
  ('dfc',  'Dubai Festival City',        25.2171003, 55.3613635,  8),
  ('dxb',  'Dubai International Airport',25.2515401, 55.3683066,  8),
  ('nah',  'Al Nahda 1',                 25.2893496, 55.3640288,  9),
  ('qus',  'Al Qusais 1',                25.2770358, 55.3888862,  9),
  ('dso',  'Dubai Silicon Oasis',        25.1203478, 55.3869091, 10),
  ('dch',  'Dubai Creek Harbour',        25.1945448, 55.3641298, 11),
  ('nas',  'Nad Al Sheba 1',             25.1413656, 55.3198788, 11),
  ('dis',  'Discovery Gardens',          25.0359875, 55.1431266, 13),
  ('jfz',  'Jebel Ali Free Zone',        24.9857145, 55.0272904, 13),
  ('mir',  'Mirdif',                     25.2194316, 55.4248844, 16);

-- ── 2. the 10 test drivers ──────────────────────────────────
-- n, where he starts his day (base area), his shifts in the test week
create temp table dcm_t_driver (n int primary key, base text, shifts text[]) on commit drop;
insert into dcm_t_driver values
  (1, 'jvc', '{M,E}'), (2, 'dis', '{M,E}'), (3, 'dso', '{M,E}'), (4, 'mir', '{M,E}'), (5, 'nah', '{M,E}'),
  (6, 'sat', '{M,E}'), (7, 'mut', '{M,A}'), (8, 'us2', '{M}'),   (9, 'dic', '{E}'),   (10, 'dtn', '{E}');

insert into drivers (id, name, status, vehicle_plate, vehicle_model, base_cluster_id)
select ('d0000000-7e57-4000-8000-' || lpad(d.n::text, 12, '0'))::uuid,
       'TEST Driver ' || lpad(d.n::text, 2, '0'), 'active', 'TEST ' || lpad(d.n::text, 2, '0'), 'Test car', p.cluster
  from dcm_t_driver d join dcm_t_place p on p.code = d.base;

-- ── 3. the 20 test customers ────────────────────────────────
-- n, name, home, office, morning slot + driver, way back slot + driver, school stop on the way (morning only)
create temp table dcm_t_cust (n int primary key, name text, home text, office text, go time, go_driver int, back time, back_driver int, school text) on commit drop;
insert into dcm_t_cust values
  ( 1, 'Aisha',   'jvc', 'dic', '06:45', 1, '19:30', 1, null),
  ( 2, 'Omar',    'mar', 'qz1', '07:45', 1, '18:30', 1, null),
  ( 3, 'Priya',   'bar', 'bby', '08:45', 1, '17:30', 1, null),
  ( 4, 'Daniel',  'dis', 'jlt', '06:45', 2, '19:30', 2, null),
  ( 5, 'Layla',   'grn', 'dtn', '07:45', 2, '18:30', 2, null),
  ( 6, 'Rohan',   'bby', 'oud', '08:45', 2, '17:30', 2, null),
  ( 7, 'Sofia',   'dso', 'dch', '06:45', 3, '19:30', 3, null),
  ( 8, 'Khalid',  'nas', 'wtc', '07:45', 3, '18:30', 3, null),
  ( 9, 'Mei',     'dtn', 'ju1', '08:45', 3, '17:30', 3, null),
  (10, 'Hassan',  'mir', 'gar', '06:45', 4, '19:30', 4, null),
  (11, 'Elena',   'dfc', 'kar', '07:45', 4, '18:30', 4, null),
  (12, 'Tom',     'man', 'bby', '08:45', 4, '17:30', 4, null),
  (13, 'Fatima',  'nah', 'dxb', '06:45', 5, '18:30', 5, 'qus'),
  (14, 'Arjun',   'gar', 'dtn', '08:45', 5, '17:30', 5, null),
  (15, 'Noura',   'sat', 'wtc', '07:45', 6, '18:30', 6, null),
  (16, 'James',   'bby', 'qz1', '08:45', 6, '17:30', 6, null),
  (17, 'Mariam',  'mut', 'dhc', '06:45', 7, '14:30', 7, null),
  (18, 'Nikhil',  'kar', 'ju1', '07:45', 7, '15:45', 7, null),
  (19, 'Sara',    'us2', 'dic', '07:45', 8, '17:30', 9, null),
  (20, 'Chris',   'jlt', 'jfz', '08:45', 8, '18:30', 9, null);

insert into subscribers (id, name, phone, status, main_driver_id, driver_team_set_by)
select ('c0000000-7e57-4000-8000-' || lpad(c.n::text, 12, '0'))::uuid,
       'TEST ' || lpad(c.n::text, 2, '0') || ' ' || c.name,
       'pending:dcm-test-' || lpad(c.n::text, 2, '0'),              -- not a phone number: nothing can be sent to it
       'active',
       ('d0000000-7e57-4000-8000-' || lpad(c.go_driver::text, 12, '0'))::uuid,
       'ops'                                                        -- the daily "driver team" refresh leaves them alone
  from dcm_t_cust c;

-- ── 4. the rides: Monday–Friday of the test week ────────────
-- Same shape as a ride the schedule engine makes (routine, scheduled, group RS…). The ride number comes from the database.
insert into bookings (subscriber_id, status, booking_type, waypoints, scheduled_for, rides_declared, group_ref, tracking_token,
                      driver_id, pickup_cluster_id, dropoff_cluster_id, plan_reason)
select ('c0000000-7e57-4000-8000-' || lpad(c.n::text, 12, '0'))::uuid, 'scheduled', 'routine',
       jsonb_build_array(
         jsonb_build_object('type', 'pickup', 'place_name', a.name, 'address', a.name || ', Dubai', 'lat', a.lat, 'lng', a.lng,
                            'tag', case when leg.way = 'go' then 'home' else 'office' end))
       || case when leg.way = 'go' and s.code is not null
               then jsonb_build_array(jsonb_build_object('type', 'stop', 'place_name', 'School · ' || s.name, 'address', 'School, ' || s.name || ', Dubai', 'lat', s.lat, 'lng', s.lng))
               else '[]'::jsonb end
       || jsonb_build_array(
         jsonb_build_object('type', 'dropoff', 'place_name', b.name, 'address', b.name || ', Dubai', 'lat', b.lat, 'lng', b.lng,
                            'tag', case when leg.way = 'go' then 'office' else 'home' end)),
       (((w.mon + dd.d)::timestamp + leg.tm) at time zone 'Asia/Dubai'),
       case when leg.way = 'go' and s.code is not null then 1.5 else 1.0 end,
       'RSTEST' || lpad(c.n::text, 2, '0'),
       gen_random_uuid(),
       ('d0000000-7e57-4000-8000-' || lpad(leg.driver::text, 12, '0'))::uuid,
       a.cluster, b.cluster, 'kept'
  from dcm_t_cust c
  cross join dcm_t_week w
  cross join generate_series(0, 4) as dd(d)
  cross join lateral (values ('go', c.go, c.go_driver, c.home, c.office), ('back', c.back, c.back_driver, c.office, c.home)) as leg(way, tm, driver, from_code, to_code)
  join dcm_t_place a on a.code = leg.from_code
  join dcm_t_place b on b.code = leg.to_code
  left join dcm_t_place s on s.code = c.school
 order by dd.d, leg.tm, c.n;

-- ── 5. shifts of the test drivers: only in the test week ────
insert into driver_week (driver_id, week_start)
select ('d0000000-7e57-4000-8000-' || lpad(d.n::text, 12, '0'))::uuid, w.mon + x.plus
  from dcm_t_driver d cross join dcm_t_week w cross join (values (0), (7)) as x(plus)      -- the week after is marked too, with no shifts
on conflict do nothing;
insert into driver_shifts (driver_id, week_start, weekday, shift)
select ('d0000000-7e57-4000-8000-' || lpad(d.n::text, 12, '0'))::uuid, w.mon, wd, sh
  from dcm_t_driver d cross join dcm_t_week w cross join generate_series(1, 5) as wd cross join lateral unnest(d.shifts) as sh
on conflict do nothing;

-- ── 6. the test drivers are OFF on every day outside the test week ──
insert into driver_days_off (driver_id, date_from, date_to, note)
select ('d0000000-7e57-4000-8000-' || lpad(d.n::text, 12, '0'))::uuid, x.f, x.t, 'DCM TEST driver — only works in the test week'
  from dcm_t_driver d cross join dcm_t_week w
  cross join lateral (values ('2020-01-01'::date, w.mon - 1), (w.mon + 5, '2099-12-31'::date)) as x(f, t);

commit;

-- ── result (what the SQL editor shows) ──────────────────────
with w as (select min((scheduled_for::timestamptz at time zone 'Asia/Dubai')::date) as mon
             from bookings where subscriber_id::text like 'c0000000-7e57-4000-8000-%')
select to_char(w.mon, 'Dy DD Mon') || ' – ' || to_char(w.mon + 4, 'Dy DD Mon YYYY')                            as test_week,
       (select count(*) from drivers     where id::text like 'd0000000-7e57-4000-8000-%')                      as test_drivers,
       (select count(*) from subscribers where id::text like 'c0000000-7e57-4000-8000-%')                      as test_customers,
       (select count(*) from bookings    where subscriber_id::text like 'c0000000-7e57-4000-8000-%')           as test_rides,
       (select count(*) from bookings b
         where b.subscriber_id::text not like 'c0000000-7e57-4000-8000-%'
           and b.status in ('pending','scheduled','assigned','confirmed')
           and (b.scheduled_for::timestamptz at time zone 'Asia/Dubai')::date between w.mon and w.mon + 6)       as real_rides_in_that_week,
       'run dcm_test_remove.sql before ' || to_char(w.mon - 2, 'Dy DD Mon')                                    as remove_it
  from w;
