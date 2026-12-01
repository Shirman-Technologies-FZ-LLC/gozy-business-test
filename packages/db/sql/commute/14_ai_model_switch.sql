-- ============================================================
-- GOZY — AI model switch (AK, 7 Nov 2026: "change to Sonnet 5")
-- File: packages/db/sql/commute/14_ai_model_switch.sql
--
-- 3 rows in the existing gozy_settings table (B2). Read by apps/api/src/ai/model.ts
-- every 60 s — switching needs no deploy. Starts on TEST for AK's number only.
-- Safe to run twice (never overwrites a value).
-- ============================================================

insert into gozy_settings (key, value, note) values
  ('ai_model',             'claude-sonnet-5', 'AI model when switched on (anything else = Sonnet 4.6)'),
  ('ai_model_scope',       'test',            'off = Sonnet 4.6 for all · test = only ai_model_test_phones · all = everyone'),
  ('ai_model_test_phones', '6580333615',      'WhatsApp numbers (digits), comma-separated, used when ai_model_scope = test')
on conflict (key) do nothing;

select key, value from gozy_settings where key like 'ai_model%' order by key;

-- ── How to switch (takes effect within 1 minute) ────────────
-- Everyone on Sonnet 5:   update gozy_settings set value = 'all',  updated_at = now() where key = 'ai_model_scope';
-- Back to Sonnet 4.6:     update gozy_settings set value = 'off',  updated_at = now() where key = 'ai_model_scope';
-- Test numbers only:      update gozy_settings set value = 'test', updated_at = now() where key = 'ai_model_scope';
-- Add a test number:      update gozy_settings set value = value || ', 9715XXXXXXXX', updated_at = now() where key = 'ai_model_test_phones';
