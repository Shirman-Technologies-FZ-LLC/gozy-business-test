-- ============================================================
-- GOZY — Build 24b fix 3 — ➖ Remove stop (11 Oct 2026)
-- Run ONCE in the Supabase SQL editor BEFORE the code goes live. Safe to re-run.
-- Only widens one check: journey_changes.kind may now also be 'remove'.
-- ============================================================

alter table public.journey_changes drop constraint if exists journey_changes_kind_check;
alter table public.journey_changes add constraint journey_changes_kind_check
  check (kind in ('address', 'stop', 'remove'));

-- Checks
-- 1. the new rule is there (expect one row ending in 'remove'::text]))
select pg_get_constraintdef(oid) as kind_rule
  from pg_constraint where conrelid = 'public.journey_changes'::regclass and conname = 'journey_changes_kind_check';
-- 2. other tables that point at stops (expect 0 rows — a removed stop's row is deleted)
select conrelid::regclass as table_pointing_at_stops, conname
  from pg_constraint where confrelid = 'public.stops'::regclass and contype = 'f';
