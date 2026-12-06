-- Gozy Business — Task 1.4 — company_token_ledger, tasks, invoices
-- Run once in Supabase gozy-business-test (SQL editor), after 01–03. Safe to re-run.
-- Ledger rows are never edited or deleted: mistakes are fixed with a 'correction' row.

begin;

-- ── 1. company_token_ledger — every token used ──
create table if not exists public.company_token_ledger (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies(id),
  user_id   uuid references public.users(id),           -- who travelled
  booking_id  uuid references public.bookings(id),         -- the trip
  month       date not null default date_trunc('month', now() at time zone 'Asia/Dubai')::date,
  reason      text not null check (reason in (
                'trip','short_trip','airport','stop','waiting','stay_with_me',
                'no_show','cancel','extra_km','carry_over','correction')),
  tokens      numeric(8,1) not null,                       -- 1 · 0.5 · 2 (carry_over / correction can be minus)
  km          numeric(8,1),
  note        text,
  created_by  text not null default 'system' check (created_by in ('system','ops')),
  created_at  timestamptz not null default now()
);
create index if not exists ledger_company_month on public.company_token_ledger (company_id, month);
create index if not exists ledger_booking on public.company_token_ledger (booking_id);

create or replace function public.ledger_no_change() returns trigger language plpgsql as $$
begin
  raise exception 'company_token_ledger rows cannot be changed or deleted — add a correction row';
end $$;
drop trigger if exists ledger_no_change on public.company_token_ledger;
create trigger ledger_no_change before update or delete on public.company_token_ledger
  for each row execute function public.ledger_no_change();

-- ── 2. tasks — task board ──
create table if not exists public.tasks (
  id            uuid primary key default gen_random_uuid(),
  code          text unique,                                -- T-48213 (auto, random)
  company_id    uuid not null references public.companies(id),
  requested_by_user_id  uuid references public.users(id),
  channel       text not null check (channel in ('whatsapp','email','portal')),
  title         text not null,
  status        text not null default 'communication' check (status in (
                  'communication','confirmed','pick_up','drop_off','completed','cancelled')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists tasks_company on public.tasks (company_id, status);

create or replace function public.tasks_set_code() returns trigger language plpgsql as $$
declare candidate text;
begin
  if new.code is null then
    loop
      candidate := 'T-' || lpad(floor(random() * 100000)::int::text, 5, '0');
      exit when not exists (select 1 from public.tasks where code = candidate);
    end loop;
    new.code := candidate;
  end if;
  return new;
end $$;
drop trigger if exists tasks_set_code on public.tasks;
create trigger tasks_set_code before insert on public.tasks
  for each row execute function public.tasks_set_code();

-- status only moves forward; cancelled possible until completed; completed/cancelled are final
create or replace function public.tasks_status_forward() returns trigger language plpgsql as $$
declare
  ord constant text[] := array['communication','confirmed','pick_up','drop_off','completed'];
begin
  new.updated_at := now();
  if new.status = old.status then return new; end if;
  if old.status in ('completed','cancelled') then
    raise exception 'Task % is %: status cannot change', old.code, old.status;
  end if;
  if new.status = 'cancelled' then return new; end if;
  if array_position(ord, new.status) < array_position(ord, old.status) then
    raise exception 'Task % status cannot go back from % to %', old.code, old.status, new.status;
  end if;
  return new;
end $$;
drop trigger if exists tasks_status_forward on public.tasks;
create trigger tasks_status_forward before update on public.tasks
  for each row execute function public.tasks_status_forward();

-- ── 3. invoices — month-end, by the 5th ──
create table if not exists public.invoices (
  id                    uuid primary key default gen_random_uuid(),
  invoice_no            text unique,                         -- INV-DC482-2612 (auto)
  company_id            uuid not null references public.companies(id),
  month                 date not null,                       -- 2026-12-01
  base_tokens           numeric(10,1) not null,
  carry_over_in         numeric(10,1) not null default 0,    -- max 10% of base
  used_tokens           numeric(10,1) not null default 0,
  above_normal_tokens   numeric(10,1) not null default 0,    -- up to 20% above base, normal price
  above_high_tokens     numeric(10,1) not null default 0,    -- more than 20% above base, higher price
  token_price_aed       numeric(10,2) not null default 60,
  high_token_price_aed  numeric(10,2),                       -- OPEN: not set in B4 yet
  extra_km              numeric(10,1) not null default 0,
  extra_km_tokens       numeric(10,1) not null default 0,    -- 20 km = 1 token
  amount_aed            numeric(12,2) not null default 0,
  vat_aed               numeric(12,2) not null default 0,
  total_aed             numeric(12,2) not null default 0,
  status                text not null default 'draft' check (status in ('draft','sent','paid')),
  sent_at               timestamptz,
  paid_at               timestamptz,
  created_at            timestamptz not null default now(),
  constraint invoices_one_per_month unique (company_id, month)
);

create or replace function public.invoices_set_no() returns trigger language plpgsql as $$
declare acc text;
begin
  if new.invoice_no is null then
    select account_id into acc from public.companies where id = new.company_id;
    new.invoice_no := 'INV-' || coalesce(acc, 'X') || '-' || to_char(new.month, 'YYMM');
  end if;
  return new;
end $$;
drop trigger if exists invoices_set_no on public.invoices;
create trigger invoices_set_no before insert on public.invoices
  for each row execute function public.invoices_set_no();

-- RLS on: backend (service role) only for now
alter table public.company_token_ledger enable row level security;
alter table public.tasks                enable row level security;
alter table public.invoices             enable row level security;

commit;

-- ── TEST ── Nadia: 1 airport pickup (2 tokens, 32 km) + 1 trip (1 token, 14 km),
-- 1 task moved to confirmed, 1 draft invoice for this month.
do $$ declare c uuid; n uuid; t uuid; m date := date_trunc('month', now() at time zone 'Asia/Dubai')::date; begin
  select id into c from public.companies where join_code = 'TEST-TELCO';
  select id into n from public.users where whatsapp = '+971500000002';
  if exists (select 1 from public.company_token_ledger where company_id = c and note like 'TEST%') then return; end if;
  insert into public.company_token_ledger (company_id, user_id, reason, tokens, km, note) values
    (c, n, 'airport', 2, 32, 'TEST airport pickup DXB T3'),
    (c, n, 'trip',    1, 14, 'TEST HQ → client office');
  insert into public.tasks (company_id, requested_by_user_id, channel, title)
    values (c, n, 'whatsapp', 'TEST airport pickup Mon 9 AM') returning id into t;
  update public.tasks set status = 'confirmed' where id = t;
  insert into public.invoices (company_id, month, base_tokens, used_tokens)
    values (c, m, 1000, 3) on conflict do nothing;
end $$;

select co.account_id,
       (select sum(tokens) from public.company_token_ledger l where l.company_id = co.id) as tokens_used,
       (select sum(km)     from public.company_token_ledger l where l.company_id = co.id) as km_used,
       (select code || ' · ' || status from public.tasks t where t.company_id = co.id order by created_at limit 1) as task,
       (select invoice_no || ' · ' || status from public.invoices i where i.company_id = co.id limit 1) as invoice
from public.companies co
where co.join_code = 'TEST-TELCO';
