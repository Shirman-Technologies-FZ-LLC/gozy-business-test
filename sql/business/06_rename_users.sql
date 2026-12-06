-- Gozy Business — Task 1.5b — one name for everyone: users / user_id
-- Run ONCE in Supabase gozy-business-test, after 01–05. Safe to re-run (does nothing the 2nd time).
--   people → users · person_places → user_places · person_id → user_id
--   booked_by → booked_by_user_id · requested_by → requested_by_user_id
--   invited_by → invited_by_user_id · granted_by → granted_by_user_id · updated_by → updated_by_user_id
-- subscriber_id (old B2C) is not touched here; it is removed in step 2.

begin;

-- rename a column only if the old name is still there
create or replace function pg_temp.ren(tbl text, old_col text, new_col text) returns void language plpgsql as $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = tbl and column_name = old_col) then
    execute format('alter table public.%I rename column %I to %I', tbl, old_col, new_col);
  end if;
end $$;

-- tables
do $$ begin
  if to_regclass('public.people') is not null and to_regclass('public.users') is null then
    alter table public.people rename to users;
  end if;
  if to_regclass('public.person_places') is not null and to_regclass('public.user_places') is null then
    alter table public.person_places rename to user_places;
  end if;
end $$;

-- columns
select pg_temp.ren('users',                'invited_by',   'invited_by_user_id');
select pg_temp.ren('access_profiles',      'person_id',    'user_id');
select pg_temp.ren('access_profiles',      'updated_by',   'updated_by_user_id');
select pg_temp.ren('guest_grants',         'person_id',    'user_id');
select pg_temp.ren('guest_grants',         'granted_by',   'granted_by_user_id');
select pg_temp.ren('user_places',          'person_id',    'user_id');
select pg_temp.ren('company_token_ledger', 'person_id',    'user_id');
select pg_temp.ren('tasks',                'requested_by', 'requested_by_user_id');
select pg_temp.ren('bookings',             'person_id',    'user_id');
select pg_temp.ren('bookings',             'booked_by',    'booked_by_user_id');
select pg_temp.ren('recurring_bookings',   'person_id',    'user_id');
select pg_temp.ren('recurring_bookings',   'booked_by',    'booked_by_user_id');

-- indexes
alter index if exists public.people_whatsapp_one   rename to users_whatsapp_one;
alter index if exists public.people_company        rename to users_company;
alter index if exists public.person_places_person  rename to user_places_user;
alter index if exists public.bookings_person       rename to bookings_user;

-- functions + triggers that used the old names
drop trigger if exists people_set_gozy_id on public.users;
drop trigger if exists people_add_access  on public.users;
drop trigger if exists people_touch       on public.users;
drop function if exists public.people_set_gozy_id();
drop function if exists public.people_add_access();

create or replace function public.users_set_gozy_id() returns trigger
language plpgsql as $$
declare acc text; candidate text; tries int := 0;
begin
  if new.gozy_id is not null then return new; end if;
  select account_id into acc from public.companies where id = new.company_id;
  if acc is null then raise exception 'Company has no account_id'; end if;
  loop
    candidate := acc || '-' || lpad(floor(random() * 10000)::int::text, 4, '0');
    exit when not exists (select 1 from public.users where gozy_id = candidate);
    tries := tries + 1;
    if tries > 500 then raise exception 'No free user ID in %', acc; end if;
  end loop;
  new.gozy_id := candidate;
  return new;
end $$;
drop trigger if exists users_set_gozy_id on public.users;
create trigger users_set_gozy_id before insert on public.users
  for each row execute function public.users_set_gozy_id();

create or replace function public.users_add_access() returns trigger
language plpgsql as $$
begin
  insert into public.access_profiles (user_id) values (new.id) on conflict do nothing;
  return new;
end $$;
drop trigger if exists users_add_access on public.users;
create trigger users_add_access after insert on public.users
  for each row execute function public.users_add_access();

drop trigger if exists users_touch on public.users;
create trigger users_touch before update on public.users
  for each row execute function public.companies_touch();

create or replace function public.guest_grants_check() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from public.users
                 where id = new.user_id and role = 'guest' and company_id = new.company_id) then
    raise exception 'guest_grants: user must be a guest of this company';
  end if;
  return new;
end $$;

commit;

-- ── TEST ── Expect: users table with Sara, Nadia, John (same Gozy IDs as before),
-- Nadia 1 own place, John 10 guest tokens, Nadia 3 tokens in the ledger, task requested by Nadia.
select u.gozy_id, u.given_name, u.role,
       (select count(*) from public.user_places p where p.user_id = u.id)            as own_places,
       (select token_limit from public.guest_grants g where g.user_id = u.id limit 1) as guest_tokens,
       (select sum(tokens) from public.company_token_ledger l where l.user_id = u.id) as tokens_used,
       (select count(*) from public.tasks t where t.requested_by_user_id = u.id)      as tasks
from public.users u
join public.companies c on c.id = u.company_id
where c.join_code = 'TEST-TELCO'
order by u.role;
