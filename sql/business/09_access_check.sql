-- Gozy Business — Build plan 1.2 — access check (journey B3.7.8)
-- Run once in Supabase gozy-business-test. Safe to re-run.
-- ONE check for every channel (WhatsApp, email, portal): is this user allowed this trip?
-- Gozy only follows what the Admin set. Answer: allowed, or not allowed + one short reason.
-- Approval is on hold (B3.8), so there is no "needs approval" answer in phase 1.
--
-- Request (all optional):
--   pickup_at              timestamptz   empty = now
--   trip_type              'work' | 'personal'          (default work)
--   vehicle_type           'team' | 'executive'         (what the user asked for; empty = any)
--   pickup_company_place   true / false                 (empty = not known yet, e.g. "come")
--   dropoff_company_place  true / false                 (empty = not known yet)
--   for_others             true / false
--   many_cars              true / false
--   routine                true / false
--   tokens                 number                       (tokens this trip will use; for guests)

create or replace function public.business_access_check(p_user_id uuid, p_req jsonb default '{}'::jsonb)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  u       record;
  a       record;
  g       record;
  at      timestamptz := coalesce(nullif(p_req->>'pickup_at', '')::timestamptz, now());
  local   timestamp   := (coalesce(nullif(p_req->>'pickup_at', '')::timestamptz, now())) at time zone 'Asia/Dubai';
  dow     int;
  t       time;
  ttype   text := coalesce(nullif(p_req->>'trip_type', ''), 'work');
  vtype   text := nullif(p_req->>'vehicle_type', '');
  used    numeric;
  fmt     text;
  no_admin constant text := ' Please ask your Admin.';
begin
  select us.id, us.role, us.status, us.company_id, c.status as company_status
    into u
    from users us join companies c on c.id = us.company_id
   where us.id = p_user_id;

  if u.id is null or u.status = 'archived' then
    return jsonb_build_object('allowed', false, 'rule', 'unknown_user', 'reason', null);
  end if;
  if u.status = 'blocked' then
    return jsonb_build_object('allowed', false, 'rule', 'blocked', 'reason', null);
  end if;
  if u.status = 'invited' then
    return jsonb_build_object('allowed', false, 'rule', 'not_activated', 'reason', null);
  end if;
  if u.company_status <> 'active' then
    return jsonb_build_object('allowed', false, 'rule', 'company_not_active', 'reason', null);
  end if;

  select * into a from access_profiles where user_id = p_user_id;
  if not found then
    return jsonb_build_object('allowed', false, 'rule', 'no_access_profile', 'reason', 'Your access is not set yet.' || no_admin);
  end if;

  -- guests: dates + tokens
  if u.role = 'guest' then
    select * into g from guest_grants
     where user_id = p_user_id and status = 'active'
       and valid_from <= local::date and (valid_to is null or valid_to >= local::date)
     order by created_at desc limit 1;
    if not found then
      return jsonb_build_object('allowed', false, 'rule', 'guest_dates',
                                'reason', 'Your guest access is not active on this day. Please ask your host.');
    end if;
    if g.token_limit is not null then
      select coalesce(sum(tokens), 0) into used from company_token_ledger
       where user_id = p_user_id and created_at::date >= g.valid_from;
      if used + coalesce(nullif(p_req->>'tokens', '')::numeric, 1) > g.token_limit then
        return jsonb_build_object('allowed', false, 'rule', 'guest_tokens',
                                  'reason', 'Your trip tokens are used up. Please ask your host.');
      end if;
    end if;
  end if;

  -- trip type
  if ttype = 'personal' and not a.personal_trips then
    return jsonb_build_object('allowed', false, 'rule', 'personal', 'reason', 'Personal trips are not in your access.' || no_admin);
  end if;
  if ttype = 'work' and not a.work_trips then
    return jsonb_build_object('allowed', false, 'rule', 'work', 'reason', 'Work trips are not in your access.' || no_admin);
  end if;

  -- day of the week (1 = Mon … 7 = Sun, Dubai time)
  dow := extract(isodow from local)::int;
  if not (dow = any (a.days)) then
    return jsonb_build_object('allowed', false, 'rule', 'day',
                              'reason', 'Trips on ' || trim(to_char(local, 'Day')) || ' are not in your access.' || no_admin);
  end if;

  -- hours (empty = 24/7; from > to means overnight, e.g. 8 PM – 6 AM)
  if a.hours_from is not null and a.hours_to is not null then
    t := local::time;
    if (a.hours_from <= a.hours_to and (t < a.hours_from or t > a.hours_to))
       or (a.hours_from > a.hours_to and t > a.hours_to and t < a.hours_from) then
      if t > a.hours_to and (a.hours_from <= a.hours_to) then
        fmt := 'Trips after ' || ltrim(to_char(a.hours_to, case when extract(minute from a.hours_to) = 0 then 'HH12 AM' else 'HH12:MI AM' end), '0');
      else
        fmt := 'Trips before ' || ltrim(to_char(a.hours_from, case when extract(minute from a.hours_from) = 0 then 'HH12 AM' else 'HH12:MI AM' end), '0');
      end if;
      return jsonb_build_object('allowed', false, 'rule', 'hours', 'reason', fmt || ' are not in your access.' || no_admin);
    end if;
  end if;

  -- car type
  if vtype = 'executive' and a.vehicle_type = 'team_only' then
    return jsonb_build_object('allowed', false, 'rule', 'vehicle_executive', 'reason', 'Executive cars are not in your access.' || no_admin);
  end if;
  if vtype = 'team' and a.vehicle_type = 'executive_only' then
    return jsonb_build_object('allowed', false, 'rule', 'vehicle_team', 'reason', 'Team cars are not in your access.' || no_admin);
  end if;

  -- places (only when known: a "come" trip is checked again when the destination is set)
  if a.places_scope = 'company_places'
     and ((p_req->>'pickup_company_place') = 'false' or (p_req->>'dropoff_company_place') = 'false') then
    return jsonb_build_object('allowed', false, 'rule', 'places', 'reason', 'Trips outside company places are not in your access.' || no_admin);
  end if;

  -- what kind of booking
  if coalesce((p_req->>'for_others')::boolean, false) and not a.book_for_others then
    return jsonb_build_object('allowed', false, 'rule', 'for_others', 'reason', 'Booking for others is not in your access.' || no_admin);
  end if;
  if coalesce((p_req->>'many_cars')::boolean, false) and not a.many_cars then
    return jsonb_build_object('allowed', false, 'rule', 'many_cars', 'reason', 'Booking many cars at once is not in your access.' || no_admin);
  end if;
  if coalesce((p_req->>'routine')::boolean, false) and not a.routines then
    return jsonb_build_object('allowed', false, 'rule', 'routines', 'reason', 'Routines are not in your access.' || no_admin);
  end if;

  return jsonb_build_object('allowed', true, 'rule', null, 'reason', null);
end $$;

revoke all on function public.business_access_check(uuid, jsonb) from public, anon, authenticated;

-- ── TEST ── the examples from the 1.2 picture (ACME + guest John of the first test company).
-- Ravi is blocked for one moment for line 8 only, then unblocked again in the same run.
drop table if exists pg_temp.access_test;
create temp table access_test (n int, asks text, answer text, reason text);

with r(n, asks, who, req) as (values
  (1, 'Layla: office now',                     'Layla', '{}'::jsonb),
  (2, 'Ravi: office at 11 PM (Tuesday)',       'Ravi',  '{"pickup_at":"2026-12-08T23:00:00+04:00"}'),
  (3, 'Ravi: executive car',                   'Ravi',  '{"pickup_at":"2026-12-08T09:00:00+04:00","vehicle_type":"executive"}'),
  (4, 'Ahmed: to Dubai Mall',                  'Ahmed', '{"pickup_company_place":true,"dropoff_company_place":true}'),
  (5, 'Ahmed: to a home address',              'Ahmed', '{"pickup_company_place":true,"dropoff_company_place":false}'),
  (6, 'Maria: personal trip',                  'Maria', '{"trip_type":"personal"}'),
  (7, 'Maria: book for a colleague',           'Maria', '{"for_others":true}'),
  (9, 'Guest John: trip over his 10 tokens',   'John',  '{"tokens":11}')
)
insert into access_test
select r.n, r.asks,
       case when (j->>'allowed')::boolean then 'allowed' else 'not allowed' end,
       coalesce(j->>'reason', '—')
from r, lateral (select public.business_access_check(
         (select id from public.users where given_name = r.who and status <> 'archived' limit 1), r.req) as j) x;

update public.users set status = 'blocked' where given_name = 'Ravi' and family_name = 'Kumar' and status = 'active';
insert into access_test
select 8, 'Ravi when blocked',
       case when (j->>'allowed')::boolean then 'allowed' else 'not allowed' end,
       coalesce(j->>'reason', '— (' || (j->>'rule') || ')')
from (select public.business_access_check(
        (select id from public.users where given_name = 'Ravi' and family_name = 'Kumar' limit 1), '{}') as j) x;
update public.users set status = 'active' where given_name = 'Ravi' and family_name = 'Kumar' and status = 'blocked';

select * from access_test order by n;
