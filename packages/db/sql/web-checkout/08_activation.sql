-- gozy · website checkout · 08 — WhatsApp activation (11 Sep 2026)
-- Additive only. Run once in the Supabase SQL editor.
-- The customer connects their WhatsApp by sending "Hi gozy, activate <gozy id> · <code>"
-- from their own number (ACTIVATION_MODE=whatsapp). OTP columns stay for ACTIVATION_MODE=otp.
alter table checkout_sessions
  add column if not exists activation_code text,          -- 5 chars, one per payment, single use
  add column if not exists activated_at    timestamptz,   -- when the message arrived and the member was activated
  add column if not exists contact_name    text,          -- "Mr Alishir" — title blended into the name
  add column if not exists marketing_email boolean;       -- email-marketing tick from /welcome
create index if not exists checkout_sessions_activation_idx on checkout_sessions (member_ref, activation_code);
