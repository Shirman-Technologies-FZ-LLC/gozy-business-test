-- Gozy Business — Task 1.7 — test company ACME (TEST DATA ONLY, gozy-business-test)
-- Run once in Supabase gozy-business-test, after 01–07. Safe to re-run (adds nothing the 2nd time).
-- Phone numbers are dummies (+97150000001x). Swap them for real test phones before step 2.
-- No trips are created → no WhatsApp or driver messages are sent.

begin;

do $$
declare
  c uuid; hub uuid; s1 uuid; s2 uuid; o1 uuid; o2 uuid;
  layla uuid; omar uuid; ravi uuid; maria uuid; ahmed uuid;
begin
  if exists (select 1 from public.companies where join_code = 'TEST-ACME') then
    raise notice 'ACME already there — nothing added';
    return;
  end if;

  -- hub + sites (reuse the test ones if they exist)
  select id into hub from public.hubs where name = 'Al Quoz hub (TEST)';
  if hub is null then
    insert into public.hubs (name, address_text, parking_spots, charging)
      values ('Al Quoz hub (TEST)', 'Al Quoz, Dubai', 10, true) returning id into hub;
  end if;
  select id into s1 from public.sites where name = 'Business Bay site (TEST)';
  if s1 is null then
    insert into public.sites (name, hub_id, address_text, parking_spots)
      values ('Business Bay site (TEST)', hub, 'Business Bay, Dubai', 6) returning id into s1;
  end if;
  select id into s2 from public.sites where name = 'Al Quoz site (TEST)';
  if s2 is null then
    insert into public.sites (name, hub_id, address_text, parking_spots)
      values ('Al Quoz site (TEST)', hub, 'Al Quoz Industrial 3, Dubai', 4) returning id into s2;
  end if;

  -- company + package
  insert into public.companies (name, legal_name, emirate, billing_email, contact_name, contact_role,
                                contact_email, contact_phone, email_domains, join_code)
    values ('ACME Trading (TEST)', 'ACME Trading LLC', 'Dubai', 'finance@acme.test', 'Layla Haddad', 'HR Manager',
            'layla@acme.test', '+971500000010', '{acme.test}', 'TEST-ACME')
    returning id into c;
  insert into public.company_packages (company_id, base_tokens, team_vehicles, executive_vehicles)
    values (c, 1000, 2, 1);

  -- places: 2 offices (→ sites) + 3 shared
  insert into public.company_places (company_id, kind, label, address_text, site_id)
    values (c, 'office', 'ACME HQ', 'Business Bay, Dubai', s1) returning id into o1;
  insert into public.company_places (company_id, kind, label, address_text, site_id)
    values (c, 'office', 'ACME Warehouse', 'Al Quoz Industrial 3, Dubai', s2) returning id into o2;
  insert into public.company_places (company_id, kind, label, address_text) values
    (c, 'shared', 'DXB Terminal 3 arrivals', 'Dubai International Airport, Terminal 3'),
    (c, 'shared', 'DXB Terminal 1 arrivals', 'Dubai International Airport, Terminal 1'),
    (c, 'shared', 'Dubai Mall main entrance', 'Dubai Mall, Downtown Dubai');

  -- users (access profile is created automatically, then set below)
  insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, work_email, job_title, base_office_id, status, invited_via, login_id)
    values (c, 'admin', 'Layla', 'Haddad', 'female', '+971500000010', 'layla@acme.test', 'HR Manager', o1, 'active', 'list',
            '00000000-0000-0000-0000-00000000a002') returning id into layla;
  insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, work_email, job_title, base_office_id, status, invited_via, invited_by_user_id)
    values (c, 'executive', 'Omar', 'Saeed', 'male', '+971500000011', 'omar@acme.test', 'CEO', o1, 'active', 'list', layla) returning id into omar;
  insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, work_email, base_office_id, status, invited_via, invited_by_user_id)
    values (c, 'user', 'Ravi', 'Kumar', 'male', '+971500000012', 'ravi@acme.test', o1, 'active', 'list', layla) returning id into ravi;
  insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, work_email, base_office_id, status, invited_via, invited_by_user_id)
    values (c, 'user', 'Maria', 'Santos', 'female', '+971500000013', 'maria@acme.test', o1, 'active', 'list', layla) returning id into maria;
  insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, work_email, base_office_id, status, invited_via, invited_by_user_id)
    values (c, 'user', 'Ahmed', 'Ali', 'male', '+971500000014', 'ahmed@acme.test', o2, 'active', 'list', layla) returning id into ahmed;

  update public.access_profiles set book_for_others = true, many_cars = true where user_id = layla;
  update public.access_profiles set vehicle_type = 'executive_only', dedicated_car = true, personal_trips = true where user_id = omar;
  update public.access_profiles set vehicle_type = 'team_only', hours_from = '07:00', hours_to = '22:00' where user_id = ravi;
  update public.access_profiles set vehicle_type = 'any' where user_id = maria;
  update public.access_profiles set vehicle_type = 'team_only', places_scope = 'company_places' where user_id = ahmed;

  -- 3 cars
  insert into public.vehicles (plate, vehicle_type, make_model, color, partner, hub_id, site_id) values
    ('TEST A 11111', 'team',      'BYD Atto 3', 'white', 'Test partner', hub, s1),
    ('TEST A 22222', 'team',      'BYD Atto 3', 'white', 'Test partner', hub, s2),
    ('TEST A 33333', 'executive', 'BYD Seal',   'black', 'Test partner', hub, s1)
  on conflict (plate) do nothing;
end $$;

-- 2 test drivers (existing drivers table). Kept separate: if the drivers table needs more
-- fields, ACME above is still saved and a notice says what is missing.
do $$ begin
  insert into public.drivers (name, phone, status) values
    ('Test Driver One', '+971500000015', 'active'),
    ('Test Driver Two', '+971500000016', 'active')
  on conflict (phone) do nothing;
exception when others then
  raise notice 'Test drivers not added: %', sqlerrm;
end $$;

commit;

-- ── TEST ── Expect 16 rows: 1 company (1,000 tokens · 2 team + 1 exec), 5 places, 5 users, 3 cars,
-- and 2 drivers listed at the end.
select 'company' as what, c.account_id as code, c.name,
       p.base_tokens || ' tokens · ' || p.team_vehicles || ' team + ' || p.executive_vehicles || ' exec' as detail
from public.companies c join public.company_packages p on p.company_id = c.id and p.status = 'active'
where c.join_code = 'TEST-ACME'
union all
select 'place', coalesce(cp.code, 'shared'), cp.label, coalesce((select code from public.sites s where s.id = cp.site_id), '')
from public.company_places cp join public.companies c on c.id = cp.company_id where c.join_code = 'TEST-ACME'
union all
select 'user', u.gozy_id, u.full_name, u.role || ' · ' || a.vehicle_type || case when a.dedicated_car then ' · dedicated car' else '' end
from public.users u join public.companies c on c.id = u.company_id join public.access_profiles a on a.user_id = u.id
where c.join_code = 'TEST-ACME'
union all
select 'car', v.plate, v.make_model, v.vehicle_type || ' · ' || coalesce((select code from public.sites s where s.id = v.site_id), '')
from public.vehicles v where v.plate in ('TEST A 11111','TEST A 22222','TEST A 33333')
union all
select 'driver', d.phone, d.name, coalesce(d.status, '')
from public.drivers d where d.phone in ('+971500000015','+971500000016')
order by 1, 2;
