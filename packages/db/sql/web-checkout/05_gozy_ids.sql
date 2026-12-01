-- =====================================================================
-- gozy · gozy IDs · step 5 · ADDITIVE + generator change
-- 10 Sep 2026 · run once in Supabase SQL editor (project gozy-prod)
--
-- One number per person for life, in member_ref:  DR83721-1
--   D  city   (D Dubai · A Abu Dhabi · S Sharjah)
--   R  type   (R resident · C company · T tourist)
--   83721     account — 5 random digits, never sequential
--   -1        person on the account (1 = holder, 2… = family / staff)
--
-- • gozy_accounts: registry so a number is never handed out twice
-- • subscribers: member_ref keeps its name, gets the new format for NEW rows
--   (existing U#### rows are renumbered by 06_backfill_gozy_ids.sql)
--   + gozy_account, gozy_member, customer_type (nullable)
-- • prospects / checkout_sessions: member_ref + gozy_account (nullable)
-- • trigger trg_assign_member_ref stays; gozy_random_member_ref() now
--   produces the new format and reserves the account in the registry.
-- Changes no data. Safe to run twice.
-- =====================================================================
begin;

create table if not exists public.gozy_accounts (
  account     text primary key,
  city        text not null,
  type        text not null,
  source      text not null,
  created_at  timestamptz default now(),
  constraint gozy_accounts_fmt check (account ~ '^[A-Z]{2}[0-9]{5}$')
);
alter table public.gozy_accounts enable row level security;
revoke all on public.gozy_accounts from anon, authenticated;

alter table public.subscribers add column if not exists gozy_account  text;
alter table public.subscribers add column if not exists gozy_member   integer;
alter table public.subscribers add column if not exists customer_type text;

alter table public.prospects add column if not exists member_ref   text;
alter table public.prospects add column if not exists gozy_account text;

alter table public.checkout_sessions add column if not exists member_ref text;

-- Reserve a fresh account number (default Dubai resident) in the registry.
create or replace function public.gozy_new_account(p_city text default 'D', p_type text default 'R', p_source text default 'trigger')
returns text language plpgsql as $$
declare cand text; i int;
begin
  for i in 1..50 loop
    cand := p_city || p_type || (10000 + floor(random() * 90000))::int::text;
    begin
      insert into public.gozy_accounts(account, city, type, source) values (cand, p_city, p_type, p_source);
      return cand;
    exception when unique_violation then null; end;
  end loop;
  raise exception 'gozy_new_account: could not reserve a number';
end $$;

-- New format for the existing generator (called by trg_assign_member_ref on insert when member_ref is null)
create or replace function public.gozy_random_member_ref()
returns text language plpgsql as $$
begin
  return public.gozy_new_account('D', 'R', 'trigger') || '-1';
end $$;

-- Trigger: unchanged behaviour (keeps a preset member_ref), plus fills the account columns.
create or replace function public.gozy_assign_member_ref()
returns trigger language plpgsql as $$
begin
  if new.member_ref is null then
    new.member_ref := public.gozy_random_member_ref();
  end if;
  if new.gozy_account is null and new.member_ref ~ '^[A-Z]{2}[0-9]{5}-[0-9]+$' then
    new.gozy_account := split_part(new.member_ref, '-', 1);
    new.gozy_member  := split_part(new.member_ref, '-', 2)::int;
  end if;
  if new.customer_type is null then new.customer_type := 'resident'; end if;
  return new;
end $$;

commit;

-- CHECK — expect: table gozy_accounts, 6 columns, 3 functions, 1 trigger, and a sample like DR48213-1
select 'table' as kind, 'gozy_accounts' as name from pg_tables where schemaname='public' and tablename='gozy_accounts'
union all
select 'column', table_name || '.' || column_name from information_schema.columns
where table_schema='public' and (
  (table_name='subscribers' and column_name in ('gozy_account','gozy_member','customer_type')) or
  (table_name='prospects' and column_name in ('member_ref','gozy_account')) or
  (table_name='checkout_sessions' and column_name='member_ref'))
union all
select 'function', proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and proname in ('gozy_new_account','gozy_random_member_ref','gozy_assign_member_ref')
union all
select 'trigger', tgname from pg_trigger where tgrelid='public.subscribers'::regclass and tgname='trg_assign_member_ref'
order by 1,2;
