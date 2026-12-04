-- Gozy Business — Task 1.2 — people tables + Gozy IDs
-- Run once in Supabase gozy-business-test (SQL editor), after 01_companies.sql. Safe to re-run.
-- New: companies.account_id, people, access_profiles, guest_grants, person_places.

begin;

-- ── 1. Company account ID: emirate letter + C + 3 random digits → DC482 ──
alter table public.companies add column if not exists account_id text unique;

create or replace function public.emirate_letter(e text) returns text
language sql immutable as $$
  select case lower(coalesce(trim(e), 'dubai'))
    when 'dubai'          then 'D'
    when 'abu dhabi'      then 'A'
    when 'sharjah'        then 'S'
    when 'ajman'          then 'J'
    when 'umm al quwain'  then 'U'
    when 'ras al khaimah' then 'R'
    when 'fujairah'       then 'F'
    else 'D' end
$$;

create or replace function public.companies_set_account_id() returns trigger
language plpgsql as $$
declare candidate text; tries int := 0;
begin
  if new.account_id is not null then return new; end if;
  loop
    candidate := public.emirate_letter(new.emirate) || 'C' || lpad(floor(random() * 1000)::int::text, 3, '0');
    exit when not exists (select 1 from public.companies where account_id = candidate);
    tries := tries + 1;
    if tries > 200 then raise exception 'No free company account ID for %', public.emirate_letter(new.emirate); end if;
  end loop;
  new.account_id := candidate;
  return new;
end $$;

drop trigger if exists companies_set_account_id on public.companies;
create trigger companies_set_account_id before insert on public.companies
  for each row execute function public.companies_set_account_id();

-- give existing companies an ID (random, one by one)
do $$ declare r record; candidate text; begin
  for r in select id, emirate from public.companies where account_id is null loop
    loop
      candidate := public.emirate_letter(r.emirate) || 'C' || lpad(floor(random() * 1000)::int::text, 3, '0');
      exit when not exists (select 1 from public.companies where account_id = candidate);
    end loop;
    update public.companies set account_id = candidate where id = r.id;
  end loop;
end $$;

-- ── 2. people — everyone in a company ──
create table if not exists public.people (
  id              uuid primary key default gen_random_uuid(),
  gozy_id         text unique,                           -- DC482-3170 (auto)
  company_id      uuid not null references public.companies(id),
  role            text not null default 'user'
                  check (role in ('admin','executive','user','guest')),
  given_name      text not null,                         -- Nadia
  family_name     text,                                  -- Khan
  full_name       text generated always as (trim(given_name || ' ' || coalesce(family_name, ''))) stored,
  gender          text check (gender in ('male','female')),
  whatsapp        text,                                  -- +9715xxxxxxxx
  work_email      text,
  job_title       text,
  employee_no     text,
  base_office_id  uuid references public.company_places(id),
  status          text not null default 'invited'
                  check (status in ('invited','active','blocked','archived')),
  invited_via     text check (invited_via in ('list','qr','trip')),
  invited_by      uuid references public.people(id),
  activated_at    timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- if an earlier 02 version already made people with one full_name: split it
do $$ begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'people'
               and column_name = 'full_name' and is_generated = 'NEVER') then
    alter table public.people add column if not exists given_name text;
    alter table public.people add column if not exists family_name text;
    alter table public.people add column if not exists gender text check (gender in ('male','female'));
    update public.people set given_name  = split_part(full_name, ' ', 1),
                             family_name = nullif(trim(substr(full_name, length(split_part(full_name, ' ', 1)) + 1)), '');
    alter table public.people alter column given_name set not null;
    alter table public.people drop column full_name;
    alter table public.people add column full_name text
      generated always as (trim(given_name || ' ' || coalesce(family_name, ''))) stored;
  end if;
end $$;

-- 1 WhatsApp number = 1 person (archived people don't count)
create unique index if not exists people_whatsapp_one
  on public.people (whatsapp) where whatsapp is not null and status <> 'archived';
create index if not exists people_company on public.people (company_id);

-- person Gozy ID: company account ID + '-' + 4 random digits
create or replace function public.people_set_gozy_id() returns trigger
language plpgsql as $$
declare acc text; candidate text; tries int := 0;
begin
  if new.gozy_id is not null then return new; end if;
  select account_id into acc from public.companies where id = new.company_id;
  if acc is null then raise exception 'Company has no account_id'; end if;
  loop
    candidate := acc || '-' || lpad(floor(random() * 10000)::int::text, 4, '0');
    exit when not exists (select 1 from public.people where gozy_id = candidate);
    tries := tries + 1;
    if tries > 500 then raise exception 'No free person ID in %', acc; end if;
  end loop;
  new.gozy_id := candidate;
  return new;
end $$;

drop trigger if exists people_set_gozy_id on public.people;
create trigger people_set_gozy_id before insert on public.people
  for each row execute function public.people_set_gozy_id();

drop trigger if exists people_touch on public.people;
create trigger people_touch before update on public.people
  for each row execute function public.companies_touch();

-- ── 3. access_profiles — what the Admin allows, 1 per person ──
create table if not exists public.access_profiles (
  person_id        uuid primary key references public.people(id),
  work_trips       boolean not null default true,
  personal_trips   boolean not null default false,
  days             int[] not null default '{1,2,3,4,5,6,7}',   -- 1 = Mon … 7 = Sun
  hours_from       time,                                       -- empty = 24/7
  hours_to         time,
  places_scope     text not null default 'any'
                   check (places_scope in ('any','company_places')),
  vehicle_type     text not null default 'any'
                   check (vehicle_type in ('executive_only','executive_first','team_only','any')),
  dedicated_car    boolean not null default false,
  book_for_others  boolean not null default false,
  many_cars        boolean not null default false,
  routines         boolean not null default true,
  can_approve      boolean not null default false,             -- approval on hold
  updated_at       timestamptz not null default now(),
  updated_by       uuid references public.people(id)
);

-- every new person gets a default access profile
create or replace function public.people_add_access() returns trigger
language plpgsql as $$
begin
  insert into public.access_profiles (person_id) values (new.id) on conflict do nothing;
  return new;
end $$;
drop trigger if exists people_add_access on public.people;
create trigger people_add_access after insert on public.people
  for each row execute function public.people_add_access();

-- ── 4. guest_grants — tokens given to a guest ──
create table if not exists public.guest_grants (
  id           uuid primary key default gen_random_uuid(),
  person_id    uuid not null references public.people(id),
  company_id   uuid not null references public.companies(id),
  token_limit  numeric(10,1),                            -- empty = unlimited
  valid_from   date not null default current_date,
  valid_to     date,
  granted_by   uuid references public.people(id),
  status       text not null default 'active' check (status in ('active','ended')),
  created_at   timestamptz not null default now()
);

create or replace function public.guest_grants_check() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from public.people
                 where id = new.person_id and role = 'guest' and company_id = new.company_id) then
    raise exception 'guest_grants: person must be a guest of this company';
  end if;
  return new;
end $$;
drop trigger if exists guest_grants_check on public.guest_grants;
create trigger guest_grants_check before insert or update on public.guest_grants
  for each row execute function public.guest_grants_check();

-- ── 5. person_places — private places, only that person ──
create table if not exists public.person_places (
  id             uuid primary key default gen_random_uuid(),
  person_id      uuid not null references public.people(id),
  label          text not null,
  address_text   text not null,
  lat            numeric(10,7),
  lng            numeric(10,7),
  place_id       uuid,                                   -- places (Google place)
  pickup_ap_id   uuid,                                   -- access_points
  dropoff_ap_id  uuid,
  last_used_at   timestamptz,
  status         text not null default 'active' check (status in ('active','archived')),
  created_at     timestamptz not null default now()
);
create index if not exists person_places_person on public.person_places (person_id) where status = 'active';

-- RLS on: backend (service role) only for now; per-company policies in task 1.6
alter table public.people          enable row level security;
alter table public.access_profiles enable row level security;
alter table public.guest_grants    enable row level security;
alter table public.person_places   enable row level security;

commit;

-- ── TEST ── adds 3 sample people to Telecom Co (TEST), then shows them.
-- Expect: company DCxxx · Sara admin, Nadia executive (executive only + dedicated car),
-- John guest (10 tokens) · Nadia has 1 private place "Home".
do $$ declare c uuid; sara uuid; nadia uuid; john uuid; hq uuid; begin
  select id into c from public.companies where join_code = 'TEST-TELCO';
  if exists (select 1 from public.people where company_id = c) then return; end if;
  select id into hq from public.company_places where company_id = c and label = 'HQ Business Bay';
  insert into public.people (company_id, role, given_name, family_name, gender, whatsapp, work_email, base_office_id, status, invited_via)
    values (c, 'admin', 'Sara', 'Ahmed (TEST)', 'female', '+971500000001', 'sara@telecom.test', hq, 'active', 'list') returning id into sara;
  insert into public.people (company_id, role, given_name, family_name, gender, whatsapp, work_email, base_office_id, status, invited_via, invited_by)
    values (c, 'executive', 'Nadia', 'Khan (TEST)', 'female', '+971500000002', 'nadia@telecom.test', hq, 'active', 'list', sara) returning id into nadia;
  insert into public.people (company_id, role, given_name, family_name, gender, whatsapp, status, invited_via, invited_by)
    values (c, 'guest', 'John', 'Visitor (TEST)', 'male', '+971500000003', 'active', 'trip', sara) returning id into john;
  update public.access_profiles set vehicle_type = 'executive_only', dedicated_car = true where person_id = nadia;
  insert into public.guest_grants (person_id, company_id, token_limit, valid_to, granted_by)
    values (john, c, 10, current_date + 3, sara);
  insert into public.person_places (person_id, label, address_text) values (nadia, 'Home', 'Dubai Marina, Dubai');
end $$;

-- test people made by an earlier 02 version: fill gender
update public.people set gender = case whatsapp when '+971500000003' then 'male' else 'female' end
 where gender is null and whatsapp in ('+971500000001','+971500000002','+971500000003');

select co.account_id, p.gozy_id, p.given_name, p.family_name, p.gender, p.role, a.vehicle_type, a.dedicated_car,
       g.token_limit as guest_tokens,
       (select count(*) from public.person_places pp where pp.person_id = p.id) as own_places
from public.people p
join public.companies co on co.id = p.company_id
join public.access_profiles a on a.person_id = p.id
left join public.guest_grants g on g.person_id = p.id
where co.join_code = 'TEST-TELCO'
order by p.role;
