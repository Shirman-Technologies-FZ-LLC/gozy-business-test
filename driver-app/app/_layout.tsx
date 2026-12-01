import { useEffect, useRef, useState } from 'react';
import { Stack, router, usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { AppState, Linking } from 'react-native';   // Build 32: login-chain retry on return · Build 36: Linking (route push → Maps)
import * as Notifications from 'expo-notifications';
import { supabase } from '../src/lib/supabase';
import { clearDriverId, fetchMyTrips } from '../src/lib/api';   // Build 32: fetchMyTrips (re-tag the live ride on launch)
import { startAlwaysOnLocation, stopAlwaysOnLocation, retagFromTrips, setLocationPermissionPrompts, prepareToLeave, noteRouteTap } from '../src/services/location';
import { fetchMyTripDetail } from '../src/lib/api';                                              // Build 39: read the ride fresh on a route tap
import { openGoogleRoute, openWaze, getNavApp, saveNavApp, placesLeft, atStop, dismissRouteBanners, type NavApp, type NavPoint } from '../src/lib/navRoute';   // Build 39
import { setupNotifications, unregisterPushToken } from '../src/services/notifications';
import SetupScreen from '../src/components/SetupScreen';   // Build 34: permissions + push token, one place
import { withTimeout } from '../src/services/setup';

// Build 34/35: the app shows NO permission dialogs. The Setup screen sends the
// driver to the phone's settings page; location.ts only checks, never prompts.
setLocationPermissionPrompts(false);

// Where a tapped notification opens. The push is only a knock — the target screen
// re-reads the live data. Read `data.kind` from the backend push contract.
//   offer_main / offer_backup → Offers   ·   confirm_tomorrow / schedule_assigned → Schedule
//   anything carrying a bookingId (e.g. a departure reminder) → that trip
//   Build 25:  chat_message (+bookingId) → that trip with the chat open
//              waiting_charged (+bookingId) → that trip  ·  trip_cancelled → Schedule
let currentPath = '';
let resolveRetryArmed = false;   // Build 32: one pending retry of the login chain after a failed read   // kept fresh by RootLayout (usePathname) — lets a push target the screen already open
function routeFromNotificationData(data: any) {
  const kind = String(data?.kind ?? '');
  if (kind.startsWith('offer') || data?.offerId) { router.push('/(tabs)/offers'); return; }
  if (kind === 'confirm_tomorrow' || kind === 'schedule_assigned' || kind === 'trip_cancelled') { router.push('/(tabs)/today'); return; }
  if (data?.bookingId) {
    const id = String(data.bookingId);
    const chat = kind === 'chat_message' ? String(Date.now()) : undefined;   // nonce: each tap re-opens the chat
    const alreadyOnIt = currentPath === `/ride/${id}` || currentPath === `/(tabs)/ride/${id}`;
    if (alreadyOnIt) {
      // Never push a second copy of the live trip screen (it would double the polling and,
      // when closed, stop GPS for the real one). Just update the params in place.
      if (chat) { try { router.setParams({ chat }); } catch (_) {} }
      return;
    }
    router.push({ pathname: '/(tabs)/ride/[id]', params: chat ? { id, chat } : { id } });
    return;
  }
  router.push('/(tabs)/today');   // safe default
}

// Build 36 (I): "Route updated" push (kind = route_changed, data lat / lng / label).
// The customer changed the point the driver is driving to; a tap on the banner opens
// Google Maps navigation to that point straight away (GPS checked first, max ~4 s).
// No lat / lng, or an old tap (> 30 min) → the normal bookingId routing (ride page).
const ROUTE_TAP_MAX_AGE_MS = 30 * 60_000;
const handledRouteTaps = new Set<string>();   // module level: a re-mounted screen never re-opens Maps for the same tap
function routePoint(data: any): { lat: number; lng: number } | null {
  const rawLat = data?.lat, rawLng = data?.lng;
  if (rawLat == null || rawLng == null || String(rawLat).trim() === '' || String(rawLng).trim() === '') return null;
  const lat = Number(rawLat), lng = Number(rawLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}
// Build 39 (AK, 23 Nov 2026): the banner has 2 buttons (category 'route_change', made in
// notifications.ts): GOOGLE MAPS → every place left (stops + drop-off) in one route;
// WAZE → the next place. A tap on the text → the map he picked last (never picked → Google).
// The ride is read fresh (≤ 3 s); if that fails, the point in the push is used.
async function openRouteFromPush(data: any, action: string, driverId: string | null): Promise<void> {
  const app: NavApp = action === 'route_waze' ? 'waze' : action === 'route_maps' ? 'maps' : await getNavApp();
  saveNavApp(app);
  // First: tell the server it was tapped (stops the 60-s reminder) — before anything slow.
  void noteRouteTap(driverId, { app, change: String(data?.changeId ?? ''), booking: String(data?.bookingId ?? ''), reminder: data?.reminder === '1' });
  const pushPoint: NavPoint | null = routePoint(data);
  let places: NavPoint[] | null = null;
  try {
    const bid = String(data?.bookingId ?? '');
    if (bid && driverId) {
      const detail = await withTimeout(fetchMyTripDetail(bid, driverId), 3_000, undefined);
      // Standing at a stop (Arrived, not Continue yet): open the RIDE PAGE, not the map —
      // Continue there opens the map to the new route (and stops the stop's wait clock).
      if (atStop(detail)) { routeFromNotificationData(data); return; }
      places = placesLeft(detail);
    }
  } catch (_) { places = null; }
  if (!places || places.length === 0) places = pushPoint ? [pushPoint] : [];
  if (places.length === 0) return;
  await prepareToLeave(app === 'waze' ? 'route_waze' : 'route_maps', { places: places.length });
  if (app === 'waze') await openWaze(places[0]);
  else await openGoogleRoute(places);
}

export default function RootLayout() {
  const driverIdRef = useRef<string | null>(null);
  const [gateDriver, setGateDriver] = useState<string | null>(null);   // Build 34: SetupScreen is active only while a driver is logged in
  const pathname = usePathname();
  useEffect(() => { currentPath = pathname ?? ''; }, [pathname]);

  useEffect(() => {
    // Turn notifications on + create the loud gozy_offers channel (once).
    setupNotifications();

    // Resolve the logged-in driver, then start always-on location + save push token.
    // Build 33: a sequence number — a sign-out that lands while current_driver_id is
    // still in flight must win; the late answer may not re-arm tracking / the gate.
    let resolveSeq = 0;
    async function resolveAndTrack(session: any | null) {
      const seq = ++resolveSeq;
      if (!session) {
        const prev = driverIdRef.current;
        driverIdRef.current = null;
        setGateDriver(null);
        clearDriverId();
        stopAlwaysOnLocation();
        if (prev) unregisterPushToken(prev);   // remove this device's token on logout
        return;
      }
      // Who is this signed-in driver? Ask the backend function (tables are closed).
      const { data: driverId, error } = await supabase.rpc('current_driver_id');
      if (seq !== resolveSeq) return;   // Build 33: superseded by a newer sign-in / sign-out
      if (error) {
        // Build 32: a NETWORK / server error is not an answer. Keep whatever is
        // running (a live ride's GPS must never stop over a tunnel) and retry on
        // the next return to the app (one listener at a time).
        console.warn('current_driver_id failed — keeping current tracking state:', error.message);
        if (!resolveRetryArmed) {
          resolveRetryArmed = true;
          // Build 33: also retry after 10 s — on a cold start in a tunnel the app is
          // already "active", so an AppState change may never come.
          let timer: ReturnType<typeof setTimeout> | null = null;
          const retry = () => {
            if (!resolveRetryArmed) return;
            sub.remove(); if (timer) clearTimeout(timer); resolveRetryArmed = false;
            supabase.auth.getSession().then(({ data: { session: s2 } }) => resolveAndTrack(s2)).catch(() => {});
          };
          const sub = AppState.addEventListener('change', (st) => { if (st === 'active') retry(); });
          timer = setTimeout(retry, 10_000);
        }
        return;
      }
      if (!driverId) {
        driverIdRef.current = null;
        setGateDriver(null);
        stopAlwaysOnLocation();
        return;
      }
      if (driverIdRef.current === driverId) {
        // Same driver, already tracking (e.g. the app re-ran the session check): nothing to redo.
        return;
      }
      driverIdRef.current = driverId as string;
      // Always-on GPS, 1/sec, foreground now + background in a real build.
      // Build 34/35: no dialog here — if location is not allowed yet the session
      // stays armed and the Setup screen sends the driver to Settings; the push
      // token is saved by the Setup screen's self-check (server-confirmed, retried).
      startAlwaysOnLocation(driverId as string).catch(() => {});
      // Build 32: if one of his rides is in progress right now (app was killed
      // mid-ride, or re-login), tag the GPS points with it again without
      // waiting for the ride screen to open; a stale saved tag is cleared.
      // Build 35: time-boxed — a stalled my_trips must not delay the Setup screen
      // (and with it the push-token save) for the whole process.
      withTimeout(fetchMyTrips(driverId as string), 15_000, null).then((trips) => {
        if (trips && driverIdRef.current === driverId) retagFromTrips(trips as any);
      }).catch(() => {}).finally(() => {
        // Build 33/34: the Setup screen arms only AFTER the live-ride tag is restored,
        // so a relaunch mid-ride never shows it over the ride.
        if (driverIdRef.current === driverId) setGateDriver(driverId as string);
      });
      // Build 34: permissions + token are handled by the Setup screen (checks on every start / return).
    }

    supabase.auth.getSession().then(({ data: { session } }) => resolveAndTrack(session));
    // Defer out of the auth callback — awaiting Supabase calls (current_driver_id,
    // registerPushToken) directly inside onAuthStateChange can deadlock in supabase-js v2.
    const { data: authSub } = supabase.auth.onAuthStateChange((event, session) => {
      // Build 32: only a real sign-in / sign-out changes tracking. TOKEN_REFRESHED
      // (every hour, also in the background) and USER_UPDATED must not re-run the
      // login chain, and INITIAL_SESSION is already covered by getSession() above.
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') setTimeout(() => resolveAndTrack(session), 0);
      // On sign-out (the Profile button, or a forced re-login) send the app back to
      // the login screen. The entry gate (index.tsx) only routes at startup, so from
      // inside the tabs a sign-out would clear the session but never navigate away.
      if (event === 'SIGNED_OUT') {
        setTimeout(() => { try { router.replace('/(auth)/login'); } catch (_) {} }, 0);
      }
    });

    // ── Notification taps → open the right screen ──────────────────────────────
    // Handles a tap while the app runs AND a tap that cold-starts the app. De-duped
    // so the launching tap isn't handled twice; only routes when he's logged in.
    let lastHandled: string | null = null;
    const handleTap = async (resp: Notifications.NotificationResponse | null) => {
      if (!resp) return;
      const nid = resp.notification?.request?.identifier ?? null;
      // Build 39: the banner stays until tapped (sticky) and its buttons do not close it → close it
      // first, before anything that can return early.
      if (String((resp.notification?.request?.content?.data as any)?.kind ?? '') === 'route_changed' && nid) {
        Notifications.dismissNotificationAsync(nid).catch(() => {});
      }
      // Build 39: the "Route updated" banner keeps ONE id per ride (a newer change replaces it),
      // so a tap is told apart by id + when it was sent + which button.
      const tapKey = nid ? `${nid}|${resp.notification?.date ?? ''}|${resp.actionIdentifier ?? ''}` : null;
      if (tapKey && tapKey === lastHandled) return;
      lastHandled = tapKey;
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;   // not signed in — the entry gate shows login instead
      const data = resp.notification?.request?.content?.data ?? {};
      // Build 36 (I): route change → straight to Google Maps (no screen change in Gozy).
      if (String((data as any)?.kind ?? '') === 'route_changed') {
        if (tapKey && handledRouteTaps.has(tapKey)) return;
        if (tapKey) handledRouteTaps.add(tapKey);
        const at = Number(resp.notification?.date ?? 0);
        if ((routePoint(data) || (data as any)?.bookingId) && (!at || Date.now() - at < ROUTE_TAP_MAX_AGE_MS)) {
          const action = String(resp.actionIdentifier ?? '');
          setTimeout(() => {
            (async () => {
              let did = driverIdRef.current;
              if (!did) {   // cold start from the tap: the login chain may still be running
                const r: any = await withTimeout(Promise.resolve(supabase.rpc('current_driver_id')), 3_000, null);
                did = r && !r.error && r.data ? String(r.data) : null;
              }
              await openRouteFromPush(data, action, did);
            })().catch(() => {});
          }, 350);
          return;
        }
      }
      // small delay so the navigator is mounted (matters on a cold start)
      setTimeout(() => { try { routeFromNotificationData(data); } catch (_) {} }, 350);
    };
    const tapSub = Notifications.addNotificationResponseReceivedListener(handleTap);
    // Build 39: a "Route updated" banner older than 3 h (ride long over) is removed when Gozy opens.
    dismissRouteBanners(null, 3 * 3600_000);
    const routeCleanSub = AppState.addEventListener('change', (st) => { if (st === 'active') dismissRouteBanners(null, 3 * 3600_000); });
    Notifications.getLastNotificationResponseAsync().then(handleTap).catch(() => {});

    // ── Offer push arriving while the app is OPEN → surface it right away ───────
    // Offers are time-critical (5-min window), so an offer push jumps straight to
    // the Offer screen even if the app is already open. Other push kinds are left
    // alone (they show their own notification / banner and don't yank the driver).
    const recvSub = Notifications.addNotificationReceivedListener(async (n) => {
      const data = n?.request?.content?.data ?? {};
      const kind = String((data as any)?.kind ?? '');
      const isOffer = kind.startsWith('offer') || (data as any)?.offerId;
      if (!isOffer) return;
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;   // not signed in — leave it to the entry gate
      // Build 28: the backend rings the same offer again (Build 31: six rings over
      // 5 min). If the Offers screen is already open, do not push a second copy
      // of it on every ring — the screen re-reads pending offers itself.
      if (currentPath.includes('offers')) return;
      // Build 31: never pull the driver away from a LIVE ride page. He still hears
      // the ring; the Offers tab shows the offer when he goes there.
      if (currentPath.includes('ride/')) return;
      setTimeout(() => { try { router.push('/(tabs)/offers'); } catch (_) {} }, 150);
    });

    return () => {
      authSub?.subscription?.unsubscribe();
      tapSub.remove();
      routeCleanSub.remove();
      recvSub.remove();
      // Build 32: no stopAlwaysOnLocation() here — RootLayout never unmounts in
      // production, and under fast refresh this used to log the tracker out.
    };
  }, []);

  return (
    <>
      <StatusBar style="light" backgroundColor="#0E1F22" />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: '#0E1F22' } }} />
      <SetupScreen driverId={gateDriver} pathname={pathname ?? ''} />
    </>
  );
}
