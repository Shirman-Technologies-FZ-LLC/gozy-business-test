-- ============================================================
-- GOZY — B4 WEBSITE   (1 Nov 2026)
-- File: packages/db/sql/commute/11_b4_website.sql
-- Run once in the Supabase SQL editor. Safe to run twice. Adds only — nothing is deleted.
--
-- 1. invite_codes.discounts — a discount PER PACKAGE on one code
--      {"commute_flex": 10, "gozy_family": 15}
--    A package not in the list uses discount_pct (as today). Codes may be 4–12 characters.
-- 2. checkout_sessions — three kinds of payment:
--      package (new member, invite code) · renew (gozy ID typed on /start) · topup (gozy.ai/topup)
--    invite_code may be empty (top-ups; renewals of members who joined without a code).
--    New columns: start_chosen_at (start date picked on /welcome), pack_qty, topup_tokens, topup_km, ops_alerted_at, client_ref.
--    The old check on plan_key (explorer/signature/premium only) is removed.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- ── 1. per-package discount ─────────────────────────────────
alter table invite_codes add column if not exists discounts jsonb;

-- ── 2. checkout sessions ────────────────────────────────────
-- the 1st website build allowed only explorer / signature / premium here; B4 sells
-- commute_flex, gozy_family and the top-up packs (pack_5, pack_10) → the old check goes
alter table checkout_sessions drop constraint if exists checkout_sessions_plan_chk;
alter table checkout_sessions alter column invite_code drop not null;
alter table checkout_sessions add column if not exists kind text not null default 'package';   -- package | renew | topup (SQL 01 added it already)
alter table checkout_sessions add column if not exists pack_key text;                            -- SQL 01 added it already
alter table checkout_sessions add column if not exists pack_qty integer;
alter table checkout_sessions add column if not exists topup_tokens integer;
alter table checkout_sessions add column if not exists topup_km integer;
alter table checkout_sessions add column if not exists start_chosen_at timestamptz;
alter table checkout_sessions add column if not exists ops_alerted_at timestamptz;         -- a paid top-up / renewal that needed ops (told once)
alter table checkout_sessions add column if not exists client_ref text;                    -- the browser that opened it (a refresh reuses its own open payment, never someone else's)
create index if not exists checkout_sessions_subscriber_idx on checkout_sessions (subscriber_id, created_at);

-- gozy ID look-ups on /start and /topup
create index if not exists subscribers_member_ref_idx on subscribers (member_ref);

commit;

-- ── CHECKS (run after) ──────────────────────────────────────
-- A. new columns → 8 rows (invite_code is_nullable = YES)
-- select column_name, is_nullable from information_schema.columns
--  where table_name = 'checkout_sessions' and column_name in ('invite_code','kind','pack_qty','topup_tokens','topup_km','start_chosen_at','ops_alerted_at','client_ref') order by 1;
-- A2. the old plan check is gone → 0 rows
-- select conname from pg_constraint where conname = 'checkout_sessions_plan_chk';
-- A3. old paid packages still waiting to start → check each row with Claude before the push (usually 0 rows)
-- select id, member_ref, plan_key, status, valid_from, created_at from checkout_sessions where status = 'verified' and applied_at is null;
-- B. top-up prices → pack_5 325 · pack_10 600
-- select pack_key, tokens, km, price_aed, is_active from token_packs order by tokens;
-- C. web packages → commute_flex 2960 · gozy_family 5750
-- select plan_key, name, tokens, price_aed, is_active from packages where plan_key in ('commute_flex','gozy_family');

-- ── HOW TO SET A DISCOUNT PER PACKAGE (example, change the numbers) ──
-- update invite_codes set discounts = '{"commute_flex": 10, "gozy_family": 15}'::jsonb where code = 'FOUNDING';
-- a new code, up to 12 letters/digits, many people can use it:
-- insert into invite_codes (code, tier, discount_pct, discounts, status, notes)
-- values ('FOUNDING', 'founding', 10, '{"commute_flex": 10, "gozy_family": 15}'::jsonb, 'active', 'reusable');
