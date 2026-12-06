-- Minimal B2C tables the Business migrations reference (for fast, strict Business-only test databases).
create table if not exists public.subscribers (id uuid primary key default gen_random_uuid(), name text, phone text unique);
create table if not exists public.drivers (id uuid primary key default gen_random_uuid(), name text, phone text unique, status text);
create table if not exists public.bookings (id uuid primary key default gen_random_uuid(), subscriber_id uuid not null references public.subscribers(id),
  scheduled_for timestamp, booking_ref text, status text);
create table if not exists public.recurring_bookings (id uuid primary key default gen_random_uuid(), subscriber_id uuid not null references public.subscribers(id));
