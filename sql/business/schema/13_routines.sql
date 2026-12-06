-- Gozy Business — 1.22 routines (repeating trips) on WhatsApp.
-- A routine makes one trip per chosen day, 7 days ahead (B4: trips booked 7 days ahead).
-- Codes (B2C rule): routine RS#### → its trips RS####-01, -02 … Safe to run twice.

create table if not exists public.business_routines (
  id           uuid primary key default gen_random_uuid(),
  code         text unique,                         -- RS4821 (random)
  company_id   uuid not null references public.companies(id),
  user_id      uuid not null references public.users(id),      -- who travels
  booked_by_user_id uuid references public.users(id),
  days         int[] not null,                       -- 1 = Mon … 7 = Sun
  pickup_time  time not null,                        -- Dubai time
  pickup       jsonb not null,                       -- place (label, address, lat, lng, emirate, kind, office_id)
  dropoff      jsonb not null,
  vehicle_type text not null default 'team' check (vehicle_type in ('team','executive')),
  status       text not null default 'active' check (status in ('active','paused','ended')),
  seq          int not null default 0,               -- last trip number used (-NN)
  created_at   timestamptz not null default now()
);

create or replace function public.business_routines_set_code() returns trigger language plpgsql as $f$
declare candidate text;
begin
  if new.code is not null then return new; end if;
  loop
    candidate := 'RS' || lpad(floor(random() * 10000)::int::text, 4, '0');
    exit when not exists (select 1 from public.business_routines where code = candidate)
          and not exists (select 1 from public.bookings where group_ref = candidate);
  end loop;
  new.code := candidate;
  return new;
end $f$;
drop trigger if exists business_routines_code on public.business_routines;
create trigger business_routines_code before insert on public.business_routines
  for each row execute function public.business_routines_set_code();

-- one trip per routine per day, ever (a skipped / cancelled day is never made again)
create table if not exists public.business_routine_trips (
  routine_id  uuid not null references public.business_routines(id),
  day         date not null,
  booking_id  uuid references public.bookings(id),
  primary key (routine_id, day)
);
