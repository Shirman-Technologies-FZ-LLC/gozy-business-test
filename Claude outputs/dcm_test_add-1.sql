-- ============================================================
-- GOZY — DCM TEST: START
-- File: dcm_test_add.sql   (13 Nov 2026 — AK's test set-up)   Paste in the Supabase SQL editor and run.
-- To end the test and put everything back: dcm_test_remove.sql
--
-- 1. 20 test customers  "TEST 01 Aisha" … — each with a Home and an Office saved (20 different homes,
--    20 different offices; offices mostly in the business areas; nothing in Deira). No slots, no rides:
--    AK gives the slots himself on DCM → Customer slots.
-- 2. 10 test drivers    "Test Ali" … — active, NO base area, NO shifts: AK sets the shifts on DCM → Driver shifts.
-- 3. All real drivers are switched OFF (status 'suspended'). Who was on is remembered in the small table
--    dcm_test_drivers_off, so dcm_test_remove.sql switches exactly those back on.
--
-- Test people have no real phone and no app: no WhatsApp and no push can reach them.
-- Every test row has a fixed id (c0000000-7e57-… customers, d0000000-7e57-… drivers).
-- All or nothing: if any line fails, nothing is changed.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- ── 0. checks ───────────────────────────────────────────────
do $$
begin
  if (select count(*) from gozy_clusters where cluster_id in (1,2,3,4,5,6,8,9,10,11,12,13,15,16)) <> 14 then
    raise exception 'STOP — the Dubai areas (gozy_clusters) are not as expected. Nothing was changed.';
  end if;
  if exists (select 1 from drivers where id::text like 'd0000000-7e57-4000-8000-%')
     or exists (select 1 from subscribers where id::text like 'c0000000-7e57-4000-8000-%')
     or to_regclass('public.dcm_test_drivers_off') is not null then
    raise exception 'STOP — a test is already set up. Run dcm_test_remove.sql first. Nothing was changed.';
  end if;
end $$;

-- ── 1. real drivers off (remembered, to switch the same ones back on) ──
create table dcm_test_drivers_off (driver_id uuid primary key, old_status text not null, switched_off_at timestamptz not null default now());
alter table dcm_test_drivers_off enable row level security;          -- nobody but the database owner reads it
insert into dcm_test_drivers_off (driver_id, old_status) select id, status from drivers where status = 'active';
update drivers set status = 'suspended' where id in (select driver_id from dcm_test_drivers_off);

-- ── 2. the 10 test drivers (no base area, no shifts) ───────
insert into drivers (id, name, status, vehicle_plate, vehicle_model)
select ('d0000000-7e57-4000-8000-' || lpad(n::text, 12, '0'))::uuid, name, 'active', 'TEST ' || lpad(n::text, 2, '0'), 'Test car'
  from (values
    (1, 'Test Ali'), (2, 'Test Omar'), (3, 'Test Sami'), (4, 'Test Zaid'), (5, 'Test Adil'),
    (6, 'Test Rami'), (7, 'Test Musa'), (8, 'Test Amir'), (9, 'Test Nasr'), (10, 'Test Badr')
  ) as d(n, name);

-- ── 3. the 20 test customers, each with Home + Office ───────
-- n, name, home (building, full address, pin), office (building, full address, pin). Pins: close to the building.
-- The place trigger works out the area and the cluster from them.
create temp table dcm_t_cust (n int primary key, name text, h_name text, h_addr text, h_lat numeric, h_lng numeric,
                                                    o_name text, o_addr text, o_lat numeric, o_lng numeric) on commit drop;
insert into dcm_t_cust values
  ( 1, 'Aisha', 'Belgravia Heights 1', 'Belgravia Heights 1 - District 12 - Jumeirah Village Circle - Dubai', 25.0628, 55.2079, 'Dubai Internet City Building 1', 'Building 1 - Dubai Internet City - Dubai', 25.0957, 55.1597),
  ( 2, 'Omar', 'Cayan Tower', 'Cayan Tower - Al Marsa Street - Dubai Marina - Dubai', 25.0889, 55.1488, 'Bay Square Building 5', 'Bay Square Building 5 - Business Bay - Dubai', 25.1858, 55.2794),
  ( 3, 'Priya', 'Villa 12, Street 15', 'Villa 12 - Street 15 - Al Barsha 1 - Dubai', 25.111, 55.201, 'Emaar Square Building 3', 'Emaar Square Building 3 - Downtown Dubai - Dubai', 25.1958, 55.2768),
  ( 4, 'Daniel', 'Mogul Cluster Building 12', 'Building 12 - Mogul Cluster - Discovery Gardens - Dubai', 25.0405, 55.144, 'Almas Tower', 'Almas Tower - Cluster A - Jumeirah Lake Towers - Dubai', 25.0699, 55.1411),
  ( 5, 'Layla', 'Al Ghozlan 1', 'Al Ghozlan 1 - The Greens - Dubai', 25.0937, 55.1717, 'Gate Building', 'The Gate Building - DIFC - Dubai', 25.2131, 55.2823),
  ( 6, 'Rohan', 'Park Heights 1', 'Park Heights 1 - Dubai Hills Estate - Dubai', 25.1064, 55.2465, 'Dubai Media City Building 7', 'Building 7 - Dubai Media City - Dubai', 25.0927, 55.1544),
  ( 7, 'Sofia', 'Silicon Gates 1', 'Silicon Gates 1 - Dubai Silicon Oasis - Dubai', 25.1175, 55.3825, 'Building 64, Dubai Healthcare City', 'Building 64 - Dubai Healthcare City - Dubai', 25.2316, 55.3226),
  ( 8, 'Khalid', 'Villa 8, Street 22', 'Villa 8 - Street 22 - Nad Al Sheba 1 - Dubai', 25.144, 55.3215, 'Emirates Towers', 'Emirates Towers - Sheikh Zayed Road - Trade Centre 1 - Dubai', 25.2177, 55.282),
  ( 9, 'Mei', 'Villa 41, Al Wasl Road', 'Villa 41 - Al Wasl Road - Jumeirah 1 - Dubai', 25.2265, 55.256, 'Dubai World Trade Centre', 'Dubai World Trade Centre - Sheikh Zayed Road - Trade Centre 2 - Dubai', 25.227, 55.2873),
  (10, 'Hassan', 'Villa 7, Street 34', 'Villa 7 - Street 34 - Mirdif - Dubai', 25.2215, 55.423, 'Terminal 3, Dubai International Airport', 'Terminal 3 - Dubai International Airport - Dubai', 25.2486, 55.364),
  (11, 'Elena', 'Villa 15, Street 41', 'Villa 15 - Street 41 - Al Garhoud - Dubai', 25.242, 55.346, 'Festival Tower', 'Festival Tower - Dubai Festival City - Dubai', 25.223, 55.354),
  (12, 'Tom', 'Building 22, 18th Street', 'Building 22 - 18th Street - Al Mankhool - Dubai', 25.2465, 55.2945, 'Grosvenor Business Tower', 'Grosvenor Business Tower - Barsha Heights - Dubai', 25.0965, 55.1755),
  (13, 'Fatima', 'Building 7, Amman Street', 'Building 7 - Amman Street - Al Nahda 1 - Dubai', 25.289, 55.365, 'Building 4, Marrakech Street', 'Building 4 - Marrakech Street - Umm Ramool - Dubai', 25.2335, 55.3645),
  (14, 'Arjun', 'England Cluster X-12', 'Building X-12 - England Cluster - International City - Dubai', 25.166, 55.406, 'Dubai Academic City Building 1', 'Building 1 - Dubai Academic City - Dubai', 25.13, 55.425),
  (15, 'Noura', 'Building 5, Al Hudaiba Road', 'Building 5 - Al Hudaiba Road - Al Satwa - Dubai', 25.221, 55.272, 'Alserkal Avenue', 'Alserkal Avenue - Street 8 - Al Quoz Industrial Area 1 - Dubai', 25.144, 55.226),
  (16, 'James', 'Uptown Motor City', 'Uptown Motor City - Motor City - Dubai', 25.045, 55.239, 'Dubai Production City Building B', 'Building B - Dubai Production City - Dubai', 25.03, 55.188),
  (17, 'Mariam', 'Building 9, Damascus Street', 'Building 9 - Damascus Street - Al Qusais 1 - Dubai', 25.2765, 55.388, 'Oud Metha Tower', 'Oud Metha Tower - Oud Metha Road - Oud Metha - Dubai', 25.237, 55.315),
  (18, 'Nikhil', 'Building 14, 10th Street', 'Building 14 - 10th Street - Al Karama - Dubai', 25.2475, 55.3045, 'Block 2B, Dubai Knowledge Park', 'Block 2B - Dubai Knowledge Park - Dubai', 25.1, 55.163),
  (19, 'Sara', 'Villa 23, Street 6', 'Villa 23 - Street 6 - Umm Suqeim 2 - Dubai', 25.1505, 55.2075, 'Jafza One', 'Jafza One - Jebel Ali Free Zone - Dubai', 25.0087, 55.0857),
  (20, 'Chris', 'Hayat Townhouses 1', 'Hayat Townhouses 1 - Town Square - Dubai', 25.0005, 55.287, 'Building 3, Dubai Investment Park 1', 'Building 3 - Dubai Investment Park 1 - Dubai', 24.985, 55.175);

insert into subscribers (id, name, phone, status)
select ('c0000000-7e57-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'TEST ' || lpad(n::text, 2, '0') || ' ' || name,
       'pending:dcm-test-' || lpad(n::text, 2, '0'),                -- not a phone number: nothing can be sent to it
       'active'
  from dcm_t_cust;

insert into subscriber_places (subscriber_id, label, place_type, address_text, lat, lng, place_name)
select ('c0000000-7e57-4000-8000-' || lpad(c.n::text, 12, '0'))::uuid, x.label, x.label, x.addr, x.lat, x.lng, x.pname
  from dcm_t_cust c
  cross join lateral (values ('home', c.h_name, c.h_addr, c.h_lat, c.h_lng), ('office', c.o_name, c.o_addr, c.o_lat, c.o_lng)) as x(label, pname, addr, lat, lng);

do $$
begin
  if exists (select 1 from subscriber_places where subscriber_id::text like 'c0000000-7e57-4000-8000-%' and cluster_id = 7) then
    raise exception 'STOP — a test place landed in Deira. Nothing was changed.';
  end if;
end $$;

commit;

-- ── result (what the SQL editor shows) ──────────────────────
select (select count(*) from subscribers where id::text like 'c0000000-7e57-4000-8000-%')                               as test_customers,
       (select count(*) from subscriber_places where subscriber_id::text like 'c0000000-7e57-4000-8000-%'
                                                 and cluster_id is not null)                                         as places_with_area_of_40,
       (select count(*) from drivers where id::text like 'd0000000-7e57-4000-8000-%' and status = 'active')            as test_drivers,
       (select count(*) from dcm_test_drivers_off)                                                                    as real_drivers_switched_off,
       (select count(*) from drivers where status = 'active' and id::text not like 'd0000000-7e57-4000-8000-%')        as real_drivers_still_on;
