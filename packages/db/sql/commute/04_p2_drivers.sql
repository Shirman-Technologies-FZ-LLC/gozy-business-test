-- ============================================================
-- GOZY — P2.3 DRIVERS: base cluster + days off   (31 Oct 2026)
-- File: packages/db/sql/commute/04_p2_drivers.sql
-- Run once in the Supabase SQL editor. Safe to run twice. Additive only.
--
-- 1. drivers.base_cluster_id  — where the driver starts his morning and ends
--    his evening (ops set it; the planner uses it for his first / last ride).
-- 2. driver_days_off          — dates he does not work (one day, a range, or
--    a weekly day off). The planner skips him; his rides go to the backups.
-- 3. gozy_driver_is_off(driver, date) — one question the planner asks.
-- Ops edit both in Supabase now, Command Center later (RLS: is_ops()).
-- ============================================================

begin;
set local lock_timeout = '5s';

-- ── 1. base cluster on the driver ──────────────────────────
alter table drivers add column if not exists base_cluster_id   integer;
alter table drivers add column if not exists base_cluster_name text;     -- filled from gozy_clusters, for the team

create or replace function gozy_driver_base_trg() returns trigger
language plpgsql as $$
begin
  new.base_cluster_name := (select cluster_name from gozy_clusters where cluster_id = new.base_cluster_id);
  return new;
exception when others then
  return new;
end $$;
drop trigger if exists gozy_driver_base on drivers;
create trigger gozy_driver_base
  before insert or update of base_cluster_id on drivers
  for each row execute function gozy_driver_base_trg();

-- ── 2. days off ────────────────────────────────────────────
create table if not exists driver_days_off (
  id          uuid primary key default gen_random_uuid(),
  driver_id   uuid not null references drivers(id) on delete cascade,
  date_from   date,                 -- one day: date_from = date_to
  date_to     date,
  weekday     smallint,             -- weekly day off: 0 = Sunday … 6 = Saturday (date_from/date_to empty)
  note        text,                 -- "holiday", "sick", "weekly off"
  created_by  text not null default 'ops',
  created_at  timestamptz not null default now(),
  constraint driver_days_off_shape check (
    (weekday is null and date_from is not null and date_to is not null and date_to >= date_from)
    or (weekday between 0 and 6 and date_from is null and date_to is null)
  )
);
create index if not exists driver_days_off_driver_idx on driver_days_off (driver_id, date_from, date_to);

-- ── 3. is this driver off on this date? ────────────────────
create or replace function gozy_driver_is_off(p_driver uuid, p_date date) returns boolean
language sql stable as $$
  select exists (
    select 1 from driver_days_off d
    where d.driver_id = p_driver
      and ((d.weekday is null and p_date between d.date_from and d.date_to)
           or (d.weekday is not null and d.weekday = extract(dow from p_date)::int))
  )
$$;

-- ── 4. who can read / edit (ops only; the API as owner always can) ──
alter table driver_days_off enable row level security;
do $$ begin
  if exists (select 1 from pg_proc where proname = 'is_ops') then
    if not exists (select 1 from pg_policies where schemaname='public' and tablename='driver_days_off' and policyname='ops_all') then
      create policy ops_all on driver_days_off for all to authenticated using (is_ops()) with check (is_ops());
    end if;
  end if;
end $$;

commit;

-- CHECK (run after)
-- select name, base_cluster_id, base_cluster_name from drivers where status = 'active' order by name;
-- Set a base:      update drivers set base_cluster_id = 15 where name ilike 'Imran%';
-- One day off:     insert into driver_days_off (driver_id, date_from, date_to, note) values ('<driver id>', '2026-11-06', '2026-11-06', 'day off');
-- Weekly off:      insert into driver_days_off (driver_id, weekday, note) values ('<driver id>', 0, 'Sundays');
-- Ask:             select gozy_driver_is_off('<driver id>', '2026-11-06');
