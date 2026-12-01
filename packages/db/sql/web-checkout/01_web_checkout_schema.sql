-- =====================================================================
-- gozy · website checkout · step 1 of 3 · SCHEMA
-- 9 Sep 2026 · run once in Supabase SQL editor (project gozy-prod)
--
-- ADDITIVE ONLY. This script:
--   • creates 3 new tables: invite_codes, checkout_sessions, webhook_events
--   • adds nullable columns to subscribers (5) and prospects (4)
--   • enables row security on the new tables (no policies = only the
--     API / postgres role can read or write them; app key and ops
--     users get nothing until we add policies on purpose)
-- It never renames, alters or drops anything that exists.
-- Safe to run twice (IF NOT EXISTS everywhere).
-- =====================================================================

begin;

-- ---------------------------------------------------------------
-- 1. invite_codes — founding codes GOZY-F001 … GOZY-F100
-- ---------------------------------------------------------------
create table if not exists public.invite_codes (
  code                 text primary key,
  tier                 text not null default 'founding',
  discount_pct         integer not null default 12,
  status               text not null default 'active',
  used_by              uuid references public.subscribers(id),
  used_at              timestamptz,
  checkout_session_id  uuid,
  notes                text,
  created_at           timestamptz default now(),
  constraint invite_codes_code_upper   check (code = upper(code)),
  constraint invite_codes_tier_chk     check (tier in ('founding','referral')),
  constraint invite_codes_status_chk   check (status in ('active','used','disabled')),
  constraint invite_codes_pct_chk      check (discount_pct between 0 and 100)
);

-- ---------------------------------------------------------------
-- 2. checkout_sessions — one row per visit to /pay
-- ---------------------------------------------------------------
create table if not exists public.checkout_sessions (
  id                     uuid primary key default gen_random_uuid(),
  package_id             uuid not null references public.packages(id),
  plan_key               text not null,
  invite_code            text not null references public.invite_codes(code),
  tier                   text not null default 'founding',
  discount_pct           integer not null default 0,
  amount_list            integer not null,
  amount_final           integer not null,
  currency               text not null default 'AED',
  status                 text not null default 'pending',
  stripe_session_id      text unique,
  stripe_payment_intent  text,
  stripe_customer_id     text,
  stripe_invoice_id      text,
  email                  text,
  name_from_stripe       text,
  paid_at                timestamptz,
  valid_from             date,
  valid_until            date,
  subscriber_id          uuid references public.subscribers(id),
  otp_phone              text,
  otp_attempts           integer not null default 0,
  otp_sent_at            timestamptz,
  zoho_invoice_number    text,
  client_ip              text,
  created_at             timestamptz default now(),
  updated_at             timestamptz default now(),
  constraint checkout_sessions_status_chk check (status in ('pending','paid','verified','expired','refunded')),
  constraint checkout_sessions_plan_chk   check (plan_key in ('explorer','signature','premium')),
  constraint checkout_sessions_amounts_chk check (amount_final >= 0 and amount_final <= amount_list)
);

create index if not exists checkout_sessions_status_idx      on public.checkout_sessions(status);
create index if not exists checkout_sessions_invite_code_idx on public.checkout_sessions(invite_code);
create index if not exists checkout_sessions_created_idx     on public.checkout_sessions(created_at desc);

-- keep updated_at fresh without touching any existing trigger
create or replace function public.web_touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists checkout_sessions_touch on public.checkout_sessions;
create trigger checkout_sessions_touch
  before update on public.checkout_sessions
  for each row execute function public.web_touch_updated_at();

-- ---------------------------------------------------------------
-- 3. webhook_events — Stripe retries can never double-process
-- ---------------------------------------------------------------
create table if not exists public.webhook_events (
  event_id     text primary key,
  source       text not null default 'stripe',
  type         text not null,
  received_at  timestamptz default now()
);

-- ---------------------------------------------------------------
-- 4. subscribers — 5 nullable columns (nothing existing changes)
-- ---------------------------------------------------------------
alter table public.subscribers add column if not exists title               text;
alter table public.subscribers add column if not exists tier                text;
alter table public.subscribers add column if not exists stripe_customer_id  text;
alter table public.subscribers add column if not exists checkout_session_id uuid;
alter table public.subscribers add column if not exists marketing_email_at  timestamp;

-- ---------------------------------------------------------------
-- 5. prospects (waitlist) — 4 nullable columns
-- ---------------------------------------------------------------
alter table public.prospects add column if not exists area           text;
alter table public.prospects add column if not exists preferred_plan text;
alter table public.prospects add column if not exists country_code   text;
alter table public.prospects add column if not exists confirmed_at   timestamp;

-- ---------------------------------------------------------------
-- 6. row security — on, with NO policies.
--    The API connects as postgres (table owner) and is not restricted.
--    The driver-app key (anon) and ops users (authenticated) see nothing.
-- ---------------------------------------------------------------
alter table public.invite_codes      enable row level security;
alter table public.checkout_sessions enable row level security;
alter table public.webhook_events    enable row level security;

revoke all on public.invite_codes      from anon, authenticated;
revoke all on public.checkout_sessions from anon, authenticated;
revoke all on public.webhook_events    from anon, authenticated;

commit;

-- ---------------------------------------------------------------
-- CHECK — you should see: 3 tables with rls = true, 9 new columns
-- ---------------------------------------------------------------
select 'table' as kind, c.relname as name, c.relrowsecurity as rls
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname in ('invite_codes','checkout_sessions','webhook_events')
union all
select 'column', table_name || '.' || column_name, null
from information_schema.columns
where table_schema = 'public'
  and ((table_name = 'subscribers' and column_name in ('title','tier','stripe_customer_id','checkout_session_id','marketing_email_at'))
    or (table_name = 'prospects'   and column_name in ('area','preferred_plan','country_code','confirmed_at')))
order by 1, 2;
