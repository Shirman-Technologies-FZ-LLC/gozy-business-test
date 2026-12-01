import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL      = 'https://jrghkronerqpeniphdre.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImpyZ2hrcm9uZXJxcGVuaXBoZHJlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg3MDQzMTMsImV4cCI6MjA5NDI4MDMxM30.IZsjzm22is4oIk21DRK5L40BW0DOI3z5mDbfX1cPrgw';

// ── Build 37 (17 Oct 2026): every call works while Gozy is NOT on screen ──────
// React Native pauses every JS timer while the app is behind Google Maps, with the
// screen off, or started by Android without a screen. Three things depended on a
// timer and could freeze the GPS sending (patch files in /patches, applied by
// `npm install`):
//   • whatwg-fetch answered every call through setTimeout → patched, answers directly;
//   • the login renewal retried on a timer → patched: off screen it does not wait
//     (a wait already running is released), the next call tries again (noteOffScreen);
//   • a call that hangs had no time limit off screen → GPS / diary / alive calls get a
//     15-s limit, the login renewal 60 s, enforced by Android itself (gozyFetch below).
//     (60 s: the server renews the login at once; an answer thrown away too early
//     could log the driver out.) No other call gets a limit (sign-in, ride buttons,
//     chat, photos, offers: unchanged).
// gozyFetch also reads the server's clock from each answer, so a phone whose clock
// is set wrong by hand can still stamp its GPS points with the right time
// (serverClockOffsetMs, used by location.ts only when the phone is ≥ 2 min off).
const g: any = globalThis as any;
// Read by patches/@supabase+auth-js+2.105.4.patch. false at start: on screen the login
// renewal behaves exactly as before; set true when Gozy leaves the screen (listener
// below) or when Android runs a GPS / push task while Gozy is not on screen.
g.__gozyBackground = false;

/** Gozy is not on screen: the login renewal must not wait on a (paused) timer.
 *  Any renewal already waiting is released now. Called by the AppState listener
 *  below and by location.ts at the start of each Android task off screen. */
export function noteOffScreen(): void {
  g.__gozyBackground = true;
  try {
    const waits = g.__gozyAuthWaits;
    if (Array.isArray(waits)) for (const finish of waits.slice()) { try { finish(); } catch (_) {} }
  } catch (_) {}
}

const NATIVE_TIMEOUT_MS  = 15_000;
const RENEWAL_TIMEOUT_MS = 60_000;
const LIMITED_CALLS = /\/rest\/v1\/rpc\/(update_my_locations|update_my_location|log_app_events|driver_alive)(\?|$)/;
const RENEWAL_CALL  = /\/auth\/v1\/token\?grant_type=refresh_token(&|$)/;

// ── Server clock (fix 6) ──
const clockSamples: Array<{ offset: number; at: number }> = [];
let clockLocked = 0;                                   // the correction in use (0 = none)
function noteServerClock(res: any, sentAt: number): void {
  try {
    const now = Date.now();
    if (now - sentAt > 5_000 || now < sentAt) return;  // slow answer (or clock changed meanwhile) → not a good sample
    const d = res?.headers?.get?.('date');
    if (!d) return;
    const server = Date.parse(String(d));
    if (!Number.isFinite(server) || server <= 0) return;
    clockSamples.push({ offset: server - now, at: now });
    while (clockSamples.length > 3) clockSamples.shift();
  } catch (_) {}
}

/** Server clock minus phone clock in ms. 0 on a normal phone. Only when the phone
 *  is clearly wrong (≥ 2 min off; once correcting, until it is < 1 min off), from
 *  the last 3 answers agreeing within 10 s. The value stays the same while it
 *  changes by ≤ 10 s, so points never jump back and forth; it is kept while no
 *  new answer arrives (no internet) and dropped when the phone clock jumps back. */
export function serverClockOffsetMs(): number {
  try {
    const now = Date.now();
    if (clockSamples.some((s) => s.at - now > 60_000)) {            // an answer "from the future" = the phone clock jumped back → start again
      clockSamples.length = 0;
      clockLocked = 0;
      return 0;
    }
    const offs = clockSamples.map((s) => s.offset).sort((a, b) => a - b);
    if (offs.length < 3) return clockLocked;
    if (offs[offs.length - 1] - offs[0] > 10_000) return 0;          // answers disagree (clock just changed) → no correction for a moment
    const median = offs[1];
    if (clockLocked !== 0 && Math.abs(median - clockLocked) <= 10_000) return clockLocked;
    clockLocked = Math.abs(median) >= (clockLocked !== 0 ? 60_000 : 120_000) ? Math.round(median / 1000) * 1000 : 0;
    return clockLocked;
  } catch (_) {
    return 0;
  }
}

function gozyFetch(input: any, init?: any): Promise<any> {
  let url = '';
  try { url = typeof input === 'string' ? input : String(input?.url ?? input ?? ''); } catch (_) {}
  const opts: any = init ? { ...init } : {};
  if (!(opts.__nativeTimeoutMs > 0)) {
    if (LIMITED_CALLS.test(url)) opts.__nativeTimeoutMs = NATIVE_TIMEOUT_MS;
    else if (RENEWAL_CALL.test(url)) opts.__nativeTimeoutMs = RENEWAL_TIMEOUT_MS;
  }
  const sentAt = Date.now();
  return g.fetch(input, opts).then((res: any) => {
    if (url.startsWith(SUPABASE_URL)) noteServerClock(res, sentAt);
    return res;
  });
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storage:            AsyncStorage,
    autoRefreshToken:   true,
    persistSession:     true,
    detectSessionInUrl: false,
  },
  global: { fetch: gozyFetch as any },
});

// Keep the login alive: actively refresh the token while the app is in the
// foreground, pause when backgrounded. This is Supabase's recommended React
// Native pattern and prevents drivers from being logged out after the app has
// sat in the background for a long time.
AppState.addEventListener('change', (state) => {
  if (state === 'active') {
    g.__gozyBackground = false;                              // Build 37
    supabase.auth.startAutoRefresh();
  } else {
    noteOffScreen();                                         // Build 37
    supabase.auth.stopAutoRefresh();
  }
});
