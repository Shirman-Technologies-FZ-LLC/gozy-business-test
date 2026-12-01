-- ============================================================
-- GOZY — Address fix (13 Oct 2026) — run ONCE in the Supabase SQL editor
-- BEFORE the code goes live. Safe to re-run.
-- New table customer_pins: every pin / map link / list choice / Google result
-- the customer really sent or got, kept 3 days. The booking uses THESE exact
-- numbers, never numbers the AI typed (A12, A19).
-- ============================================================

create table if not exists public.customer_pins (
  id          bigserial primary key,
  phone       text not null,
  lat         double precision not null,
  lng         double precision not null,
  label       text,
  source      text not null check (source in ('pin', 'link', 'choice', 'search', 'resolved')),
  created_at  timestamptz not null default now()
);
create index if not exists customer_pins_phone_time on public.customer_pins (phone, created_at desc);
create index if not exists customer_pins_created on public.customer_pins (created_at);

-- Only the server (service connection) reads and writes it; nobody else.
alter table public.customer_pins enable row level security;
revoke all on public.customer_pins from anon, authenticated;
grant all on public.customer_pins to service_role;
revoke all on sequence public.customer_pins_id_seq from anon, authenticated;
grant usage, select on sequence public.customer_pins_id_seq to service_role;

-- Check (expect one row: customer_pins | 0 or more)
select 'customer_pins' as table_name, count(*) as rows from public.customer_pins;
