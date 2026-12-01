-- =====================================================================
-- gozy · website checkout · step 4 · one column for "plan bought early"
-- 9 Sep 2026 · run once in Supabase SQL editor
--
-- Option B (AK): a member whose plan is still running keeps it; the new
-- plan starts the day after it ends. applied_at records when a paid plan
-- was actually put on the member (null = queued, waiting for its date).
-- Additive, safe to run twice.
-- =====================================================================
alter table public.checkout_sessions add column if not exists applied_at timestamptz;

-- CHECK — expect one row
select column_name, data_type from information_schema.columns
where table_schema = 'public' and table_name = 'checkout_sessions' and column_name = 'applied_at';
