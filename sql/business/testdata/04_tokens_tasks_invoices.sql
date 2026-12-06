-- TEST data only (runs on the TEST server, never on LIVE).
-- ── TEST ── Nadia: 1 airport pickup (2 tokens, 32 km) + 1 trip (1 token, 14 km),
-- 1 task moved to confirmed, 1 draft invoice for this month.
do $$ declare c uuid; n uuid; t uuid; m date := date_trunc('month', now() at time zone 'Asia/Dubai')::date; begin
  select id into c from public.companies where join_code = 'TEST-TELCO';
  select id into n from public.users where whatsapp = '+971500000002';
  if exists (select 1 from public.company_token_ledger where company_id = c and note like 'TEST%') then return; end if;
  insert into public.company_token_ledger (company_id, user_id, reason, tokens, km, note) values
    (c, n, 'airport', 2, 32, 'TEST airport pickup DXB T3'),
    (c, n, 'trip',    1, 14, 'TEST HQ → client office');
  insert into public.tasks (company_id, requested_by_user_id, channel, title)
    values (c, n, 'whatsapp', 'TEST airport pickup Mon 9 AM') returning id into t;
  update public.tasks set status = 'confirmed' where id = t;
  insert into public.invoices (company_id, month, base_tokens, used_tokens)
    values (c, m, 1000, 3) on conflict do nothing;
end $$;
