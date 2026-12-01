-- ============================================================
-- GOZY — B2 COMMUTE ONBOARDING: columns + settings   (31 Oct 2026)
-- File: packages/db/sql/commute/08_b2_onboarding.sql
-- Run once in the Supabase SQL editor BEFORE pushing the B2 code. Safe to run twice. Additive only.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- founding members: the first 100 gozy members get the gold seal + the founding line (the number is never shown)
alter table subscribers add column if not exists founding_member boolean not null default false;
-- onboarding clock: when the commute welcome was sent (the "places saved → now your work times" step uses it)
alter table subscribers add column if not exists commute_welcome_at timestamptz;
-- the tip under the FIRST green card only
alter table subscribers add column if not exists commute_tip_sent_at timestamptz;
-- the ONE reminder at 6 PM the day before the package starts (if still no commute plan)
alter table subscribers add column if not exists commute_reminder_sent_at timestamptz;
-- which main driver the last green card showed (a new main driver → the green card is sent again)
alter table subscribers add column if not exists driver_card_sent_for uuid;

-- today's members are founding members (oldest first, max 100)
update subscribers s set founding_member = true
  from (select id from subscribers
         where member_ref is not null and coalesce(phone, '') not like 'pending:%'
           and founding_member = false
         order by created_at
         limit greatest(0, 100 - (select count(*) from subscribers where founding_member))) f
 where s.id = f.id;

insert into gozy_settings (key, value, note) values
  ('founding_limit',        '100', 'How many members get the FOUNDING MEMBER seal and line (first activated)'),
  ('commute_arrive_early_min', '10', 'Recommended morning pickup: the car should reach the office at least this many minutes before work starts')
on conflict (key) do nothing;

create index if not exists pending_schedules_sub_status_idx on pending_schedules (subscriber_id, status);

commit;

-- CHECK (run after):
-- select count(*) filter (where founding_member) as founding, count(*) as members from subscribers where member_ref is not null;
--   → founding = members (while you have fewer than 100 members)
-- select key, value from gozy_settings where key in ('founding_limit','commute_arrive_early_min');   → 2 rows
