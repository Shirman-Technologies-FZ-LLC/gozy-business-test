-- Gozy Business 0.2 — trips the Gozy brain books for a company user carry company_id + user_id.
-- The brain books with its customer record id; for company users that id IS users.id (business/engineRecord.ts).
-- Safe to run twice. B2C rows (no matching user) are not touched.
create or replace function public.business_fill_trip_owner() returns trigger language plpgsql as $f$
declare u record;
begin
  if new.company_id is null and new.subscriber_id is not null then
    select id, company_id into u from public.users where id = new.subscriber_id;
    if found then
      new.company_id := u.company_id;
      new.user_id := coalesce(new.user_id, u.id);
      new.booked_by_user_id := coalesce(new.booked_by_user_id, u.id);
    end if;
  end if;
  return new;
end $f$;
drop trigger if exists business_fill_trip_owner on public.bookings;
create trigger business_fill_trip_owner before insert on public.bookings
  for each row execute function public.business_fill_trip_owner();
