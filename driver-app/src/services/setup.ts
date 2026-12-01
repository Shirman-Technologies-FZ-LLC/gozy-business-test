// setup.ts — Build 34/35 (AK, 16 Oct 2026). One place that knows whether the
// phone is ready for rides. Nothing here shows a system dialog: the Setup screen
// sends the driver to Gozy's settings page on the phone and re-checks on return.
//
//   location      — "Allow all the time"              verified
//   notifications — allowed (+ token confirmed by the server, see notifications.ts)
//   background    — battery optimisation OFF (Android)  verified
//
// Why: Builds 25–33 fired permission dialogs from three different places on
// their own timers; they collided and one answer got lost (15 Oct: notifications
// denied, token never saved). Now: no app-side dialogs at all; the phone's own
// settings page, checked by the app.

import { Platform, Linking } from 'react-native';
import * as Location from 'expo-location';
import * as Battery from 'expo-battery';
import * as IntentLauncher from 'expo-intent-launcher';
import { getNotificationPermission, isPushConfirmed } from './notifications';

const PACKAGE = 'ai.gozy.driver';

export type StepState = 'ok' | 'todo' | 'denied' | 'unknown';
export interface SetupStatus {
  location: StepState;        // ok = "all the time"
  notifications: StepState;   // ok = permission granted
  tokenConfirmed: boolean;    // server confirmed this phone's token for this driver
  background: StepState;      // ok = not battery-optimised (Android); ok on iOS
}

// A system call that never resolves must not freeze anything: time-boxed.
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}

// ── Reads (no dialogs) ───────────────────────────────────────────────────────
export async function getSetupStatus(driverId: string | null): Promise<SetupStatus> {
  let location: StepState = 'unknown';
  try {
    const fg = await withTimeout(Location.getForegroundPermissionsAsync(), 10_000, null);
    if (!fg) location = 'unknown';
    else if (fg.status !== 'granted') location = fg.canAskAgain === false ? 'denied' : 'todo';
    else {
      const bg = await withTimeout(Location.getBackgroundPermissionsAsync(), 10_000, null);
      location = !bg ? 'unknown' : bg.status === 'granted' ? 'ok' : (bg.canAskAgain === false ? 'denied' : 'todo');
    }
  } catch (_) {}

  let notifications: StepState = 'unknown';
  try {
    const n = await getNotificationPermission();
    notifications = n === 'granted' ? 'ok' : n === 'denied' ? 'denied' : 'todo';
  } catch (_) {}

  const tokenConfirmed = driverId ? await isPushConfirmed(driverId).catch(() => false) : false;

  let background: StepState = 'ok';
  if (Platform.OS === 'android') {
    try { background = (await withTimeout(Battery.isBatteryOptimizationEnabledAsync(), 10_000, false)) ? 'todo' : 'ok'; }
    catch (_) { background = 'unknown'; }
  }

  return { location, notifications, tokenConfirmed, background };
}

// ── The one action: Gozy's settings page on the phone ───────────────────────
// Permissions (location / notifications), Battery, and the brand extras
// (auto launch) all live there. Falls back to the general settings.
export async function openPhoneSettings(): Promise<void> {
  if (Platform.OS !== 'android') { await Linking.openSettings().catch(() => {}); return; }
  // withTimeout turns a rejection into the fallback, so decide success/failure here:
  // timeout = the driver is still inside Settings (fine); false = the intent failed.
  const launched = IntentLauncher.startActivityAsync('android.settings.APPLICATION_DETAILS_SETTINGS', { data: `package:${PACKAGE}` })
    .then(() => true, () => false);
  const ok = await withTimeout(launched, 60_000, true);
  if (!ok) Linking.openSettings().catch(() => {});
}
