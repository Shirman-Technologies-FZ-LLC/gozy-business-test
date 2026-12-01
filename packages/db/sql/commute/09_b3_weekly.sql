-- ============================================================
-- GOZY — B3 COMMUTE WEEKLY CYCLE: columns + driver confirm rule   (1 Nov 2026)
-- File: packages/db/sql/commute/09_b3_weekly.sql
-- Run once in the Supabase SQL editor BEFORE pushing the B3 code. Safe to run twice. Additive only.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- 1. A commute plan has rides only for the weeks with a green card (this week + next week).
--    The generator creates commute rides up to this day, never further.
alter table schedule_groups add column if not exists rides_through date;
-- one week change at a time per plan (the customer's Confirm and the Sunday 6 PM job never run together)
alter table schedule_groups add column if not exists week_lock_at timestamptz;

-- 2. A plan change "from next week" keeps this week's rides: each weekly ride template gets the days it is valid.
alter table recurring_bookings add column if not exists valid_from date;
alter table recurring_bookings add column if not exists valid_to date;

-- 3. The check-in card on each commute ride.
alter table bookings add column if not exists checkin_card_at timestamptz;   -- the green check-in card was sent
alter table bookings add column if not exists checkin_wamid text;            -- its WhatsApp message id (for the ✅ ❌ 🏁 reaction)
alter table bookings add column if not exists checked_in_at timestamptz;     -- the customer tapped ✅ Check in
alter table bookings add column if not exists checkin_reaction text;         -- the reaction now on the card

-- 4. The week table (made in 01_tokens.sql) gets the card it belongs to.
alter table commute_weeks add column if not exists pending_id uuid;          -- pending_schedules row of the yellow card
alter table commute_weeks add column if not exists green_sent_at timestamptz;
create index if not exists commute_weeks_group_week_idx on commute_weeks (group_ref, week_start);

-- 5. Today's commute plans: their rides already exist (old 14-day rule) — the generator stops at the last one.
update schedule_groups g
   set rides_through = x.last_day
  from (select o.group_ref, max((o.pickup_at at time zone 'Asia/Dubai')::date) as last_day
          from schedule_occurrences o group by o.group_ref) x
 where x.group_ref = g.group_ref and g.label = 'commute' and g.group_type = 'routine'
   and g.status = 'active' and g.rides_through is null;

create index if not exists bookings_checkin_idx on bookings (subscriber_id, scheduled_for) where group_ref is not null;

commit;

-- 6. Drivers confirm only TODAY's and TOMORROW's trips (they still SEE the whole week).
--    The app keeps calling confirm_trip; the old function is kept under a new name and called from the new one.
--    Same name, same arguments, same answers ('not_confirmable' for a later day). Runs only once.
do $$
declare
  f record;
  a record;
  mode text;
begin
  if exists (select 1 from pg_proc where proname = 'confirm_trip_any_day') then
    raise notice 'confirm_trip already wrapped — nothing to do';
    return;
  end if;
  if (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where p.proname = 'confirm_trip' and n.nspname = 'public') <> 1 then
    raise notice 'confirm_trip not found once in public — NOT changed, send this message to Claude';
    return;
  end if;
  select p.oid, pg_get_function_arguments(p.oid) as args, pg_get_function_identity_arguments(p.oid) as idargs,
         pg_get_function_result(p.oid) as res, p.proargnames as names, p.pronargs as n, p.proargtypes::oid[] as types,
         p.prosecdef as secdef, p.proacl as acl, p.proconfig as cfg
    into f
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where p.proname = 'confirm_trip' and n.nspname = 'public';
  if f.n <> 2 or f.res <> 'text' or f.types[0] <> 'uuid'::regtype or f.names is null
     or coalesce(f.names[1], '') not ilike '%booking%' or coalesce(f.names[2], '') = '' then
    raise notice 'confirm_trip has an unexpected shape (%) — NOT changed, send this message to Claude', f.args;
    return;
  end if;
  -- the new function runs exactly like the old one: same security mode, same search_path, same callers
  mode := case when f.secdef then 'security definer' else 'security invoker' end;
  execute 'alter function public.confirm_trip(' || f.idargs || ') rename to confirm_trip_any_day';
  execute format($f$
    create function public.confirm_trip(%s) returns text
    language plpgsql %s %s as $body$
    begin
      -- B3: only today's and tomorrow's trips (Dubai) can be confirmed
      if not exists (select 1 from public.bookings
                      where id = %I
                        and (scheduled_for at time zone 'Asia/Dubai')::date
                            <= (now() at time zone 'Asia/Dubai')::date + 1) then
        return 'not_confirmable';
      end if;
      return public.confirm_trip_any_day(%I, %I);
    end $body$ $f$, f.args, mode,
    coalesce((select 'set search_path = ' || coalesce(nullif(replace(substring(c from 'search_path=(.*)'), '""', ''''''), ''), '''''') from unnest(f.cfg) c where c like 'search_path=%' limit 1), ''),
    f.names[1], f.names[1], f.names[2]);
  -- same callers as before
  if f.acl is not null then
    execute 'revoke all on function public.confirm_trip(' || f.idargs || ') from public';
    -- Supabase also gives new functions to its own roles: take those back too, then give back exactly the old list
    for a in select quote_ident(rolname) as who from pg_roles where rolname in ('anon', 'authenticated', 'service_role') loop
      execute 'revoke all on function public.confirm_trip(' || f.idargs || ') from ' || a.who;
    end loop;
    for a in select distinct case when grantee = 0 then 'public' else quote_ident(pg_get_userbyid(grantee)) end as who
               from aclexplode(f.acl) where privilege_type = 'EXECUTE' loop
      execute 'grant execute on function public.confirm_trip(' || f.idargs || ') to ' || a.who;
    end loop;
  end if;
  -- the old one is reached only through the new one (when the new one runs as its owner)
  if f.secdef then
    execute 'revoke all on function public.confirm_trip_any_day(' || f.idargs || ') from public';
    for a in select distinct quote_ident(pg_get_userbyid(grantee)) as who from aclexplode(coalesce(f.acl, '{}'::aclitem[]))
               where privilege_type = 'EXECUTE' and grantee <> 0 and grantee <> (select proowner from pg_proc where oid = f.oid) loop
      execute 'revoke all on function public.confirm_trip_any_day(' || f.idargs || ') from ' || a.who;
    end loop;
  end if;
  raise notice 'confirm_trip now accepts only today and tomorrow (%)', mode;
end $$;

-- CHECK (run after):
-- select count(*) from information_schema.columns where table_name = 'bookings' and column_name like 'check%';   → 3
-- select group_ref, start_date, rides_through from schedule_groups where label = 'commute' and status = 'active';
-- select proname from pg_proc where proname like 'confirm_trip%';   → confirm_trip, confirm_trip_any_day
--
-- UNDO for step 6 only (if ever needed):
-- drop function public.confirm_trip(uuid, uuid);  alter function public.confirm_trip_any_day(uuid, uuid) rename to confirm_trip;
