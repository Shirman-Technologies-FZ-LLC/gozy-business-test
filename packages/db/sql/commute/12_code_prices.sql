-- ============================================================
-- GOZY — special price per package on an invite code   (1 Nov 2026)
-- File: packages/db/sql/commute/12_code_prices.sql
-- Run once in the Supabase SQL editor. Safe to run twice. Adds only.
--
-- invite_codes.prices = a fixed price per package, e.g. {"commute_flex": 2}
--   (whole AED, from 2 up to the normal price). For that package it is used
--   instead of the % discount. Renewals with the gozy ID get it too (same rule
--   as discounts); disabling the code stops it. Normal prices never change.
-- ============================================================
alter table invite_codes add column if not exists prices jsonb;

-- AK's private test code: Commute Flex AED 2, Gozy Family full price, reusable.
insert into invite_codes (code, tier, discount_pct, prices, status, notes)
values ('AKTEST', 'founding', 0, '{"commute_flex": 2}'::jsonb, 'active', 'reusable')
on conflict (code) do update set prices = excluded.prices, discount_pct = 0, status = 'active', notes = 'reusable';

-- CHECK → AKTEST | {"commute_flex": 2} | active
select code, prices, status from invite_codes where code = 'AKTEST';

-- AFTER THE TEST (switch the code off):
-- update invite_codes set status = 'disabled' where code = 'AKTEST';
