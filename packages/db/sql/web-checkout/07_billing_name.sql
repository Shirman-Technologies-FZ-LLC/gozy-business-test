-- gozy · step 7 · one nullable column: the name typed on the card (kept separate from the friendly name)
-- 10 Sep 2026 · additive · safe to run twice
alter table public.subscribers add column if not exists billing_name text;
-- fill from the last payment for members we already have
update public.subscribers s set billing_name = c.name_from_stripe
from (select distinct on (member_ref) member_ref, name_from_stripe from public.checkout_sessions
      where member_ref is not null and name_from_stripe is not null order by member_ref, paid_at desc nulls last) c
where c.member_ref = s.member_ref and s.billing_name is null;
select member_ref, name, billing_name, email from public.subscribers order by created_at;
