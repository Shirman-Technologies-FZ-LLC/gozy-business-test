-- TEST copy only: subscribers.main_driver_id defaults to a driver that does not exist in this database
-- (f72eec12…), so every new customer record fails. Business has no main driver. Safe to run twice.
alter table public.subscribers alter column main_driver_id drop default;
