-- ============================================================
-- GOZY — P1 MANAGE & CANCEL   (30 Oct 2026)
-- File: packages/db/sql/commute/02_p1_plan_actions.sql
-- Run once in the Supabase SQL editor BEFORE pushing the P1 code.
-- Additive only: one new table. Nothing is changed, dropped or renamed.
-- Safe to run twice.
--
-- plan_actions = a skip / cancel the customer has been ASKED to confirm
-- ([Yes] / [Keep]). The Yes tap (or a typed yes) runs it — the AI never can.
-- Ops actions from the ops API are written here too (created_by = 'ops:<name>'),
-- so every skip / cancel has one row: who, what, which rides, tokens, result.
-- ============================================================

begin;
set local lock_timeout = '5s';

create table if not exists plan_actions (
  id            uuid primary key default gen_random_uuid(),
  subscriber_id uuid not null references subscribers(id) on delete cascade,
  kind          text not null,                     -- skip | cancel_plan | ops_cancel_ride | ops_driver | ops_main_driver | ops_time | ops_no_show | ops_skip | ops_pause | ops_resume
  group_ref     text,                              -- RS#### / S#### when it is about a plan
  booking_ids   uuid[] not null default '{}',      -- rides that exist and will be cancelled
  future        jsonb not null default '[]',       -- rides not created yet: [{template_id, pickup_at, waypoints}]
  charge        numeric(6,1) not null default 0,   -- tokens quoted (customer) / charged (ops)
  status        text not null default 'quoted',    -- quoted | running | done | kept | expired | failed
  created_by    text not null default 'customer',  -- customer | ops:<name>
  summary       text,                              -- the question / message the customer saw
  result        jsonb,                             -- what really happened (read back from the database)
  created_at    timestamptz not null default now(),
  done_at       timestamptz
);
create index if not exists plan_actions_sub_idx on plan_actions (subscriber_id, created_at desc);
create index if not exists plan_actions_open_idx on plan_actions (status) where status in ('quoted','running');

-- Only the API (database owner) reads/writes it. No policy for "authenticated".
alter table plan_actions enable row level security;

commit;

-- CHECK (run after): should return 1 row, 0 actions
-- select count(*) as actions from plan_actions;
