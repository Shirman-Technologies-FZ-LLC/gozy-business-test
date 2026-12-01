// src/lib/navRoute.ts
// Build 39 (AK, 23 Nov 2026): one place for "which places are left" and "open them in
// Google Maps / Waze". Used by the ride page (Navigate, Start journey, Continue) and by
// the "Route updated" push buttons (_layout.tsx).
//
//   Google Maps: ALL places left in one route — stops in order, then the drop-off
//                (Google's link takes up to 3 stops on a phone; a 4th+ comes after Continue).
//   Waze:        the NEXT place only (Waze cannot take several stops from another app).
// Always the saved pin (lat,lng); the address words only when a place has no pin.

import { Linking } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';

export type NavApp = 'maps' | 'waze';
export type NavPoint = { lat?: number | string | null; lng?: number | string | null; address?: string | null; address_full?: string | null };

const KEY_NAV_APP = 'gozy.nav.app';
const GOOGLE_MAX_STOPS = 3;

/** The saved pin of a place, or null (missing, not a number, 0,0, out of range). */
export function pinOf(p?: NavPoint | null): { lat: number; lng: number } | null {
  if (!p) return null;
  if (p.lat == null || p.lng == null || String(p.lat).trim() === '' || String(p.lng).trim() === '') return null;
  const lat = Number(p.lat), lng = Number(p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}
function textOf(p?: NavPoint | null): string {
  return String(p?.address_full ?? p?.address ?? '').trim();
}
/** What Google / Waze get for one place: "lat,lng", else the words (encoded), else ''. */
function argOf(p?: NavPoint | null): string {
  const pin = pinOf(p);
  if (pin) return `${pin.lat},${pin.lng}`;
  const t = textOf(p);
  return t ? encodeURIComponent(t) : '';
}
export function usable(p?: NavPoint | null): boolean { return !!argOf(p); }

/** Google Maps with every place left: the last one is the destination, the others are stops. */
export async function openGoogleRoute(points: NavPoint[]): Promise<'pin' | 'text' | 'none'> {
  const list = points.filter(usable).slice(0, GOOGLE_MAX_STOPS + 1);
  if (list.length === 0) return 'none';
  const by = list.every((p) => !!pinOf(p)) ? 'pin' : 'text';
  const dest = argOf(list[list.length - 1]);
  if (list.length === 1) {
    const pin = pinOf(list[0]);
    // One place with a pin: Android Maps turn-by-turn at once (as Build 36–38).
    if (pin) {
      try { await Linking.openURL(`google.navigation:q=${pin.lat},${pin.lng}&mode=d`); return by; } catch (_) {}
    }
    await Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${dest}&travelmode=driving&dir_action=navigate`).catch(() => {});
    return by;
  }
  const way = list.slice(0, -1).map(argOf).join('%7C');          // "|" between stops
  await Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${dest}&waypoints=${way}&travelmode=driving&dir_action=navigate`).catch(() => {});
  return by;
}

/** Waze to ONE place (the next one). */
export async function openWaze(p: NavPoint): Promise<'pin' | 'text' | 'none'> {
  const pin = pinOf(p);
  const t = textOf(p);
  if (!pin && !t) return 'none';
  const arg = pin ? `ll=${pin.lat},${pin.lng}` : `q=${encodeURIComponent(t)}`;
  await Linking.openURL(`waze://?${arg}&navigate=yes`)
    .catch(() => Linking.openURL(`https://waze.com/ul?${arg}&navigate=yes`).catch(() => {}));   // no Waze installed → web link
  return pin ? 'pin' : 'text';
}

/** The map the driver picked last (Navigate pop-up or a push button). Never picked → Google Maps. */
export async function getNavApp(): Promise<NavApp> {
  try { return (await AsyncStorage.getItem(KEY_NAV_APP)) === 'waze' ? 'waze' : 'maps'; } catch (_) { return 'maps'; }
}
export function saveNavApp(app: NavApp): void {
  AsyncStorage.setItem(KEY_NAV_APP, app).catch(() => {});
}

/**
 * The places left on a ride read from my_trip_detail (raw row), in order:
 * stops not reached and not the one he stands at, then the drop-off.
 * A stop row without a pin takes the pin of the route point at the same position.
 * Returns null when the ride is not under way (not started / finished) — the caller
 * then uses the point carried by the push.
 */
export function placesLeft(detail: any): NavPoint[] | null {
  if (!detail) return null;
  const status = String(detail.status ?? '').toLowerCase();
  if (['cancelled', 'completed', 'reset'].includes(status) || detail.completed_at) return null;
  if (!detail.journey_started_at) return null;
  const wps: any[] = Array.isArray(detail.waypoints) ? detail.waypoints : [];
  const dest = wps.length > 1 ? wps[wps.length - 1] : null;
  if (!dest || String(dest.type ?? '') !== 'destination') return null;
  const stops: any[] = Array.isArray(detail.stops) ? detail.stops : [];
  const left = stops
    .filter((s) => s && !s.departure_at && !s.stop_confirmed_at && Number(s.sequence) >= 1)
    .sort((a, b) => Number(a.sequence) - Number(b.sequence))
    .map((s) => {
      if (pinOf(s)) return s as NavPoint;
      const w = wps[Number(s.sequence)];
      return w && String(w.type ?? '') === 'stop' ? { ...s, lat: w.lat, lng: w.lng } : (s as NavPoint);
    });
  return [...left, dest];
}

/** He stands at a stop right now (Arrived, no Continue yet). */
export function atStop(detail: any): boolean {
  const stops: any[] = Array.isArray(detail?.stops) ? detail.stops : [];
  return stops.some((s) => s && s.stop_confirmed_at && !s.departure_at && Number(s.sequence) >= 1);
}

/**
 * Removes "Route updated" banners (they stay until tapped): for one ride (bookingId), or —
 * with bookingId null — every one older than `olderThanMs`. Never throws.
 */
export function dismissRouteBanners(bookingId: string | null, olderThanMs = 0): void {
  (async () => {
    const shown = await Notifications.getPresentedNotificationsAsync();
    for (const n of shown) {
      const d: any = n?.request?.content?.data ?? {};
      if (String(d.kind ?? '') !== 'route_changed') continue;
      if (bookingId && String(d.bookingId ?? '') !== bookingId) continue;
      if (!bookingId && olderThanMs > 0 && Date.now() - Number(n.date ?? 0) < olderThanMs) continue;
      await Notifications.dismissNotificationAsync(n.request.identifier).catch(() => {});
    }
  })().catch(() => {});
}
