/**
 * today.tsx — Gozy Driver App · Schedule (My Trips)
 *
 * Reads trips through the backend function my_trips (tables are closed).
 * - scheduled → needs confirmation (amber)   - assigned/confirmed → Confirmed (green)
 * - in-ride states → In progress             - completed → Done   - cancelled → Cancelled
 * Confirm / decline go through confirm_trip / decline_trip.
 * Scrollable day strip; Select mode for bulk confirm / decline.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, Image,
  StyleSheet, RefreshControl, ActivityIndicator, Alert, Modal, Platform, AppState,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import * as Notifications from 'expo-notifications';   // Build 29: reload the schedule when a push arrives
import { supabase } from '../../src/lib/supabase';
import { getDriverId, fetchMyTrips, fetchMyOffers } from '../../src/lib/api';
import { getActiveTrip, getLocationHealth, openLocationSettings } from '../../src/services/location';   // Build 32
import { markConfirmed, isConfirmedOverride, clearConfirmed, subscribeOverrides } from '../../src/lib/tripOverrides';

// ─── Brand tokens ─────────────────────────────────────────────────────────────
const T = {
  ink:      '#0E1F22', card:     '#112228', border:   '#1A3035',
  teal:     '#1F7A82', tealGlow: '#2EA0A8', tealSoft: '#7AC8CF',
  tealDeep: '#0F4A50', surface:  '#FBFAF7', muted:    '#5C6F72',
  success:  '#2A8A5F', warning:  '#C68A3B', error:    '#B23A3A',
  // Light "calendar" palette for the timeline body (Option B)
  stripBg:  '#0D1C1F',
  lightBg:  '#F4F6F5', lightLine: '#E2E7E6', lightLabel: '#9AA7A7',
  darkText: '#12252A', midText: '#4A5C60',
  greenBg:  '#E7F6EE', greenBorder: '#B9E3CC',
  amberBg:  '#FCF1DD', amberBorder: '#EED6A6',
  now:      '#E0524F',
};

const DAY_NAMES = ['SUN','MON','TUE','WED','THU','FRI','SAT'];

// Live in-ride phases (the driver is out driving)
const ACTIVE_PHASES = new Set(['on_the_way', 'waiting', 'driving', 'at_stop']);

// Decline reasons (approved list)
const REASONS = [
  'Too far from me',
  'Vehicle problem',
  'Personal emergency',
  'Already on another ride',
  "Can't reach in time / traffic",
  'Other',
];

type DayKey = string; // 'YYYY-MM-DD'
type Trip = {
  id: string;
  scheduled_for: string;
  status: string;
  phase: string;                            // where the driver is (backend-computed)
  waypoints: any[] | null;
  booking_type: string;
  booking_ref?: string | null;
  customer_first_name?: string | null;      // from my_trips
  // Per-driver record flags (my_trips): a trip he passed on / handed back stays 48h,
  // greyed and read-only. phase comes back as 'declined', driver_id is null.
  declined_by_me?: boolean | null;
  handed_back_by_me?: boolean | null;
};

// ─── Date utilities (all Dubai time, UTC+4) ─────────────────────────────────────
// Everything here works in Dubai time regardless of the phone's own timezone,
// so a driver testing from another country (e.g. Istanbul) still sees the right day.
const DUBAI_MS = 4 * 60 * 60 * 1000;

// A UTC ISO timestamp → the Dubai calendar-day key it falls on.
function toDubai(iso: string): DayKey {
  const d = new Date(new Date(iso).getTime() + DUBAI_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}
// "Today" in Dubai, as a day key.
function todayKey(): DayKey {
  const d = new Date(Date.now() + DUBAI_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}
// The next n Dubai days as day keys, starting today (Dubai). 30 = the future window
// the driver can scroll through (backend widens my_trips to fill the far days).
function getUpcomingDayKeys(n = 30): DayKey[] {
  const base = new Date(Date.now() + DUBAI_MS);
  base.setUTCHours(12, 0, 0, 0);   // noon UTC on the Dubai day — safe from edges
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(base);
    d.setUTCDate(base.getUTCDate() + i);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
  });
}
// Display helpers derived from a day key (kept in UTC so names/numbers don't shift).
function keyToDate(key: DayKey): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
}
function keyDow(key: DayKey): number { return keyToDate(key).getUTCDay(); }
function keyDayNum(key: DayKey): number { return Number(key.split('-')[2]); }
function keyWeekdayLong(key: DayKey): string {
  return keyToDate(key).toLocaleDateString('en-AE', { weekday: 'long', timeZone: 'UTC' });
}
function keyLongLabel(key: DayKey): string {
  return keyToDate(key)
    .toLocaleDateString('en-AE', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' })
    .toUpperCase();
}
// e.g. "Thu, 3 Sep" — the small date shown next to "Today".
function keyShortLabel(key: DayKey): string {
  return keyToDate(key)
    .toLocaleDateString('en-AE', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
// e.g. "6 Sep" — compact date for the header (kept short so it never clips to "…").
function keyTinyLabel(key: DayKey): string {
  return keyToDate(key)
    .toLocaleDateString('en-AE', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

// ─── Phase → badge (solid pill, white text — reads clearly on the light cards) ──
function phaseBadge(phase: string, scheduledFor: string): { label: string; bg: string; fg: string } {
  const W = '#FFFFFF';
  switch (phase) {
    case 'needs_confirmation': {
      // Only nudge confirmation for today/tomorrow; further out just reads "Scheduled".
      const pk = toDubai(scheduledFor);
      const tomorrow = toDubai(new Date(Date.now() + 86400000).toISOString());
      if (pk === todayKey() || pk === tomorrow) return { label: 'NEEDS CONFIRMATION', bg: T.warning, fg: W };
      return { label: 'SCHEDULED', bg: '#6B7B7E', fg: W };
    }
    case 'not_started':        return { label: 'CONFIRMED',   bg: T.success, fg: W };
    case 'overdue':            return { label: 'START NOW',   bg: T.error,   fg: W };
    case 'on_the_way':         return { label: 'ON THE WAY',  bg: T.teal,    fg: W };
    case 'waiting':            return { label: 'AT PICKUP',   bg: T.teal,    fg: W };
    case 'driving':            return { label: 'DRIVING',     bg: T.teal,    fg: W };
    case 'at_stop':            return { label: 'AT STOP',     bg: T.teal,    fg: W };
    case 'finished':           return { label: 'DONE',        bg: '#9AA7A7', fg: W };
    case 'cancelled':          return { label: 'CANCELLED',   bg: T.error,   fg: W };
    default:                   return { label: String(phase).toUpperCase(), bg: '#6B7B7E', fg: W };
  }
}
// Shorter badge wording for the narrow side-by-side cards (same-hour trips).
const SHORT_LABEL: Record<string, string> = {
  'NEEDS CONFIRMATION': 'CONFIRM',
  'ON THE WAY': 'ON WAY',
  'START NOW': 'START',
  'SCHEDULED': 'SCHED',
};
function shortLabel(l: string): string { return SHORT_LABEL[l] ?? l; }

// Card tint (light) by phase.
function cardTint(phase: string): { bg: string; border: string } {
  if (phase === 'needs_confirmation') return { bg: T.amberBg, border: T.amberBorder };
  if (phase === 'cancelled' || phase === 'finished' || phase === 'declined') return { bg: '#EEF1F0', border: '#E2E7E6' };
  return { bg: T.greenBg, border: T.greenBorder };   // confirmed / live / scheduled
}

function fmtTime(iso: string): string {
  // Dubai time, independent of the phone's timezone.
  const d = new Date(new Date(iso).getTime() + DUBAI_MS);
  return `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`;
}
// Clean area name for a stop: prefer the backend `area` field, then place_name,
// then the first part of the address. (Addresses can use " - " separators, so
// comma-splitting alone isn't reliable — the area field is the source of truth.)
// Build 32 (AK, 15 Oct — one address rule on every card): "entrance, place name — address".
// my_trips (SQL 02) now sends the real place name and the full address; the area is
// a separate key and is used only when a waypoint has no place name at all.
function areaOf(w: any): string {
  const door  = String(w?.access_point_name ?? '').trim();
  const addr  = String(w?.address_full ?? w?.address ?? '').trim();
  let   place = String(w?.place_name ?? '').trim();
  if (!place) place = addr.split(/,|،| - /)[0]?.trim() || String(w?.area ?? '').trim();
  const head  = [door, place].filter(Boolean).join(', ');
  // Don't repeat the place name when the address already starts with it.
  const rest  = addr && place && addr.toLowerCase().startsWith(place.toLowerCase())
    ? addr.slice(place.length).replace(/^\s*[,،–-]\s*/, '').trim() : addr;
  if (!head) return rest || '—';
  return rest ? `${head} — ${rest}` : head;
}
function pickupArea(wp: any[] | null): string {
  const list = Array.isArray(wp) ? wp.filter(Boolean) : [];
  if (!list.length) return '—';
  const o = list.find((w: any) => w?.type === 'pickup' || w?.type === 'origin') ?? list[0];
  return areaOf(o);
}
function dropArea(wp: any[] | null): string {
  const list = Array.isArray(wp) ? wp.filter(Boolean) : [];
  if (!list.length) return '—';
  const d = [...list].reverse().find((w: any) => w?.type === 'destination') ?? list[list.length-1];
  return areaOf(d);
}
function typeLabel(t: string): string {
  if (t === 'recurring') return 'REGULAR';
  if (t === 'on_demand') return 'ON DEMAND';
  return 'BOOKED';
}

// ─── Timeline (calendar) geometry ───────────────────────────────────────────────
const HOUR_H  = 104;  // pixels per hour row — dense enough to read the day at a glance,
                      // tall enough that a thin trip card still sits inside its hour band
const DAY_H   = 24 * HOUR_H;  // one full day of timeline (continuous across days)
const TL_TOP  = 8;    // top padding above 12 AM
const LABEL_W = 54;   // width of the hour-label gutter
// Build 29: fixed card heights so a card never spills into the next hour row.
//   single card (has the hour to itself) → 2 lines: time · ref · status / pickup → drop
//   shared hour (side-by-side columns)   → time + status only
const CARD_H_SINGLE = 90;   // Build 31 (Option C): 3 lines — header + ● pickup + ▼ drop-off; < HOUR_H (104); two single cards are ≥ 95 px apart (CARD_SPAN 55 min)
const CARD_H_MULTI  = 56;   // time row (17) + badge row (~17) + padding/border + Android font-padding slack

// Minutes since Dubai midnight for a trip's pickup time.
function minsOfDay(iso: string): number {
  const d = new Date(new Date(iso).getTime() + DUBAI_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
// Current Dubai minutes-of-day (for the "now" line).
function nowMins(): number {
  const d = new Date(Date.now() + DUBAI_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
function hourLabel(h: number): string {
  if (h === 0) return '12 AM';
  if (h < 12)  return `${h} AM`;
  if (h === 12) return '12 PM';
  return `${h - 12} PM`;
}
function nowHHMM(): string {
  const d = new Date(Date.now() + DUBAI_MS);
  return `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`;
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function TodayScreen() {
  const DAYS = getUpcomingDayKeys(30);

  const [driverId,   setDriverId]   = useState<string | null>(null);
  const [loading,    setLoading]    = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selDay,     setSelDay]     = useState<DayKey>(todayKey());
  const [allTrips,   setAllTrips]   = useState<Trip[]>([]);
  const [selMode,    setSelMode]    = useState(false);
  const [selIds,     setSelIds]     = useState<Set<string>>(new Set());
  const [showReason, setShowReason] = useState(false);
  const [acting,     setActing]     = useState(false);
  const [hasOffer,   setHasOffer]   = useState(false);   // a live trip offer is waiting
  const autoOpenedOffersRef = useRef<Set<string>>(new Set());   // Build 32: offers already opened by themselves
  // Build 32: location health → one amber line with a Settings button. Polled every 5 s
  // (cheap: reads memory). Shown when permission is not "all the time" or GPS reports a problem.
  const [locIssue, setLocIssue] = useState<string | null>(null);
  useEffect(() => {
    let whileUsingPolls = 0;
    const check = () => {
      const h = getLocationHealth();
      whileUsingPolls = h.permission === 'while_using' ? whileUsingPolls + 1 : 0;
      if (h.permission === 'denied') setLocIssue('Location is off for Gozy — allow it in Settings');
      else if (whileUsingPolls >= 2) setLocIssue('Set Gozy location to "Allow all the time" in Settings');   // steady for 10 s, not the login flash
      else if (h.problem && h.permission !== 'while_using') setLocIssue(h.problem);
      else setLocIssue(null);
    };
    check();
    const iv = setInterval(check, 5000);
    return () => clearInterval(iv);
  }, []);
  const focusedRef          = useRef(false);                     // Build 32: is the Schedule tab on screen
  const initInFlightRef     = useRef(false);                     // Build 32: one init at a time
  const allTripsRef         = useRef<Trip[]>([]);                 // Build 32: what is on screen (for the retry spinner rule)
  // Build 29: the driver id as a ref too, so long-lived listeners (AppState, push)
  // registered once on mount never read a stale `driverId` from their closure.
  const driverIdRef = useRef<string | null>(null);

  // Days (Dubai) that have any trip → dot on the strip (cancelled ones included)
  const dotDays = useMemo(() => new Set(
    allTrips.map(t => toDubai(t.scheduled_for))
  ), [allTrips]);

  // CONTINUOUS timeline: every trip in the window, placed by its absolute minutes
  // from the start of today (dayIndex*1440 + minsOfDay). The timeline flows across
  // days — after 23:59 comes the next day's 00:00 — so the driver can scroll straight
  // from "now" into the next day(s). Cancelled/finished stay visible (greyed).
  const visible = useMemo(() => {
    const idx = new Map<string, number>();
    DAYS.forEach((k, i) => idx.set(k, i));
    return allTrips
      .map(t => {
        const di = idx.get(toDubai(t.scheduled_for));
        return di == null ? null : { t, absMins: di * 1440 + minsOfDay(t.scheduled_for) };
      })
      .filter((x): x is { t: Trip; absMins: number } => x != null)
      .sort((a, b) => a.absMins - b.absMins);
  }, [allTrips]);

  // Side-by-side layout for trips that overlap in time (within CARD_SPAN minutes).
  const layout = useMemo(() => {
    const CARD_SPAN = 55;                       // minutes a card visually occupies
    const res: Record<string, { col: number; cols: number }> = {};
    const arr = visible;
    let i = 0;
    while (i < arr.length) {
      let clusterEnd = arr[i].absMins + CARD_SPAN;
      let j = i + 1;
      while (j < arr.length && arr[j].absMins < clusterEnd) {
        clusterEnd = Math.max(clusterEnd, arr[j].absMins + CARD_SPAN);
        j++;
      }
      const colEnd: number[] = [];
      for (let k = i; k < j; k++) {
        const st = arr[k].absMins;
        let c = colEnd.findIndex(e => e <= st);
        if (c === -1) { c = colEnd.length; colEnd.push(0); }
        colEnd[c] = st + CARD_SPAN;
        res[arr[k].t.id] = { col: c, cols: 0 };
      }
      for (let k = i; k < j; k++) res[arr[k].t.id].cols = colEnd.length;
      i = j;
    }
    return res;
  }, [visible]);

  // The hour grid + date dividers are static for the session — build them once so
  // they don't rebuild on every scroll tick or 30s refresh (keeps scrolling smooth).
  const gridEls = useMemo(() => {
    const t0 = todayKey();
    const els: any[] = [];
    DAYS.forEach((key, i) => {
      els.push(
        <View key={'d' + key} style={[s.dayDivider, { top: TL_TOP + i * DAY_H }]}>
          <Text style={s.dayDividerTxt}>{key === t0 ? `TODAY · ${keyLongLabel(key)}` : keyLongLabel(key)}</Text>
          <View style={s.dayDividerLine} />
        </View>
      );
      for (let h = 1; h < 24; h++) {
        els.push(
          <View key={key + '-' + h} style={[s.hourRow, { top: TL_TOP + i * DAY_H + h * HOUR_H }]}>
            <Text style={s.hourLabel}>{hourLabel(h)}</Text>
            <View style={s.hourLine} />
          </View>
        );
      }
    });
    return els;
  }, [DAYS[0]]);   // Build 32: rebuilt when the day changes (midnight), else stable

  async function load(dId: string) {
    const got = await fetchMyTrips(dId);
    if (got === null) return;                                        // Build 32: read failed — keep the schedule we have
    const trips = got as Trip[];
    // Backend has caught up for any trip no longer "needs_confirmation" → drop its
    // optimistic override so we go back to trusting the backend.
    trips.forEach(t => { if (t.phase !== 'needs_confirmation') clearConfirmed(t.id); });
    setAllTrips(trips);
    allTripsRef.current = trips;
    // Is a live offer waiting? Drives the "New trip offer" banner. Safe — fetchMyOffers
    // returns [] on any error, so this can never break the schedule load.
    try {
      const offers = await fetchMyOffers(dId);
      setHasOffer((offers?.length ?? 0) > 0);
      // Build 32 (AK, 15 Oct): a waiting offer OPENS ITSELF — the driver must not
      // tap a line. Once per offer id (so leaving the Offers tab on purpose does
      // not bounce him back), only while this tab is focused and no ride is live.
      const first = Array.isArray(offers) ? offers.find((o: any) => o && (o.offer_id || o.id)) : null;
      const oid = first ? String(first.offer_id ?? first.id) : null;
      if (oid && !autoOpenedOffersRef.current.has(oid)) {
        // Seen once = handled once. If the Offers tab is already open (push /
        // notification tap opened it), do not bounce him back to it later.
        autoOpenedOffersRef.current.add(oid);
        if (focusedRef.current && !getActiveTrip()) setTimeout(() => { try { router.push('/(tabs)/offers'); } catch (_) {} }, 150);
      }
    } catch (_) { /* leave the banner as-is */ }
  }

  async function init(isRefresh = false) {
    if (initInFlightRef.current) return;                             // Build 32: one init at a time
    initInFlightRef.current = true;
    isRefresh ? setRefreshing(true) : (allTripsRef.current.length === 0 && !driverIdRef.current ? setLoading(true) : undefined);
    try {
      const dId = await getDriverId();
      if (!dId) return;
      driverIdRef.current = dId;   // Build 29
      setDriverId(dId);
      await load(dId);
    } finally {
      initInFlightRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }

  // Build 32: the focus effect below also runs init() on first focus — no separate mount init.

  // Build 29: any push arriving while the app is open (schedule_assigned, offer,
  // trip_cancelled, …) → quietly re-read the schedule + offer banner. The push is
  // only a knock; the list always reflects what the server says. Reads the driver
  // id from the ref so the once-registered listener is never stale.
  useEffect(() => {
    const sub = Notifications.addNotificationReceivedListener(() => {
      const dId = driverIdRef.current;
      if (dId) load(dId).catch(() => {});
    });
    return () => sub.remove();
  }, []);

  // Newly scheduled trips load on their own: reload when the driver returns to this
  // tab, and quietly every 30s while the schedule is open — no manual pull needed.
  // These background reloads refresh the list WITHOUT moving the scroll position
  // (auto-scroll only runs on open / day change — see the scroller effect below).
  useFocusEffect(useCallback(() => {
    focusedRef.current = true;                                       // Build 32: auto-open offers only while on this tab
    // Build 32: if the very first read failed (no network at launch), retry the
    // whole init on focus / every 30 s instead of staying empty for ever.
    if (driverId) load(driverId); else init();
    const iv = setInterval(() => { if (driverId) load(driverId); else init(); }, 30000);
    return () => { focusedRef.current = false; clearInterval(iv); };
  }, [driverId]));

  // Re-render when the driver's own confirm/decline optimistically changes a trip,
  // so the status flips to "Confirmed" instantly without waiting for a reload.
  const [, setOvTick] = useState(0);
  useEffect(() => subscribeOverrides(() => setOvTick(x => x + 1)), []);

  // Re-render every 30s so the red "now" line stays accurate and keeps moving.
  const [nowTick, setNowTick] = useState(Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNowTick(Date.now()), 30000);
    return () => clearInterval(iv);
  }, []);

  // On first load, open with the red "now" line near the TOP so the driver looks
  // forward: earlier/finished trips sit above (scroll up), and the next day flows
  // continuously below (scroll down). Runs once — background reloads never move it.
  const scrollRef = useRef<ScrollView>(null);
  const scrolledRef = useRef(false);
  function goToNow(animated = false) {
    setSelDay(todayKey());
    setTimeout(() => {
      const y = Math.max(0, TL_TOP + (nowMins() / 60) * HOUR_H - 10);
      scrollRef.current?.scrollTo({ y, animated });
    }, 60);
  }
  useEffect(() => {
    if (loading || scrolledRef.current) return;
    scrolledRef.current = true;
    goToNow(false);
  }, [loading]);

  // Whenever the app is reopened (brought to the foreground), snap back to TODAY at
  // "now" — so the driver always lands on today, not a day they browsed earlier.
  // Build 29: also re-read the schedule on foreground (ref → no stale driver id).
  useEffect(() => {
    const sub = AppState.addEventListener('change', st => {
      if (st !== 'active') return;
      goToNow(false);
      const dId = driverIdRef.current;
      if (dId) load(dId).catch(() => {});
    });
    return () => sub.remove();
  }, []);

  // Tapping a day in the strip scrolls the continuous timeline to that day (today →
  // the "now" line). The timeline itself always shows every day; the strip is a jump.
  function onDayTap(key: DayKey) {
    setSelDay(key);
    setSelMode(false);
    setSelIds(new Set());
    const i = DAYS.indexOf(key);
    const dayTrips = visible.filter(v => toDubai(v.t.scheduled_for) === key);
    let y: number;
    if (key === todayKey()) {
      y = Math.max(0, TL_TOP + (nowMins() / 60) * HOUR_H - 10);           // today → the "now" line
    } else if (dayTrips.length) {
      const firstAbs = Math.min(...dayTrips.map(v => v.absMins));
      y = Math.max(0, TL_TOP + (firstAbs / 60) * HOUR_H - 40);            // other day → its first trip
    } else {
      y = Math.max(0, TL_TOP + i * DAY_H + 8 * HOUR_H - 40);              // no trips → open around 8 AM
    }
    scrollRef.current?.scrollTo({ y, animated: false });   // instant jump, no sliding
  }

  // As the driver scrolls through the continuous timeline, keep the day strip + header
  // in sync with whichever day is at the top of the view.
  function onTimelineScroll(e: any) {
    const y = e?.nativeEvent?.contentOffset?.y ?? 0;
    const i = Math.min(DAYS.length - 1, Math.max(0, Math.floor((y + 60) / DAY_H)));
    const k = DAYS[i];
    if (k && k !== selDay) setSelDay(k);
  }

  // Only UNCONFIRMED (scheduled), not-past trips can be selected for bulk action.
  // A trip the driver already optimistically confirmed is no longer selectable.
  function canSelect(ride: Trip): boolean {
    if (toDubai(ride.scheduled_for) < todayKey()) return false;
    return ride.phase === 'needs_confirmation' && !isConfirmedOverride(ride.id);
  }
  function toggleSel(id: string) {
    setSelIds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  }
  // Select all confirmable trips ON THE DAY IN VIEW only — never every day at once.
  function selectAll() {
    setSelIds(new Set(
      visible
        .filter(v => toDubai(v.t.scheduled_for) === selDay)
        .map(v => v.t)
        .filter(canSelect)
        .map(r => r.id)
    ));
  }
  function exitSel() { setSelMode(false); setSelIds(new Set()); }

  async function bulkConfirm() {
    if (!driverId || acting || selIds.size === 0) return;
    setActing(true);
    const ids = [...selIds];
    let ok = 0;
    for (const bId of ids) {
      const { data, error } = await supabase.rpc('confirm_trip', { p_booking_id: bId, p_driver_id: driverId });
      // Session no longer maps to a driver → force a clean re-login.
      if (data === 'forbidden') { setActing(false); await supabase.auth.signOut(); return; }
      // 'confirmed' or 'already_confirmed' both mean it's confirmed now.
      if (!error && (data === 'confirmed' || data === 'already_confirmed')) { markConfirmed(bId); ok++; }
    }
    setActing(false);
    exitSel();
    await load(driverId);   // Build 29: one reload after the loop → list reflects server state
    Alert.alert('Confirmed', `${ok} of ${ids.length} trip${ids.length !== 1 ? 's' : ''} confirmed.`);
  }

  async function bulkDecline(reason: string) {
    setShowReason(false);
    if (!driverId || acting || selIds.size === 0) return;
    setActing(true);
    const ids = [...selIds];
    let ok = 0;
    for (const bId of ids) {
      const { data, error } = await supabase.rpc('decline_trip', { p_booking_id: bId, p_driver_id: driverId });
      // Session no longer maps to a driver → force a clean re-login.
      if (data === 'forbidden') { setActing(false); await supabase.auth.signOut(); return; }
      if (!error && data === 'released') ok++;
    }
    setActing(false);
    exitSel();
    await load(driverId);
    Alert.alert('Passed to backup drivers', `${ok} of ${ids.length} trip${ids.length !== 1 ? 's' : ''} released.`);
  }

  if (loading) {
    return (
      <View style={s.loadWrap}>
        <View style={s.skel} />
        <View style={[s.skel, { height: 100 }]} />
        <View style={[s.skel, { height: 100 }]} />
        <ActivityIndicator color={T.teal} style={{ marginTop: 16 }} />
      </View>
    );
  }

  const today  = todayKey();
  const dayLbl = keyLongLabel(selDay);
  // Total rides for the day in view (cancelled / declined / handed-back trips are just a
  // record, not counted).
  const dayCount = allTrips.filter(t =>
    toDubai(t.scheduled_for) === selDay
    && t.phase !== 'cancelled' && t.status !== 'cancelled' && t.phase !== 'declined').length;
  const countLbl = dayCount === 0 ? 'No rides' : `${dayCount} ride${dayCount !== 1 ? 's' : ''}`;

  return (
    <View style={s.screen}>

      {/* HEADER */}
      <View style={[s.header, { paddingTop: Platform.OS === 'ios' ? 54 : 34 }]}>
        <Image source={require('../../assets/gozy-icon.png')} style={s.hLogo} />
        <View style={{ flex: 1 }}>
          {selMode && <Text style={s.hSub}>SELECT TRIPS</Text>}
          {/* One consistent, compact one-line date for every day (Fix 1). */}
          <Text style={s.hDate} numberOfLines={1} adjustsFontSizeToFit>
            {selDay === today ? `Today · ${keyTinyLabel(selDay)}` : keyShortLabel(selDay)}
          </Text>
          <Text style={s.hCount}>{countLbl}</Text>
        </View>
        {selMode ? (
          <View style={s.hRight}>
            <TouchableOpacity onPress={selectAll} style={s.hPillBtn} activeOpacity={0.8}>
              <Text style={s.hPillTxt}>Select all</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={exitSel} style={[s.hPillBtn, s.hPillCancel]} activeOpacity={0.8}>
              <Text style={[s.hPillTxt, { color: '#E07070' }]}>Cancel</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <TouchableOpacity onPress={() => setSelMode(true)} style={s.selectBtn} activeOpacity={0.8}>
            <Text style={s.selectBtnTxt}>Select</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Build 32: location problem → the driver sees it and can fix it in one tap */}
      {locIssue && !selMode && (
        <TouchableOpacity style={[s.offerBanner, s.locBanner]} activeOpacity={0.85} onPress={openLocationSettings}>
          <Text style={s.offerBell}>📍</Text>
          <Text style={[s.offerTxt, { flex: 1 }]} numberOfLines={2}>{locIssue}</Text>
          <Text style={s.offerGo}>Settings ›</Text>
        </TouchableOpacity>
      )}
      {/* Live trip offer → always a way back into the Offer screen (Fix 6) */}
      {hasOffer && !selMode && (
        <TouchableOpacity style={s.offerBanner} activeOpacity={0.85} onPress={() => router.push('/(tabs)/offers')}>
          <Text style={s.offerBell}>🔔</Text>
          <Text style={s.offerTxt}>New trip offer</Text>
          <Text style={s.offerGo}>Open ›</Text>
        </TouchableOpacity>
      )}

      {/* DAY STRIP */}
      <View style={s.stripWrap}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.stripRow}>
          {DAYS.map(key => {
            const past = key < today;
            const tod  = key === today;
            const sel  = key === selDay;
            const dot  = dotDays.has(key);
            return (
              <TouchableOpacity
                key={key}
                style={[s.pill, sel && !tod && s.pillSel, tod && sel && s.pillToday, past && s.pillPast]}
                onPress={() => onDayTap(key)}
                activeOpacity={0.7}
              >
                <Text style={[s.pName, (sel || tod) && s.pActive, past && s.pMuted]}>{DAY_NAMES[keyDow(key)]}</Text>
                <Text style={[s.pNum, (sel || tod) && s.pActive, past && s.pMuted]}>{keyDayNum(key)}</Text>
                {tod && <Text style={s.pTodayTag}>TODAY</Text>}
                {!tod && <View style={[s.dot, { opacity: dot ? 1 : 0 }]} />}
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      {/* TIMELINE — one continuous calendar flowing across every day */}
      <ScrollView
        ref={scrollRef}
        style={s.list}
        showsVerticalScrollIndicator={false}
        scrollEventThrottle={32}
        onScroll={onTimelineScroll}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => init(true)} tintColor={T.teal} />}
      >
        <View style={{ height: TL_TOP + DAYS.length * DAY_H + (selMode ? 90 : 32), position: 'relative' }}>

          {/* BACKGROUND GRID — non-interactive layer: a date divider at each midnight,
              then the hour lines for that day. */}
          <View style={StyleSheet.absoluteFill} pointerEvents="none">
            {gridEls}
            {/* red "now" line — today is day index 0, always in view */}
            <View style={[s.nowRow, { top: TL_TOP + (nowMins() / 60) * HOUR_H }]}>
              <Text style={s.nowTime}>{nowHHMM()}</Text>
              <View style={s.nowKnob} />
              <View style={s.nowLine} />
            </View>
            {visible.length === 0 && (
              <View style={[s.tlEmpty, { top: TL_TOP + (nowMins() / 60) * HOUR_H + 30 }]}>
                <Text style={s.emptyTxt}>No upcoming rides</Text>
              </View>
            )}
          </View>

          {/* trips positioned at their pickup time — the only interactive layer.
              Trips that share an hour split into side-by-side columns (calendar-style). */}
          <View style={s.tripsArea} pointerEvents="box-none">
          {visible.map(({ t: ride, absMins }) => {
            // Optimistic: a trip the driver just confirmed reads as "not_started" (Confirmed)
            // even if the backend read still briefly says needs_confirmation.
            const phase       = (ride.phase === 'needs_confirmation' && isConfirmedOverride(ride.id))
                                  ? 'not_started' : ride.phase;
            const rideToday   = toDubai(ride.scheduled_for) === today;
            const inProg      = ACTIVE_PHASES.has(phase);
            const isCompleted = phase === 'finished' || ride.status === 'completed';
            const isCancelled = phase === 'cancelled' || ride.status === 'cancelled';
            // A trip he passed on / handed back: greyed record, not tappable, no detail.
            const isDeclined  = phase === 'declined';
            const isDead      = isCompleted || isCancelled || isDeclined;   // greyed, read-only
            const selectable  = canSelect(ride);
            const selected    = selIds.has(ride.id);
            const stopCount   = ride.waypoints?.filter((w: any) => w.type === 'stop')?.length ?? 0;
            const hasStops    = stopCount > 0;
            const badge       = isDeclined
              ? { label: ride.handed_back_by_me ? 'HANDED BACK' : 'DECLINED', bg: '#6B7B7E', fg: '#FFFFFF' }
              : phaseBadge(phase, ride.scheduled_for);
            const tint        = cardTint(phase);
            const top         = TL_TOP + (absMins / 60) * HOUR_H;
            const lay         = layout[ride.id] ?? { col: 0, cols: 1 };
            const multi       = lay.cols > 1;   // shares its hour → compact, side by side

            return (
              <View
                key={ride.id}
                style={[s.tlTripWrap, {
                  top,
                  left:  `${(lay.col / lay.cols) * 100}%` as any,
                  width: `${(1 / lay.cols) * 100}%` as any,
                  paddingHorizontal: multi ? 3 : 0,
                }]}
                pointerEvents="box-none"
              >
              <TouchableOpacity
                style={[
                  s.tlTrip,
                  multi && s.tlTripC,
                  { backgroundColor: tint.bg, borderColor: tint.border, height: multi ? CARD_H_MULTI : CARD_H_SINGLE },   // Build 29: fixed height
                  rideToday && !isDead && s.cardToday,
                  selected    && s.cardSelected,
                  isDead && s.cardCompleted,
                  selMode && !selectable && s.tlTripDim,   // dim non-selectable trips in Select mode
                ]}
                activeOpacity={0.85}
                onPress={() => {
                  if (selMode) { if (selectable) toggleSel(ride.id); return; }
                  if (isDead) return;
                  // Start window = 1 hour before pickup (not the calendar day: a 00:30 trip is
                  // 'tomorrow' at 23:45 but already startable). The server stays the real judge.
                  const msToPickup = new Date(ride.scheduled_for).getTime() - Date.now();
                  const inStartWindow = Number.isFinite(msToPickup) && msToPickup <= 60 * 60 * 1000;
                  const readyToDrive = inStartWindow && (phase === 'not_started' || phase === 'overdue');
                  if (inProg || readyToDrive) {
                    router.push({ pathname: '/(tabs)/ride/[id]', params: { id: ride.id } });
                  } else {
                    router.push({ pathname: '/(tabs)/future-ride', params: { id: ride.id } });
                  }
                }}
              >
                {/* Build 29 — fixed-height cards (Option 2 + A), Build 31 — Option C:
                      single card : line 1 = time · ref · status (· 📍 stops)
                                    line 2 = ● pickup area      (one line, ellipsis)
                                    line 3 = ▼ drop-off area    (one line, ellipsis)
                      shared hour : time + status only (two short rows), no route lines.
                    Nothing here may grow a fourth line — the card clips (overflow hidden). */}
                <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: multi ? 6 : 10 }}>
                  {selMode && (
                    <View style={[s.cb, selected && s.cbOn, !selectable && s.cbOff]}>
                      {selected && <Text style={s.cbTick}>✓</Text>}
                    </View>
                  )}
                  {multi ? (
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                        <Text style={[s.rTime, s.rTimeC, isDead && s.dim]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} maxFontSizeMultiplier={1.2}>
                          {fmtTime(ride.scheduled_for)}
                        </Text>
                        {inProg && <View style={[s.liveDot, s.liveDotC]} />}
                      </View>
                      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2 }}>
                        <View style={[s.dsBadge, s.dsBadgeC, { backgroundColor: badge.bg, flexShrink: 1 }]}>
                          <Text style={[s.dsBadgeTxt, s.dsBadgeTxtC, { color: badge.fg }]} numberOfLines={1} maxFontSizeMultiplier={1.2}>
                            {shortLabel(badge.label)}
                          </Text>
                        </View>
                      </View>
                    </View>
                  ) : (
                    <View style={{ flex: 1, minWidth: 0 }}>
                      {/* Line 1: time · ref chip · status badge (· stops). The badge is the only
                          piece allowed to shrink/ellipsize; everything else keeps its width. */}
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <Text style={[s.rTime, isDead && s.dim]} numberOfLines={1} maxFontSizeMultiplier={1.2}>{fmtTime(ride.scheduled_for)}</Text>
                        {inProg && <View style={s.liveDot} />}
                        {ride.booking_ref ? (
                          <View style={s.refChip}><Text style={s.refChipTxt} numberOfLines={1} maxFontSizeMultiplier={1.2}>{ride.booking_ref}</Text></View>
                        ) : null}
                        <View style={[s.dsBadge, { backgroundColor: badge.bg, flexShrink: 1 }]}>
                          <Text style={[s.dsBadgeTxt, { color: badge.fg }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7} maxFontSizeMultiplier={1.2}>
                            {badge.label === 'NEEDS CONFIRMATION' ? 'CONFIRM' : badge.label}
                          </Text>
                        </View>
                        {hasStops && <View style={s.badgeStop}><Text style={s.badgeStopTxt} numberOfLines={1} maxFontSizeMultiplier={1.2}>📍 {stopCount}</Text></View>}
                      </View>
                      {/* Build 31 (Option C): pickup and drop-off on their OWN lines, so the
                          drop-off is never cut off. Green ● = pickup, teal ▼ = drop-off. */}
                      <Text style={[s.rRouteLine, isDead && s.dim]} numberOfLines={1} ellipsizeMode="tail" maxFontSizeMultiplier={1.2}>
                        <Text style={[s.rRouteDot, isDead && s.dim]}>● </Text>
                        {pickupArea(ride.waypoints)}
                      </Text>
                      <Text style={[s.rRouteLine, s.rRouteLine2, isDead && s.dim]} numberOfLines={1} ellipsizeMode="tail" maxFontSizeMultiplier={1.2}>
                        <Text style={[s.rRouteArrow, isDead && s.dim]}>▼ </Text>
                        {dropArea(ride.waypoints)}
                      </Text>
                    </View>
                  )}
                </View>
              </TouchableOpacity>
              </View>
            );
          })}
          </View>
        </View>
      </ScrollView>

      {/* ACTION BAR (select mode) */}
      {selMode && (
        <View style={[s.actionBar, { paddingBottom: Platform.OS === 'ios' ? 24 : 16 }]}>
          <Text style={s.abCount}>{selIds.size} selected</Text>
          <View style={s.abBtns}>
            <TouchableOpacity
              style={[s.abConfirm, (selIds.size === 0 || acting) && s.abOff]}
              onPress={bulkConfirm}
              disabled={selIds.size === 0 || acting}
              activeOpacity={0.85}
            >
              {acting ? <ActivityIndicator color={T.surface} /> : <Text style={s.abConfirmTxt}>✓ Confirm</Text>}
            </TouchableOpacity>
            <TouchableOpacity
              style={[s.abDecline, (selIds.size === 0 || acting) && s.abOff]}
              onPress={() => setShowReason(true)}
              disabled={selIds.size === 0 || acting}
              activeOpacity={0.85}
            >
              <Text style={s.abDeclineTxt}>Can't do</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* REASON SHEET */}
      <Modal visible={showReason} transparent animationType="slide" onRequestClose={() => setShowReason(false)}>
        <TouchableOpacity style={s.sheetDim} activeOpacity={1} onPress={() => setShowReason(false)} />
        <View style={[s.sheet, { paddingBottom: Platform.OS === 'ios' ? 28 : 20 }]}>
          <Text style={s.sheetTitle}>
            Why can't you do {selIds.size > 1 ? `these ${selIds.size} trips` : 'this trip'}?
          </Text>
          <Text style={s.sheetSub}>They'll be offered to the backup drivers.</Text>
          {REASONS.map(r => (
            <TouchableOpacity key={r} style={s.reason} onPress={() => bulkDecline(r)} activeOpacity={0.8}>
              <Text style={s.reasonTxt}>{r}</Text>
            </TouchableOpacity>
          ))}
          <Text style={s.sheetNote}>This does not cancel the customers' rides — it passes them to other drivers.</Text>
        </View>
      </Modal>

    </View>
  );
}

// ─── Styles (Option B — dark header + light "calendar" timeline) ────────────────
const s = StyleSheet.create({
  screen:     { flex: 1, backgroundColor: T.lightBg },
  loadWrap:   { flex: 1, backgroundColor: T.ink, padding: 16, gap: 10 },
  skel:       { height: 60, backgroundColor: T.card, borderRadius: 12, opacity: 0.6 },

  // HEADER (dark) — logo left of the date + title block, all vertically centered
  // Compact dark header (Fix 2): smaller logo + tighter padding, so the timeline gets more room.
  header:     { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 8, backgroundColor: T.ink },
  hLogo:      { width: 38, height: 38, borderRadius: 19, marginRight: 10 },
  hSub:       { fontSize: 11, fontFamily: 'monospace', letterSpacing: 1, color: T.tealSoft, marginBottom: 3 },
  // One consistent one-line date style for every day (Fix 1) — smaller & standardized.
  hDate:      { fontSize: 16, fontWeight: '800', color: T.surface, letterSpacing: 0.3 },
  hToday:     { fontSize: 19, fontWeight: '800', color: T.surface, letterSpacing: 0.3 },
  hTodaySub:  { fontSize: 15, fontWeight: '600', color: T.tealSoft, marginLeft: 8 },
  hCount:     { fontSize: 12, fontWeight: '600', color: T.tealSoft, marginTop: 2 },
  // "New trip offer" banner (Fix 6)
  offerBanner:{ flexDirection: 'row', alignItems: 'center', gap: 10, marginHorizontal: 12, marginBottom: 8, paddingHorizontal: 13, paddingVertical: 10, borderRadius: 11, backgroundColor: '#3A2A0A', borderWidth: 1, borderColor: '#7A5A1F' },
  locBanner:   { backgroundColor: '#3A2A12', borderColor: '#C68A3B' },   // Build 32: amber location warning
  offerBell:  { fontSize: 16 },
  offerTxt:   { flex: 1, fontSize: 13, fontWeight: '800', color: '#E6B36A' },
  offerGo:    { fontSize: 12, fontWeight: '800', color: '#E6B36A' },
  hRight:     { flexDirection: 'row', alignItems: 'center' },

  // DAY STRIP (dark)
  stripWrap:  { backgroundColor: T.stripBg, borderBottomWidth: 1, borderBottomColor: '#0A1618' },
  stripRow:   { flexDirection: 'row', paddingLeft: 8, paddingRight: 20, paddingVertical: 6 },
  pill:       { width: 50, alignItems: 'center', paddingVertical: 8, borderRadius: 10, marginRight: 5 },
  pillSel:    { backgroundColor: T.teal },
  // TODAY (when it's the day being viewed) — filled GREEN, clearly different from the
  // teal selected day, no border.
  pillToday:  { backgroundColor: T.success },
  pillPast:   { opacity: 0.4 },
  pName:      { fontSize: 11, fontFamily: 'monospace', color: T.muted, marginBottom: 2 },
  pActive:    { color: T.surface },
  pMuted:     { color: T.muted },
  pNum:       { fontSize: 17, fontWeight: '800', fontFamily: 'monospace', color: T.surface },
  pTodayTag:  { fontSize: 8, fontFamily: 'monospace', fontWeight: '800', color: '#DFF6EA', marginTop: 2 },
  dot:        { width: 5, height: 5, borderRadius: 2.5, backgroundColor: T.tealGlow, marginTop: 3 },

  // TIMELINE body (light)
  list:       { flex: 1, backgroundColor: T.lightBg },
  empty:      { alignItems: 'center', paddingVertical: 48 },
  emptyTxt:   { fontSize: 14, color: T.lightLabel, fontFamily: 'monospace' },

  hourRow:    { position: 'absolute', left: 0, right: 8, flexDirection: 'row', alignItems: 'center' },
  hourLabel:  { width: LABEL_W, textAlign: 'right', paddingRight: 8, fontSize: 11, fontFamily: 'monospace', color: T.lightLabel },
  hourLine:   { flex: 1, height: 1, backgroundColor: T.lightLine },
  // Date divider at each midnight (the continuous timeline's day boundary)
  dayDivider:    { position: 'absolute', left: 0, right: 8, flexDirection: 'row', alignItems: 'center' },
  dayDividerTxt: { paddingLeft: 10, paddingRight: 8, fontSize: 12, fontFamily: 'monospace', fontWeight: '800', color: T.teal, letterSpacing: 0.5 },
  dayDividerLine:{ flex: 1, height: 1.5, backgroundColor: '#C4D8D4' },
  nowRow:     { position: 'absolute', left: 0, right: 8, flexDirection: 'row', alignItems: 'center' },
  nowTime:    { width: LABEL_W, textAlign: 'right', paddingRight: 6, fontSize: 11, fontWeight: '800', fontFamily: 'monospace', color: T.now },
  nowKnob:    { width: 9, height: 9, borderRadius: 4.5, backgroundColor: T.now, marginLeft: -2 },
  nowLine:    { flex: 1, height: 2, backgroundColor: T.now },
  tripsArea:  { position: 'absolute', left: LABEL_W + 2, right: 8, top: 0, bottom: 0 },
  tlTripWrap: { position: 'absolute' },
  // Build 29: fixed height (set inline: CARD_H_SINGLE / CARD_H_MULTI), content centred
  // vertically and clipped — a card can never grow past its hour band.
  tlTrip:     { backgroundColor: T.greenBg, borderWidth: 1.5, borderColor: T.greenBorder, borderRadius: 13, paddingVertical: 6, paddingHorizontal: 12,
                justifyContent: 'center', overflow: 'hidden',
                shadowColor: '#12252A', shadowOpacity: 0.06, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 2 },
  tlTripC:    { paddingVertical: 4, paddingHorizontal: 8, borderRadius: 11 },   // compact card for same-hour (side-by-side) trips
  tlTripDim:  { opacity: 0.4 },
  tlEmpty:    { position: 'absolute', left: LABEL_W, right: 8, alignItems: 'center' },

  cardToday:   { borderColor: T.teal, borderWidth: 2 },
  cardSelected:{ borderColor: T.error, borderWidth: 2 },
  cardCompleted:{ opacity: 0.55 },

  // Trip text — BIG and dark for readability on the light cards
  rTime:       { fontSize: 19, fontWeight: '800', fontFamily: 'monospace', color: T.teal, lineHeight: 22 },   // Build 29: 22 → 19 (one-row header)
  rName:       { fontSize: 23, fontWeight: '800', color: T.darkText, marginBottom: 3 },
  rNameInline: { marginBottom: 0, flexShrink: 1 },   // name sits next to the time on one line
  rRoute:      { fontSize: 17, fontWeight: '700', color: T.darkText, lineHeight: 23 },
  rRouteMuted: { fontSize: 15, fontWeight: '600', color: T.midText, lineHeight: 20 },
  // Build 31 (Option C): two route lines, smaller text. Header row ≈ 28 px (ref chip incl. Android
  // font padding; ≈ 31 at 1.2× font scale) + 4 + 15 + 1 + 15 → ≤ 66 px; card inner height is
  // 90 − 12 padding − 4 border = 74 px, so nothing clips even at the 1.2× cap.
  rRouteLine:  { fontSize: 12, fontWeight: '600', color: T.darkText, lineHeight: 15, marginTop: 4 },
  rRouteLine2: { marginTop: 1 },
  rRouteDot:   { color: T.success, fontSize: 10 },
  rRouteArrow: { color: T.tealGlow, fontSize: 10, fontWeight: '800' },
  // Compact text for side-by-side (same-hour) cards — a bit smaller so they fit half width
  rTimeC:      { fontSize: 15, lineHeight: 17 },   // Build 29: 17 → 15 (56 px card)
  rNameC:      { fontSize: 16, marginBottom: 2 },
  dim:         { color: T.lightLabel },
  liveDot:     { width: 10, height: 10, borderRadius: 5, backgroundColor: T.teal, marginLeft: 2 },   // live trip cue
  liveDotC:    { width: 7, height: 7, borderRadius: 3.5, marginLeft: 0 },   // Build 29: smaller cue in shared-hour cards

  badgeStop:   { backgroundColor: '#E3EEF0', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 5 },
  badgeStopTxt:{ fontSize: 12, fontFamily: 'monospace', fontWeight: '700', color: T.teal },
  refChip:    { backgroundColor: '#E3EFEF', borderRadius: 5, paddingHorizontal: 8, paddingVertical: 4 },
  refChipTxt: { fontSize: 14, fontFamily: 'monospace', fontWeight: '800', color: T.teal, letterSpacing: 0.5 },
  dsBadge:    { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 5 },
  dsBadgeTxt: { fontSize: 13, fontFamily: 'monospace', fontWeight: '800', letterSpacing: 0.3 },
  dsBadgeC:   { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },   // Build 29: a touch tighter
  dsBadgeTxtC:{ fontSize: 10, lineHeight: 13, letterSpacing: 0.2 },   // Build 29: explicit lineHeight (Android)
  typeChip:   { backgroundColor: '#EAEFEE', borderRadius: 5, paddingHorizontal: 8, paddingVertical: 4 },
  typeChipTxt:{ fontSize: 11, fontFamily: 'monospace', fontWeight: '700', color: T.midText, letterSpacing: 0.5 },

  cb:          { width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: T.midText, alignItems: 'center', justifyContent: 'center', marginTop: 2, flexShrink: 0, backgroundColor: '#FFFFFF' },
  cbOn:        { backgroundColor: T.teal, borderColor: T.teal },
  cbOff:       { opacity: 0.3 },
  cbTick:      { fontSize: 14, color: '#FFFFFF', fontWeight: '800' },

  // HEADER buttons (on dark)
  selectBtn:   { backgroundColor: T.tealDeep, borderWidth: 1, borderColor: T.teal, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6 },
  selectBtnTxt:{ fontSize: 13, fontWeight: '700', color: T.tealGlow },
  hPillBtn:    { paddingHorizontal: 13, paddingVertical: 9, borderRadius: 9, marginLeft: 8, backgroundColor: T.card, borderWidth: 1, borderColor: T.border },
  hPillCancel: { borderColor: '#B23A3A55' },
  hPillTxt:    { fontSize: 14, fontWeight: '800', color: T.tealGlow },

  // ACTION BAR (dark)
  actionBar:   { backgroundColor: T.stripBg, borderTopWidth: 1, borderTopColor: '#0A1618', paddingHorizontal: 16, paddingTop: 12 },
  abCount:     { fontSize: 15, fontWeight: '800', color: T.surface, textAlign: 'center', marginBottom: 10 },
  abBtns:      { flexDirection: 'row', gap: 10 },
  abConfirm:   { flex: 1, backgroundColor: T.success, borderRadius: 12, paddingVertical: 15, alignItems: 'center' },
  abConfirmTxt:{ fontSize: 16, fontWeight: '800', color: T.surface },
  abDecline:   { flex: 1, borderWidth: 1.5, borderColor: T.error, borderRadius: 12, paddingVertical: 15, alignItems: 'center' },
  abDeclineTxt:{ fontSize: 16, fontWeight: '800', color: '#E07070' },
  abOff:       { opacity: 0.4 },

  sheetDim:    { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet:       { backgroundColor: '#15272B', borderTopWidth: 1, borderTopColor: T.border, borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 16 },
  sheetTitle:  { color: T.surface, fontSize: 18, fontWeight: '800', marginBottom: 3 },
  sheetSub:    { color: T.muted, fontSize: 13, marginBottom: 12 },
  reason:      { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 15, marginBottom: 8 },
  reasonTxt:   { color: '#D7E0E0', fontSize: 15, fontWeight: '600' },
  sheetNote:   { color: T.muted, fontSize: 11, textAlign: 'center', marginTop: 6 },
});
