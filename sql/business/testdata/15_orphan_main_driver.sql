-- TEST copy only: old B2C customer records point to drivers that are not in this database
-- (subscribers_main_driver_id_fkey errors on 20 Dec). Clear those dangling links. Safe to run twice.
update public.subscribers s set main_driver_id = null
 where main_driver_id is not null and not exists (select 1 from public.drivers d where d.id = s.main_driver_id);
