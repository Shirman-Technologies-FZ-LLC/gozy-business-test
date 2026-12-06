-- Gozy Business — Build plan 1.3 — activation (one process for every scenario)
-- Run once in Supabase gozy-business-test. Safe to re-run.
-- Process: company QR → "Hi Gozy, activate · DC950" → work email (on the list or the company domain)
--          → 6-digit code to that email → Verified ✅ → questions only for what is missing
--          (name, gender, base office) → profile card + tips.

create table if not exists public.business_activations (
  id               uuid primary key default gen_random_uuid(),
  phone            text not null,                    -- digits, e.g. 971501234567
  company_id       uuid not null references public.companies(id),
  user_id          uuid references public.users(id), -- set once the email is known
  step             text not null default 'email'
                   check (step in ('email','code','name','gender','office','done','stopped')),
  email            text,
  code_hash        text,                             -- sha256 of the 6-digit code
  code_expires_at  timestamptz,
  wrong_tries      int not null default 0,
  locked_until     timestamptz,                      -- after 3 wrong codes
  test_code        text,                             -- TEST only: the code, when no email sender is set up
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  done_at          timestamptz
);
create index if not exists business_activations_open on public.business_activations (phone) where step not in ('done','stopped');
alter table public.business_activations enable row level security;   -- backend only

-- new people (company QR, no list) are created before their name is known
alter table public.users alter column given_name drop not null;
