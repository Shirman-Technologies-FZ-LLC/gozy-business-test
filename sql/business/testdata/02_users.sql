-- TEST data only (runs on the TEST server, never on LIVE).
-- ── TEST ── adds 3 sample users to Telecom Co (TEST), then shows them.
-- Expect: company DCxxx · Sara admin, Nadia executive (executive only + dedicated car),
-- John guest (10 tokens) · Nadia has 1 private place "Home".
do $$ declare c uuid; sara uuid; nadia uuid; john uuid; hq uuid; begin
  select id into c from public.companies where join_code = 'TEST-TELCO';
  if exists (select 1 from public.users where company_id = c) then return; end if;
  select id into hq from public.company_places where company_id = c and label = 'HQ Business Bay';
  insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, work_email, base_office_id, status, invited_via)
    values (c, 'admin', 'Sara', 'Ahmed (TEST)', 'female', '+971500000001', 'sara@telecom.test', hq, 'active', 'list') returning id into sara;
  insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, work_email, base_office_id, status, invited_via, invited_by_user_id)
    values (c, 'executive', 'Nadia', 'Khan (TEST)', 'female', '+971500000002', 'nadia@telecom.test', hq, 'active', 'list', sara) returning id into nadia;
  insert into public.users (company_id, role, given_name, family_name, gender, whatsapp, status, invited_via, invited_by_user_id)
    values (c, 'guest', 'John', 'Visitor (TEST)', 'male', '+971500000003', 'active', 'trip', sara) returning id into john;
  update public.access_profiles set vehicle_type = 'executive_only', dedicated_car = true where user_id = nadia;
  insert into public.guest_grants (user_id, company_id, token_limit, valid_to, granted_by_user_id)
    values (john, c, 10, current_date + 3, sara);
  insert into public.user_places (user_id, label, address_text) values (nadia, 'Home', 'Dubai Marina, Dubai');
end $$;

-- test users made by an earlier 02 version: fill gender
update public.users set gender = case whatsapp when '+971500000003' then 'male' else 'female' end
 where gender is null and whatsapp in ('+971500000001','+971500000002','+971500000003');
