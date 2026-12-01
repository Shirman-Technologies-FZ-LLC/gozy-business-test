-- ============================================================
-- GOZY — P2.2 CLUSTER ON EVERY SAVED PLACE   (31 Oct 2026)
-- File: packages/db/sql/commute/03_p2_place_clusters.sql
-- Run once in the Supabase SQL editor. Safe to run twice.
--
-- Every saved place (home, office, school, gym…) gets its zone + cluster.
-- Done by the database itself, so EVERY way a place is saved (WhatsApp,
-- website, ops in Supabase) fills it — no code path can miss it.
--   1. address text, part by part ("Dubai Investment Park First") → gozy_zone_aliases
--   2. else the nearest zone centre within 3 km of the pin
--   3. else empty (outside Dubai, or nothing within 3 km) — the P2.5 nightly check tells ops
-- Ops can set a place's cluster by hand: cluster_set_by = 'ops' → never overwritten.
-- A failure inside never blocks a save: the place is saved as today, cluster empty.
-- Uses the tables loaded on 4 Sep: gozy_clusters, gozy_zones, gozy_zone_aliases.
-- ============================================================

begin;
set local lock_timeout = '5s';

-- ── 1. columns on the saved place ──────────────────────────
alter table subscriber_places add column if not exists zone_id        integer;
alter table subscriber_places add column if not exists cluster_id     integer;
alter table subscriber_places add column if not exists area_name      text;                        -- the zone name the team knows: "JVC"
alter table subscriber_places add column if not exists cluster_name   text;                        -- "Barsha South & Sports City"
alter table subscriber_places add column if not exists cluster_how    text;                        -- name:<area> | near:<zone> | null
alter table subscriber_places add column if not exists cluster_set_by text not null default 'auto';  -- auto | ops
create index if not exists subscriber_places_cluster_idx on subscriber_places (cluster_id);

-- ── 2. one point → zone + cluster ──────────────────────────
create or replace function gozy_zone_for_point(p_address text, p_lat numeric, p_lng numeric)
returns table (zone_id integer, cluster_id integer, how text)
language plpgsql stable as $$
begin
  -- not Dubai → no cluster (a Sharjah pin must not land in Al Nahda)
  if p_address is not null and gozy_norm_area(p_address) ~ '(sharjah|ajman|abu dhabi|al ain|ras al khaimah|fujairah|umm al quwain)' then
    return;
  end if;
  -- 2a. the address, one comma / dash part at a time (the Google area name is one of
  --     them). An exact area ("Al Rigga") beats a wide name ("Deira") wherever it sits.
  if p_address is not null then
    return query
      with parts as (
        select gozy_norm_area(x.part) as n, x.part, x.pos
        from unnest(regexp_split_to_array(p_address, '\s*(,|\s-\s)\s*')) with ordinality as x(part, pos))
      select a.zone_id, a.cluster_id, 'name:' || p.part
      from parts p join gozy_zone_aliases a on (a.alias = p.n or gozy_norm_area(coalesce(a.alias_shown, '')) = p.n)
      where p.n is not null and length(p.n) >= 3 and p.n not in ('dubai','united arab emirates','uae')
      order by (a.zone_id is null), p.pos, length(a.alias) desc
      limit 1;
    if found then return; end if;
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

-- ── 3. trigger: fills the place's zone + cluster on every save ──
create or replace function gozy_place_cluster_trg() returns trigger
language plpgsql as $$
declare z record; moved boolean;
begin
  if current_setting('gozy.place_backfill', true) = '1' then return new; end if;   -- the one-time fill below
  moved := tg_op = 'INSERT' or new.address_text is distinct from old.address_text
           or new.lat is distinct from old.lat or new.lng is distinct from old.lng;
  -- Ops changed the cluster / zone by hand (address untouched) → that is their decision: keep it.
  if tg_op = 'UPDATE' and not moved
     and (new.cluster_id is distinct from old.cluster_id or new.zone_id is distinct from old.zone_id) then
    new.cluster_set_by := 'ops';
    new.cluster_how := 'ops';
    new.area_name := (select zone_name from gozy_zones where zone_id = new.zone_id);
    new.cluster_name := (select cluster_name from gozy_clusters where cluster_id = new.cluster_id);
    return new;
  end if;
  if new.cluster_set_by = 'ops' then return new; end if;          -- ops decided earlier: keep it
  if not moved and new.cluster_id is not null then return new; end if;   -- nothing moved: keep it
  select * into z from gozy_zone_for_point(new.address_text, new.lat, new.lng);
  new.zone_id := z.zone_id; new.cluster_id := z.cluster_id; new.cluster_how := z.how;
  new.area_name := (select zone_name from gozy_zones where zone_id = z.zone_id);
  new.cluster_name := (select cluster_name from gozy_clusters where cluster_id = z.cluster_id);
  return new;
exception when others then
  raise warning 'gozy_place_cluster_trg skipped: %', sqlerrm;    -- never blocks a save
  return new;
end $$;
drop trigger if exists gozy_place_cluster on subscriber_places;
create trigger gozy_place_cluster
  before insert or update of address_text, lat, lng, zone_id, cluster_id on subscriber_places
  for each row execute function gozy_place_cluster_trg();

-- ── 4. fill every existing place once (the trigger stays out of the way) ──
select set_config('gozy.place_backfill', '1', true);
update subscriber_places p
   set zone_id = z.zone_id, cluster_id = z.cluster_id, cluster_how = z.how
  from (select p2.id, (gozy_zone_for_point(p2.address_text, p2.lat, p2.lng)).* from subscriber_places p2 where p2.cluster_set_by <> 'ops') z
 where z.id = p.id and (p.cluster_id is distinct from z.cluster_id or p.zone_id is distinct from z.zone_id);
-- names next to the numbers (also for places ops set by hand)
update subscriber_places p
   set area_name = gz.zone_name, cluster_name = gc.cluster_name
  from subscriber_places p2 left join gozy_zones gz on gz.zone_id = p2.zone_id left join gozy_clusters gc on gc.cluster_id = p2.cluster_id
 where p2.id = p.id and (p.area_name is distinct from gz.zone_name or p.cluster_name is distinct from gc.cluster_name);

commit;

-- CHECK (run after): every saved place with its cluster
-- select s.name, p.label, p.area_name, p.cluster_id, p.cluster_name from subscriber_places p join subscribers s on s.id = p.subscriber_id order by 1, 2;
-- Ops override example:  update subscriber_places set cluster_id = 15, cluster_set_by = 'ops' where id = '<place id>';
