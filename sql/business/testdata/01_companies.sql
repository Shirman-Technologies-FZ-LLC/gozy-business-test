-- TEST data only (runs on the TEST server, never on LIVE).
-- ── TEST (run after the above) ─────────────────────────────────
-- Adds sample Telecom Co, then shows the 3 tables. Expect: 1 company,
-- 1 package (1,000 tokens, 3 team + 1 executive, km_pool 20000), 3 places.
with c as (
  insert into public.companies (name, legal_name, emirate, billing_email,
    contact_name, contact_role, contact_email, contact_phone, email_domains, join_code)
  values ('Telecom Co (TEST)', 'Telecom Co LLC', 'Dubai', 'finance@telecom.test',
    'Sara Ahmed', 'HR Manager', 'sara@telecom.test', '+971500000000',
    '{telecom.test}', 'TEST-TELCO')
  on conflict (join_code) do update set name = excluded.name
  returning id
), p as (
  insert into public.company_packages (company_id, base_tokens, team_vehicles, executive_vehicles)
  select id, 1000, 3, 1 from c
  where not exists (select 1 from public.company_packages cp join c on cp.company_id = c.id where cp.status = 'active')
  returning id
)
insert into public.company_places (company_id, kind, label, address_text)
select c.id, v.kind, v.label, v.addr from c,
  (values ('office','HQ Business Bay','Business Bay, Dubai'),
          ('office','Al Barsha site','Al Barsha, Dubai'),
          ('shared','DXB T3 arrivals','Dubai International Airport, Terminal 3')) v(kind,label,addr)
where not exists (select 1 from public.company_places cp where cp.company_id = c.id);
