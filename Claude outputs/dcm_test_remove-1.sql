-- ============================================================
-- GOZY — DCM TEST: END
-- File: dcm_test_remove.sql   (13 Nov 2026)   Paste in the Supabase SQL editor and run. Safe to run twice.
--
-- 1. The real drivers that dcm_test_add.sql switched off are switched back ON (exactly those).
-- 2. A real ride or a real customer that got a test driver during the test is set free (no driver),
--    so the planner places it again with a real driver.
-- 3. The test customers, their places and rides, and the test drivers are deleted, with everything
--    that hangs on them (shifts, days off, action log, offers, …).
-- 4. If the database refuses a delete (something unexpected still points at a test row), nothing is
--    half-deleted: the test rides are cancelled and the test people are switched off instead — and the
--    result line says so. The real drivers are back on in every case.
-- Only rows with the fixed TEST ids (d0000000-7e57-… drivers, c0000000-7e57-… customers) are touched.
-- ============================================================

begin;
set local lock_timeout = '5s';

do $$
declare
  d_ids uuid[] := array(select id from drivers     where id::text like 'd0000000-7e57-4000-8000-%');
  c_ids uuid[] := array(select id from subscribers where id::text like 'c0000000-7e57-4000-8000-%');
  b_ids uuid[];
  freed int := 0; back_on int := 0; n int; fk record; col text;
  n_rides int; n_cust int := coalesce(array_length(c_ids, 1), 0); n_drv int := coalesce(array_length(d_ids, 1), 0);
begin
  b_ids := array(select id from bookings where subscriber_id = any(c_ids));
  n_rides := coalesce(array_length(b_ids, 1), 0);
  -- 0. real drivers back on (only those the test switched off, and only if nobody changed them since)
  if to_regclass('public.dcm_test_drivers_off') is not null then
    update drivers d set status = o.old_status from dcm_test_drivers_off o where o.driver_id = d.id and d.status = 'suspended';
    get diagnostics back_on = row_count;
    drop table dcm_test_drivers_off;
  end if;
  if n_drv = 0 and n_cust = 0 then
    perform set_config('dcm.result', format('No test people to remove. Real drivers switched back on: %s.', back_on), false);
    return;
  end if;

  -- 1. real rides / real customers never keep a test driver
  update bookings set driver_id = null,
         plan_reason = case when status in ('pending','scheduled','assigned','confirmed') then null else plan_reason end,
         status      = case when status in ('assigned','confirmed') then 'scheduled' else status end
   where driver_id = any(d_ids) and not (subscriber_id = any(c_ids));
  get diagnostics freed = row_count;
  foreach col in array array['main_driver_id', 'backup_driver_2_id', 'backup_driver_3_id', 'driver_card_sent_for'] loop
    if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'subscribers' and column_name = col) then
      execute format('update subscribers set %I = null where %I = any($1) and not (id = any($2))', col, col) using d_ids, c_ids;
    end if;
  end loop;

  -- 2. delete — in one piece; if anything refuses, this whole block is undone and step 3 runs
  begin
    -- rows in other tables that point at a test ride, test customer or test driver
      for fk in
        select c.conrelid::regclass as child, a.attname as col, c.confrelid::regclass::text as parent, a.attnotnull as notnull
          from pg_constraint c
          join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
         where c.contype = 'f' and array_length(c.conkey, 1) = 1
           and c.confrelid in ('public.bookings'::regclass, 'public.subscribers'::regclass, 'public.drivers'::regclass)
           and c.conrelid not in ('public.bookings'::regclass, 'public.subscribers'::regclass, 'public.drivers'::regclass)
           and c.confdeltype in ('a', 'r')                           -- only where the database would refuse (no cascade / set null)
      loop
        if fk.parent like '%drivers' and not fk.notnull then        -- a log row about a test driver: keep the row, drop the link
          execute format('update %s set %I = null where %I = any($1)', fk.child, fk.col, fk.col) using d_ids;
        else
          execute format('delete from %s where %I = any($1)', fk.child, fk.col)
            using case when fk.parent like '%bookings' then b_ids when fk.parent like '%subscribers' then c_ids else d_ids end;
        end if;
      end loop;
    if to_regclass('public.assignment_offers') is not null then
      delete from assignment_offers where booking_id = any(b_ids) or driver_id = any(d_ids);
    end if;
    delete from bookings    where id = any(b_ids);
    delete from subscribers where id = any(c_ids);
    delete from drivers     where id = any(d_ids);                  -- their shifts, weeks and days off go with them
    perform set_config('dcm.result', format('REMOVED: %s test drivers, %s test customers, %s test rides. Real drivers switched back on: %s. Real rides set free from a test driver: %s.', n_drv, n_cust, n_rides, back_on, freed), false);
  exception when others then
    -- 3. not deleted → switched off, so nothing of the test can act
    update bookings set status = 'cancelled', driver_id = null
     where id = any(b_ids) and status in ('pending','scheduled','assigned','confirmed');
    get diagnostics n = row_count;
    update drivers     set status = 'suspended' where id = any(d_ids);
    update subscribers set status = 'suspended' where id = any(c_ids);
    perform set_config('dcm.result', format('NOT DELETED (%s). Instead: %s test rides cancelled, test drivers and test customers switched off. Real drivers switched back on: %s. Send this line to Claude.', sqlerrm, n, back_on), false);
  end;
end $$;

commit;

select current_setting('dcm.result', true) as result;
