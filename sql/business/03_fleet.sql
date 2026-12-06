-- Gozy Business — Task 1.3 — hubs, sites, office codes, vehicles, driver_vehicle_assignments
-- Run once in Supabase gozy-business-test (SQL editor), after 01 and 02. Safe to re-run.
-- Codes (in order): hub DH01 · site DS01 · office DC482-O01. Existing drivers table not changed.

begin;

-- next code in order: prefix + 2 digits (DH01, DH02 … / DC482-O01 …)
create or replace function public.next_code(tbl text, prefix text) returns text
language plpgsql as $$
declare n int;
begin
  execute format(
    'select coalesce(max(substr(code, %s)::int), 0) + 1 from public.%I where code like %L and substr(code, %s) ~ ''^[0-9]+$''',
    length(prefix) + 1, tbl, prefix || '%', length(prefix) + 1) into n;
  return prefix || lpad(n::text, 2, '0');
end $$;

-- ── 1. hubs ──
create table if not exists public.hubs (
  id             uuid primary key default gen_random_uuid(),
  code           text unique,                              -- DH01 (auto)
  name           text not null,
  emirate        text not null default 'Dubai',
  address_text   text,
  lat            numeric(10,7),
  lng            numeric(10,7),
  parking_spots  int,
  charging       boolean not null default false,
  status         text not null default 'active' check (status in ('active','archived')),
  created_at     timestamptz not null default now()
);

create or replace function public.hubs_set_code() returns trigger language plpgsql as $$
begin
  if new.code is null then
    new.code := public.next_code('hubs', public.emirate_letter(new.emirate) || 'H');
  end if;
  return new;
end $$;
drop trigger if exists hubs_set_code on public.hubs;
create trigger hubs_set_code before insert on public.hubs
  for each row execute function public.hubs_set_code();

-- ── 2. sites — mapped to a hub (change any time) ──
create table if not exists public.sites (
  id             uuid primary key default gen_random_uuid(),
  code           text unique,                              -- DS01 (auto)
  name           text not null,
  emirate        text not null default 'Dubai',
  hub_id         uuid references public.hubs(id),
  address_text   text,
  lat            numeric(10,7),
  lng            numeric(10,7),
  parking_spots  int,
  charging       boolean not null default false,
  status         text not null default 'active' check (status in ('active','archived')),
  created_at     timestamptz not null default now()
);

create or replace function public.sites_set_code() returns trigger language plpgsql as $$
begin
  if new.code is null then
    new.code := public.next_code('sites', public.emirate_letter(new.emirate) || 'S');
  end if;
  return new;
end $$;
drop trigger if exists sites_set_code on public.sites;
create trigger sites_set_code before insert on public.sites
  for each row execute function public.sites_set_code();

-- ── 3. office code + site on company_places ──
alter table public.company_places add column if not exists code text unique;      -- DC482-O01, offices only
alter table public.company_places add column if not exists site_id uuid references public.sites(id);

create or replace function public.company_places_set_code() returns trigger language plpgsql as $$
declare acc text;
begin
  if new.kind = 'office' and new.code is null then
    select account_id into acc from public.companies where id = new.company_id;
    if acc is not null then
      new.code := public.next_code('company_places', acc || '-O');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists company_places_set_code on public.company_places;
create trigger company_places_set_code before insert or update of kind on public.company_places
  for each row execute function public.company_places_set_code();

-- give existing offices a code (oldest first)
do $$ declare r record; acc text; begin
  for r in select cp.id, cp.company_id from public.company_places cp
           where cp.kind = 'office' and cp.code is null order by cp.created_at, cp.id loop
    select account_id into acc from public.companies where id = r.company_id;
    if acc is not null then
      update public.company_places set code = public.next_code('company_places', acc || '-O') where id = r.id;
    end if;
  end loop;
end $$;

-- ── 4. vehicles ──
create table if not exists public.vehicles (
  id            uuid primary key default gen_random_uuid(),
  plate         text not null unique,                    -- Dubai A 12345
  vehicle_type  text not null check (vehicle_type in ('team','executive')),
  make_model    text,
  color         text,
  seats         int not null default 4,
  partner       text,                                    -- licensed fleet partner
  qr_code       text not null unique
                default upper(substr(md5(random()::text || clock_timestamp()::text), 1, 10)),  -- in-car QR
  hub_id        uuid references public.hubs(id),
  site_id       uuid references public.sites(id),
  status        text not null default 'active' check (status in ('active','maintenance','archived')),
  created_at    timestamptz not null default now()
);

-- ── 5. driver_vehicle_assignments — who drives which car now ──
create table if not exists public.driver_vehicle_assignments (
  id          uuid primary key default gen_random_uuid(),
  driver_id   uuid not null references public.drivers(id),
  vehicle_id  uuid not null references public.vehicles(id),
  started_at  timestamptz not null default now(),
  ended_at    timestamptz,                               -- empty = driving now
  set_by      text not null default 'driver_app' check (set_by in ('driver_app','ops'))
);
-- 1 driver = 1 car at a time · 1 car = 1 driver at a time
create unique index if not exists dva_one_car_per_driver
  on public.driver_vehicle_assignments (driver_id) where ended_at is null;
create unique index if not exists dva_one_driver_per_car
  on public.driver_vehicle_assignments (vehicle_id) where ended_at is null;

-- RLS on: backend (service role) only for now
alter table public.hubs                       enable row level security;
alter table public.sites                      enable row level security;
alter table public.vehicles                   enable row level security;
alter table public.driver_vehicle_assignments enable row level security;

commit;

-- ── TEST ── hub DH01, site DS01 → DH01, Telecom offices get codes + HQ → DS01, 1 test car.
do $$ declare h uuid; s uuid; begin
  select id into h from public.hubs where name = 'Al Quoz hub (TEST)';
  if h is null then
    insert into public.hubs (name, address_text, parking_spots, charging)
      values ('Al Quoz hub (TEST)', 'Al Quoz, Dubai', 10, true) returning id into h;
  end if;
  select id into s from public.sites where name = 'Business Bay site (TEST)';
  if s is null then
    insert into public.sites (name, hub_id, address_text, parking_spots)
      values ('Business Bay site (TEST)', h, 'Business Bay, Dubai', 6) returning id into s;
  end if;
  update public.company_places cp set site_id = s
    from public.companies c
   where c.id = cp.company_id and c.join_code = 'TEST-TELCO' and cp.label = 'HQ Business Bay' and cp.site_id is null;
  insert into public.vehicles (plate, vehicle_type, make_model, color, partner, hub_id, site_id)
    values ('TEST A 12345', 'executive', 'BYD Seal', 'white', 'Test partner', h, s)
    on conflict (plate) do nothing;
end $$;

select cp.code as office, cp.label, si.code as site, hu.code as hub,
       (select string_agg(v.plate || ' (' || v.vehicle_type || ')', ', ')
          from public.vehicles v where v.site_id = si.id) as cars_at_site
from public.company_places cp
join public.companies c on c.id = cp.company_id
left join public.sites si on si.id = cp.site_id
left join public.hubs hu on hu.id = si.hub_id
where c.join_code = 'TEST-TELCO' and cp.kind = 'office'
order by cp.code;
