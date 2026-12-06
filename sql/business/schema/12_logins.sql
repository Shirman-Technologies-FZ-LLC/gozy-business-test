-- Gozy Business — logins for the portal (Admin), Command Center (Gozy team) and driver app (Driver).
-- One way for everyone: email or phone → 6-digit code (WhatsApp / email; shown on screen on TEST) → session.
-- No passwords stored anywhere. Safe to run twice.

create table if not exists public.ops_people (            -- Gozy team members who use the Command Center
  id          uuid primary key default gen_random_uuid(),
  email       text not null unique,
  name        text not null,
  phone       text,
  status      text not null default 'active' check (status in ('active','archived')),
  created_at  timestamptz not null default now()
);

create table if not exists public.login_codes (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('admin','ops','driver')),
  subject_id  uuid not null,                               -- users.id · ops_people.id · drivers.id
  code_hash   text not null,
  expires_at  timestamptz not null,
  wrong_tries int not null default 0,
  used_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists login_codes_subject on public.login_codes (kind, subject_id, created_at desc);
