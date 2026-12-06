-- TEST data only (runs on the TEST server, never on LIVE).
-- ── TEST ── hub DH01, site DS01 → DH01, Telecom offices get codes + HQ → DS01, 1 test car.
do $$ declare h uuid; s uuid; begin
  select id into h from public.hubs where name = 'Al Quoz hub (TEST)';
  if h is null then
    insert into public.hubs (name, address_text, parking_spots, charging)
      values ('Al Quoz hub (TEST)', 'Al Quoz, Dubai', 10, true) returning id into h;
  end if;
  select id into s from public.sites where name = 'Business Bay site (TEST)';
  if s is null then
    insert into public.sites (name, hub_id, address_text, parking_spots)
      values ('Business Bay site (TEST)', h, 'Business Bay, Dubai', 6) returning id into s;
  end if;
  update public.company_places cp set site_id = s
    from public.companies c
   where c.id = cp.company_id and c.join_code = 'TEST-TELCO' and cp.label = 'HQ Business Bay' and cp.site_id is null;
  insert into public.vehicles (plate, vehicle_type, make_model, color, partner, hub_id, site_id)
    values ('TEST A 12345', 'executive', 'BYD Seal', 'white', 'Test partner', h, s)
    on conflict (plate) do nothing;
end $$;
