-- TEST data only: Gozy team login for the TEST Command Center.
insert into public.ops_people (email, name) values ('ops@gozy.test', 'Gozy Ops (TEST)') on conflict (email) do nothing;
