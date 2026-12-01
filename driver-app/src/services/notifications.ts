// src/services/notifications.ts
// Gozy Driver App — Ride Notification Service
// Schedules T-45, T-30, T-20, T-15 alarms per ride
// Flags bookings in Supabase if driver hasn't left by T-20/T-15

import * as Notifications from 'expo-notifications';
import { Platform, Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';   // Build 34: server-confirmed token memory
import { supabase } from '../lib/supabase';
import { PUSH_TASK_NAME } from './location';   // Build 32: background "gps_wake" push task

// ─── Setup ────────────────────────────────────────────────────
export async function setupNotifications() {
  // Wrapped so it never crashes the app (e.g. in Expo Go, where remote push is limited)
  try {
    // Set how notifications appear when app is in foreground
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowAlert: true,
        shouldPlaySound: true,
        shouldSetBadge: true,
        shouldShowBanner: true,
        shouldShowList: true,
      }),
    });

    // Android notification channels
    if (Platform.OS === 'android') {
      // Existing: departure reminders (45/30/20/15 before pickup)
      await Notifications.setNotificationChannelAsync('ride-alarms', {
        name: 'Ride Alarms',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 400, 200, 400, 200, 400],
        enableVibrate: true,
        enableLights: true,
        lightColor: '#2EA0A8',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        showBadge: true,
        sound: 'default',
      });
      // NEW: trip offers + confirmations — loud. The backend push contract
      // REQUIRES a channel named exactly "gozy_offers" or the offer sound won't play.
      await Notifications.setNotificationChannelAsync('gozy_offers', {
        name: 'Trip Offers & Confirmations',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 500, 250, 500, 250, 500],
        enableVibrate: true,
        enableLights: true,
        lightColor: '#E6B36A',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        showBadge: true,
        sound: 'default',
      });

      // Build 28: live trip offers — the ALARM channel. Android fixes a channel's
      // sound the first time it is created, so the custom ring needs a NEW channel
      // id (hence _v2); the old gozy_offers channel stays for confirmations etc.
      // The backend sends kind=offer_main / offer_backup on channelId "gozy_offers_v2"
      // with sound "gozy_offer" — the file name below must match app.json "sounds".
      await Notifications.setNotificationChannelAsync('gozy_offers_v2', {
        name: 'Trip Offers (alarm)',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 800, 300, 800, 300, 800],
        enableVibrate: true,
        enableLights: true,
        lightColor: '#E6B36A',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        showBadge: true,
        sound: 'gozy_offer.wav',
      });

      // Build 25: passenger chat messages + trip alerts (waiting charged, trip cancelled).
      // Backend push contract: channelId "gozy_chat" for kind=chat_message, "gozy_offers"
      // for the rest. Loud — the driver is usually inside Google Maps / Waze.
      await Notifications.setNotificationChannelAsync('gozy_chat', {
        name: 'Passenger Messages',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 300, 150, 300],
        enableVibrate: true,
        enableLights: true,
        lightColor: '#7AC8CF',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        showBadge: true,
        sound: 'default',
      });

      // Build 36 (I): "Route updated" — the customer changed the point the driver is
      // driving to. Shown over Google Maps with the Gozy route sound (chime + voice);
      // a tap opens Maps to the new point (_layout.tsx). Backend push contract:
      // kind=route_changed on channelId "gozy_route_v1" with sound "gozy_route".
      // Own try: a problem here must never stop the steps below (push task registration).
      try {
        await Notifications.setNotificationChannelAsync('gozy_route_v1', {
          name: 'Route updates',
          importance: Notifications.AndroidImportance.MAX,
          vibrationPattern: [0, 400, 200, 400],
          enableVibrate: true,
          enableLights: true,
          lightColor: '#5DCAA5',
          lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
          showBadge: true,
          sound: 'gozy_route.wav',
        });
      } catch (e) { console.warn('gozy_route_v1 channel failed:', e); }
    }

    // Build 39 (AK, 23 Nov 2026): the 2 buttons under "Route updated" (category id must match
    // the backend: messages.ts pushRouteChanged → categoryId 'route_change'). Saved by Android,
    // so they also show when the banner arrives with Gozy closed. Taps → _layout.tsx.
    try {
      await Notifications.setNotificationCategoryAsync('route_change', [
        { identifier: 'route_maps', buttonTitle: 'GOOGLE MAPS', options: { opensAppToForeground: true } },
        { identifier: 'route_waze', buttonTitle: 'WAZE',        options: { opensAppToForeground: true } },
      ]);
    } catch (e) { console.warn('route_change category failed:', e); }

    // Build 32: silent data pushes (kind = gps_wake) reach the app in the
    // background through this task (defined in location.ts, imported from
    // index.js so it exists before the OS can deliver one).
    try { await Notifications.registerTaskAsync(PUSH_TASK_NAME); }
    catch (e) { console.warn('registerTaskAsync failed:', e); }

    // Build 32: do NOT ask for the notification permission here — it would race
    // the location permission dialog at login (Android collapses overlapping
    // requests and one of them comes back "denied"). registerPushToken() asks,
    // and _layout calls it only after the location flow has finished.
    const { status } = await Notifications.getPermissionsAsync();
    return status === 'granted';
  } catch (err) {
    console.warn('setupNotifications failed (expected in Expo Go):', err);
    return false;
  }
}

// Build 34/35: the app shows NO permission dialogs. The Setup screen
// (src/components/SetupScreen.tsx) sends the driver to the phone's settings page.

// ─── Push token registration (via register_device / unregister_device) ───────
// The app NEVER writes driver_devices directly — it calls the backend functions.
// Real build only (needs Firebase); fails quietly in Expo Go. Native FCM token.
//
// Build 34 — self-healing registration. The old code saved the token ONCE after
// login; if that single moment failed (dialog collision, no internet, server
// busy) the phone stayed silent until the next login (AK's phone, 15 Oct:
// driver_devices = 0). Now:
//   * the phone remembers the last token the SERVER CONFIRMED ("ok") and for
//     which driver (AsyncStorage);
//   * ensurePushRegistered() compares the current token with that memory and
//     only then calls register_device; it is called on login, on every return
//     to the foreground, when Android rotates the token, and by the Setup
//     screen's retry loop — so a missed moment is repaired at the next one;
//   * it never asks for the notification permission itself (nothing in the app does).
const KEY_PUSH_CONFIRMED = 'gozy.push.confirmed';   // JSON {driverId, token}
let currentPushToken: string | null = null;
let activeDriverId:   string | null = null;   // who is logged in right now (guards in-flight races)
let tokenRefreshSub: { remove: () => void } | null = null;
let ensureInFlight: Promise<PushRegState> | null = null;
const STEP_TIMEOUT_MS = 15_000;   // Android fetch has no native timeout: a stalled link must not hang the run
function timeBox<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}

export type PushRegState = 'ok' | 'no_permission' | 'no_token' | 'failed' | 'forbidden' | 'rejected';
const CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;   // re-confirm the server row once a day (idempotent register_device)
let rejectedAlertShown = false;                // 'driver_not_found' etc.: tell the driver once per login, not every retry

async function readConfirmed(): Promise<{ driverId: string; token: string; at?: number } | null> {
  try { const raw = await AsyncStorage.getItem(KEY_PUSH_CONFIRMED); return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
}
async function writeConfirmed(v: { driverId: string; token: string; at: number } | null): Promise<void> {
  try { if (v) await AsyncStorage.setItem(KEY_PUSH_CONFIRMED, JSON.stringify(v)); else await AsyncStorage.removeItem(KEY_PUSH_CONFIRMED); } catch (_) {}
}

/** true when the server has confirmed a token for THIS driver (phone memory). */
export async function isPushConfirmed(driverId: string): Promise<boolean> {
  const c = await readConfirmed();
  return !!c && c.driverId === driverId && c.token.length > 0 && Date.now() - (c.at ?? 0) < CONFIRM_TTL_MS;
}

export async function getNotificationPermission(): Promise<'granted' | 'denied' | 'undetermined'> {
  try {
    const p = await Notifications.getPermissionsAsync();
    if (p.status === 'granted') return 'granted';
    // Android 13+: before the first ask the OS reports status 'denied' WITH canAskAgain
    // true — that is "not asked yet", and the popup must be shown. Only canAskAgain
    // false means the driver must go to Settings.
    return p.canAskAgain === false ? 'denied' : 'undetermined';
  } catch (_) { return 'undetermined'; }
}

// Build 35: no notification popup from the app at all — the Setup screen sends the
// driver to the phone's settings page and the app re-checks on return.

async function saveDeviceToken(driverId: string, token: string, isRetry = false): Promise<PushRegState> {
  // If the driver logged out / changed while this was in flight, don't save a stale token.
  if (activeDriverId !== driverId) return 'failed';
  try {
    const { data, error } = await supabase.rpc('register_device', {
      p_driver_id: driverId,
      p_token:     token,
      p_platform:  Platform.OS,   // 'android' | 'ios'
    });
    if (activeDriverId !== driverId) return 'failed';   // logged out while the call was in flight: never remember it
    if (error) { console.warn('register_device error:', error.message); return 'failed'; }
    if (data === 'ok') {
      currentPushToken = token;
      await writeConfirmed({ driverId, token, at: Date.now() });   // Build 34: the server said ok → remembered
      console.log('✅ push token registered');
      return 'ok';
    }
    // 'busy' → the backend is briefly locked. Contract says wait 1s and retry once.
    if (data === 'busy' && !isRetry) {
      await new Promise(r => setTimeout(r, 1000));
      return saveDeviceToken(driverId, token, true);
    }
    // 'forbidden' → this session no longer maps to a driver. Force a clean re-login.
    if (data === 'forbidden') {
      console.warn('register_device forbidden — signing out');
      supabase.auth.signOut();
      return 'forbidden';
    }
    console.warn('register_device returned:', data);
    if (data === 'driver_not_found' || data === 'bad_token' || data === 'bad_platform') {
      if (!rejectedAlertShown) {
        rejectedAlertShown = true;
        Alert.alert('Notifications not set up', "Your phone couldn't be registered for trip alerts. Please let Gozy ops know.");
      }
      return 'rejected';   // retrying will not help — the Setup screen stops and shows it
    }
    return 'failed';
  } catch (e) {
    console.warn('register_device threw:', e);
    return 'failed';
  }
}

/**
 * Make sure THIS phone's token is saved on the server for THIS driver.
 * Cheap when already confirmed (one AsyncStorage read + one token read).
 * Never shows a dialog. Safe to call often; concurrent calls share one run.
 */
export async function ensurePushRegistered(driverId: string): Promise<PushRegState> {
  activeDriverId = driverId;
  if (ensureInFlight) return ensureInFlight;
  const run = (async (): Promise<PushRegState> => {
    try {
      if ((await getNotificationPermission()) !== 'granted') return 'no_permission';
      const tokenResp = await timeBox(Notifications.getDevicePushTokenAsync(), STEP_TIMEOUT_MS, null as any); // native FCM token on Android
      if (activeDriverId !== driverId) return 'failed';                 // logged out/changed during the await
      const token = tokenResp?.data;
      if (typeof token !== 'string' || token.length === 0) return 'no_token';

      // Re-register whenever the OS rotates the token (one listener per login)
      if (tokenRefreshSub) { tokenRefreshSub.remove(); tokenRefreshSub = null; }
      tokenRefreshSub = Notifications.addPushTokenListener((t: any) => {
        const nt = t?.data;
        if (typeof nt === 'string' && nt.length > 0 && nt !== currentPushToken) saveDeviceToken(driverId, nt);
      });

      const c = await readConfirmed();
      if (c && c.driverId === driverId && c.token === token && Date.now() - (c.at ?? 0) < CONFIRM_TTL_MS) { currentPushToken = token; return 'ok'; }
      return await timeBox(saveDeviceToken(driverId, token), STEP_TIMEOUT_MS * 2, 'failed' as PushRegState);   // new phone, new token, other driver, or older than a day
    } catch (e) {
      console.warn('ensurePushRegistered failed (expected in Expo Go):', e);
      return 'failed';
    }
  })();
  ensureInFlight = run;
  try { return await run; } finally { if (ensureInFlight === run) ensureInFlight = null; }
}

/** Kept for callers that only want a fire-and-forget registration. */
export async function registerPushToken(driverId: string): Promise<void> {
  await ensurePushRegistered(driverId);
}

export async function unregisterPushToken(driverId: string): Promise<void> {
  activeDriverId = null;   // stops any in-flight registration from saving after logout
  rejectedAlertShown = false;
  try {
    if (tokenRefreshSub) { tokenRefreshSub.remove(); tokenRefreshSub = null; }
    await writeConfirmed(null);                   // Build 34: next login must register again
    if (currentPushToken) {
      const { data, error } = await supabase.rpc('unregister_device', {
        p_driver_id: driverId,
        p_token:     currentPushToken,
      });
      if (error) console.warn('unregister_device error:', error.message);
      else console.log('✅ push token unregistered:', data);
      currentPushToken = null;
    }
  } catch (e) {
    console.warn('unregister_device threw:', e);
  }
}

// ─── Schedule alarms for all rides ───────────────────────────
export async function scheduleRideAlarms(rides: {
  id: string;
  scheduledFor: string;
  subscriberName: string;
  pickupAddress: string;
}[]) {
  // Cancel all existing ride alarms first
  await cancelAllRideAlarms();

  const now = new Date();

  for (const ride of rides) {
    const rideTime = new Date(ride.scheduledFor);
    const firstName = (ride.subscriberName ?? '').split(' ')[0] || 'Passenger';
    // Convert UTC → Dubai time explicitly (UTC+4) before formatting
    const dubaiTime = new Date(rideTime.getTime() + 4 * 60 * 60 * 1000);
    const displayTime = dubaiTime.toLocaleTimeString('en-AE', { hour: '2-digit', minute: '2-digit', hour12: true });

    const alarms = [
      {
        minutesBefore: 45,
        title: '🚗 Ride in 45 minutes',
        body: `${firstName} · ${displayTime} · ${ride.pickupAddress}. Prepare to leave.`,
      },
      {
        minutesBefore: 30,
        title: '🚗 Leave now — 30 minutes to pickup',
        body: `${firstName} · ${displayTime} · ${ride.pickupAddress}`,
      },
      {
        minutesBefore: 20,
        title: '⚠️ You must leave now',
        body: `${firstName} pickup at ${displayTime}. Leave immediately.`,
        checkStatus: true,
      },
      {
        minutesBefore: 15,
        title: '🚨 Subscriber is tracking you now',
        body: `${firstName} · ${displayTime} · Leave immediately or contact ops.`,
        checkStatus: true,
        critical: true,
      },
    ];

    for (const alarm of alarms) {
      const triggerTime = new Date(rideTime.getTime() - alarm.minutesBefore * 60 * 1000);

      // Skip if alarm time is in the past
      if (triggerTime <= now) continue;

      const identifier = await Notifications.scheduleNotificationAsync({
        content: {
          title: alarm.title,
          body: alarm.body,
          sound: 'default',
          priority: Notifications.AndroidNotificationPriority.MAX,
          data: {
            bookingId: ride.id,
            minutesBefore: alarm.minutesBefore,
            checkStatus: alarm.checkStatus ?? false,
            critical: alarm.critical ?? false,
          },
        },
        trigger: {
          date: triggerTime,
          channelId: 'ride-alarms',
        },
      });

      console.log(`✅ Alarm set for ${firstName} at T-${alarm.minutesBefore}: ${triggerTime.toLocaleTimeString()}`);
    }
  }
}

// ─── Cancel all ride alarms (when driver taps Start) ─────────
export async function cancelRideAlarms(bookingId: string) {
  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  for (const notification of scheduled) {
    if (notification.content.data?.bookingId === bookingId) {
      await Notifications.cancelScheduledNotificationAsync(notification.identifier);
    }
  }
  console.log(`✅ Cancelled alarms for booking ${bookingId}`);
}

export async function cancelAllRideAlarms() {
  await Notifications.cancelAllScheduledNotificationsAsync();
}

// ─── Handle notification response (driver taps notification) ──
export function setupNotificationResponseHandler(onPress: (bookingId: string) => void) {
  return Notifications.addNotificationResponseReceivedListener(response => {
    const bookingId = response.notification.request.content.data?.bookingId;
    if (bookingId) {
      onPress(bookingId as string);
    }
  });
}

// (checkAndFlagDelayedDriver removed — the backend now computes the `overdue`
//  phase itself. The app no longer writes any "late driver" flag to the database.)
