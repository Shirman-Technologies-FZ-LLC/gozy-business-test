-- TEST data only (runs on the TEST server, never on LIVE).
-- Sara (first test company Admin) gets a test portal login; a 2nd test company for security checks.
begin;
do $$ declare other uuid; begin
  update public.users set login_id = '00000000-0000-0000-0000-00000000a001'
   where whatsapp = '+971500000001' and login_id is null;
  if not exists (select 1 from public.companies where join_code = 'TEST-OTHER') then
    insert into public.companies (name, emirate, join_code) values ('Other Co (TEST)', 'Dubai', 'TEST-OTHER') returning id into other;
    insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, status)
      values (other, 'admin', 'Omar', 'Other (TEST)', 'male', '+971500000009', 'active');
  end if;
end $$;
commit;
