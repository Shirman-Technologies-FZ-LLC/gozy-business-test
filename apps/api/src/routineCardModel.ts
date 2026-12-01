// ============================================================
// GOZY — ROUTINE/SCHEDULE SPEC → CARD MODEL
// File: apps/api/src/routineCardModel.ts   (NEW)
//
// Turns a collected spec (days + legs with resolved waypoints) into the
// RoutineCardModel the renderer expects. Used for the yellow confirm
// card, the green confirmed card, and the Sunday weekly card.
// ============================================================

import type { RoutineCardModel, RoutineLeg, RoutinePlace } from './templates/routineCardRenderer';
import { dubaiTimeLabel, dubaiToUtc } from './dispatch/schedule-time';

export interface SpecLeg {
  timeHHMM: string; waypoints: any[];   // waypoints: resolved [{type,address,place_name}]
  daysOfWeek?: number[];                // B2 commute: this leg's own days (absent = the spec's daysOfWeek)
  role?: string;                        // B2 commute: 'w' to work / 'h' to home · T12: 'r3', 'r4' … any further ride
}
export interface ScheduleSpec {
  kind: 'routine' | 'schedule';
  daysOfWeek?: number[];   // routine: 0=Sun … 6=Sat
  dateYMD?: string;        // schedule: single day
  startYMD?: string;       // routine: first day it may run (YYYY-MM-DD); undefined = next matching day
  legs: SpecLeg[];
  label?: string;
  commute?: any;           // B2: CommuteMeta (commute/plan.ts) — a commute plan card
  week?: { start: string; end: string; groupRef?: string };   // B3: a weekly commute card (Mon … Fri of that week)
}

/** B3: "Mon 9 – Fri 13 Nov" · "Mon 30 Nov – Fri 4 Dec" (Dubai dates, YYYY-MM-DD). */
export function weekLabelOf(start: string, end: string): string {
  const p = (ymd: string) => { const d = new Date(`${ymd}T12:00:00Z`); return { wd: WD[d.getUTCDay()], d: d.getUTCDate(), m: MO[d.getUTCMonth()] }; };
  const a = p(start), b = p(end);
  return a.m === b.m ? `${a.wd} ${a.d} – ${b.wd} ${b.d} ${b.m}` : `${a.wd} ${a.d} ${a.m} – ${b.wd} ${b.d} ${b.m}`;
}

/**
 * The first week of a commute plan, "Tue 1 – Fri 4 Dec": from the start day (a Saturday / Sunday start →
 * the coming Monday) to that week's Friday. One day only → "Fri 4 Dec". No start date → from today (Dubai).
 * undefined when that week is already over (an old first-week plan shown later).
 */
export function firstWeekLabel(startYMD?: string, now: Date = new Date()): string | undefined {
  const today = new Date(now.getTime() + 4 * 3600 * 1000).toISOString().slice(0, 10);
  const start = startYMD && /^\d{4}-\d{2}-\d{2}$/.test(startYMD) ? startYMD : today;
  const add = (ymd: string, n: number) => new Date(new Date(`${ymd}T12:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
  const dow = new Date(`${start}T12:00:00Z`).getUTCDay();
  const from = dow === 6 ? add(start, 2) : dow === 0 ? add(start, 1) : start;
  const end = add(from, 5 - new Date(`${from}T12:00:00Z`).getUTCDay());
  if (end < today) return undefined;
  if (from === end) { const d = new Date(`${from}T12:00:00Z`); return `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MO[d.getUTCMonth()]}`; }
  return weekLabelOf(from, end);
}

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// JS dow (0=Sun … 6=Sat) → card pill index (0=Mon … 6=Sun).
function dowToPill(dow: number): number { return dow === 0 ? 6 : dow - 1; }

// The exact first day a routine will run: the soonest upcoming Dubai date
// whose weekday is in the set AND that still has at least one trip ahead of
// now. A day qualifies when its LATEST leg is still in the future — so a
// same-day evening trip correctly counts as "starts today" even if the
// morning leg has passed. Mirrors the generator (pickup_at > now), so the
// card promises the real first trip — never a vague "this week".
// Dubai = UTC+4, no DST.
function computeRoutineStart(daysOfWeek: number[], legs: SpecLeg[], startYMD?: string): string {
  if (!daysOfWeek?.length || !legs?.length) return 'this week';
  const nowUtc = new Date();
  // Floor = the later of "now" and the customer's chosen start date. A day
  // qualifies when its LATEST leg is still ahead of now (so a same-day evening
  // trip counts as "starts today"). Matches the generator's start_date + now.
  let floorMs = nowUtc.getTime();
  if (startYMD && /^\d{4}-\d{2}-\d{2}$/.test(startYMD)) {
    const [sy, sm, sd] = startYMD.split('-').map(Number);
    const startDayMs = Date.UTC(sy, sm - 1, sd, 0, 0, 0) - 4 * 3600 * 1000; // 00:00 Dubai → UTC
    if (startDayMs > floorMs) floorMs = startDayMs;
  }
  for (let i = 0; i < 21; i++) {
    const dubaiDay = new Date(floorMs + 4 * 3600 * 1000);
    dubaiDay.setUTCDate(dubaiDay.getUTCDate() + i);
    const dow = dubaiDay.getUTCDay();
    if (!daysOfWeek.includes(dow)) continue;
    const y = dubaiDay.getUTCFullYear();
    const m = dubaiDay.getUTCMonth() + 1;
    const d = dubaiDay.getUTCDate();
    const ymd = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    // B2: a leg with its own days only counts on those days
    const dayLegs = legs.filter((l) => !l.daysOfWeek || l.daysOfWeek.includes(dow));
    const dayLatest = dayLegs.map((l) => l.timeHHMM).sort().pop();
    if (dayLatest && dubaiToUtc(ymd, dayLatest).getTime() > nowUtc.getTime()) {
      return `${WD[dow]} ${d} ${MO[m - 1]}`;
    }
  }
  return 'this week';
}

// Build 6: the renderer applies the row rule itself (rowContent in
// gozyCardKit) — tag or Google name bold, door first, address line never
// shows the tag. We only pass the three values through.
const clean = (v: any) => (v && String(v).trim() ? String(v).trim() : undefined);

function legPlaces(waypoints: any[]): RoutinePlace[] {
  const wp = Array.isArray(waypoints) ? waypoints : [];
  return wp.map((w, i): RoutinePlace => {
    const t = String(w?.type ?? '').toLowerCase();
    const kind: RoutinePlace['kind'] =
      (i === 0 || t === 'pickup' || t === 'origin') ? 'pickup'
      : (i === wp.length - 1 || t === 'destination' || t === 'dropoff') ? 'dropoff'
      : 'stop';
    // Routines saved before Build 6 carry the TAG in place_name (no v:6):
    // show it bold and keep it off the address line.
    const legacy = (Number(w?.v) || 0) < 6;
    return {
      tag: legacy ? clean(w?.place_name) : clean(w?.tag),
      place_name: legacy ? undefined : clean(w?.place_name),
      access_point: legacy ? undefined : clean(w?.access_point_name),
      address: String(w?.address ?? ''),
      kind,
    };
  });
}

export interface BuildOpts {
  confirmed?: boolean;
  bookingRef?: string;   // group ref RS#### / S#### for the green card
  ridesPerWeek?: string;
  ridesPerDay?: string;
  // Green card only: the customer's main driver panel (renderer draws it when
  // confirmed && driver present; absent → the card shows its fallback note).
  driver?: { name: string; carLine: string; plate: string };
  faceDataUri?: string;
  carDataUri?: string;
}

const DAY3 = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
/** [1,2,3,4] → "MON – THU"; [1,3,5] → "MON · WED · FRI" (Mon-first order). */
export function daysText(days: number[]): string {
  const order = [1, 2, 3, 4, 5, 6, 0];
  const d = order.filter((x) => days.includes(x));
  if (!d.length) return '';
  const idx = d.map((x) => order.indexOf(x));
  const run = idx.every((v, i) => i === 0 || v === idx[i - 1] + 1);
  return run && d.length >= 3 ? `${DAY3[d[0]]} – ${DAY3[d[d.length - 1]]}` : d.map((x) => DAY3[x]).join(' · ');
}
/** "08:30" → "08:30 AM", "18:30" → "06:30 PM" (the commute card's style, as on the mockups). */
function hhmmLabel(t: string): string {
  const [h, m] = String(t).split(':').map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
/** 10 → "10", 12.5 → "12.5" */
function num(n: number): string { return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, ''); }
/** Tokens of one ride: 1 + 0.5 per stop on the way (B1 rule). */
export function legTokens(l: SpecLeg): number { return 1 + 0.5 * Math.max(0, (Array.isArray(l.waypoints) ? l.waypoints.length : 2) - 2); }

export function buildRoutineCardModel(spec: ScheduleSpec, opts: BuildOpts = {}): RoutineCardModel {
  const allDays = spec.daysOfWeek ?? [];
  const same = (a: number[], b: number[]) => a.length === b.length && a.every((x) => b.includes(x));
  const commute = !!spec.commute && spec.kind === 'routine';
  const legs: RoutineLeg[] = spec.legs.map((l) => {
    const leg: RoutineLeg = {
      timeLabel: commute ? hhmmLabel(l.timeHHMM) : dubaiTimeLabel(dubaiToUtc(spec.dateYMD ?? '2000-01-01', l.timeHHMM)),
      places: legPlaces(l.waypoints),
    };
    if (commute) {
      const role = l.role ?? (l === spec.legs[0] ? 'w' : 'h');
      // T12 (AK 8 Nov): the label names the ride's destination — TO OFFICE / TO HOME / TO GYM … (saved-place tag);
      // no tag → the old TO WORK / TO HOME for rides 1 & 2, else RIDE n.
      const dest = l.waypoints[l.waypoints.length - 1];
      const tagWords = String(dest?.tag ?? '').trim().toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
      let tag = '';
      for (const w of tagWords) { if ((tag + ' ' + w).trim().length > 14) break; tag = (tag + ' ' + w).trim(); }
      leg.dirLabel = tag ? `TO ${tag}` : role === 'w' ? 'TO WORK' : role === 'h' ? 'TO HOME' : `RIDE ${spec.legs.indexOf(l) + 1}`;
      if (l.daysOfWeek && !same(l.daysOfWeek, allDays)) leg.daysLabel = daysText(l.daysOfWeek);
      const alts: string[] = spec.commute?.[role]?.alts ?? spec.commute?.more?.[role]?.alts ?? [];   // T12: rides 3+ live in commute.more
      if (!opts.confirmed && alts.length) leg.alts = alts.map(hhmmLabel);
    }
    return leg;
  });

  const daysMask = [false, false, false, false, false, false, false];
  allDays.forEach((d) => { daysMask[dowToPill(d)] = true; });

  // startLabel
  let startLabel = '';
  if (spec.kind === 'schedule' && spec.dateYMD) {
    const [y, m, d] = spec.dateYMD.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    startLabel = `${WD[dt.getUTCDay()]} ${d} ${MO[m - 1]} ${y}`;
  } else {
    startLabel = computeRoutineStart(spec.daysOfWeek ?? [], spec.legs, spec.startYMD);
  }

  // B2: the footer counts TOKENS (1 ride = 1 token, each stop on the way = 0.5 token).
  // Per leg: its own days (commute) or the plan's days. "per day" only when every leg runs the same days.
  const legDays = (l: SpecLeg) => (l.daysOfWeek ?? allDays).length || 1;
  const weekTokens = spec.legs.reduce((a, l) => a + legTokens(l) * (spec.kind === 'schedule' ? 1 : legDays(l)), 0);
  const dayTokens = spec.legs.reduce((a, l) => a + legTokens(l), 0);
  const uniform = spec.legs.every((l) => !l.daysOfWeek || same(l.daysOfWeek, allDays));
  const perWeek = opts.ridesPerWeek ?? num(weekTokens);

  return {
    scheduleType: spec.kind,
    confirmed: !!opts.confirmed,
    bookingRef: opts.bookingRef,
    daysMask,
    startLabel,
    legs,
    ridesPerWeek: spec.kind === 'schedule' ? '' : perWeek,
    ridesPerDay: opts.ridesPerDay ?? (spec.kind === 'schedule' || !uniform ? undefined : num(dayTokens)),
    driver: opts.driver,
    faceDataUri: opts.faceDataUri,
    carDataUri: opts.carDataUri,
    commute,
    // AK 19 Nov: the dates of the week on EVERY commute card — also the first plan card and its green card.
    weekLabel: commute ? (spec.week?.start && spec.week?.end ? weekLabelOf(spec.week.start, spec.week.end) : firstWeekLabel(spec.startYMD)) : undefined,
  };
}
