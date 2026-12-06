-- Gozy Business — 1.25 team trip (several colleagues in one car) · 1.26 many cars at once.
-- Everyone on a team trip gets the trip messages. Safe to run twice.
create table if not exists public.business_trip_people (
  booking_id  uuid not null references public.bookings(id),
  user_id     uuid not null references public.users(id),
  primary key (booking_id, user_id)
);
