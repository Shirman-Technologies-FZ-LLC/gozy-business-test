-- =====================================================================
-- gozy · read-only health check · after the website schema (9 Sep 2026)
-- Paste in the Supabase SQL editor and Run. Changes nothing.
-- Every row shows an area and a result; anything marked PROBLEM
-- needs a look. Expected: all OK.
-- =====================================================================
with
a as (   -- 1. tables the driver-app key (anon) can reach at all
  select count(*) n from information_schema.role_table_grants
  where grantee = 'anon' and table_schema = 'public'),
b as (   -- 2. policies left wide open (USING true) for anon/authenticated
  select count(*) n from pg_policies
  where schemaname = 'public' and coalesce(qual,'') in ('true','(true)')
    and (roles::text like '%anon%' or roles::text like '%authenticated%' or roles::text like '%public%')),
c as (   -- 3. tables in public with row security OFF
  select string_agg(relname, ', ') names, count(*) n from pg_class cl
  join pg_namespace ns on ns.oid = cl.relnamespace
  where ns.nspname = 'public' and cl.relkind = 'r' and not cl.relrowsecurity),
d as (   -- 4. views that run as owner (bypass row security)
  select count(*) n from pg_views v
  join pg_class cl on cl.relname = v.viewname
  join pg_namespace ns on ns.oid = cl.relnamespace and ns.nspname = v.schemaname
  where v.schemaname = 'public'
    and coalesce(array_to_string(cl.reloptions, ','), '') not like '%security_invoker=true%'),
e as (   -- 5. functions anon may execute
  select count(*) n from information_schema.routine_privileges
  where grantee = 'anon' and specific_schema = 'public' and privilege_type = 'EXECUTE'),
f as (   -- 6. trip data intact
  select (select count(*) from public.bookings) bookings, (select count(*) from public.subscribers) subscribers,
         (select count(*) from public.drivers) drivers),
g as (   -- 7. the three new tables, row security on, anon/authenticated no grants
  select count(*) filter (where cl.relrowsecurity) rls_on,
         count(*) total
  from pg_class cl join pg_namespace ns on ns.oid = cl.relnamespace
  where ns.nspname = 'public' and cl.relname in ('invite_codes','checkout_sessions','webhook_events')),
h as (
  select count(*) n from information_schema.role_table_grants
  where table_schema = 'public' and table_name in ('invite_codes','checkout_sessions','webhook_events')
    and grantee in ('anon','authenticated')),
i as (   -- 8. plans + codes
  select (select count(*) from public.packages where is_active) plans,
         (select count(*) from public.invite_codes where status = 'active') codes)
select '1. tables anon can reach' area, case when a.n = 0 then 'OK · none' else 'PROBLEM · '||a.n end result from a
union all select '2. wide-open policies', case when b.n = 0 then 'OK · none' else 'PROBLEM · '||b.n end from b
union all select '3. tables without row security', case when c.n = 0 then 'OK · none' else 'CHECK · '||c.n||' ('||c.names||')' end from c
union all select '4. views running as owner', case when d.n = 0 then 'OK · none' else 'CHECK · '||d.n end from d
union all select '5. functions anon can execute', 'INFO · '||e.n||' (driver-app functions expected, ~9)' from e
union all select '6. trip data', 'INFO · bookings '||f.bookings||' · subscribers '||f.subscribers||' · drivers '||f.drivers from f
union all select '7. new web tables locked', case when g.total = 3 and g.rls_on = 3 and h.n = 0 then 'OK · 3 tables, rls on, no app/ops access' else 'PROBLEM · tables '||g.total||' rls '||g.rls_on||' grants '||h.n end from g, h
union all select '8. plans and invite codes', case when i.plans = 3 and i.codes = 100 then 'OK · 3 plans · 100 codes' else 'CHECK · plans '||i.plans||' codes '||i.codes end from i;
