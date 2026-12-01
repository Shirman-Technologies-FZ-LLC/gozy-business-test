-- =====================================================================
-- gozy · gozy IDs · step 6 · RENUMBER existing members + waitlist
-- 10 Sep 2026 · run once, AFTER 05_gozy_ids.sql and after the API deploy.
-- Every subscriber still on the old U#### format (and every prospect without
-- a number) gets a Dubai-resident account DR#####-1, earliest joiners first.
-- Same phone in both tables → same number. Safe to run twice.
-- =====================================================================
do $$
declare r record; acct text;
begin
  -- 1. members: old format or empty → new number (oldest first)
  for r in select id, phone from public.subscribers
           where member_ref is null or member_ref !~ '^[A-Z]{2}[0-9]{5}-[0-9]+$'
           order by created_at nulls last, id loop
    select gozy_account into acct from public.prospects where phone = r.phone and gozy_account is not null limit 1;
    if acct is null then acct := public.gozy_new_account('D', 'R', 'backfill'); end if;
    update public.subscribers
       set member_ref = acct || '-1', gozy_account = acct, gozy_member = 1,
           customer_type = coalesce(customer_type, 'resident')
     where id = r.id;
  end loop;

  -- 2. waitlist: reuse a member's account when the phone matches
  for r in select id, phone from public.prospects where member_ref is null order by created_at nulls last, id loop
    select gozy_account into acct from public.subscribers where phone = r.phone and gozy_account is not null limit 1;
    if acct is null then acct := public.gozy_new_account('D', 'R', 'backfill'); end if;
    update public.prospects set member_ref = acct || '-1', gozy_account = acct where id = r.id;
  end loop;
end $$;

-- CHECK
select 'members on old format' as what, count(*) from public.subscribers where member_ref !~ '^[A-Z]{2}[0-9]{5}-[0-9]+$'
union all select 'prospects without number', count(*) from public.prospects where member_ref is null
union all select 'accounts in registry', count(*) from public.gozy_accounts;
select name, phone, member_ref, gozy_account, customer_type, status from public.subscribers order by created_at;
