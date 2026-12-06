-- Gozy Business — Task 1.5 — Business fields on bookings (trips) and recurring_bookings (routines)
-- Run once in Supabase gozy-business-test (SQL editor), after 01–04. Safe to re-run.
-- Only adds fields. Existing B2C trips and routines are not changed.
-- Trip codes stay the B2C ones (A#### on-demand · RS####-NN routine · S####-NN schedule).

begin;

-- ── 1. bookings (1 car, 1 trip) ──
alter table public.bookings add column if not exists company_id            uuid references public.companies(id);
alter table public.bookings add column if not exists user_id             uuid references public.users(id);   -- who travels
alter table public.bookings add column if not exists booked_by_user_id             uuid references public.users(id);   -- who booked
alter table public.bookings add column if not exists task_id               uuid references public.tasks(id);    -- empty = own trip
alter table public.bookings add column if not exists team_ref              text;                                -- same for all cars of 1 team trip
alter table public.bookings add column if not exists is_come               boolean not null default false;      -- "come" trip, destination later
alter table public.bookings add column if not exists vehicle_type          text;                                -- team / executive (asked)
alter table public.bookings add column if not exists vehicle_id            uuid references public.vehicles(id); -- car used
alter table public.bookings add column if not exists outside_access        boolean not null default false;
alter table public.bookings add column if not exists outside_access_reason text;

-- B2C trips have a subscriber; Business trips have company + person instead
alter table public.bookings alter column subscriber_id drop not null;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'bookings_vehicle_type_check') then
    alter table public.bookings add constraint bookings_vehicle_type_check
      check (vehicle_type is null or vehicle_type in ('team','executive'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'bookings_owner_check') then
    alter table public.bookings add constraint bookings_owner_check
      check (subscriber_id is not null or (company_id is not null and user_id is not null));
  end if;
end $$;

create index if not exists bookings_company on public.bookings (company_id, scheduled_for) where company_id is not null;
create index if not exists bookings_user  on public.bookings (user_id) where user_id is not null;
create index if not exists bookings_task    on public.bookings (task_id) where task_id is not null;
create index if not exists bookings_team    on public.bookings (team_ref) where team_ref is not null;

-- ── 2. recurring_bookings (routines) ──
alter table public.recurring_bookings add column if not exists company_id   uuid references public.companies(id);
alter table public.recurring_bookings add column if not exists user_id    uuid references public.users(id);
alter table public.recurring_bookings add column if not exists booked_by_user_id    uuid references public.users(id);
alter table public.recurring_bookings add column if not exists vehicle_type text;
alter table public.recurring_bookings alter column subscriber_id drop not null;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'recurring_vehicle_type_check') then
    alter table public.recurring_bookings add constraint recurring_vehicle_type_check
      check (vehicle_type is null or vehicle_type in ('team','executive'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'recurring_owner_check') then
    alter table public.recurring_bookings add constraint recurring_owner_check
      check (subscriber_id is not null or (company_id is not null and user_id is not null));
  end if;
end $$;

create index if not exists recurring_company on public.recurring_bookings (company_id) where company_id is not null;

commit;

-- ── TEST ── (no test trip is created, so no WhatsApp or driver message is sent)
-- Expect 17 rows: 10 new bookings fields + 4 new recurring_bookings fields,
-- subscriber_id on both (is_nullable = YES) and how booking_ref is made (unchanged B2C rule).
select table_name, column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public'
  and ((table_name = 'bookings' and column_name in ('company_id','user_id','booked_by_user_id','task_id','team_ref',
        'is_come','vehicle_type','vehicle_id','outside_access','outside_access_reason','subscriber_id'))
    or (table_name = 'recurring_bookings' and column_name in ('company_id','user_id','booked_by_user_id','vehicle_type','subscriber_id')))
union all
select 'bookings', 'booking_ref (rule)', coalesce(column_default, 'set by trigger'), is_nullable
from information_schema.columns
where table_schema = 'public' and table_name = 'bookings' and column_name = 'booking_ref'
order by 1, 2;
