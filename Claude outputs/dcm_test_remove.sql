-- ============================================================
-- GOZY — DCM TEST: REMOVE the 10 test drivers, the 20 test customers and all their rides
-- File: packages/db/sql/commute/dcm_test_remove.sql     (13 Nov 2026)
-- Run in the Supabase SQL editor. Safe to run twice (the second time it finds nothing).
--
-- Only rows with the fixed TEST ids (d0000000-7e57-… drivers, c0000000-7e57-… customers) are touched.
--   1. A real ride or a real customer that got a test driver during the test is set free (no driver), so the planner places it again.
--   2. The test rides, customers and drivers are deleted, with everything that hangs on them
--      (their shifts, days off, action log, offers, …).
--   3. If the database refuses a delete (something unexpected still points at a test row), nothing is half-deleted:
--      the test rides are cancelled and the test people are switched off instead — and the result line says so.
-- ============================================================

begin;
set local lock_timeout = '5s';

do $$
declare
  d_ids uuid[] := array(select id from drivers     where id::text like 'd0000000-7e57-4000-8000-%');
  c_ids uuid[] := array(select id from subscribers where id::text like 'c0000000-7e57-4000-8000-%');
  b_ids uuid[];
  freed int := 0; n int; fk record; col text;
  n_rides int; n_cust int := coalesce(array_length(c_ids, 1), 0); n_drv int := coalesce(array_length(d_ids, 1), 0);
begin
  b_ids := array(select id from bookings where subscriber_id = any(c_ids));
  n_rides := coalesce(array_length(b_ids, 1), 0);
  if n_drv = 0 and n_cust = 0 then
    perform set_config('dcm.result', 'Nothing to remove — there are no test people.', false);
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
    perform set_config('dcm.result', format('REMOVED: %s test drivers, %s test customers, %s test rides. Real rides set free from a test driver: %s.', n_drv, n_cust, n_rides, freed), false);
  exception when others then
    -- 3. not deleted → switched off, so nothing of the test can act
    update bookings set status = 'cancelled', driver_id = null
     where id = any(b_ids) and status in ('pending','scheduled','assigned','confirmed');
    get diagnostics n = row_count;
    update drivers     set status = 'suspended' where id = any(d_ids);
    update subscribers set status = 'suspended' where id = any(c_ids);
    perform set_config('dcm.result', format('NOT DELETED (%s). Instead: %s test rides cancelled, test drivers and test customers switched off. Send this line to Claude.', sqlerrm, n), false);
  end;
end $$;

commit;

select current_setting('dcm.result', true) as result;
