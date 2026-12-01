/**
 * src/services/location.ts — Gozy Driver App
 * ALWAYS-ON driver location — Build 22 (15 Sep 2026), hardened in Build 30 (8 Oct 2026),
 * Build 32 (15 Oct 2026): sends every second behind Google Maps.
 * Build 36 (17 Oct 2026): the service is checked, never toggled (AK fixes A–I).
 * Build 37 (17 Oct 2026): sending works in every situation off screen (AK fixes 1–7).
 *
 * BUILD 37 — WHY (test ride A5965, 17 Oct): the phone collected GPS the whole ride,
 * but ~1 min after Gozy left the screen the tracking link froze until Gozy was
 * opened again. React Native pauses JS timers off screen and fetch() answered
 * through a timer → the app never heard the server's "OK" → it re-sent the same
 * 50 old points (the server ignores copies) → new points never left the phone.
 * BUILD 37 — WHAT CHANGED
 *   1 fetch answers without a timer (patches/whatwg-fetch+3.6.20.patch);
 *   2 login renewal never waits on a timer off screen (patches/@supabase+auth-js…);
 *   3 GPS / diary / alive calls: 15-s limit enforced by Android (src/lib/supabase.ts);
 *   4 during a ride, when the phone gives only rough / repeated readings (skipped
 *     for km), "alive" every 10 s (driver_alive) keeps the link Live; km unchanged;
 *   5 unsent points are saved on the phone every 10 s (once a minute when more than
 *     300 wait) and restored after a restart; waiting points are also sent when a
 *     delivery brings no new point;
 *   6 a phone clock set ≥ 2 min wrong: points stamped with the server's clock;
 *   7 GPS library accepts fixes after the phone clock jumped back (expo-location patch).
 *
 * BUILD 36 — WHY (Imran's rides, 16 Oct: 6–75 min silences)
 * expo-location 19 source: every "start" call on a running service = stop + start
 * of the stream, and the foreground-service part is silently skipped when the app
 * is not in front at that instant. Build 30–35 re-issued that call on every return
 * to Gozy and the watchdog did stop + start (1 → 5 min back-off): one tap on Maps at
 * the wrong moment left NO service, or a throttled one, until Gozy was opened again.
 *
 * BUILD 36 — WHAT CHANGED (confirmed one by one by AK)
 *   A  a running, healthy service is never restarted; stopService only on logout.
 *   B  a start is made only while Gozy is on screen (the push is the one
 *      exception, H) and counts as good only when a fix arrives within 10 s.
 *      Healthy = task registered + "Gozy — you are online" notification shown
 *      (when the phone lets us see it) + a fix from the OS in the last 10 s.
 *   C  prepareToLeave(): checked before Gozy opens Maps / Waze (max ~4 s, Maps
 *      ALWAYS opens); checkLocationNow() at Arrived / Complete.
 *   D  watchdog on screen every 5 s: 10 s without a fix → start again, at most
 *      once every 10 s, no back-off (no restart while location is switched off
 *      on the phone — the OS has nothing to give then).
 *   E  ride tag re-checked from my_trips after every (re)start; a saved tag older
 *      than 6 h is ignored; only a ride that is live AND started (en route) in
 *      the last 8 h is tagged; a ride the server refused (booking_not_live) is
 *      not tagged again for 6 h. Untagged points are still filed by the server.
 *   F  after a failed send (network / server busy) wait 3 s before the next one;
 *      the server ignores a point it already has (ok_duplicate).
 *   G  app diary → log_app_events (driver_app_events, kept 7 days).
 *   H  the silent gps_wake push restarts a dead / throttled service from the
 *      background (needs "Allow all the time"; expo-location patched, see
 *      patches/expo-location+19.0.8.patch).
 *
 * BUILD 32 — WHY
 * DB check (15 Oct): behind Google Maps the phone COLLECTED a point every second
 * but SENT nothing until Gozy came back to the front (A5916: 200/200 points
 * arrived > 30 s late). Android pauses every JS timer while the app is in the
 * background, so the 8-s send time-limit never fired: one stuck network call
 * blocked the send flag for the whole ride and every later point queued behind
 * it. On top of that, a phone lying still dropped most readings (150 m rule +
 * duplicate rule) so the server saw the driver as gone.
 *
 * BUILD 32 — WHAT CHANGED
 *   1. STUCK SEND: the send flag is a wall-clock timestamp. A send that has been
 *      running for > 10 s is abandoned (its late reply is ignored by sequence
 *      number) and the next delivery sends again. No timer is needed - the OS
 *      task that delivers each fix does the check.
 *   2. NO READING DROPPED OFF-TRIP: between rides every fix is sent, once per
 *      second - rough (accuracy > 150 m) or repeated readings included - so the
 *      driver stays live on the ops map. DURING a ride rough / repeated
 *      readings are still dropped: the server files every point of the driver
 *      into the open ride, and km must come from accurate points only (AK).
 *   3. TRIP TAG: set by the ride screen right after start_trip succeeds, cleared
 *      right after complete_trip (or a cancel / no-show) succeeds, and re-set on
 *      app launch from my_trips if a ride is in progress. The screen no longer
 *      clears it on status changes or when it closes.
 *   4. GPS WAKE: a silent high-priority push ("gps_wake") from the server wakes
 *      the app in the background; Android allows a foreground-service start in
 *      that window, so the GPS service is restarted behind Google Maps.
 *   5. Battery optimisation: see notifications.ts (one-time request).
 *
 * BUILD 30 — WHY
 * On 8 Oct a phone with this exact code stopped sending after an APK update +
 * re-login and never recovered while the app was open (server saw zero calls).
 * The start sequence was: ask permissions → start service → start watchdog,
 * all awaited in order. If the permission step hangs (Android can do that in
 * the first second of a launch) nothing after it ever runs: no service, no
 * watchdog, no retry — and every later start call waits behind the stuck one.
 *
 * BUILD 30 — WHAT CHANGED (this file only; public API unchanged)
 *   1. Start order: watchdog + foreground listener are armed FIRST, then the
 *      service is started as soon as foreground permission is known to be
 *      granted; the background-permission check runs beside it, never blocks.
 *      Every OS call in the start path has a time limit.
 *   2. Watchdog from second 0, every 15 s: service not running → start it
 *      (30 s between attempts); running but the OS delivered nothing for 60 s
 *      while on screen → stop + start, 1 → 2 → 4 → 5 min apart (no flicker).
 *   3. Watchdog never waits behind the start sequence; every OS call it makes
 *      is time-boxed (10 s).
 *   4. Heartbeat: nothing sent for 30 s and queue empty → send the phone's
 *      last known position (≤ 2 min old, stamped now, NO booking id — so it
 *      touches drivers.last_* only, never trip history / km).
 *   5. `forbidden` / `driver_not_found` → pause sending 60 s, then retry.
 *      Previously this stopped everything until re-login.
 *   6. Duplicate filter: a fix with an older timestamp is still accepted if
 *      nothing was accepted for 10 s (clock-jump trap).
 *   Unchanged: 150 m accuracy rule, RPC names, batch size, queue, trip tagging.
 *
 * WHAT CHANGED AND WHY
 * The previous version ran a 1-second timer while the app was on screen and
 * only tried to start the background location service AFTER the app had gone
 * to the background. Since Android 12 the OS refuses to start a location
 * service from the background (ForegroundServiceStartNotAllowedException) and
 * that refusal was swallowed silently — so every time the driver switched to
 * Google Maps, location stopped. Real rides showed 19-minute holes while
 * driving and perfect data while parked with the app open.
 *
 * This version does what ride-hailing apps do:
 *   • ONE location service, started while the app is on screen (login / go
 *     online), left running for the whole shift. Never toggled.
 *   • Re-armed on EVERY foreground return and EVERY app launch: after the phone
 *     kills and restores the process, the task comes back registered but its
 *     foreground service does not — so we always (re)issue the start call.
 *   • The phone STREAMS fixes to us (startLocationUpdatesAsync); we do not ask
 *     "where are you?" once a second and drop the answers that come late.
 *   • Every fix is sent with the fix's OWN timestamp, de-duplicated, in ONE
 *     network call per delivery (update_my_locations batch RPC; falls back to
 *     the single-point RPC if the batch function is not installed yet).
 *   • Fixes that cannot be sent (no network) are queued and flushed later.
 *   • driverId / active trip are persisted, so fixes still reach the backend
 *     when the OS wakes the app headless after killing it.
 *   • Permission results are CHECKED and reported (getLocationHealth) so the
 *     ride screen can send the driver to Settings with the right words.
 *   • A watchdog restarts the service only when the OS has delivered NOTHING
 *     (not even a rough fix) for a while, with back-off — never on a loop.
 *   • 24-HOUR RULE (AK, 15 Sep 2026): from login to logout, trip or no trip,
 *     one fix per second sent as it arrives. On launch the module re-arms
 *     itself if a driver is saved on the phone.
 *
 * Public API — unchanged names and unchanged return values:
 *   startAlwaysOnLocation(driverId)  — call once the driver is logged in (app on screen!)
 *   stopAlwaysOnLocation()           — call on logout
 *   setActiveTrip(bookingId | null)  — ride screen sets the live trip / clears it on Complete
 *   requestLocationPermissions()     — true when foreground permission is granted (as before)
 *   getCurrentLocation()             — one fix for display
 * New:
 *   getLocationHealth()              — what the UI should show the driver
 *   openLocationSettings()           — button target for the health message
 *
 * REQUIRED WIRING (see Build 22 notes):
 *   1. index.js at the project root:  import './src/services/location'; import 'expo-router/entry';
 *      and package.json "main": "index.js". The task must be defined before the
 *      OS can deliver a background batch to a fresh (headless) JS runtime.
 *   2. Run the update_my_locations SQL (batch RPC) in Supabase.
 *   3. app.json android.permissions: add "android.permission.POST_NOTIFICATIONS"
 *      (Android 13+ otherwise hides the "Gozy — you are online" notification).
 */

import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import * as Notifications from 'expo-notifications';   // Build 36: read-only check of the service notification
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Linking, Platform } from 'react-native';
import { supabase, serverClockOffsetMs, noteOffScreen } from '../lib/supabase';   // Build 37: server clock (fix 6), off-screen flag (fix 2)

const TASK_NAME = 'GOZY_LOCATION_TASK';
const KEY_DRIVER  = 'gozy.location.driverId';
const KEY_TRIP    = 'gozy.location.activeBookingId';
const KEY_TRIP_AT = 'gozy.location.activeBookingAt';   // Build 36 (E): when the tag was set
const KEY_DIARY   = 'gozy.location.diary';             // Build 36 (G): diary events not sent yet
const KEY_REFUSED = 'gozy.location.refusedTags';       // Build 36 (E): rides the server refused (kept 6 h)
const KEY_QUEUE   = 'gozy.location.queue';             // Build 37 (fix 5): points not sent yet
const FGS_TITLE   = 'Gozy — you are online';           // Build 36: the service notification (also its health sign)
const FGS_BODY    = 'Sharing your location with Gozy while you drive.';

const FIX_INTERVAL_MS     = 1000;     // what we ask the OS for
const MAX_ACCURACY_M      = 150;      // worse than this = not worth sending
const QUEUE_MAX           = 3600;     // Build 32: ~1 h of driving at 1 fix/s (a long tunnel / no-coverage stretch loses nothing)
const BATCH_MAX           = 50;       // fixes per network call
const HEAD_FAIL_MAX       = 3;        // give up on a fix the backend rejects this many times
const WATCHDOG_TICK_MS    = 5_000;    // Build 36 (D): check every 5 s while Gozy is on screen
const HEALTH_FIX_MS       = 10_000;   // Build 36 (B/D): healthy = a fix from the OS in the last 10 s
const RESTART_GAP_MS      = 10_000;   // Build 36 (B/D): a start gets 10 s to deliver a fix before the next one
const LEAVE_MAX_MS        = 4_000;    // Build 36 (C): longest wait before Maps / Waze opens
const QUICK_CALL_TIMEOUT_MS = 3_000;  // Build 36: notification / location-switch reads
const SEND_BACKOFF_MS     = 3_000;    // Build 36 (F): wait after a failed send
const TAG_MAX_AGE_MS      = 6 * 3600_000;   // Build 36 (E): a saved tag older than this is ignored
const TAG_LIVE_WINDOW_MS  = 8 * 3600_000;   // Build 36 (E): only a ride started (en route) within this is tagged
const REFUSED_TTL_MS      = 6 * 3600_000;   // Build 36 (E): a ride the server refused is not tagged again for this long
const DIARY_MAX           = 300;      // Build 36 (G): events kept on the phone until sent
const DIARY_BATCH         = 50;
const DIARY_EVERY_MS      = 60_000;
const DIARY_RETRY_MS      = 60_000;
const STATS_EVERY_MS      = 5 * 60_000;
const ALIVE_EVERY_MS      = 10_000;   // Build 37 (fix 4): "alive" at most every 10 s (link turns "lost" after 30 s)
const QUEUE_SAVE_EVERY_MS = 10_000;   // Build 37 (fix 5)
const QUEUE_SAVE_BIG_EVERY_MS = 60_000; // Build 37 (fix 5): a big backlog (no internet) is saved once a minute (less phone work)
const QUEUE_SAVE_BIG_POINTS   = 300;
const QUEUE_RESTORE_MAX_AGE_MS = 12 * 3600_000;
const HEARTBEAT_AFTER_MS  = 30_000;   // Build 30: nothing sent for this long + empty queue → heartbeat
const HEARTBEAT_MAX_AGE_MS = 2 * 60_000; // Build 30: last known position must be younger than this
const FATAL_PAUSE_MS      = 60_000;   // Build 30: forbidden / driver_not_found → pause sending, then retry
const DEDUPE_RELEASE_MS   = 10_000;   // Build 30: accept an "older" timestamp if nothing accepted for 10 s
const OS_CALL_TIMEOUT_MS  = 10_000;   // Build 30: no OS permission/location call may block the start path longer

export type LocationHealth = {
  running:     boolean;                                  // service registered and started by us this process
  permission:  'always' | 'while_using' | 'denied' | 'unknown';
  lastFixAt:   number | null;                            // last usable fix (ms epoch)
  lastSentAt:  number | null;                            // last successful send (ms epoch)
  queued:      number;                                   // fixes waiting to be sent
  problem:     string | null;                            // plain-language message for the driver
};

// ── Module state (in-memory; driverId / trip also persisted) ────────────────
let driverId:        string | null = null;
let activeBookingId: string | null = null;
let started                          = false;
let startSeq                         = 0;                // bumped by stop() (and, Build 37, by a driver change while stopped); detects a stop during an in-flight start()
let startPromise: Promise<void> | null = null;           // the in-flight start, shared by concurrent callers
let fatalUntil                       = 0;                // Build 30: sending paused until this wall time (0 = not paused)
let appStateSub:     any            = null;
let watchdog:        any            = null;
let sendingSince                     = 0;                // Build 32: wall-clock start of the in-flight send (0 = none)
let sendSeq                          = 0;                // Build 32: bumps on every send; a reply with an old seq is ignored
const SEND_STUCK_MS                  = 10_000;           // Build 32: a send older than this is abandoned
let batchRpcMissing                  = false;            // fall back to single-point RPC
let lastRawDeliveryAt: number | null = null;             // ANY delivery from the OS, accurate or not (kept for health/debug)
let lastAcceptedTs                   = 0;                // dedupe: newest fix timestamp we accepted
let lastAcceptedWallAt               = 0;                // Build 30: wall-clock moment of that acceptance (dedupe release)
let lastStartAttemptAt               = 0;                // Build 30: last startService() attempt of any kind
let sessionStartedAt                 = 0;                // Build 30: when the current login session began
let heartbeatInFlight                = false;
let activeBookingAt                  = 0;                // Build 36 (E): when the tag was set (ms)
const refusedTags                    = new Map<string, number>(); // Build 36 (E): booking → when the server refused it
let tagGen                           = 0;                // Build 36 (E): bumps on every tag change (a late my_trips answer must not undo it)
let sendRetryAt                      = 0;                // Build 36 (F): no send before this wall time
let lastSendFailDiaryAt              = 0;
let lastOnScreenStartOkAt            = 0;                // Build 36: last start that succeeded with Gozy on screen
let fgsMissStreak                    = 0;                // Build 36: on-screen starts after which the notification still did not show
let fgsMissCountedFor                = 0;
let fgsUnreliable                    = false;            // Build 36: this phone hides it (channel off) → stop using the sign
let locationOffLogged                = false;
let ensureInFlight: Promise<EnsureResult> | null = null; // Build 36: one service check at a time, shared
let ensureInFlightSince              = 0;
let retagInFlightSince               = 0;
let statDeliveries = 0, statFixes = 0, statSent = 0, statAlive = 0, lastStatsAt = Date.now();
let aliveMissingUntil                = 0;                // Build 37 (fix 4): driver_alive not installed → not tried again for 10 min
let lastAliveAt                      = 0;
let lastFreshSentAt                  = 0;                // Build 37 (fix 4): last send that held a point < 4 min old (the server's "heard now")
let aliveInFlightSince               = 0;
let queueRestoreState                = 0;                // Build 37 (fix 5): 0 not yet · 1 reading · 2 done
let lastQueueSaveAt                  = 0;
let queueSavedNonEmpty               = false;
let queueSaving                      = false;
let lastClockOffsetMs                = 0;                // Build 37 (fix 6)
let loggedOut                        = false;            // Build 30: set by stopAlwaysOnLocation; blocks loadIdentity until the next login
let startPromiseSeq                  = -1;               // Build 30: which session the in-flight start belongs to
const acceptedTs                     = new Set<number>(); // Build 30: last ~300 accepted fix timestamps (exact-duplicate guard)
const acceptedTsOrder: number[]      = [];
let lastUntaggedSentAt               = 0;                // Build 32: rate-limit for duplicate/rough readings sent untagged
let headFailures                     = 0;
let lastPartialCode: string | null   = null;

// Build 30: sending is paused (not stopped) after a fatal server answer.
function isPaused(): boolean { return fatalUntil > 0 && Date.now() < fatalUntil; }
// Build 32: "a send is running" = started less than 10 s ago. Older = stuck (timers
// are paused in the background, so the abort timer never fired) → treated as free.
function isSending(): boolean { return sendingSince > 0 && Date.now() - sendingSince < SEND_STUCK_MS; }

// Build 30: never let one hung OS call block the start path.
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}

const health: LocationHealth = {
  running: false, permission: 'unknown', lastFixAt: null, lastSentAt: null, queued: 0, problem: null,
};

type Fix = { lat: number; lng: number; speed_kmh: number | null; heading: number | null; recorded_at: string; booking_id: string | null };
const queue: Fix[] = [];

// ── Build 36 (G): app diary ─────────────────────────────────────────────────
// A few small events (service started and why, app to front / background, push
// wake, ride tag, points per 5 min) kept on the phone and sent with
// log_app_events, so a silent phone can be explained from Supabase. Never blocks
// or delays a GPS point; any error here is swallowed.
type DiaryEvent = { id: string; at: string; kind: string; detail?: Record<string, unknown> };
const diaryQueue: DiaryEvent[] = [];
const diaryRunId = Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
let diarySeq = 0;
let diaryLoaded = false;
let diaryMissing = false;            // log_app_events not installed → diary off for this run
let diarySaving = false;
let diarySaveAgain = false;
let diaryInFlightSince = 0;
let diaryRetryAt = 0;
let lastDiaryFlushAt = 0;
function diary(kind: string, detail?: Record<string, unknown>): void {
  try {
    if (diaryMissing || loggedOut) return;                          // after logout nothing is written (never sent as the next driver)
    diaryQueue.push({ id: `${diaryRunId}-${++diarySeq}`, at: new Date().toISOString(), kind, detail: { ...(detail ?? {}), fg: AppState.currentState === 'active' } });
    while (diaryQueue.length > DIARY_MAX) diaryQueue.shift();
    void saveDiary();
  } catch (_) {}
}
async function saveDiary(): Promise<void> {
  if (!diaryLoaded) return;                                         // never overwrite what is on disk before it was read
  if (diarySaving) { diarySaveAgain = true; return; }
  diarySaving = true;
  try {
    do { diarySaveAgain = false; await AsyncStorage.setItem(KEY_DIARY, JSON.stringify(diaryQueue)); } while (diarySaveAgain);
  } catch (_) {} finally { diarySaving = false; }
}
async function loadDiary(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(KEY_DIARY);
    const arr = raw ? JSON.parse(raw) : null;
    if (Array.isArray(arr)) {
      const have = new Set(diaryQueue.map((e) => e.id));
      const old = arr.filter((e: any) => e && typeof e.id === 'string' && typeof e.kind === 'string' && typeof e.at === 'string' && !have.has(e.id));
      diaryQueue.unshift(...old);
      while (diaryQueue.length > DIARY_MAX) diaryQueue.shift();
    }
  } catch (_) {}
  diaryLoaded = true;
  void saveDiary();
}
async function flushDiary(force: boolean): Promise<void> {
  try {
    if (diaryMissing || !diaryLoaded || !driverId || loggedOut || diaryQueue.length === 0) return;
    const now = Date.now();
    if (diaryInFlightSince > 0 && now - diaryInFlightSince < 30_000) return;   // one at a time (a hung call is released after 30 s)
    if (now < diaryRetryAt) return;
    if (!force && diaryQueue.length < 20 && now - lastDiaryFlushAt < DIARY_EVERY_MS) return;
    diaryInFlightSince = now; lastDiaryFlushAt = now;
    const mine = now;
    const id = driverId;
    const batch = diaryQueue.slice(0, DIARY_BATCH);
    try {
      const { data, error } = await rpcPlain('log_app_events', { p_driver_id: id, p_events: batch });
      if (driverId !== id) return;                                  // logged out meanwhile (the queue was cleared)
      const drop = () => {
        const done = new Set(batch.map((e) => e.id));
        for (let i = diaryQueue.length - 1; i >= 0; i--) if (done.has(diaryQueue[i].id)) diaryQueue.splice(i, 1);
        void saveDiary();
      };
      if (!error && typeof data === 'string' && data.startsWith('ok')) { diaryRetryAt = 0; drop(); return; }
      if (String(error?.code ?? '') === 'PGRST202') { diaryMissing = true; diaryQueue.length = 0; void saveDiary(); return; }
      if (data === 'bad_events' || data === 'too_many_events') { drop(); return; }   // never let one bad batch block the rest
      diaryRetryAt = Date.now() + DIARY_RETRY_MS;
    } finally {
      if (diaryInFlightSince === mine) diaryInFlightSince = 0;
    }
  } catch (_) {
    diaryRetryAt = Date.now() + DIARY_RETRY_MS;
  }
}
// Points per 5 minutes (deliveries from the OS, usable fixes, points the server took).
function maybeStats(): void {
  try {
    const now = Date.now();
    if (!driverId || now - lastStatsAt < STATS_EVERY_MS) return;
    diary('stats', { mins: Math.round((now - lastStatsAt) / 60_000), deliveries: statDeliveries, fixes: statFixes, sent: statSent, alive: statAlive, queued: queue.length, tagged: !!activeBookingId, rb: 1 });   // Build 39: rb = "Route updated" buttons (the server reads it)
    statDeliveries = 0; statFixes = 0; statSent = 0; statAlive = 0; lastStatsAt = now;
  } catch (_) {}
}

// Build 36 (E): a ride the server refused (booking_not_live) is not tagged again for 6 h.
// Kept on the phone too, so a restart of the app does not forget it.
function isRefused(bookingId: string): boolean {
  const t = refusedTags.get(bookingId);
  if (!t) return false;
  if (Date.now() - t > REFUSED_TTL_MS) { refusedTags.delete(bookingId); return false; }
  return true;
}
function markRefused(bookingId: string): void {
  refusedTags.set(bookingId, Date.now());
  saveRefused();
}
function saveRefused(): void {
  try {
    const now = Date.now();
    const keep: Record<string, number> = {};
    for (const [id, at] of refusedTags) if (now - at <= REFUSED_TTL_MS) keep[id] = at;
    void AsyncStorage.setItem(KEY_REFUSED, JSON.stringify(keep)).catch(() => {});
  } catch (_) {}
}
async function loadRefused(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(KEY_REFUSED);
    const obj = raw ? JSON.parse(raw) : null;
    if (obj && typeof obj === 'object' && !loggedOut) {
      const now = Date.now();
      for (const id of Object.keys(obj)) {
        const at = Number(obj[id]);
        if (Number.isFinite(at) && now - at <= REFUSED_TTL_MS && !refusedTags.has(id)) refusedTags.set(id, at);
      }
    }
  } catch (_) {}
}

// ── Build 37 (fix 6): phone clock set wrong by hand → use the server's clock ──
// 0 on every normal phone (the offset is used only when the phone is ≥ 2 min off,
// see serverClockOffsetMs); the dedupe below keeps working on the phone's own times.
function clockOffsetMs(): number {
  const off = serverClockOffsetMs();
  if (off !== lastClockOffsetMs) {
    lastClockOffsetMs = off;
    diary('clock_offset', { offset_s: Math.round(off / 1000) });
  }
  return off;
}
function nowIso(): string { return new Date(Date.now() + clockOffsetMs()).toISOString(); }
// The time of an OS reading. Some phones stamp GPS readings with the satellites'
// time (already right even when the phone clock is wrong), others with the phone
// clock: the correction is added only when the reading is closer to the phone clock.
function fixIso(ts: number): string {
  const off = clockOffsetMs();
  if (off === 0) return new Date(ts).toISOString();
  const now = Date.now();
  return new Date(Math.abs(now + off - ts) < Math.abs(now - ts) ? ts : ts + off).toISOString();
}

// ── Build 37 (fix 4): "alive" while the phone has only rough / repeated readings ──
// During a ride such readings are skipped (km from accurate points only, AK). The
// server then hears nothing and the tracking link turns "lost" after 30 s although
// the phone is fine (tunnel, towers, underground). driver_alive only refreshes the
// driver's "last heard" time: no position, no trail, no km. Sent ONLY when Android
// is delivering readings — a phone that delivers nothing sends nothing, so a real
// problem still shows (and the gps_wake / ops alert still fire).
async function maybeAlive(): Promise<void> {
  try {
    const now = Date.now();
    if (now < aliveMissingUntil || !driverId || loggedOut || isPaused()) return;
    if (now - lastFreshSentAt < ALIVE_EVERY_MS) return;              // a real, recent point just reached the server
    if (now - lastAliveAt < ALIVE_EVERY_MS) return;
    if (aliveInFlightSince > 0 && now - aliveInFlightSince < 20_000) return;
    lastAliveAt = now; aliveInFlightSince = now;
    const mine = now;
    const id = driverId;
    try {
      const { data, error } = await rpcPlain('driver_alive', { p_driver_id: id });
      if (String(error?.code ?? '') === 'PGRST202') { aliveMissingUntil = Date.now() + 10 * 60_000; diary('alive_missing', {}); return; }
      if (!error && data === 'ok') statAlive++;
    } finally {
      if (aliveInFlightSince === mine) aliveInFlightSince = 0;
    }
  } catch (_) {}
}

// ── Build 37 (fix 5): points not sent yet are kept on the phone ─────────────
// Android may close the background copy of Gozy at any time (it does so 2 s after
// the last task when Gozy was started without a screen); without this the points
// still waiting in memory were lost. Saved at most every 10 s, restored once per
// start for the SAME driver (points ≤ 12 h old). A point the server already has is
// answered ok_duplicate and simply removed.
function saveQueue(force = false): void {
  try {
    if (!driverId || loggedOut || queueRestoreState !== 2) return;
    const now = Date.now();
    if (queue.length === 0) {
      if (!queueSavedNonEmpty) return;
      queueSavedNonEmpty = false; lastQueueSaveAt = now;
      void AsyncStorage.removeItem(KEY_QUEUE).catch(() => {});
      return;
    }
    const every = queue.length > QUEUE_SAVE_BIG_POINTS ? QUEUE_SAVE_BIG_EVERY_MS : QUEUE_SAVE_EVERY_MS;
    if (!force && now - lastQueueSaveAt < every) return;
    if (queueSaving) return;
    lastQueueSaveAt = now; queueSavedNonEmpty = true; queueSaving = true;
    const payload = JSON.stringify({ driverId, savedAt: now, points: queue });
    AsyncStorage.setItem(KEY_QUEUE, payload).catch(() => {}).finally(() => { queueSaving = false; });
  } catch (_) {
    queueSaving = false;
  }
}
async function restoreQueueOnce(): Promise<void> {
  if (queueRestoreState !== 0 || !driverId || loggedOut) return;
  queueRestoreState = 1;
  const id = driverId;
  try {
    const raw = await AsyncStorage.getItem(KEY_QUEUE);
    if (raw) queueSavedNonEmpty = true;                             // a saved copy exists → removed once the queue is empty
    const obj = raw ? JSON.parse(raw) : null;
    const savedAt = Number(obj?.savedAt);
    if (obj && obj.driverId === id && driverId === id && !loggedOut && Array.isArray(obj.points)
        && Number.isFinite(savedAt) && Math.abs(Date.now() - savedAt) < QUEUE_RESTORE_MAX_AGE_MS) {
      const key = (f: { recorded_at: string; lat: number; lng: number }) => `${f.recorded_at}|${f.lat}|${f.lng}`;
      const have = new Set(queue.map(key));
      const old: Fix[] = obj.points
        .filter((f: any) => f && typeof f.lat === 'number' && typeof f.lng === 'number' && typeof f.recorded_at === 'string'
          && Number.isFinite(Date.parse(f.recorded_at)) && !have.has(key(f)))
        .map((f: any) => ({ lat: f.lat, lng: f.lng, speed_kmh: typeof f.speed_kmh === 'number' ? f.speed_kmh : null,
          heading: typeof f.heading === 'number' ? f.heading : null, recorded_at: f.recorded_at,
          booking_id: typeof f.booking_id === 'string' ? f.booking_id : null }));
      if (old.length) {
        queue.unshift(...old);
        queue.sort((a, b) => (a.recorded_at < b.recorded_at ? -1 : a.recorded_at > b.recorded_at ? 1 : 0));
        while (queue.length > QUEUE_MAX) queue.shift();
        health.queued = queue.length;
        diary('queue_restored', { points: old.length });
      }
    }
  } catch (_) {}
  if (driverId === id && !loggedOut && queueRestoreState === 1) queueRestoreState = 2;
}

// ── Persistence (so a headless wake-up after process death still knows who we are)
async function loadIdentity(): Promise<void> {
  if (driverId || loggedOut) return;                                // Build 30: never re-read a logged-out driver
  try {
    const [d, t, ta] = await Promise.all([AsyncStorage.getItem(KEY_DRIVER), AsyncStorage.getItem(KEY_TRIP), AsyncStorage.getItem(KEY_TRIP_AT)]);
    if (loggedOut) return;                                          // a logout landed during the read
    if (d && !driverId) driverId = d;
    if (t && !activeBookingId) {
      // Build 36 (E): a saved tag older than 6 h (or without a time) is ignored —
      // the launch / restart re-check from my_trips sets the live ride again.
      const at = Number(ta ?? 0);
      if (at > 0 && Date.now() - at <= TAG_MAX_AGE_MS && !isRefused(t)) { activeBookingId = t; activeBookingAt = at; }
      else { diary('tag_cleared', { booking: t, source: 'saved_too_old' }); void saveIdentity(); }
    }
  } catch (_) {}
}
async function saveIdentity(): Promise<void> {
  try {
    if (driverId) await AsyncStorage.setItem(KEY_DRIVER, driverId); else await AsyncStorage.removeItem(KEY_DRIVER);
    if (activeBookingId) {
      await AsyncStorage.setItem(KEY_TRIP, activeBookingId);
      await AsyncStorage.setItem(KEY_TRIP_AT, String(activeBookingAt || Date.now()));
    } else {
      await AsyncStorage.removeItem(KEY_TRIP);
      await AsyncStorage.removeItem(KEY_TRIP_AT);
    }
  } catch (_) {}
}

// ── Turn an OS location into our fix ────────────────────────────────────────
function toFix(loc: Location.LocationObject): Fix | null {
  const c = loc.coords;
  if (c.latitude == null || c.longitude == null) return null;
  if (c.latitude === 0 && c.longitude === 0) return null;                 // classic "no fix" reading
  // Build 32: a rough fix (accuracy > 150 m) is SENT while NO trip is live, so
  // the driver stays visible on the ops map between rides. During a live trip
  // it is still DROPPED: the server files every point of the driver into the
  // open ride's history and km (Step 2, 15 Oct), tagged or not, and km must be
  // built from accurate points only (AK).
  const rough = c.accuracy != null && c.accuracy > MAX_ACCURACY_M;
  if (rough && activeBookingId) return null;
  const ts = loc.timestamp || Date.now();
  // Duplicate / out-of-order delivery → drop. Build 30: unless nothing was
  // accepted for 10 s — then one wrong (future) clock reading can no longer
  // block every real fix that follows it.
  // The release only applies to a fix that is itself fresh (≤ 2 min old), so an
  // Android redelivery of an old, already-sent batch is still dropped.
  // Build 32: a phone lying still may hand back the SAME reading again and
  // again (same OS timestamp). Off-trip, such a repeat is still sent - at most
  // once per second, stamped now, untagged - so the driver stays alive on the
  // map. Only a FRESH repeat (the reading is ≤ 5 s old): an old redelivered
  // batch is dropped as before, so the marker never jumps backwards. During a
  // live trip repeats are dropped (history / km stay clean).
  const duplicate = acceptedTs.has(ts)
    || (ts <= lastAcceptedTs && (Date.now() - lastAcceptedWallAt < DEDUPE_RELEASE_MS || Date.now() - ts > HEARTBEAT_MAX_AGE_MS));
  if (duplicate) {
    if (activeBookingId) return null;
    if (Date.now() - ts > 5000) return null;                                // stale redelivery → drop
    if (Date.now() - lastUntaggedSentAt < 1000) return null;              // ≤ 1 per second
    lastUntaggedSentAt = Date.now();
    return { lat: c.latitude, lng: c.longitude, speed_kmh: null, heading: null, recorded_at: nowIso(), booking_id: null };
  }
  lastAcceptedTs = ts;
  lastAcceptedWallAt = Date.now();
  acceptedTs.add(ts); acceptedTsOrder.push(ts);
  while (acceptedTsOrder.length > 300) acceptedTs.delete(acceptedTsOrder.shift() as number);
  const speed_kmh = c.speed   != null && c.speed   >= 0 ? Math.round(c.speed * 3.6) : null;
  const heading   = c.heading != null && c.heading >= 0 ? Math.round(c.heading)     : null;
  return { lat: c.latitude, lng: c.longitude, speed_kmh, heading, recorded_at: fixIso(ts), booking_id: activeBookingId };   // Build 37 (fix 6): unchanged on a normal phone
}

function enqueue(fixes: Fix[]): void {
  for (const f of fixes) queue.push(f);
  while (queue.length > QUEUE_MAX) queue.shift();                          // drop the oldest, keep the newest
  health.queued = queue.length;
}

// ── Sending ─────────────────────────────────────────────────────────────────
// One network call per delivery. The batch RPC accepts many points at once and
// keeps the real timestamps of backfilled (queued) points; the single-point RPC
// is the pre-Build-22 path and is used only until the batch function exists.
// Each network call is given RPC_TIMEOUT_MS; a hung radio must not hold the
// OS task open (Android force-finishes it at ~15 s).
const RPC_TIMEOUT_MS = 8000;
let flushAbort: AbortController | null = null;                     // Build 32: the flush's in-flight request, so a takeover can cancel it
let inFlush = false;                                               // Build 32: rpcWithTimeout called from flush() (not from the heartbeat)
async function rpcWithTimeout(name: string, args: Record<string, unknown>): Promise<{ data: any; error: any; status: number }> {
  const ctrl = new AbortController();
  if (inFlush) flushAbort = ctrl;
  const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
  try {
    const res: any = await supabase.rpc(name, args).abortSignal(ctrl.signal);
    return { data: res?.data, error: res?.error, status: Number(res?.status ?? 0) };
  } catch (e: any) {
    return { data: null, error: { message: String(e?.message ?? e) }, status: 0 };   // aborted / no network
  } finally {
    clearTimeout(timer);
  }
}
// Build 36: diary / my_trips calls — own abort controller, never touches the GPS send state.
async function rpcPlain(name: string, args: Record<string, unknown>): Promise<{ data: any; error: any; status: number }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
  try {
    const res: any = await supabase.rpc(name, args).abortSignal(ctrl.signal);
    return { data: res?.data, error: res?.error, status: Number(res?.status ?? 0) };
  } catch (e: any) {
    return { data: null, error: { message: String(e?.message ?? e) }, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

// `sent` = how many of the batch (in order) the server has definitely accepted,
// so a failure part-way through the single-point fallback never re-sends them.
async function sendBatch(batch: Fix[]): Promise<{ ok: boolean; transient: boolean; codes: string[]; sent: number; status?: number }> {
  const id = driverId;                                                // Build 37: the same driver for the whole call (a login change during an await never relabels these points)
  if (!batchRpcMissing) {
    let { data, error, status } = await rpcWithTimeout('update_my_locations', { p_driver_id: id, p_points: batch });
    if (error && (status === 401 || status === 403)) {
      // Build 32: the login token expired while the app was in the background
      // (timers paused → no auto-refresh). Refresh once and retry; if that fails
      // too, keep the points and try again later — never drop them.
      try { await withTimeout(supabase.auth.refreshSession().then(() => undefined), OS_CALL_TIMEOUT_MS, undefined); } catch (_) {}
      ({ data, error, status } = await rpcWithTimeout('update_my_locations', { p_driver_id: id, p_points: batch }));
      if (error && (status === 401 || status === 403)) return { ok: false, transient: true, codes: [], sent: 0, status };
    }
    if (!error) return { ok: true, transient: false, codes: Array.isArray(data) ? (data as string[]) : [], sent: batch.length };
    const msg = String(error.message ?? '');
    const missing = String((error as any).code ?? '') === 'PGRST202' || (/update_my_locations/.test(msg) && /not (exist|find)|schema cache/i.test(msg));
    if (missing) { batchRpcMissing = true; console.warn('update_my_locations not installed — falling back to single-point RPC'); }
    else return { ok: false, transient: isTransient(status), codes: [], sent: 0, status };
  }
  // Fallback: one call per point (pre-Build-22 behaviour). The backend re-stamps
  // any point older than 5 minutes with "now", which would drag the customer's
  // live marker backwards — so stale points are dropped here, not sent.
  const codes: string[] = [];
  const freshAfter = Date.now() + clockOffsetMs() - 4 * 60_000;   // Build 37: same clock as recorded_at
  let sent = 0;
  for (const f of batch) {
    if (new Date(f.recorded_at).getTime() < freshAfter) { codes.push('skipped_stale'); sent++; continue; }
    if (inFlush) sendingSince = Date.now();                           // Build 32: one point = one 10 s budget (flush only)
    const { data, error, status } = await rpcWithTimeout('update_my_location', {
      p_driver_id: id, p_lat: f.lat, p_lng: f.lng, p_booking_id: f.booking_id,
      p_speed_kmh: f.speed_kmh, p_heading: f.heading, p_recorded_at: f.recorded_at,
    });
    if (error) return { ok: false, transient: isTransient(status), codes, sent, status };
    codes.push(String(data ?? ''));
    sent++;
  }
  return { ok: true, transient: false, codes, sent };
}

// supabase-js puts the HTTP status on the RESPONSE, not on the error. A status
// of 0 means the request never reached the server (offline, DNS, timeout).
function isTransient(status: number | null | undefined): boolean {
  const s = Number(status ?? 0);
  if (!s) return true;
  return s >= 500 || s === 429 || s === 408;
}

function removeFromQueue(items: Fix[]): void {
  const set = new Set(items);
  for (let i = queue.length - 1; i >= 0; i--) if (set.has(queue[i])) queue.splice(i, 1);
  health.queued = queue.length;
}

// Build 37 (fix 4): the server refreshes the driver's "last heard" time only for
// points younger than 5 min (older ones are history). Sending an old backlog
// (after a dead zone / a restart) therefore does not keep the link Live — "alive"
// does, until the recent points are through.
function noteFreshSent(accepted: Fix[]): void {
  const freshAfter = Date.now() + clockOffsetMs() - 4 * 60_000;
  for (const f of accepted) {
    if (Date.parse(f.recorded_at) >= freshAfter) { lastFreshSentAt = Date.now(); return; }
  }
}

// maxRounds: 1 when called from the OS task (keep the task short), 3 from the
// watchdog / foreground return (drain a backlog).
async function flush(maxRounds = 3): Promise<void> {
  if (isSending() || isPaused()) return;
  if (sendRetryAt > 0 && Date.now() < sendRetryAt) return;          // Build 36 (F): 3 s after a failed send
  if (sendingSince > 0) {
    console.warn('location: previous send stuck > 10 s — abandoning it');
    try { flushAbort?.abort(); } catch (_) {}                         // free the socket; its late reply is ignored anyway
  }
  const mySend = ++sendSeq;                                           // Build 32: this flush owns the send flag
  sendingSince = Date.now();
  try {
    await loadIdentity();
    if (!driverId) return;
    await restoreQueueOnce();                                       // Build 37 (fix 5): once per start
    if (mySend !== sendSeq) return;                                 // taken over while reading
    let rounds = 0;
    while (queue.length > 0 && !isPaused() && rounds < maxRounds) {
      rounds++;
      const batch = queue.slice(0, BATCH_MAX);
      const seq = startSeq;
      sendingSince = Date.now();                                      // each network round gets its own 10 s
      inFlush = true;
      let res: Awaited<ReturnType<typeof sendBatch>>;
      try { res = await sendBatch(batch); } finally { if (mySend === sendSeq) inFlush = false; }   // an abandoned flush must not clear the owner's flag
      if (seq !== startSeq) return;                                   // a logout/login happened meanwhile — this reply belongs to the old session
      if (mySend !== sendSeq) {
        // Build 32: we were abandoned as stuck, but the server DID accept these
        // points — take them out of the queue so the owner does not send them
        // again (removal is by object identity: safe even if already re-sent).
        if (res.ok || res.sent > 0) { removeFromQueue(batch.slice(0, res.sent)); health.lastSentAt = Date.now(); noteFreshSent(batch.slice(0, res.sent)); }
        return;
      }
      // Build 30: the server refused the DRIVER (not the points) → keep the
      // batch, pause 60 s, retry later. Nothing is lost.
      if (res.codes.length > 0 && res.codes.every((c) => c === 'forbidden' || c === 'driver_not_found')) {
        handleResult(res.codes[0], batch[0]);
        break;
      }
      // Whatever the server definitely accepted is done with, even on a failure part-way.
      const accepted = batch.slice(0, res.sent);
      if (accepted.length) {
        removeFromQueue(accepted);
        health.lastSentAt = Date.now();
        noteFreshSent(accepted);                                      // Build 37 (fix 4)
        statSent += accepted.length;
        for (let i = 0; i < accepted.length && i < res.codes.length; i++) handleResult(res.codes[i], accepted[i]);
      }
      if (res.ok) { headFailures = 0; sendRetryAt = 0; continue; }
      if (res.transient) {                                            // offline / server busy — keep the rest, try again in 3 s
        sendRetryAt = Date.now() + SEND_BACKOFF_MS;                   // Build 36 (F): no hammering, no resend every second
        if (Date.now() - lastSendFailDiaryAt > 60_000) {
          lastSendFailDiaryAt = Date.now();
          diary('send_failed', { status: res.status ?? 0, queued: queue.length });
        }
        break;
      }
      // The server rejected the batch as a whole. Retry a few times, then drop
      // the whole batch so one bad point cannot block everything behind it.
      headFailures++;
      if (headFailures >= HEAD_FAIL_MAX) {
        const rest = batch.slice(res.sent);
        removeFromQueue(rest);
        headFailures = 0;
        console.warn(`location: dropped ${rest.length} fixes the server kept rejecting`);
        continue;
      }
      break;
    }
  } catch (e) {
    console.warn('location send threw:', e);
  } finally {
    if (mySend === sendSeq) sendingSince = 0;                         // only the owner releases the flag
    saveQueue();                                                    // Build 37 (fix 5): at most every 10 s
  }
}

function handleResult(code: string | null, fix: Fix | undefined): void {
  if (!code) return;
  if (code === 'booking_not_live') {
    // The trip THIS fix was tagged with is finished / not live. Stop tagging it.
    const stale = fix?.booking_id ?? activeBookingId;
    if (stale && !isRefused(stale)) diary('booking_not_live', { booking: stale });
    if (stale) markRefused(stale);                                   // Build 36 (E): not tagged again for 6 h
    if (stale && activeBookingId === stale) { activeBookingId = null; activeBookingAt = 0; tagGen++; void saveIdentity(); }
    for (const f of queue) if (f.booking_id === stale) f.booking_id = null;
    console.warn('update_my_location: booking_not_live — cleared trip', stale);
    return;
  }
  if (code === 'bad_points' || code === 'too_many_points') {
    console.warn('update_my_locations rejected the batch shape:', code);
    return;
  }
  if (code === 'driver_not_found' || code === 'forbidden') {
    // Build 30: pause, do not stop. A token refresh race or a momentary server
    // state used to kill location until the driver re-logged in. Now we wait
    // 60 s and try again; the service keeps collecting fixes meanwhile.
    fatalUntil = Date.now() + FATAL_PAUSE_MS;
    health.problem = 'Location paused: the server did not accept this driver. Retrying…';
    console.warn('update_my_location fatal:', code, '— pausing sends for 60 s');
    return;
  }
  if (code.startsWith('ok')) { fatalUntil = 0; if (health.problem?.startsWith('Location paused')) health.problem = null; }
  if (code.startsWith('ok_') && code !== 'ok_on_trip' && code !== lastPartialCode) {
    lastPartialCode = code;                                           // log a partial code once, not once a second
    console.warn('update_my_location partial:', code);
  }
}

// ── The OS delivers fixes here — foreground AND background, one path ─────────
// Defined at module top level; the module is imported from index.js so this
// runs before the OS can deliver a batch to a headless runtime.
try {
  TaskManager.defineTask(TASK_NAME, async ({ data, error }: any) => {
    if (AppState.currentState !== 'active') noteOffScreen();       // Build 37 (fix 2): also when Android started Gozy without a screen
    if (error) { console.warn('location task error:', error?.message ?? error); return; }
    const locations: Location.LocationObject[] = data?.locations ?? [];
    lastRawDeliveryAt = Date.now();
    statDeliveries++;
    if (!locations.length) return;
    await loadIdentity();
    if (!driverId) {
      // Build 30: nobody is logged in. If a logout failed to stop the native
      // service, stop it here instead of collecting points for the next driver.
      if (!started) void Location.stopLocationUpdatesAsync(TASK_NAME).catch(() => {});
      return;
    }
    // The OS may hand a batch out of order; sort so the dedupe never rejects a genuinely new fix.
    locations.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const fixes: Fix[] = [];
    for (const loc of locations) { const f = toFix(loc); if (f) fixes.push(f); }
    if (!fixes.length) {
      // Build 37: readings arrived but none is sent (rough / repeated during a
      // ride). Points still waiting are sent now (fix 5); during a ride "alive"
      // keeps the tracking link Live without a position (fix 4).
      if (queue.length || queueRestoreState === 0) await flush(1);   // (also reads the points saved before a restart)
      if (activeBookingId) void maybeAlive();                       // never holds the task (own 20-s guard)
      maybeStats();
      return;
    }
    health.lastFixAt = Date.now();
    statFixes += fixes.length;
    enqueue(fixes);
    // Send now — every second, on a trip or not (AK, 15 Sep 2026). One bounded
    // network round (8 s cap) so the OS task stays short; a backlog is drained
    // by the watchdog / foreground return. Re-delivered points from Android's
    // job merging are caught by the timestamp dedupe.
    await flush(1);
    if (activeBookingId && queue.length > BATCH_MAX) void maybeAlive();    // Build 37 (fix 4): old backlog still going out → link stays Live
    saveQueue();                                                    // Build 37 (fix 5): also when the send was skipped (busy / 3-s pause)
    maybeStats();                                                   // Build 36 (G): diary, never blocks the points
    if (queue.length === 0) void flushDiary(false);
  });
} catch (err) {
  console.error('Failed to register location task:', err);
}

// ── The ONE service ─────────────────────────────────────────────────────────
// Build 36 (A): startService() is called ONLY by ensureService(), and only when
// the service is NOT healthy. On a running service the call re-registers the task
// (stop + start of the stream), so it is never made "just in case" any more.
async function startService(reason: string, allowBackground: boolean): Promise<boolean> {
  if (!started) return false;                                       // never (re)start outside a live session
  const onScreen = AppState.currentState === 'active';
  if (!onScreen && !allowBackground) return false;                  // B: only the gps_wake push may start it from the background
  lastStartAttemptAt = Date.now();
  const seq = startSeq;                                             // Build 30: detect a logout during the native call
  try {
    await Location.startLocationUpdatesAsync(TASK_NAME, {
      accuracy:                         Location.Accuracy.BestForNavigation,
      timeInterval:                     FIX_INTERVAL_MS,
      distanceInterval:                 0,
      deferredUpdatesInterval:          0,      // deliver as they happen
      deferredUpdatesDistance:          0,
      pausesUpdatesAutomatically:       false,  // iOS: never auto-pause
      activityType:                     Location.ActivityType.AutomotiveNavigation,
      showsBackgroundLocationIndicator: true,   // iOS blue pill
      foregroundService: {                      // Android: the persistent "Gozy is on" notification
        notificationTitle: FGS_TITLE,
        notificationBody:  FGS_BODY,
        notificationColor: '#0F6E56',
        killServiceOnDestroy: false,            // keep the service if the app is swiped away
      },
    });
    if (seq !== startSeq || !started) {                             // session changed while the OS was starting us
      if (!started) await stopService();                            // undo ONLY if no newer session is live
      return false;
    }
    health.running = true;
    health.problem = health.permission === 'while_using' ? health.problem : null;
    if (onScreen) lastOnScreenStartOkAt = Date.now();
    void recheckTag(reason);                                        // Build 36 (E): ride tag re-checked after every (re)start
    return true;
  } catch (e: any) {
    health.running = false;
    const msg = String(e?.message ?? e);
    // Tapping Maps in the same instant as a start attempt: the OS says "not
    // foregrounded". Not the driver's fault — the next check retries.
    // Build 30: never overwrite the Settings message when permission is the problem.
    if (!/in the background/i.test(msg) && health.permission !== 'denied') health.problem = 'Location could not start. Open Gozy and tap Go Online again.';
    console.warn('startLocationUpdatesAsync failed:', msg);
    diary('service_start_failed', { reason, msg: msg.slice(0, 160) });
    return false;
  }
}

// ── Build 36: is the service healthy? (A, B, D, H) ──────────────────────────
// Healthy = task registered + its notification "Gozy — you are online" shown
// (when this phone lets us see it) + a fix from the OS in the last 10 s.
// Only an UNHEALTHY service is started again, at most once every 10 s (B: a start
// gets 10 s to deliver a fix). On screen any caller may start it; in the
// background only the gps_wake push (H), and only with "Allow all the time".
type EnsureResult = 'healthy' | 'started' | 'waiting' | 'skipped' | 'failed';
let lastStartDiaryAt = 0;
let lastStartDiaryWhy = '';
let startDiaryRepeats = 0;
function ensureService(reason: string, fromPush = false): Promise<EnsureResult> {
  if (ensureInFlight && Date.now() - ensureInFlightSince < 60_000) return ensureInFlight;   // one check at a time, shared
  const p: Promise<EnsureResult> = doEnsure(reason, fromPush)
    .catch((e) => { console.warn('location check threw:', e); return 'failed' as EnsureResult; })
    .finally(() => { if (ensureInFlight === p) ensureInFlight = null; });
  ensureInFlight = p; ensureInFlightSince = Date.now();
  return p;
}
async function doEnsure(reason: string, fromPush: boolean): Promise<EnsureResult> {
  if (!started) return 'skipped';
  const seq = startSeq;
  const onScreen = AppState.currentState === 'active';
  if (!onScreen && !fromPush) return 'skipped';                     // B: starts only while Gozy is on screen (H is the exception)
  const registered = await withTimeout<boolean | null>(Location.hasStartedLocationUpdatesAsync(TASK_NAME), OS_CALL_TIMEOUT_MS, null);
  if (seq !== startSeq || !started) return 'skipped';
  let fgs = fgsUnreliable ? null : await fgsNotificationShown();
  if (seq !== startSeq || !started) return 'skipped';
  const now = Date.now();
  if (registered !== null) health.running = registered;
  // Self-test of the notification sign: Gozy started the service ON SCREEN (so the
  // notification must be there) and twice it still did not show → this phone hides
  // it (its channel switched off …) → stop using the sign for this session.
  if (fgs === true) fgsMissStreak = 0;
  else if (fgs === false && lastOnScreenStartOkAt > fgsMissCountedFor && now - lastOnScreenStartOkAt > 3_000) {
    fgsMissCountedFor = lastOnScreenStartOkAt;
    if (++fgsMissStreak >= 2) { fgsUnreliable = true; fgs = null; diary('fgs_sign_off', { reason }); }
  }
  // A fix in the last 10 s (on screen a new session / a start also gets its 10 s).
  const lastProgress = Math.max(lastRawDeliveryAt ?? 0, lastStartAttemptAt, onScreen ? sessionStartedAt : 0);
  const fresh = now - lastProgress < HEALTH_FIX_MS;
  let why: string | null = null;
  if (registered === false) why = 'not_running';
  else if (fgs === false) why = 'no_notification';
  else if (!fresh) why = 'no_fix';
  // The notification cannot be seen on this phone, Gozy has not started the service on
  // screen yet in this run, and location is only "while using": then a task the phone
  // brought back by itself surely runs WITHOUT its foreground service (Android allows it
  // only with "Allow all the time") — so it is not healthy: start it once, on screen.
  if (!why && fgs === null && registered === true && onScreen && lastOnScreenStartOkAt === 0 && Platform.OS === 'android') {
    const bgp = await withTimeout(Location.getBackgroundPermissionsAsync(), QUICK_CALL_TIMEOUT_MS, null);
    if (seq !== startSeq || !started) return 'skipped';
    if (bgp && bgp.status !== 'granted') why = 'no_foreground_service';
  }
  if (!why) return 'healthy';
  if (now - lastStartAttemptAt < RESTART_GAP_MS) return 'waiting'; // B: the last start still has its 10 s
  if (why === 'no_fix') {
    // Location switched off on the phone: a restart cannot help (nothing to deliver).
    const on = await withTimeout<boolean>(Location.hasServicesEnabledAsync(), QUICK_CALL_TIMEOUT_MS, true);
    if (seq !== startSeq || !started) return 'skipped';
    if (!on) {
      if (!locationOffLogged) { locationOffLogged = true; diary('location_off', { reason }); }
      return 'skipped';
    }
    locationOffLogged = false;
  }
  // No foreground permission → starting is pointless; keep the Settings message.
  const fg = await withTimeout(Location.getForegroundPermissionsAsync(), OS_CALL_TIMEOUT_MS, null);
  if (seq !== startSeq || !started) return 'skipped';
  if (fg && fg.status !== 'granted') {
    health.permission = 'denied';
    health.problem = 'Gozy needs location access. Please allow it in Settings.';
    return 'skipped';
  }
  if (health.permission === 'denied' && fg?.status === 'granted') health.permission = 'while_using';
  if (!onScreen) {
    // H: from the background Android allows it only with "Allow all the time".
    const bg = await withTimeout(Location.getBackgroundPermissionsAsync(), OS_CALL_TIMEOUT_MS, null);
    if (seq !== startSeq || !started) return 'skipped';
    if (bg?.status !== 'granted') { diary('service_start_skipped', { reason, why, perm: 'not_all_the_time' }); return 'skipped'; }
  }
  // Gozy may have gone to the background during the reads above: re-check (B).
  const inFront = AppState.currentState === 'active';
  if (!inFront && !fromPush) return 'skipped';
  const quietS = lastRawDeliveryAt ? Math.round((now - lastRawDeliveryAt) / 1000) : null;
  const ok = await withTimeout(startService(reason, fromPush), OS_CALL_TIMEOUT_MS, false);
  // Diary: every start; the same reason repeating (e.g. no fix indoors) is summed up once a minute.
  if (why !== lastStartDiaryWhy || Date.now() - lastStartDiaryAt > 60_000) {
    diary('service_start', { reason, why, ok, bg: !inFront, quiet_s: quietS, repeats: startDiaryRepeats });
    lastStartDiaryAt = Date.now(); lastStartDiaryWhy = why; startDiaryRepeats = 0;
  } else {
    startDiaryRepeats++;
  }
  return ok ? 'started' : 'failed';
}

// Build 36: is the service notification on screen? null = this phone does not let
// us see it (notifications off / not Android) — then the sign is simply not used.
async function fgsNotificationShown(): Promise<boolean | null> {
  if (Platform.OS !== 'android') return null;
  try {
    const perm: any = await withTimeout<any>(Notifications.getPermissionsAsync(), QUICK_CALL_TIMEOUT_MS, null);
    if (!perm || perm.status !== 'granted') return null;
    const list = await withTimeout<any[] | null>(Notifications.getPresentedNotificationsAsync() as Promise<any[]>, QUICK_CALL_TIMEOUT_MS, null);
    if (!Array.isArray(list)) return null;
    return list.some((n) => n?.request?.content?.title === FGS_TITLE);
  } catch (_) {
    return null;
  }
}

// Build 36 (C): called right before Gozy opens Maps / Waze. Healthy → returns at
// once. Not healthy → starts the service while Gozy is still on screen and waits
// for its first fix, at most ~4 s in total. Never throws: Maps ALWAYS opens.
export async function prepareToLeave(target: string, extra?: Record<string, unknown>): Promise<void> {   // Build 38: extra = { by: 'pin' | 'text' } (how Maps / Waze were given the place)
  const t0 = Date.now();
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
  try {
    // App just opened by a notification tap: the GPS session may still be arming
    // (login read from the phone) — give it a moment, inside the same 4 s.
    while (!started && !loggedOut && Date.now() - t0 < LEAVE_MAX_MS && AppState.currentState === 'active') await sleep(150);
    if (!started) return;
    const left = Math.max(0, LEAVE_MAX_MS - (Date.now() - t0));
    const r = await withTimeout<EnsureResult | 'timeout'>(ensureService('leave_' + target), left, 'timeout');
    // A start was just made (or is still in its 10 s) and no fix came since → wait for one.
    const pending = () => lastStartAttemptAt > 0 && Date.now() - lastStartAttemptAt < HEALTH_FIX_MS && (lastRawDeliveryAt ?? 0) < lastStartAttemptAt;
    if (r !== 'failed' && r !== 'skipped') {
      while (pending() && Date.now() - t0 < LEAVE_MAX_MS && AppState.currentState === 'active') await sleep(200);
    }
    diary('leave_app', { target, result: r, waited_ms: Date.now() - t0, fix: !pending(), ...(extra ?? {}) });
    if (target.startsWith('route')) void flushDiary(true);          // Build 39: the server's 60-s reminder reads it
  } catch (_) {}
}

// Build 39 (23 Nov 2026): a tap on the "Route updated" banner (button or text). Written
// at once, with the change id from the push, so the server does NOT send the 60-s
// reminder. Logged even when the GPS session is not armed yet (cold start from the tap).
// Sent straight away in its OWN call (not through the diary queue, which can wait a minute),
// tried 3 times. 'leave_app' = an event kind the server already takes.
export async function noteRouteTap(forDriver: string | null, detail: Record<string, unknown>): Promise<void> {
  if (!forDriver && !driverId) { try { await loadIdentity(); } catch (_) {} }   // cold start: the saved login
  const id = forDriver || driverId;
  if (!id || loggedOut) return;
  const ev = { id: `${diaryRunId}-rt-${Date.now()}`, at: new Date().toISOString(), kind: 'leave_app',
               detail: { target: 'route_tap', ...detail, fg: AppState.currentState === 'active' } };
  for (let i = 0; i < 3; i++) {
    try {
      const { data, error } = await rpcPlain('log_app_events', { p_driver_id: id, p_events: [ev] });
      if (!error && typeof data === 'string' && data.startsWith('ok')) return;
    } catch (_) {}
    await new Promise((res) => setTimeout(res, 2000));
  }
}

// Build 36 (C): quick check at Arrived / Complete (Gozy is on screen). Never waits.
export function checkLocationNow(reason: string): void {
  try { if (started) void ensureService(reason).catch(() => {}); } catch (_) {}
}

// Build 36 (E): after a (re)start, ask the server which of his rides is live.
async function recheckTag(reason: string): Promise<void> {
  try {
    const now = Date.now();
    if (!driverId || loggedOut) return;
    if (retagInFlightSince > 0 && now - retagInFlightSince < 30_000) return;   // one at a time
    retagInFlightSince = now;
    const mine = now;
    const id = driverId;
    const seq = startSeq;
    const gen = tagGen;
    try {
      const { data, error } = await rpcPlain('my_trips', { p_driver_id: id });
      if (error || seq !== startSeq || driverId !== id || !started) return;
      if (gen !== tagGen) return;                                   // the tag changed meanwhile (Start / Complete) — this answer is older
      if (Array.isArray(data)) retagFromTrips(data, 'recheck_' + reason);
    } finally {
      if (retagInFlightSince === mine) retagInFlightSince = 0;
    }
  } catch (_) {}
}

// Build 30: time-boxed — a hung stop call must not freeze the watchdog or logout.
async function stopService(): Promise<void> {
  try {
    await withTimeout((async () => {
      const running = await Location.hasStartedLocationUpdatesAsync(TASK_NAME).catch(() => false);
      if (running) await Location.stopLocationUpdatesAsync(TASK_NAME);
    })(), OS_CALL_TIMEOUT_MS, undefined);
  } catch (_) {}
  health.running = false;
}

// ── Permissions — CHECKED, reported, same return contract as before ──────────
// Build 34: the Setup screen is the only place that shows location dialogs.
// With prompts disabled this function only READS the permissions (same
// bookkeeping of health.permission / health.problem, no popup).
let permissionPromptsEnabled = false;   // default OFF (structural): only the Setup screen asks
export function setLocationPermissionPrompts(enabled: boolean): void { permissionPromptsEnabled = enabled; }
export async function requestLocationPermissions(): Promise<boolean> {
  try {
    const fg = permissionPromptsEnabled
      ? await Location.requestForegroundPermissionsAsync()
      : await Location.getForegroundPermissionsAsync();
    if (fg.status !== 'granted') {
      health.permission = 'denied';
      health.problem = 'Gozy needs location access. Please allow it in Settings.';
      return false;
    }
    let bg = await Location.getBackgroundPermissionsAsync();
    if (bg.status !== 'granted') {
      // Android 11+: the OS may send the driver to Settings for "all the time";
      // iOS: shows "Change to Always Allow". Either way we CHECK the answer.
      if (permissionPromptsEnabled) { try { bg = await Location.requestBackgroundPermissionsAsync(); } catch {} }
    }
    if (bg.status === 'granted') {
      health.permission = 'always';
      health.problem = null;
    } else {
      health.permission = 'while_using';
      health.problem = Platform.OS === 'android'
        ? 'Set Gozy location to "Allow all the time" in Settings, or tracking stops when you open Maps.'
        : 'Set Gozy location to "Always" in Settings so tracking keeps running after a restart.';
    }
    return true;   // foreground granted — same as the previous version
  } catch (err) {
    console.warn('Location permissions error:', err);
    health.permission = 'unknown';
    return false;
  }
}

export function openLocationSettings(): void {
  Linking.openSettings().catch(() => {});
}

// ── Watchdog — Build 36 (D) ─────────────────────────────────────────────────
// The single self-repair loop, from the first second of a session. Every 5 s:
//   a) on screen only: ensureService() — a healthy service is left alone (A); an
//      unhealthy one is started again, at most once every 10 s (B/D). There is no
//      stop + start any more: a stop is made only on logout. Done FIRST, so a slow
//      network send can never delay it;
//   b) drain the queue (bounded by the RPC timeouts);
//   c) heartbeat if nothing was sent for 30 s and nothing is waiting;
//   d) diary: points per 5 min, send the diary about once a minute.
// Note: JS timers are paused by Android while the app is in the background;
// background sends still happen through the OS task → flush(1) path, and the
// gps_wake push repairs the service from the background (H).
let watchdogBusy      = false;
let watchdogBusySince = 0;
const WATCHDOG_BUSY_MAX_MS   = 90_000;   // safety: never let one stuck tick block the loop for good
function startWatchdog(): void {
  if (watchdog) return;
  watchdog = setInterval(async () => {
    if (!started) return;
    // a) on screen only; runs on every tick, never waits behind a slow send below
    //    (one check at a time — ensureService shares a check already running).
    if (AppState.currentState === 'active') void ensureService('watchdog').catch(() => {});
    if (watchdogBusy) {
      if (Date.now() - watchdogBusySince < WATCHDOG_BUSY_MAX_MS) return;
      console.warn('location watchdog: previous tick stuck — releasing');
    }
    watchdogBusy = true; watchdogBusySince = Date.now();
    const seq = startSeq;
    try {
      await flush();                                                // b) every RPC inside is capped at 8 s
      if (seq !== startSeq || !started) return;
      await maybeHeartbeat();                                       // c)
      if (seq !== startSeq || !started) return;
      maybeStats();                                                 // d)
      void flushDiary(false);
    } catch (e) {
      console.warn('location watchdog threw:', e);
    } finally {
      watchdogBusy = false;
    }
  }, WATCHDOG_TICK_MS);
}

// Build 30: "I am alive, roughly here". Only when the normal 1/s stream has
// produced nothing to send for 30 s. Uses the phone's cached last position
// (≤ 2 min old, ≤ 150 m accuracy — same bar as every other fix), stamped NOW,
// with NO booking id. Never while a trip is live: on a trip the stream is the
// only truth for history and km, and the watchdog restarts the service anyway.
async function maybeHeartbeat(): Promise<void> {
  if (heartbeatInFlight || isPaused() || !started || !driverId) return;
  if (activeBookingId) return;                                      // never touch a live trip
  if (isSending() || queue.length > 0) return;                      // real fixes are being / waiting to be sent
  const lastSent = health.lastSentAt ?? sessionStartedAt;
  if (Date.now() - lastSent < HEARTBEAT_AFTER_MS) return;
  heartbeatInFlight = true;
  try {
    const seq = startSeq;
    const last = await withTimeout(
      Location.getLastKnownPositionAsync({ maxAge: HEARTBEAT_MAX_AGE_MS, requiredAccuracy: MAX_ACCURACY_M }),
      OS_CALL_TIMEOUT_MS, null,
    );
    // Re-check everything after the await: a real batch may have arrived meanwhile.
    if (!last || seq !== startSeq || !started || isPaused() || activeBookingId) return;
    if (isSending() || queue.length > 0) return;
    if (Date.now() - (health.lastSentAt ?? sessionStartedAt) < HEARTBEAT_AFTER_MS) return;
    const c = last.coords;
    if (c.latitude == null || c.longitude == null || (c.latitude === 0 && c.longitude === 0)) return;
    if (c.accuracy != null && c.accuracy > MAX_ACCURACY_M) return;
    if ((last.timestamp || 0) < lastAcceptedTs) return;             // cache older than the last real fix we sent → do not move the marker backwards
    const beat: Fix = { lat: c.latitude, lng: c.longitude, speed_kmh: null, heading: null, recorded_at: nowIso(), booking_id: null };
    const res = await sendBatch([beat]);
    if (seq !== startSeq) return;
    if (res.sent > 0) {
      health.lastSentAt = Date.now();
      // No booking id was sent, so 'booking_not_live' cannot apply to this point — never let it clear the live trip.
      if (res.codes[0] && res.codes[0] !== 'booking_not_live') handleResult(res.codes[0], beat);
    }
  } catch (e) {
    console.warn('location heartbeat threw:', e);
  } finally {
    heartbeatInFlight = false;
  }
}
function stopWatchdog(): void {
  if (watchdog) { clearInterval(watchdog); watchdog = null; }
}

// ── Public API ──────────────────────────────────────────────────────────────
// CALL THIS WHILE THE APP IS ON SCREEN (login / Go Online). That is the only
// moment the OS allows the location service to start.
export async function startAlwaysOnLocation(id: string): Promise<void> {
  // Build 30: a different driver while a session is live → close that session first.
  if (started && driverId && driverId !== id) await stopAlwaysOnLocation();
  loggedOut  = false;
  if (driverId !== id) activeBookingId = null;                      // a trip never carries over to another driver
  if (driverId && driverId !== id) {
    // Build 37 (fix 5): points of the previous driver are never sent or saved as this one;
    // a send of theirs still on the way is ignored when it answers (same as a logout).
    startSeq++;
    queue.length = 0; health.queued = 0;
    queueRestoreState = 0; queueSavedNonEmpty = false;
    void AsyncStorage.removeItem(KEY_QUEUE).catch(() => {});
  }
  driverId   = id;
  fatalUntil = 0;
  await saveIdentity();
  // Re-entry while a session is live: just make sure the service is up. The
  // watchdog is already running and will retry if this attempt fails.
  // Build 36 (A): a healthy service is left alone (no restart).
  if (started) { await withTimeout<EnsureResult>(ensureService('login_again'), 30_000, 'failed'); return; }
  // A start is already in flight (autoResume and the login screen both called
  // us): join it if it belongs to THIS session; if it belongs to a session that
  // was logged out meanwhile, do not wait behind it — start fresh now.
  while (startPromise && startPromiseSeq === startSeq) {
    await startPromise;
    if (started) return;
  }
  if (started) return;
  const mySeq = startSeq;
  const p: Promise<void> = doStart(id)
    .catch((e) => console.warn('location start threw:', e))
    .finally(() => { if (startPromise === p) startPromise = null; });
  startPromise = p; startPromiseSeq = mySeq;
  await p;
}

// One listener for the life of the module. On every return to the foreground:
// check the service (Build 36 A: re-start it ONLY if it is not healthy) and drain
// the queue. Build 30: `started` stays true for the whole session even when
// permission is missing, so the watchdog keeps retrying.
function attachAppStateListener(): void {
  if (appStateSub) return;
  appStateSub = AppState.addEventListener('change', async (state) => {
    if (!started) return;
    if (state === 'background') {
      // Going to the background: NOTHING is done to the service (it is already running).
      diary('app_background', {});
      void flushDiary(true);
      saveQueue(true);                                              // Build 37 (fix 5)
      return;
    }
    if (state !== 'active') return;
    const seq = startSeq;
    diary('app_foreground', { last_fix_s: lastRawDeliveryAt ? Math.round((Date.now() - lastRawDeliveryAt) / 1000) : null });
    const bg = await withTimeout(Location.getBackgroundPermissionsAsync(), OS_CALL_TIMEOUT_MS, null);
    if (seq !== startSeq || !started) return;                        // logged out meanwhile
    if (bg?.status === 'granted') { health.permission = 'always'; if (health.problem?.startsWith('Set Gozy')) health.problem = null; }
    await ensureService('foreground');
    await flush();
  });
}

// Build 30 start sequence — nothing here can hang the session:
//   1. mark the session live, arm watchdog + foreground listener (self-repair
//      exists from second 0, whatever happens below);
//   2. foreground permission already granted? (quick read, 10 s cap) → start
//      the service NOW, and check/request the background permission beside it;
//   3. otherwise ask for permissions (the dialog; 60 s cap) and start on "yes".
//      On "no" the session stays live: the watchdog retries every 30 s and the
//      foreground listener retries on every return — so granting in Settings
//      later is picked up without a re-login.
async function doStart(id: string): Promise<void> {
  const mySeq = startSeq;
  started = true;
  sessionStartedAt   = Date.now();
  lastStartAttemptAt = 0;                                           // Build 30: watchdog state is per session
  lastOnScreenStartOkAt = 0;
  fgsMissStreak      = 0;
  fgsMissCountedFor  = 0;
  fgsUnreliable      = false;
  startWatchdog();
  attachAppStateListener();
  diary('session_start', {});

  const fg = await withTimeout(Location.getForegroundPermissionsAsync(), OS_CALL_TIMEOUT_MS, null);
  if (mySeq !== startSeq) return;                                   // stopped while we were asking

  if (fg?.status === 'granted') {
    health.permission = health.permission === 'always' ? 'always' : 'while_using';
    await withTimeout<EnsureResult>(ensureService('login'), 30_000, 'failed');   // Build 36 (A): no restart if already healthy
    if (mySeq !== startSeq) { if (!started) await stopService(); return; }
    // Background ("all the time") permission: check, request if missing — but
    // never let it block. The service above runs either way while on screen.
    void withTimeout(requestLocationPermissions(), 60_000, false);
  } else {
    const ok = await withTimeout(requestLocationPermissions(), 60_000, false);
    if (mySeq !== startSeq) return;
    if (ok) {
      await withTimeout<EnsureResult>(ensureService('login'), 30_000, 'failed');
      if (mySeq !== startSeq) { if (!started) await stopService(); return; }
    } else {
      console.warn('location: foreground permission not granted — watchdog will keep retrying');
    }
  }

  console.log('✅ Always-on location session started for', id, '— service running:', health.running);
}

export async function stopAlwaysOnLocation(): Promise<void> {
  startSeq++;
  loggedOut       = true;                                           // Build 30: loadIdentity stays blind until the next login
  started         = false;
  driverId        = null;
  activeBookingId = null;
  activeBookingAt = 0;                                              // Build 36
  tagGen++;
  refusedTags.clear();
  saveRefused();
  sendRetryAt     = 0;
  ensureInFlight  = null;                                           // a check of the old session is never handed to the next login
  fatalUntil      = 0;
  queue.length    = 0;                                              // clear this driver's points NOW, before any await
  health.queued   = 0;
  queueRestoreState = 0; queueSavedNonEmpty = false;                // Build 37 (fix 5): never sent as the next driver
  void AsyncStorage.removeItem(KEY_QUEUE).catch(() => {});
  health.problem  = null;
  diaryQueue.length = 0;                                            // Build 36 (G): this driver's diary is not sent as the next one
  void saveDiary();
  stopWatchdog();
  await saveIdentity();                                             // forget on disk first …
  if (!loggedOut) return;                                           // a new login started meanwhile — it owns the state from here
  await stopService();                                              // … then stop the stream (time-boxed)
  if (!loggedOut) return;
  await saveIdentity();                                             // belt and braces, now safe: no newer session exists
  console.log('✅ Always-on location stopped');
}

// Ride screen calls this when a trip goes live, and with null on Complete.
// Clearing it matters: otherwise the phone keeps tagging fixes with a finished
// ride (seen on RS3899-05, 11 minutes after completion).
export function setActiveTrip(bookingId: string | null): void {
  applyTag(bookingId, 'ride_screen');
}
// Build 36 (E): one place that sets / clears the tag (time saved, diary, refused rides skipped).
function applyTag(bookingId: string | null, source: string): void {
  if (bookingId && isRefused(bookingId)) return;                    // the server said this ride is not live — points go untagged (the server still files them)
  if (bookingId === activeBookingId) return;
  const prev = activeBookingId;
  activeBookingId = bookingId;
  activeBookingAt = bookingId ? Date.now() : 0;
  tagGen++;
  diary(bookingId ? 'tag_set' : 'tag_cleared', { booking: bookingId ?? prev, source });
  void saveIdentity();
}

// Build 29: lets screens ask "is a trip live right now?" before navigating the
// ride tab somewhere else (the ride tab is shared by every trip).
export function getActiveTrip(): string | null {
  return activeBookingId;
}

// Build 32: on app launch / login the ride screen may not be open, so the tag
// is corrected from the server's own list: one of HIS trips is in progress →
// tag it; the saved tag points to a trip that is not in progress any more →
// clear it. Phases come from my_trips (gozy_ride_phase).
// Build 36 (E): "in progress" = live phase AND started (en route) in the last 8 h
// (a ride left open for days is never tagged again); a ride the server refused in
// the last 6 h is skipped; the current tag is kept while it is still live; else
// the most recently started live ride is tagged. Called on launch (_layout) and
// after every (re)start of the service.
const LIVE_PHASES = new Set(['on_the_way', 'waiting', 'driving', 'at_stop']);
type TripRow = { id: string; phase?: string | null; driver_id?: string | null; en_route_at?: string | null };
function startedAtMs(t: TripRow): number | null {
  if (!t || !('en_route_at' in t) || t.en_route_at === undefined) return null;   // field not sent by this my_trips → not used
  const ms = t.en_route_at ? Date.parse(String(t.en_route_at)) : NaN;
  return Number.isFinite(ms) ? ms : NaN;
}
export function retagFromTrips(trips: Array<TripRow> | null | undefined, source = 'my_trips'): void {
  if (!Array.isArray(trips)) return;
  const now = Date.now();
  const isLive = (t: TripRow) => {
    if (!t || !LIVE_PHASES.has(String(t.phase ?? ''))) return false;
    if (driverId && t.driver_id && t.driver_id !== driverId) return false;
    const at = startedAtMs(t);
    if (at === null) return true;                                   // older my_trips without en_route_at: phase only (as before)
    return Number.isFinite(at) && now - at <= TAG_LIVE_WINDOW_MS;
  };
  const live = trips.filter((t) => isLive(t) && !isRefused(String(t.id)));
  if (live.length) {
    if (activeBookingId && live.some((t) => t.id === activeBookingId)) return;   // current tag still live → keep it
    live.sort((a, b) => ((startedAtMs(b) || 0) as number) - ((startedAtMs(a) || 0) as number));
    applyTag(String(live[0].id), source);
    return;
  }
  // Clear ONLY when the list positively says the tagged trip is not live any
  // more. An empty list can also mean "the read failed" (api.ts returns [] on
  // error) - a live ride must never lose its tag over a network hiccup.
  if (!activeBookingId) return;
  const tagged = trips.find((t) => t && t.id === activeBookingId);
  if (tagged && !isLive(tagged)) applyTag(null, source);
}

// Build 32: GPS WAKE. The server sends a silent, high-priority data push
// (kind = 'gps_wake') when it has heard nothing from this phone for a while.
// Android lets an app start a foreground service in the seconds after such a
// push even from the background. Registered in notifications.ts.
export const PUSH_TASK_NAME = 'GOZY_PUSH_TASK';
// Build 36 (H): with the expo-location patch the library no longer refuses a
// start in the background when "Allow all the time" is granted, so here:
//   • service healthy (fixes still arriving — the network was the problem) →
//     nothing is restarted, the queue is sent;
//   • service dead / throttled / killed with the app → started again from here,
//     silently (no notification, no sound), then the queue is sent.
// No JS timer is used on this path (timers can be paused in the background).
export async function wakeFromPush(quietSeconds: number | null = null): Promise<void> {
  try {
    await loadIdentity();
    if (!driverId || loggedOut) return;
    if (!started) {
      // Fresh (headless) start of the app: adopt the saved login — the driver never
      // logged out — so the service can be checked and started from here.
      started = true;
      sessionStartedAt = Date.now();
      startWatchdog();
      attachAppStateListener();
    }
    const lastFixS = lastRawDeliveryAt ? Math.round((Date.now() - lastRawDeliveryAt) / 1000) : null;
    const r = await ensureService('push_wake', true);
    diary('wake_received', { quiet_s: quietSeconds, last_fix_s: lastFixS, result: r });
    await flush(1);
    void flushDiary(true);
  } catch (e) {
    console.warn('location: wakeFromPush threw:', e);
  }
}
try {
  TaskManager.defineTask(PUSH_TASK_NAME, async ({ data, error }: any) => {
    if (AppState.currentState !== 'active') noteOffScreen();       // Build 37 (fix 2)
    if (error) { console.warn('push task error:', error?.message ?? error); return; }
    const d = data?.data ?? data?.notification?.request?.content?.data ?? data?.notification?.data ?? data ?? {};
    const fromBody: any = typeof (d as any)?.body === 'string' ? safeJson((d as any).body) : {};
    const kind = String((d as any)?.kind ?? fromBody?.kind ?? '');
    if (kind === 'gps_wake') {
      const q = Number((d as any)?.quietSeconds ?? fromBody?.quietSeconds);
      await wakeFromPush(Number.isFinite(q) ? q : null);
    }
    // Build 39: the "Route updated" banner is a data-only push shown by expo-notifications —
    // but only while Gozy is NOT on screen. With Gozy open, show the same banner here
    // (same id = replaces, same buttons, same channel / sound, stays until tapped).
    // Never for a TAP on the banner: Android runs this task for taps too (data then carries
    // actionIdentifier) — re-showing it there would bring the tapped banner back.
    const isTap = !!data && typeof data === 'object' && ('actionIdentifier' in data || 'userText' in data);
    // Only the NEW format (shown by expo, has our category). The old format (notification block,
    // sent while the server has not seen this phone's Build 39 marker yet) is shown by expo itself.
    const newFormat = String((d as any)?.categoryId ?? '') === 'route_change';
    if (kind === 'route_changed' && newFormat && !isTap && AppState.currentState === 'active') {
      try {
        const title = String((d as any)?.title ?? 'Route updated');
        const body = String((d as any)?.message ?? '');
        const tag = String((d as any)?.tag ?? `route_${String((d as any)?.bookingId ?? '')}`);
        // Android already showed it (the app went to the background a moment ago) → not twice.
        const shown = await Notifications.getPresentedNotificationsAsync().catch(() => [] as Notifications.Notification[]);
        const sentAt = String((d as any)?.changeId ?? '') + String((d as any)?.reminder ?? '');
        if (shown.some((n) => n.request.identifier === tag && String((n.request.content.data as any)?.changeId ?? '') + String((n.request.content.data as any)?.reminder ?? '') === sentAt)) return;
        const keep: Record<string, string> = {};
        for (const k of ['kind', 'bookingId', 'bookingRef', 'lat', 'lng', 'label', 'changeId', 'reminder']) {
          if ((d as any)?.[k] != null) keep[k] = String((d as any)[k]);
        }
        await Notifications.scheduleNotificationAsync({
          identifier: tag,
          content: { title, body, data: keep, categoryIdentifier: 'route_change', sticky: true, sound: 'gozy_route.wav' },
          trigger: { channelId: 'gozy_route_v1' } as any,
        });
      } catch (e) { console.warn('route banner (app open) failed:', e); }
    }
  });
} catch (err) {
  console.error('Failed to register push task:', err);
}
function safeJson(body: string): any {
  try { const o = JSON.parse(body); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
}

export function getLocationHealth(): LocationHealth {
  return { ...health, queued: queue.length };
}

// ── Auto-resume on launch ───────────────────────────────────────────────────
// 24-hour rule: if a driver is saved on this phone (logged in, never logged
// out), the service is re-armed as soon as the app is on screen — whether or
// not the app's login flow calls startAlwaysOnLocation again. After the phone
// kills the app overnight, opening gozy once is enough.
async function autoResume(): Promise<void> {
  try {
    await loadIdentity();
    if (!driverId || started) return;
    const id = driverId;
    const arm = () => { if (!started) void startAlwaysOnLocation(id); };
    if (AppState.currentState === 'active') { arm(); return; }
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') { sub.remove(); arm(); }
    });
  } catch (_) {}
}
void loadDiary();                                                   // Build 36 (G)
void loadRefused();                                                 // Build 36 (E)
void autoResume();

// ── Get current location once (for display, not tracking) ───────────────────
export async function getCurrentLocation(): Promise<{ lat: number; lng: number } | null> {
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    if (status !== 'granted') return null;
    const location = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
    return { lat: location.coords.latitude, lng: location.coords.longitude };
  } catch (err) {
    console.error('getCurrentLocation error:', err);
    return null;
  }
}
