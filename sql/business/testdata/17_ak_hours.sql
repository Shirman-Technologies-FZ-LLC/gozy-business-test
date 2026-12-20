-- TEST only (0.3 check): AK's test user is allowed trips 07:00–22:00, so a trip at 11 PM is refused with the reason.
update public.access_profiles set hours_from = '07:00', hours_to = '22:00'
 where user_id in (select id from public.users where regexp_replace(coalesce(whatsapp, ''), '\D', '', 'g') = '6580333615');
