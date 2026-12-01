-- ============================================================
-- GOZY — P2.2 CUSTOMER CLUSTERS   (31 Oct 2026)
-- File: packages/db/sql/commute/03_p2_customer_clusters.sql
-- Run once in the Supabase SQL editor. Safe to run twice.
--
-- Each customer gets a home cluster and a work cluster from the places they
-- saved (Home / Office). Done by the database itself, so EVERY way a place is
-- saved (WhatsApp, website, ops in Supabase) fills it — no code path can miss it.
--   1. address text, part by part ("Dubai Investment Park First") → gozy_zone_aliases
--   2. else the nearest zone centre within 3 km of the pin
--   3. else empty (outside Dubai, or nothing within 3 km) — the P2.5 nightly check tells ops
-- Ops can set a cluster by hand: cluster_set_by = 'ops' → never overwritten.
-- A failure inside never blocks a save: errors are swallowed, the place is saved as today.
-- Uses the tables loaded on 4 Sep: gozy_clusters, gozy_zones, gozy_zone_aliases.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- ── 1. columns on the customer ─────────────────────────────
alter table subscribers add column if not exists home_zone_id        integer;
alter table subscribers add column if not exists home_cluster_id     integer;
alter table subscribers add column if not exists work_zone_id        integer;
alter table subscribers add column if not exists work_cluster_id     integer;
alter table subscribers add column if not exists cluster_set_by      text not null default 'auto';   -- auto | ops
alter table subscribers add column if not exists clusters_updated_at timestamptz;
create index if not exists subscribers_home_cluster_idx on subscribers (home_cluster_id);
create index if not exists subscribers_work_cluster_idx on subscribers (work_cluster_id);

-- ── 2. one point → zone + cluster ──────────────────────────
create or replace function gozy_zone_for_point(p_address text, p_lat numeric, p_lng numeric)
returns table (zone_id integer, cluster_id integer, how text)
language plpgsql stable as $$
declare
  part text;
  n    text;
begin
  -- not Dubai → no cluster (a Sharjah pin must not land in Al Nahda)
  if p_address is not null and gozy_norm_area(p_address) ~ '(sharjah|ajman|abu dhabi|al ain|ras al khaimah|fujairah|umm al quwain)' then
    return;
  end if;
  -- 2a. the address, one comma / dash part at a time (the Google area name is one of them)
  if p_address is not null then
    foreach part in array regexp_split_to_array(p_address, '\s*(,|\s-\s)\s*') loop
      n := gozy_norm_area(part);
      if n is null or length(n) < 3 or n in ('dubai','united arab emirates','uae') then continue; end if;
      return query
        select a.zone_id, a.cluster_id, 'name:' || part
        from gozy_zone_aliases a
        where a.alias = n or gozy_norm_area(coalesce(a.alias_shown, '')) = n
        order by (a.zone_id is null), length(a.alias) desc
        limit 1;
      if found then return; end if;
    end loop;
  end if;
  -- 2b. nearest zone centre within 3 km of the pin
  if p_lat is not null and p_lng is not null then
    return query
      select z.zone_id, z.cluster_id, 'near:' || z.zone_name
      from gozy_zones z
      where z.lat is not null and z.lng is not null and coalesce(z.active, true)
        and abs(z.lat - p_lat) < 0.03 and abs(z.lng - p_lng) < 0.03
      order by ((z.lat - p_lat) * 111.0) ^ 2 + ((z.lng - p_lng) * 100.6) ^ 2
      limit 1;
    if found then return; end if;
  end if;
  return;
end $$;

-- ── 3. one customer → home + work clusters ─────────────────
create or replace function gozy_set_subscriber_clusters(p_subscriber uuid)
returns void language plpgsql as $$
declare
  h record; w record;
  hz_zone integer; hz_cl integer; wz_zone integer; wz_cl integer;
begin
  if p_subscriber is null then return; end if;
  if exists (select 1 from subscribers s where s.id = p_subscriber and s.cluster_set_by = 'ops') then return; end if;

  select p.address_text, p.lat, p.lng into h from subscriber_places p
   where p.subscriber_id = p_subscriber
     and (lower(p.place_type) = 'home'
          or regexp_replace(lower(p.label), '^(my|the|our)\s+', '') in ('home','house','home address','my home'))
   order by (lower(p.place_type) = 'home') desc, p.last_used_at desc nulls last limit 1;

  select p.address_text, p.lat, p.lng into w from subscriber_places p
   where p.subscriber_id = p_subscriber
     and (lower(p.place_type) in ('office','work')
          or regexp_replace(lower(p.label), '^(my|the|our)\s+', '') in ('office','work','workplace','work place','office address'))
   order by (lower(p.place_type) in ('office','work')) desc, p.last_used_at desc nulls last limit 1;

  if h.address_text is not null or h.lat is not null then
    select z.zone_id, z.cluster_id into hz_zone, hz_cl from gozy_zone_for_point(h.address_text, h.lat, h.lng) z;
  end if;
  if w.address_text is not null or w.lat is not null then
    select z.zone_id, z.cluster_id into wz_zone, wz_cl from gozy_zone_for_point(w.address_text, w.lat, w.lng) z;
  end if;

  update subscribers s set
    home_zone_id = hz_zone, home_cluster_id = hz_cl,
    work_zone_id = wz_zone, work_cluster_id = wz_cl,
    clusters_updated_at = now()
  where s.id = p_subscriber
    and (s.home_zone_id is distinct from hz_zone or s.home_cluster_id is distinct from hz_cl
         or s.work_zone_id is distinct from wz_zone or s.work_cluster_id is distinct from wz_cl);
exception when others then
  raise warning 'gozy_set_subscriber_clusters(%) skipped: %', p_subscriber, sqlerrm;   -- never blocks a save
end $$;

-- ── 4. trigger: any saved place changes → recompute that customer ──
create or replace function gozy_places_clusters_trg() returns trigger
language plpgsql as $$
begin
  if tg_op in ('INSERT','UPDATE') then perform gozy_set_subscriber_clusters(new.subscriber_id); end if;
  if tg_op in ('DELETE','UPDATE') and (tg_op = 'DELETE' or old.subscriber_id is distinct from new.subscriber_id) then
    perform gozy_set_subscriber_clusters(old.subscriber_id);
  end if;
  return null;
end $$;
drop trigger if exists gozy_places_clusters on subscriber_places;
create trigger gozy_places_clusters
  after insert or update of label, place_type, address_text, lat, lng, subscriber_id or delete on subscriber_places
  for each row execute function gozy_places_clusters_trg();

-- ── 5. fill every existing customer once ───────────────────
select count(*) as customers_filled from (
  select gozy_set_subscriber_clusters(s.id) from subscribers s
  where s.cluster_set_by <> 'ops' and exists (select 1 from subscriber_places p where p.subscriber_id = s.id)
) x;

commit;

-- CHECK (run after): one line per customer
-- select s.name, s.home_cluster_id as home, hc.cluster_name as home_cluster, s.work_cluster_id as work, wc.cluster_name as work_cluster, s.cluster_set_by
--   from subscribers s left join gozy_clusters hc on hc.cluster_id = s.home_cluster_id left join gozy_clusters wc on wc.cluster_id = s.work_cluster_id
--  where s.status = 'active' order by s.name;
-- Ops override example:  update subscribers set home_cluster_id = 15, cluster_set_by = 'ops' where member_ref = 'DR63110-1';
