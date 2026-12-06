-- Gozy Business — Task 1.1 — company tables
-- Run once in Supabase gozy-business-test (SQL editor). Safe to re-run.
-- New tables only: companies, company_packages, company_places. Nothing existing changes.

begin;

-- 1. companies — one row per customer company
create table if not exists public.companies (
  id             uuid primary key default gen_random_uuid(),
  name           text not null,
  legal_name     text,
  trn            text,                                   -- UAE tax number (optional)
  address        text,                                   -- registered address (invoice)
  emirate        text,                                   -- home emirate, e.g. Dubai
  phone          text,
  billing_email  text,                                   -- month-end invoice goes here
  contact_name   text,                                   -- main contact person
  contact_role   text,
  contact_email  text,
  contact_phone  text,
  email_domains  text[] not null default '{}',           -- work-email domains allowed to join
  join_code      text unique,                            -- behind the company QR
  status         text not null default 'active'
                 check (status in ('active','paused','closed')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- 2. company_packages — the monthly token contract
create table if not exists public.company_packages (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references public.companies(id),
  base_tokens         integer not null check (base_tokens > 0),
  token_price_aed     numeric(10,2) not null default 60,
  team_vehicles       integer not null default 0 check (team_vehicles >= 0),
  executive_vehicles  integer not null default 0 check (executive_vehicles >= 0),
  km_pool             integer generated always as (base_tokens * 20) stored,
  starts_on           date not null default current_date,
  ends_on             date,                              -- empty = running
  status              text not null default 'active'
                      check (status in ('active','ended')),
  created_at          timestamptz not null default now(),
  constraint company_packages_vehicles_fit
    check (team_vehicles * 200 + executive_vehicles * 400 <= base_tokens)
);

-- max 1 active package per company
create unique index if not exists company_packages_one_active
  on public.company_packages (company_id) where status = 'active';

-- 3. company_places — offices + shared places set by the company
create table if not exists public.company_places (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies(id),
  kind           text not null check (kind in ('office','shared')),
  label          text not null,
  address_text   text not null,
  lat            numeric(10,7),
  lng            numeric(10,7),
  place_id       uuid,                                   -- existing places row (Google place)
  pickup_ap_id   uuid,                                   -- access_points (door) for pickup
  dropoff_ap_id  uuid,                                   -- access_points (door) for drop-off
  status         text not null default 'active'
                 check (status in ('active','archived')), -- never delete, archive
  created_at     timestamptz not null default now()
);

create index if not exists company_places_company on public.company_places (company_id) where status = 'active';

-- keep companies.updated_at fresh
create or replace function public.companies_touch() returns trigger
language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
drop trigger if exists companies_touch on public.companies;
create trigger companies_touch before update on public.companies
  for each row execute function public.companies_touch();

-- RLS on: backend (service role) only for now; portal policies come with the portal tasks
alter table public.companies        enable row level security;
alter table public.company_packages enable row level security;
alter table public.company_places   enable row level security;

commit;
