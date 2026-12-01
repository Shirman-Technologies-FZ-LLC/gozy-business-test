-- ============================================================
-- GOZY COMMUTE — B1 TOKENS   (28 Oct 2026)
-- File: sql/commute/01_tokens.sql
-- Run once in the Supabase SQL editor. Additive only: nothing is
-- dropped or renamed. Safe to run twice (every step is "if not exists").
--
-- What it does
--   1. packages: tokens / seats / plan_key columns; Commute Flex (44 tokens
--      + 880 km) and Gozy Family (88 tokens + 1,760 km, 4 seats) rows. Old packages stay ACTIVE until B4
--      changes the website (/start still posts explorer/signature/premium).
--   2. subscribers.tokens_remaining = the balance. A trigger keeps the old
--      rides_remaining column equal to it, so every old read/write path
--      (Command Center, wait charges) stays correct without code changes.
--   3. token_ledger: every debit / credit.
--   4. token_packs (5, 10), checkout_sessions.kind for top-ups (B4).
--   5. slot_capacity (placeholders), commute_weeks, public_holidays (B2/B3).
--   6. Family columns on subscribers (B5): account_role, owner_id,
--      token_allocation. The family key is the existing gozy_account.
-- ============================================================

-- BEFORE running: these must return 0 rows, otherwise stop and send me the result.
--   select lower(regexp_replace(trim(name),'\s+','_','g')) k, count(*) from packages group by 1 having count(*) > 1;
-- And note which triggers already exist on subscribers (send me the list):
--   select tgname from pg_trigger where tgrelid = 'subscribers'::regclass and not tgisinternal;

begin;
set local lock_timeout = '5s';   -- never queue behind a long transaction and block the API

-- ── 1. packages ──────────────────────────────────────────────
alter table packages add column if not exists tokens   integer;
alter table packages add column if not exists seats    integer not null default 1;
alter table packages add column if not exists plan_key text;

update packages set plan_key = lower(regexp_replace(trim(name), '\s+', '_', 'g')) where plan_key is null;
create unique index if not exists packages_plan_key_uq on packages (plan_key);

-- prices are PLACEHOLDERS (AK sets them later): update packages set price_aed = … where plan_key = …
-- each token comes with 20 km → 44 tokens + 880 km, 88 tokens + 1,760 km
insert into packages (name, rides_per_month, km_per_month, price_aed, is_active, tokens, seats, plan_key)
select 'Commute Flex', 44, 880, 1999, true, 44, 1, 'commute_flex'
where not exists (select 1 from packages where plan_key = 'commute_flex');

insert into packages (name, rides_per_month, km_per_month, price_aed, is_active, tokens, seats, plan_key)
select 'Gozy Family', 88, 1760, 3999, true, 88, 4, 'gozy_family'
where not exists (select 1 from packages where plan_key = 'gozy_family');

-- ── 2. subscribers: tokens ───────────────────────────────────
alter table subscribers add column if not exists tokens_remaining numeric(6,1);
alter table subscribers add column if not exists rides_remaining_old numeric(6,1);   -- backup of the value at conversion
alter table subscribers add column if not exists account_role     text not null default 'owner';   -- owner | member  (B5)
alter table subscribers add column if not exists owner_id         uuid references subscribers(id); -- member → owner  (B5)
alter table subscribers add column if not exists token_allocation numeric(6,1);                    -- tokens the owner gave this member (B5)

-- one-time conversion: 1 ride = 1 token (never negative, never null)
update subscribers
   set rides_remaining_old = coalesce(rides_remaining::numeric, 0),
       tokens_remaining    = greatest(0, coalesce(rides_remaining::numeric, 0)),
       rides_remaining     = greatest(0, coalesce(rides_remaining::numeric, 0))
 where tokens_remaining is null;

-- keep the two columns equal from now on, whichever one the code writes
create or replace function gozy_sync_tokens() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.tokens_remaining is null then new.tokens_remaining := coalesce(new.rides_remaining::numeric, 0); end if;
  elsif new.tokens_remaining is distinct from old.tokens_remaining then
    null;                                                        -- tokens written: rides follows below
  elsif new.rides_remaining is distinct from old.rides_remaining then
    new.tokens_remaining := coalesce(new.rides_remaining::numeric, 0);   -- old path wrote rides: tokens follows
  end if;
  new.tokens_remaining := greatest(0, coalesce(new.tokens_remaining, 0));  -- a balance is never negative
  new.rides_remaining  := new.tokens_remaining;
  return new;
end $$;

drop trigger if exists trg_gozy_sync_tokens on subscribers;
create trigger trg_gozy_sync_tokens
  before insert or update of tokens_remaining, rides_remaining on subscribers
  for each row execute function gozy_sync_tokens();

-- ── 3. token ledger ──────────────────────────────────────────
create table if not exists token_ledger (
  id            uuid primary key default gen_random_uuid(),
  subscriber_id uuid not null references subscribers(id) on delete cascade,
  booking_id    uuid references bookings(id) on delete set null,
  delta         numeric(6,1) not null,            -- negative = debit, positive = credit
  balance_after numeric(6,1),
  reason        text not null,                    -- ride | stop | wait_pickup | wait_stop | cancel | address_change | package | topup | allocation | adjust
  note          text,
  created_by    text not null default 'api',      -- api | ops | stripe | owner
  created_at    timestamptz not null default now()
);
create index if not exists token_ledger_sub_idx on token_ledger (subscriber_id, created_at desc);
create index if not exists token_ledger_booking_idx on token_ledger (booking_id);

-- Every balance change gets a ledger row, including edits made by hand in
-- Supabase or the Command Center. The API marks its own transactions with
-- set_config('gozy.ledger', '1', true) and writes its own row; any other
-- change of tokens_remaining gets an 'adjust' row written by the DB.
create or replace function gozy_ledger_on_adjust() returns trigger
  language plpgsql security definer set search_path = public as $$   -- writes the ledger whoever edits the balance
begin
  if new.tokens_remaining is distinct from old.tokens_remaining
     and coalesce(current_setting('gozy.ledger', true), '') <> '1' then
    insert into token_ledger (subscriber_id, delta, balance_after, reason, note, created_by)
    values (new.id, coalesce(new.tokens_remaining, 0) - coalesce(old.tokens_remaining, 0), new.tokens_remaining,
            'adjust', 'balance edited outside the API', 'db');
  end if;
  return null;
end $$;
drop trigger if exists trg_gozy_ledger_on_adjust on subscribers;
create trigger trg_gozy_ledger_on_adjust
  after update of tokens_remaining, rides_remaining on subscribers
  for each row execute function gozy_ledger_on_adjust();

-- ── 4. top-up packs (B4 uses them) ───────────────────────────
create table if not exists token_packs (
  id        uuid primary key default gen_random_uuid(),
  pack_key  text not null unique,                 -- pack_5 | pack_10
  name      text not null,
  tokens    integer not null,
  km        integer not null default 0,           -- 20 km per token
  price_aed numeric(10,2) not null,               -- PLACEHOLDER, AK sets later
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table token_packs add column if not exists km integer not null default 0;
insert into token_packs (pack_key, name, tokens, km, price_aed)
values ('pack_5', '5 tokens + 100 km', 5, 100, 300), ('pack_10', '10 tokens + 200 km', 10, 200, 550)
on conflict (pack_key) do update set km = excluded.km, name = excluded.name where token_packs.km = 0;   -- prices are never overwritten

alter table checkout_sessions add column if not exists kind text not null default 'package';   -- package | topup
alter table checkout_sessions add column if not exists pack_key text;

-- ── 5. commute tables (B2 / B3 use them) ─────────────────────
-- slot grid: PLACEHOLDERS — ops team overwrites per cluster
create table if not exists slot_capacity (
  id         uuid primary key default gen_random_uuid(),
  cluster_id uuid,                                -- null = default for every cluster
  weekday    smallint,                            -- 1 = Monday … 5 = Friday; null = every weekday
  direction  text not null check (direction in ('morning','evening')),
  slot_time  time not null,                       -- Dubai local time
  capacity   integer not null default 3,
  is_active  boolean not null default true
);
-- one row per cluster/weekday/direction/slot; null cluster/weekday count as one value
-- (works on every Postgres version — no "nulls not distinct")
create unique index if not exists slot_capacity_uq on slot_capacity
  (coalesce(cluster_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(weekday, 0), direction, slot_time);
insert into slot_capacity (cluster_id, weekday, direction, slot_time, capacity)
select null, null, d.direction, d.t, 3
  from (select 'morning' as direction, unnest(array['06:30','07:00','07:30','08:00','08:30','09:00','09:30','10:00']::time[]) as t
        union all
        select 'evening', unnest(array['16:00','16:30','17:00','17:30','18:00','18:30','19:00','19:30']::time[])) d
 where not exists (select 1 from slot_capacity x
                    where x.cluster_id is null and x.weekday is null and x.direction = d.direction and x.slot_time = d.t);

create table if not exists commute_weeks (
  id            uuid primary key default gen_random_uuid(),
  subscriber_id uuid not null references subscribers(id),
  group_ref     text,                             -- schedule_groups.group_ref of the commute
  week_start    date not null,                    -- the Monday
  status        text not null default 'proposed', -- proposed | confirmed | auto | none
  rows          jsonb not null default '[]',      -- [{day:'2026-11-10', morning:'07:30', evening:'18:00', skipped:false, stops:[...]}]
  tokens_needed numeric(6,1),
  card_sent_at  timestamptz,
  confirmed_at  timestamptz,
  confirmed_by  text,                             -- customer | auto | ops
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (subscriber_id, week_start)
);

create table if not exists public_holidays (
  day   date primary key,
  name  text not null
);
-- UAE 2026 (check and adjust; moon-dependent dates are the announced ones)
insert into public_holidays (day, name) values
  ('2026-12-02', 'UAE National Day'), ('2026-12-03', 'UAE National Day'),
  ('2027-01-01', 'New Year''s Day')
on conflict do nothing;

-- ── 6. RLS — locked: only the API (database owner role) reads/writes these.
-- No policy for "authenticated" on purpose: drivers log in with that role too,
-- and must not read customers' balances. Command Center read access comes
-- with B6, with an ops-only policy.
alter table token_ledger    enable row level security;
alter table token_packs     enable row level security;
alter table slot_capacity   enable row level security;
alter table commute_weeks   enable row level security;
alter table public_holidays enable row level security;

commit;

-- ── CHECK (run after) ────────────────────────────────────────
-- select plan_key, name, tokens, seats, price_aed, is_active from packages order by is_active desc, tokens;
-- select member_ref, name, rides_remaining, tokens_remaining, rides_remaining_old from subscribers order by member_ref;
-- select direction, slot_time, capacity from slot_capacity order by direction, slot_time;
