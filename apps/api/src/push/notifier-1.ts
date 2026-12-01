// ============================================================
// GOZY - THE NOTIFIER
// File: apps/api/src/push/notifier.ts
//
// Runs once a minute and asks one question: does anybody need telling
// something right now? Then it tells them, and writes down that it did.
//
// WHY A CHECK EVERY MINUTE AND NOT A QUEUE
//   The obvious way is to queue a job 45 minutes ahead in Redis. Our Redis
//   runs with eviction set to volatile-lru: under memory pressure it throws
//   away keys, and a job sitting there for 45 minutes is exactly the kind of
//   key it throws away. It would be dropped in silence and the driver would
//   simply never be told. Asking the database every minute cannot be dropped,
//   survives a restart, and needs nothing queued.
//
// WHAT IT WILL NEVER DO
//   It only tells people things. It never assigns a trip, never releases one,
//   never takes a trip off a driver, never changes a booking. The ONLY thing
//   it writes is a row in gozy_push_log saying "this was sent" - and it takes
//   that row away again if the send failed, so the next tick tries afresh.
//   That is the whole reason it is safe to run before the assignment engine
//   exists - at 5 PM nothing is released, because releasing is the engine's
//   job and the engine is not built.
//
// STOPPING ON START
//   Departure reminders stop the moment the driver taps Start, because each
//   one re-reads the trip and skips it when en_route_at is set. Nothing has to
//   be cancelled and nothing can arrive after he has left.
// ============================================================

import { db } from './db';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { pushDeparture, pushConfirm, pushOffer, pushConfirmToday, DepartureMinutes } from './messages';
import { pushIsConfigured, sendToDriver } from './fcm';   // Build 32: sendToDriver for the silent gps_wake push

// Drizzle hands back a plain array on postgres-js and a { rows } object on
// node-postgres. Which one you get depends on the driver, not on the query, so
// every read goes through this rather than assuming.
function rowsOf<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[];
  const r = (res as { rows?: unknown })?.rows;
  return Array.isArray(r) ? (r as T[]) : [];
}

/** How long any one of our queries may take before the database gives up. */
const QUERY_LIMIT_MS = 8000;

/**
 * Run one query with a hard time limit, and never throw.
 *
 * Postgres has no limit by default, so a query that gets stuck stays stuck for
 * the life of the connection: it holds that connection for ever, and the pool
 * the rest of the app shares runs dry. `set local` lasts exactly as long as
 * this one transaction, so it cannot leak onto the next thing that borrows the
 * same connection.
 *
 * Everything the notifier does goes through here. That is what makes it
 * impossible for this code to take a connection and not give it back.
 */
async function q<T>(what: string, query: SQL): Promise<T[] | null> {
  try {
    return await db.transaction(async (tx: { execute: (x: SQL) => Promise<unknown> }) => {
      await tx.execute(sql`set local statement_timeout = ${sql.raw(String(QUERY_LIMIT_MS))}`);
      return rowsOf<T>(await tx.execute(query));
    });
  } catch (e) {
    // null means "I do not know", never "there is nothing"
    console.error(`[notifier] ${what}: ${(e as Error).message}`);
    return null;
  }
}

const MARKS: DepartureMinutes[] = [45, 30, 20, 15];

// Dubai is UTC+4 all year - no daylight saving - so this is exact.
const DUBAI_OFFSET_HOURS = 4;

function dubaiNow(): { hour: number; minute: number } {
  const d = new Date(Date.now() + DUBAI_OFFSET_HOURS * 3600 * 1000);
  return { hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

// ─── ALREADY SENT? ───────────────────────────────────────────
// gozy_push_log has a unique key on (booking_id, kind). The insert either
// takes the slot or does nothing, so two servers running at once still send
// exactly one notification.

async function alreadySent(bookingId: string | null, driverId: string, kind: string): Promise<boolean> {
  const rows = await q<unknown>('could not read the log', sql`
      select 1 from gozy_push_log
       where coalesce(booking_id, '00000000-0000-0000-0000-000000000000'::uuid)
             = coalesce(${bookingId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
         and driver_id = ${driverId}::uuid
         and kind = ${kind}
       limit 1`);
  // If we cannot tell, say yes: a notification arriving every thirty seconds
  // is worse than one arriving late.
  if (rows === null) return true;
  return rows.length > 0;
}

/**
 * Take the slot BEFORE sending. Only one caller can win, so two servers can
 * never both ring the same offer. Used for offers alone: a second alarm with
 * a second countdown for the same trip is confusing, and if the send then
 * fails the driver still sees the offer the moment he opens the app - the
 * app always re-reads pending offers, it never trusts the push.
 */
async function claimFirst(bookingId: string | null, driverId: string, kind: string): Promise<boolean> {
  const rows = await q<unknown>('could not claim', sql`
      insert into gozy_push_log (booking_id, driver_id, kind)
      values (${bookingId}::uuid, ${driverId}::uuid, ${kind})
      on conflict do nothing
      returning 1`);
  // Could not claim it, so do not send it. Better silent than doubled.
  if (rows === null) return false;
  return rows.length > 0;
}

/**
 * Hand the slot back, because the send failed.
 *
 * This is what makes claim-before-send safe. Claiming first is the only way to
 * stop two servers both ringing the same driver - checking and then sending
 * leaves a gap between the two, and a rolling deploy runs two servers by
 * design. But claiming first would turn one transient Google error into a
 * permanent silence, so a failed send gives the slot straight back and the
 * next tick tries again.
 */
async function releaseClaim(bookingId: string | null, driverId: string, kind: string): Promise<void> {
  await q('could not release the slot', sql`
      delete from gozy_push_log
       where coalesce(booking_id, '00000000-0000-0000-0000-000000000000'::uuid)
             = coalesce(${bookingId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
         and driver_id = ${driverId}::uuid
         and kind = ${kind}`);
}

// ─── DEPARTURE REMINDERS ─────────────────────────────────────

interface DueTrip {
  booking_id:  string;
  driver_id:   string;
  booking_ref: string;
  pickup_at:   string;
  pickup_area: string | null;
  mins_out:    number;
}

async function departureReminders(): Promise<number> {
  let sent = 0;
  const rows = await q<DueTrip>('could not read due trips', sql`
      select b.id            as booking_id,
             b.driver_id      as driver_id,
             b.booking_ref    as booking_ref,
             b.scheduled_for  as pickup_at,
             -- a scalar subquery, not a join: the area is worked out only for
             -- the handful of trips that survive the filter below, never for
             -- the whole table
             (select a.pickup_area from gozy_booking_areas a
               where a.booking_id = b.id) as pickup_area,
             floor(extract(epoch from (b.scheduled_for - now())) / 60)::int as mins_out
        from bookings b
       where b.driver_id is not null
         -- 'scheduled' means a driver is booked but has not confirmed yet.
         -- That is the normal state for most trips right up to pickup, so
         -- leaving it out made the whole feature silent for the common case.
         -- Listing what is DEAD rather than what is alive also means a status
         -- nobody told us about still gets its reminder.
         -- 'active' is here because the two SQL functions beside this one
         -- treat it as a trip already being driven. All three must agree.
         and coalesce(b.status,'') not in ('completed','cancelled','reset','active')
         -- A driver who said no must never be told to leave for it. Declining
         -- leaves him on the booking and only adds him to declined_by, so
         -- driver_id alone does not tell you.
         and not (b.driver_id = any(coalesce(b.declined_by, '{}'::uuid[])))
         and b.en_route_at is null            -- he has not tapped Start
         and b.completed_at is null
         and b.scheduled_for is not null
         and b.scheduled_for > now()
         and b.scheduled_for <= now() + interval '46 minutes'`);
  if (rows === null) return 0;
  const due: DueTrip[] = rows;

  for (const t of due) {
    const pickup = new Date(t.pickup_at);

    // The key carries the pickup TIME. Without it, moving a trip two hours
    // later leaves the old "Leave now" row behind, so that alarm - the one
    // that matters most - stays silent for the new time while the calm ones
    // all fire again.
    const slot = Math.floor(pickup.getTime() / 60000);
    const keyFor = (m: DepartureMinutes) => `departure_${m}_${slot}`;

    // Normally we are standing exactly on one of the marks.
    let mark = MARKS.find((m) => t.mins_out === m);

    // A trip booked inside the window - an on-demand ride twelve minutes
    // before pickup - never stands on a mark at all, so it would get nothing.
    // If he has never been told anything about this pickup, send the largest
    // mark AT OR BELOW where we are. Twelve minutes out he needs "Leave now",
    // not "Pickup in 45 min" - which is what the wrong way round gave him,
    // on the quiet channel, with a 45-minute life so it could still arrive
    // half an hour after the trip. Below fifteen there is no mark at all, and
    // the urgent one is the right answer.
    if (!mark && t.mins_out < 45) {
      const anyYet = await Promise.all(
        MARKS.map((m) => alreadySent(t.booking_id, t.driver_id, keyFor(m))),
      );
      if (!anyYet.some(Boolean)) {
        mark = MARKS.find((m) => m <= t.mins_out) ?? 15;
      } else if (t.mins_out < 15 && !anyYet[MARKS.indexOf(15)]) {
        // The 15-minute alarm is the one that actually gets him moving. If it
        // was missed - the database was unreachable for that whole minute, the
        // server was restarting - send it late rather than not at all. The
        // pickup has not happened yet, so it is still worth saying.
        mark = 15;
      }
    }
    if (!mark) continue;

    const kind = keyFor(mark);
    // Claimed BEFORE sending: two servers overlap on every rolling deploy.
    if (!(await claimFirst(t.booking_id, t.driver_id, kind))) continue;

    const r = await pushDeparture({
      driverId:   t.driver_id,
      bookingId:  t.booking_id,
      bookingRef: t.booking_ref,
      pickupName: t.pickup_area ?? '',
      pickupAt:   pickup,
      minutes:    mark,
      minutesToPickup: t.mins_out,
    });
    if (r.sent > 0) {
      sent++;
    } else {
      await releaseClaim(t.booking_id, t.driver_id, kind);
      console.warn(`[notifier] ${kind} for ${t.booking_ref}: ${r.reason ?? 'not delivered'}`);
    }
  }
  return sent;
}

// ─── CONFIRM REMINDERS ───────────────────────────────────────
// Three rings on the day before: 09:00, 15:30 and 16:45 Dubai, up to the
// 5 PM deadline. This ONLY rings. Nothing is released at 5 PM - releasing is
// the assignment engine's job and the engine does not exist yet, so a driver
// who ignores all three simply keeps his trips and ops sees them unconfirmed.

// Each ring has a ten minute window, not an exact minute. A deploy, a slow
// tick or a database pause used to step straight over the 09:00 minute and
// the whole day's ring was lost. The ledger key includes the date and the
// slot, so a wide window still sends exactly once.
const RING_WINDOW_MINUTES = 10;

const CONFIRM_RINGS: Array<{ hour: number; minute: number; isNudge: boolean; slot: string }> = [
  { hour:  9, minute:  0, isNudge: false, slot: 'am'   },
  { hour: 15, minute: 30, isNudge: true,  slot: 'pm1'  },
  { hour: 16, minute: 45, isNudge: true,  slot: 'pm2'  },
];

interface DriverTomorrow {
  driver_id:       string;
  trips:           number;
  first_pickup_at: string;
}

async function confirmReminders(): Promise<number> {
  const { hour, minute } = dubaiNow();
  const ring = CONFIRM_RINGS.find(
    (r) => r.hour === hour && minute >= r.minute && minute < r.minute + RING_WINDOW_MINUTES,
  );
  if (!ring) return 0;

  const res = await q<DriverTomorrow>('could not read tomorrow', sql`
      select b.driver_id                as driver_id,
             count(*)::int              as trips,
             min(b.scheduled_for)       as first_pickup_at
        from bookings b
       where b.driver_id is not null
         and coalesce(b.status,'') = 'scheduled'
         and b.scheduled_for is not null
         -- tomorrow, Dubai calendar day
         and (b.scheduled_for at time zone 'Asia/Dubai')::date
             = ((now() at time zone 'Asia/Dubai')::date + 1)
       group by b.driver_id`);
  if (res === null) return 0;
  const rows: DriverTomorrow[] = res;

  // One slot per driver per day, so a restart at 09:00 cannot ring twice.
  const day = new Date(Date.now() + DUBAI_OFFSET_HOURS * 3600 * 1000)
    .toISOString().slice(0, 10);

  let sent = 0;
  for (const d of rows) {
    const kind = `confirm_${ring.slot}_${day}`;
    if (!(await claimFirst(null, d.driver_id, kind))) continue;

    const r = await pushConfirm({
      driverId:      d.driver_id,
      count:         d.trips,
      firstPickupAt: new Date(d.first_pickup_at),
      isNudge:       ring.isNudge,
      deadlineLabel: '5 PM',
    });
    if (r.sent > 0) {
      sent++;
    } else {
      await releaseClaim(null, d.driver_id, kind);
      console.warn(`[notifier] confirm ring for driver ${d.driver_id}: ${r.reason ?? 'not delivered'}`);
    }
  }
  return sent;
}

// ─── SAME-DAY CONFIRM REMINDER (Build 26, AK 6 Oct 2026) ─────
// A schedule or routine created for TODAY never had a "day before", so the
// three rings above never happen for it. The "New schedule" push (events.ts)
// is its confirm request; this is the ONE reminder: an hour before the first
// trip he has still not confirmed today. Once per driver per day.
//
// Only group trips (S / RS). A single on-demand trip (A) is deliberately
// left out - AK: no deadline nudge for A.
//
// Window: the first unconfirmed trip is 55..65 minutes away. Ten minutes wide
// for the same reason as RING_WINDOW_MINUTES - one slow tick must not lose it.

interface DriverToday {
  driver_id:       string;
  trips:           number;
  first_pickup_at: string;
}

async function confirmTodayReminders(): Promise<number> {
  const res = await q<DriverToday>('could not read today', sql`
      with mine as (
        select b.driver_id, b.scheduled_for
          from bookings b
         where b.driver_id is not null
           and b.group_ref is not null
           and coalesce(b.status,'') = 'scheduled'
           and b.scheduled_for is not null
           and b.scheduled_for > now()
           and not (b.driver_id = any(coalesce(b.declined_by, '{}'::uuid[])))
           -- today, Dubai calendar day
           and (b.scheduled_for at time zone 'Asia/Dubai')::date
               = (now() at time zone 'Asia/Dubai')::date
      )
      select driver_id,
             count(*)::int        as trips,
             min(scheduled_for)   as first_pickup_at
        from mine
       group by driver_id
      having min(scheduled_for) >  now() + interval '55 minutes'
         and min(scheduled_for) <= now() + interval '65 minutes'`);
  if (res === null || res.length === 0) return 0;

  const day = new Date(Date.now() + DUBAI_OFFSET_HOURS * 3600 * 1000)
    .toISOString().slice(0, 10);

  let sent = 0;
  for (const d of res) {
    const kind = `confirm_1h_${day}`;
    if (!(await claimFirst(null, d.driver_id, kind))) continue;
    const r = await pushConfirmToday({
      driverId:      d.driver_id,
      count:         d.trips,
      firstPickupAt: new Date(d.first_pickup_at),
    });
    if (r.sent > 0) {
      sent++;
    } else {
      await releaseClaim(null, d.driver_id, kind);
      console.warn(`[notifier] same-day confirm for driver ${d.driver_id}: ${r.reason ?? 'not delivered'}`);
    }
  }
  return sent;
}

// ─── OFFERS ──────────────────────────────────────────────────
// An offer row appears - put there by ops today, by the engine one day - and
// the driver's phone has to ring within seconds, because the countdown is five
// minutes. So offers are checked on their own faster loop.
//
// WHAT MARKS ONE AS RUNG
//   The send ledger, keyed on the offer's own id. NOT engine_processed_at:
//   that column belongs to the assignment engine and means "the engine has
//   acted on this driver's answer". Borrowing it would look harmless now and
//   then, the day the engine ships, make it skip every offer we had rung -
//   no cascade to a backup, no escalation to ops, in silence.

interface PendingOffer {
  offer_id:   string;
  booking_id: string;
  driver_id:  string;
  booking_ref: string;
  stage:      string;
  pickup_at:  string;
  expires_at: string;
  offered_at: string;   // Build 28
  ring_n:     number;   // Build 28/31: 0 = first ring, 1..5 = repeats
  ring_kind:  string;   // Build 28: the ledger key for THIS ring
}

// Build 28 — REPEAT RINGS. One alarm is easy to miss in a moving car, so an
// offer rings again while it is still open. Each ring has its own ledger key -
// offer_<id>, offer_<id>_r1, _r2 ... - so the once-only rule still holds per
// ring. The push carries tag offer_<id> (set in pushOffer), so on the phone
// the repeats REPLACE the first notification rather than piling up.
//
// Build 31 (AK, 8 Oct 2026) — the live offer lasts 5 minutes and rings SIX times:
//   ring 0 at 0:00  chime + voice  "You have a new ride, please confirm in 5 minutes"
//   ring 1 at 1:00  chime
//   ring 2 at 2:00  chime
//   ring 3 at 3:00  chime + voice
//   ring 4 at 4:00  chime
//   ring 5 at 4:30  chime (last call)
// The ring number is worked out in SQL, in the same expression the ledger
// filter uses, so the two can never disagree. Rings stop the moment the offer
// is answered, expires, or anyone holds the trip (query filters below).
const RING_AT_SECONDS = [0, 60, 120, 180, 240, 270];
// SQL: number of schedule marks already passed, minus one  →  0..5
const RING_N_SQL = `greatest(0, (select count(*)::int - 1 from unnest(array[${RING_AT_SECONDS.join(',')}]) m(sec)
                      where extract(epoch from (now() - o.offered_at)) >= m.sec))`;

async function offerPushes(): Promise<number> {
  const res = await q<PendingOffer>('could not read pending offers', sql`
      with live as (
        select o.id            as offer_id,
               o.booking_id    as booking_id,
               o.driver_id     as driver_id,
               b.booking_ref   as booking_ref,
               o.stage         as stage,
               b.scheduled_for as pickup_at,
               o.expires_at    as expires_at,
               o.offered_at    as offered_at,
               ${sql.raw(RING_N_SQL)} as ring_n
          from assignment_offers o
          join bookings b on b.id = o.booking_id
         where o.status = 'pending'
           -- Build 28: a ring that would land after the countdown is noise
           and o.expires_at > now() + interval '5 seconds'
           -- Build 28: the moment ANYONE holds the trip - a driver who accepted,
           -- ops in the Command Center - stop ringing the others
           and b.driver_id is null
           and coalesce(b.status,'') not in ('assigned','confirmed','completed','cancelled','reset')
      )
      select *,
             case when ring_n = 0 then 'offer_' || offer_id::text
                  else 'offer_' || offer_id::text || '_r' || ring_n::text end as ring_kind
        from live l
       -- skip the already-rung ones BEFORE the limit. Limiting first would
       -- hand back the same fifty every pass and starve everyone behind
       -- them permanently, not merely delay them.
       where not exists (select 1 from gozy_push_log g
                          where g.driver_id = l.driver_id
                            and g.kind = case when l.ring_n = 0 then 'offer_' || l.offer_id::text
                                              else 'offer_' || l.offer_id::text || '_r' || l.ring_n::text end)
       order by offered_at
       limit 50`);
  if (res === null || res.length === 0) return 0;
  const rows: PendingOffer[] = res;

  let sent = 0;
  for (const o of rows) {
    // One winner only. Two API tasks overlap on every rolling deploy, and
    // without this they would both ring the same driver for the same trip.
    // Build 28: the engine claims the first ring's key itself when it creates
    // the offer, so this also keeps the engine and the notifier to ONE sender.
    const kind = o.ring_kind;
    if (!(await claimFirst(o.booking_id, o.driver_id, kind))) continue;

    const secondsLeft = Math.max(
      30,
      Math.floor((new Date(o.expires_at).getTime() - Date.now()) / 1000),
    );

    const r = await pushOffer({
      driverId:         o.driver_id,
      offerId:          o.offer_id,
      bookingId:        o.booking_id,
      bookingRef:       o.booking_ref,
      pickupAt:         new Date(o.pickup_at),
      expiresInMinutes: Math.max(1, Math.round(secondsLeft / 60)),
      // the alarm dies with the countdown - never delivered after it lapses
      ttlSeconds:       secondsLeft,
      isBackup:         (o.stage ?? '').toLowerCase().includes('backup'),
      ringN:            o.ring_n,                                        // Build 31: voice vs chime
    });
    if (r.sent > 0) {
      sent++;
    } else {
      // Ops was told "his phone will ring within 10 seconds". If it did not,
      // hand the slot back so the next pass retries. The query above already
      // ignores lapsed offers, so this can never outlive the countdown and
      // can never become a loop.
      await releaseClaim(o.booking_id, o.driver_id, kind);
      console.warn(`[notifier] offer ${o.booking_ref} (ring ${o.ring_n}): ${r.reason ?? 'not delivered'}`);
    }
  }
  return sent;
}

// ─── GPS WAKE (Build 32/36 — AK rules, 17 Oct 2026) ──────────
// AK: location from login to logout, fixed SILENTLY — nothing is ever shown to
// the driver. Every LOGGED-IN driver (his phone is registered for pushes —
// logout removes it) whose phone has sent no GPS for 60 s gets a SILENT
// high-priority "gps_wake" push, for as long as the silence lasts. No time
// limit, no duty / status rule, no visible notification. The app (Build 36
// "H") restarts its GPS service and sends its queue.
//
// Pace (protects the offer rings: Google delays an app's pushes if it sends
// too many silent ones): after ≈1, 2 and 4 minutes of silence, then every
// 10 minutes. Ledger key gps_wake_<eb>_<n> (eb = when the silence started,
// n = quiet minutes / 2) → exactly one push per slot; a wake that works
// refreshes last_seen_at, which starts a new silence naturally.
let lastWakeCleanup = 0;
async function gpsWakePushes(): Promise<number> {
  const rows = await q<{ driver_id: string; secs: number; eb: string | number; n: number }>('could not read quiet drivers', sql`
      with d as (
        select d.id,
               d.last_seen_at,
               -- capped so one absurd old date can never overflow and stop the pass for everyone
               least(floor(extract(epoch from ((now() at time zone 'utc') - d.last_seen_at))), 2000000000)::int as secs,
               floor(extract(epoch from d.last_seen_at) / 120)::bigint                                             as eb
          from drivers d
         where d.last_seen_at is not null
           and d.last_seen_at < (now() at time zone 'utc') - interval '60 seconds'
           and exists (select 1 from driver_devices dd where dd.driver_id = d.id)   -- logged in
      ), s as (
        select d.*, floor(d.secs / 120.0)::int as n from d
      )
      select s.id as driver_id, s.secs, s.eb, s.n
        from s
       where (s.n <= 2 or s.n % 5 = 0)
         and not exists (select 1 from gozy_push_log g
                          where coalesce(g.booking_id, '00000000-0000-0000-0000-000000000000'::uuid) = '00000000-0000-0000-0000-000000000000'::uuid
                            and g.driver_id = s.id
                            and g.kind = 'gps_wake_' || s.eb::text || '_' || s.n::text)
       order by s.last_seen_at desc
       limit 50`);
  // Ledger cleaner: once an hour, drop wake rows SENT more than 24 h ago (by
  // send time, so a long silence never gets an old slot sent twice).
  if (Date.now() - lastWakeCleanup > 3600_000) {
    lastWakeCleanup = Date.now();
    await q<unknown>('could not clean wake ledger', sql`
      delete from gozy_push_log g
       where g.kind ~ '^gps_(wake|resume)_'
         and ( g.sent_at < now() - interval '24 hours'
               -- (safety: a row without a send time falls back to the silence-start bucket in its key)
               or (g.sent_at is null
                   and split_part(g.kind, '_', 3) ~ '^[0-9]+$'
                   and split_part(g.kind, '_', 3)::bigint < floor(extract(epoch from now()) / 120)::bigint - 720) )`);
  }
  if (rows === null || rows.length === 0) return 0;
  let sent = 0;
  for (const r of rows) {
    // silent wake — on schedule (the app restarts its GPS / sends its queue on it)
    const wakeKind = `gps_wake_${r.eb}_${r.n}`;
    if (!(await claimFirst(null, r.driver_id, wakeKind))) continue;
    const res = await sendToDriver(r.driver_id, {
      title: '', body: '',
      data: { kind: 'gps_wake', quietSeconds: String(r.secs) },
      ttlSeconds: 45,
      silent: true,
    });
    if (res.sent > 0) sent++;
    else await releaseClaim(null, r.driver_id, wakeKind);
  }
  return sent;
}

// ─── THE TICK ────────────────────────────────────────────────

// A pass that is still going. NOT a boolean: the flag has to be released by
// the work itself finishing, never by a timer deciding to stop waiting for it.
//
// THE BUG THIS REPLACES, because it is worth remembering.
//   The first version put a ceiling on a pass and cleared the flag when the
//   ceiling fired. The query underneath was still running, still holding a
//   database connection - the ceiling only stopped us WAITING for it, it could
//   not cancel it. Ten seconds later the next pass took another connection and
//   abandoned that one too. Within two minutes every connection the whole
//   application shares was held by an abandoned query, and nothing worked.
//   A guard that is released while the thing it guards is still running is not
//   a guard.
//
// Two things now make that impossible:
//   1. every query carries statement_timeout, so the database itself ends it
//      after eight seconds - it can never be left running;
//   2. the flag is cleared by the work settling, so a slow pass makes the next
//      one wait rather than pile on top of it.
// If the database is unreachable the notifier goes quiet and stays quiet -
// which is the correct behaviour, because the alternative is helping to hold
// it down.
let reminderPass: Promise<unknown> | null = null;
let offerPass:    Promise<unknown> | null = null;
let stuckSince    = 0;

function note(what: string, since: number): void {
  const secs = Math.round((Date.now() - since) / 1000);
  if (secs >= 60 && secs % 60 === 0) {
    console.error(`[notifier] ${what} has been waiting ${secs}s - the database is not answering`);
  }
}

/** Twice a minute: departure reminders and confirm rings. */
export async function tick(): Promise<void> {
  if (reminderPass) { note('a reminder pass', stuckSince); return; }
  stuckSince = Date.now();
  const work = (async () => {
    const a = await departureReminders();
    const b = await confirmReminders();
    const c = await confirmTodayReminders();          // Build 26
    if (a + b + c > 0) console.log(`[notifier] sent ${a} departure, ${b} confirm, ${c} same-day confirm`);
  })();
  reminderPass = work;
  try {
    await work;
  } catch (e) {
    console.error('[notifier] tick failed:', (e as Error).message);
  } finally {
    reminderPass = null;
  }
}

/** Build 32: every 30 s, on its own pass so a slow FCM can never delay the
 *  departure / confirm marks: wake the phones that went quiet. */
let wakePass: Promise<void> | null = null;
export async function wakeTick(): Promise<void> {
  if (wakePass) return;
  const work = (async () => {
    const w = await gpsWakePushes();
    if (w > 0) console.log(`[notifier] sent ${w} gps wake`);
  })();
  wakePass = work;
  try {
    await work;
  } catch (e) {
    console.error('[notifier] wake tick failed:', (e as Error).message);
  } finally {
    wakePass = null;
  }
}

/** Every ten seconds: ring anybody who has just been offered a trip. */
export async function offerTick(): Promise<void> {
  if (offerPass) return;            // still working - do not pile on
  const work = (async () => {
    const n = await offerPushes();
    if (n > 0) console.log(`[notifier] rang ${n} offer(s)`);
  })();
  offerPass = work;
  try {
    await work;
  } catch (e) {
    console.error('[notifier] offer tick failed:', (e as Error).message);
  } finally {
    offerPass = null;
  }
}

/** Called once at boot from index.ts. */
export function registerNotifier(): void {
  if (!pushIsConfigured()) {
    console.warn('[notifier] push is not configured - the notifier will not start.');
    return;
  }

  // TWICE a minute, not once. The 45/30/20/15 marks are matched on the exact
  // whole minute, so a single slow or delayed tick would step straight over a
  // mark and that reminder would never be sent. Two chances per minute means
  // only a stall of more than ninety seconds could miss one, and the send
  // ledger makes the second chance harmless - it can never send twice.
  void tick();          // straight away, so a deploy at 09:00 does not miss the ring
  void offerTick();
  setInterval(() => { void tick(); }, 30_000);
  void wakeTick();
  setInterval(() => { void wakeTick(); }, 30_000);   // Build 32: gps wake, own pass

  // Offers cannot wait even that long - the countdown is five minutes, rung six times.
  setInterval(() => { void offerTick(); }, 10_000);

  console.log('[notifier] started - reminders every 30s, offers every 10s');
}
