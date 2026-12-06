-- Gozy Business — Task 1.6 — company security (row-level security per company)
-- Run once in Supabase gozy-business-test (SQL editor), after 01–06. Safe to re-run.
-- A portal login (Supabase Auth) sees ONLY its own company. Phase 1: only active Admins.
-- Gozy team (Command Center) and the backend use the service role → see everything.

begin;

-- 1. link a portal login to a user
alter table public.users add column if not exists login_id uuid unique;   -- Supabase Auth user id

-- 2. the company of the logged-in Admin (empty for anyone else)
create or replace function public.my_company_id() returns uuid
language sql stable security definer set search_path = public as $$
  select company_id from public.users
  where login_id = auth.uid() and role = 'admin' and status = 'active'
  limit 1
$$;
revoke all on function public.my_company_id() from public;
grant execute on function public.my_company_id() to authenticated;

-- 3. RLS on for every Business table (already on from 01–04; repeated to be sure)
alter table public.companies            enable row level security;
alter table public.company_packages     enable row level security;
alter table public.company_places       enable row level security;
alter table public.users                enable row level security;
alter table public.access_profiles      enable row level security;
alter table public.guest_grants         enable row level security;
alter table public.user_places          enable row level security;   -- no portal policy: private
alter table public.company_token_ledger enable row level security;
alter table public.tasks                enable row level security;
alter table public.invoices             enable row level security;
alter table public.hubs                 enable row level security;   -- no portal policy: Gozy team only
alter table public.sites                enable row level security;
alter table public.vehicles             enable row level security;
alter table public.driver_vehicle_assignments enable row level security;

-- 4. policies (drop + create so re-run is safe)
-- see only
drop policy if exists portal_read on public.companies;
create policy portal_read on public.companies for select to authenticated using (id = public.my_company_id());

drop policy if exists portal_read on public.company_packages;
create policy portal_read on public.company_packages for select to authenticated using (company_id = public.my_company_id());

drop policy if exists portal_read on public.company_token_ledger;
create policy portal_read on public.company_token_ledger for select to authenticated using (company_id = public.my_company_id());

drop policy if exists portal_read on public.tasks;
create policy portal_read on public.tasks for select to authenticated using (company_id = public.my_company_id());

drop policy if exists portal_read on public.invoices;
create policy portal_read on public.invoices for select to authenticated using (company_id = public.my_company_id());

drop policy if exists portal_read_company on public.bookings;
create policy portal_read_company on public.bookings for select to authenticated using (company_id = public.my_company_id());

drop policy if exists portal_read_company on public.recurring_bookings;
create policy portal_read_company on public.recurring_bookings for select to authenticated using (company_id = public.my_company_id());

-- see + add + edit (never delete: archive / block)
drop policy if exists portal_read   on public.company_places;
drop policy if exists portal_add    on public.company_places;
drop policy if exists portal_edit   on public.company_places;
create policy portal_read on public.company_places for select to authenticated using (company_id = public.my_company_id());
create policy portal_add  on public.company_places for insert to authenticated with check (company_id = public.my_company_id());
create policy portal_edit on public.company_places for update to authenticated
  using (company_id = public.my_company_id()) with check (company_id = public.my_company_id());

drop policy if exists portal_read on public.users;
drop policy if exists portal_add  on public.users;
drop policy if exists portal_edit on public.users;
create policy portal_read on public.users for select to authenticated using (company_id = public.my_company_id());
create policy portal_add  on public.users for insert to authenticated with check (company_id = public.my_company_id());
create policy portal_edit on public.users for update to authenticated
  using (company_id = public.my_company_id()) with check (company_id = public.my_company_id());

drop policy if exists portal_read on public.access_profiles;
drop policy if exists portal_add  on public.access_profiles;
drop policy if exists portal_edit on public.access_profiles;
create policy portal_read on public.access_profiles for select to authenticated
  using (exists (select 1 from public.users u where u.id = user_id and u.company_id = public.my_company_id()));
create policy portal_add on public.access_profiles for insert to authenticated
  with check (exists (select 1 from public.users u where u.id = user_id and u.company_id = public.my_company_id()));
create policy portal_edit on public.access_profiles for update to authenticated
  using (exists (select 1 from public.users u where u.id = user_id and u.company_id = public.my_company_id()))
  with check (exists (select 1 from public.users u where u.id = user_id and u.company_id = public.my_company_id()));

drop policy if exists portal_read on public.guest_grants;
drop policy if exists portal_add  on public.guest_grants;
drop policy if exists portal_edit on public.guest_grants;
create policy portal_read on public.guest_grants for select to authenticated using (company_id = public.my_company_id());
create policy portal_add  on public.guest_grants for insert to authenticated with check (company_id = public.my_company_id());
create policy portal_edit on public.guest_grants for update to authenticated
  using (company_id = public.my_company_id()) with check (company_id = public.my_company_id());

commit;

-- ── TEST ── Sara (Admin of the test company) gets a test login; a 2nd test company is added.
-- Then we act as Sara's login. Expect: companies 1 · users 3 · other company users 0 ·
-- private places 0 · hubs 0. Nothing is saved by the "act as" part (rolled back).
begin;
do $$ declare other uuid; begin
  update public.users set login_id = '00000000-0000-0000-0000-00000000a001'
   where whatsapp = '+971500000001' and login_id is null;
  if not exists (select 1 from public.companies where join_code = 'TEST-OTHER') then
    insert into public.companies (name, emirate, join_code) values ('Other Co (TEST)', 'Dubai', 'TEST-OTHER') returning id into other;
    insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, status)
      values (other, 'admin', 'Omar', 'Other (TEST)', 'male', '+971500000009', 'active');
  end if;
end $$;
commit;

begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000a001', true);
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000a001","role":"authenticated"}', true);
select
  (select count(*) from public.companies)                                        as companies_seen,
  (select count(*) from public.users)                                            as users_seen,
  (select count(*) from public.users where whatsapp = '+971500000009')           as other_company_users_seen,
  (select count(*) from public.user_places)                                      as private_places_seen,
  (select count(*) from public.hubs)                                             as hubs_seen,
  (select count(*) from public.access_profiles)                                  as access_profiles_seen;
rollback;

-- Is row security on for the existing trips tables? (B2C setting, not changed here.)
select relname as table_name, relrowsecurity as rls_on
from pg_class where relname in ('bookings','recurring_bookings') and relnamespace = 'public'::regnamespace;
