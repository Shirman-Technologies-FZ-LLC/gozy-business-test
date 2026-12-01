-- =====================================================================
-- gozy · website checkout · step 2 of 3 · PACKAGES
-- 9 Sep 2026 · run once in Supabase SQL editor
--
-- Sets the three plans to the confirmed website values (AK, 9 Sep):
--   Explorer   20 trips ·   400 km · AED 1,499
--   Signature  40 trips ·   800 km · AED 2,599
--   Premium    80 trips · 2,000 km · AED 5,499
-- Only these three rows change (matched by name, case-insensitive).
-- Existing subscribers keep their current rides_remaining / km_remaining;
-- only NEW plans bought on the website use these numbers.
-- =====================================================================

-- BEFORE
select name, price_aed, rides_per_month, km_per_month, is_active from public.packages order by price_aed;

begin;
update public.packages set rides_per_month = 20,  km_per_month = 400,  price_aed = 1499 where lower(name) = 'explorer';
update public.packages set rides_per_month = 40,  km_per_month = 800,  price_aed = 2599 where lower(name) = 'signature';
update public.packages set rides_per_month = 80,  km_per_month = 2000, price_aed = 5499 where lower(name) = 'premium';
commit;

-- AFTER — expect exactly the three lines above
select name, price_aed, rides_per_month, km_per_month, is_active from public.packages order by price_aed;
