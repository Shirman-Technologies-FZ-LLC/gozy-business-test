// ============================================================
// GOZY — SCHEDULE TIME HELPERS
// File: apps/api/src/dispatch/schedule-time.ts   (NEW)
//
// Single source of truth for Dubai↔UTC conversion in the routine/
// schedule engine. UAE is a permanent UTC+4 (no DST), so the fix is
// simple but MUST be explicit — never rely on the container clock
// (ECS runs in UTC). Mirrors the proven `+04:00` approach already in
// tools.ts, and the SQL `AT TIME ZONE 'Asia/Dubai'` used by the
// generator/reconciler (which is the real conversion in the DB).
// ============================================================

export const DUBAI_OFFSET_MS = 4 * 60 * 60 * 1000; // permanent UTC+4

// A Dubai wall-clock date "YYYY-MM-DD" + time "HH:MM" → the exact UTC instant.
// Container-TZ independent: uses Date.UTC and subtracts the fixed offset.
// Always minute precision (seconds = 0) so it matches the DB unique key.
export function dubaiToUtc(dateYMD: string, timeHHMM: string): Date {
  const [y, m, d] = dateYMD.split('-').map(Number);
  const [hh, mm] = timeHHMM.split(':').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm, 0) - DUBAI_OFFSET_MS);
}

// A UTC instant → Dubai wall-clock parts (for labels, cron content, etc.)
export function utcToDubaiParts(utc: Date): {
  year: number; month: number; day: number; hour: number; minute: number; dow: number;
} {
  const d = new Date(utc.getTime() + DUBAI_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    dow: d.getUTCDay(), // 0=Sun … 6=Sat
  };
}

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "8:00 AM" style, Dubai time.
export function dubaiTimeLabel(utc: Date): string {
  const { hour, minute } = utcToDubaiParts(utc);
  const ap = hour < 12 ? 'AM' : 'PM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, '0')} ${ap}`;
}

// "Tue 26 Aug" style, Dubai time.
export function dubaiDateLabel(utc: Date): string {
  const p = utcToDubaiParts(utc);
  return `${DOW[p.dow]} ${p.day} ${MON[p.month - 1]}`;
}
