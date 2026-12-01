/**
 * src/lib/api.ts — Gozy Driver App
 * The app talks to the backend through FUNCTIONS only (tables are closed).
 * This is the shared layer every screen uses so they behave identically.
 *
 *   getDriverId()      → the signed-in driver's id (from current_driver_id), cached
 *   fetchMyTrips(id)   → his trips (my_trips)
 *   fetchMyOffers(id)  → his live offers (my_offers)
 *
 * A `forbidden` from any function means the session is not that driver — the
 * caller should send him back to login.
 */

import { supabase } from './supabase';

let cachedDriverId: string | null = null;

/** The signed-in driver's UUID, or null if signed in but not linked to a driver. */
export async function getDriverId(force = false): Promise<string | null> {
  if (cachedDriverId && !force) return cachedDriverId;
  try {
    const { data, error } = await supabase.rpc('current_driver_id');
    if (error) { lastDriverIdError = error.message ?? 'error'; return cachedDriverId; }   // Build 32: a network error is not "no driver"
    lastDriverIdError = null;
    if (!data) return null;
    cachedDriverId = data as string;
    return cachedDriverId;
  } catch (e) {
    console.warn('current_driver_id failed:', e);
    lastDriverIdError = String((e as any)?.message ?? e);
    return cachedDriverId;
  }
}
// Build 32: was the last getDriverId() a FAILED read (network / server), not an answer?
let lastDriverIdError: string | null = null;
export function driverIdReadFailed(): boolean { return lastDriverIdError !== null; }

export function clearDriverId(): void {
  cachedDriverId = null;
}

/** His trips (12h ago → 7 days ahead by default). Build 32: `null` = the read FAILED
 *  (network / server) — callers keep what they have; `[]` = really no trips. */
export async function fetchMyTrips(driverId: string, from?: string, to?: string): Promise<any[] | null> {
  const params: Record<string, any> = { p_driver_id: driverId };
  if (from) params.p_from = from;
  if (to)   params.p_to = to;
  try {
    const { data, error } = await supabase.rpc('my_trips', params);
    if (error) { console.warn('my_trips error:', error.message); return null; }
    return (data ?? []) as any[];
  } catch (e) {
    console.warn('my_trips threw:', e);
    return null;
  }
}

/** His pending, not-yet-expired offers (soonest expiry first). */
export async function fetchMyOffers(driverId: string): Promise<any[]> {
  try {
    const { data, error } = await supabase.rpc('my_offers', { p_driver_id: driverId });
    if (error) { console.warn('my_offers error:', error.message); return []; }
    return (data ?? []) as any[];
  } catch (e) {
    console.warn('my_offers threw:', e);
    return [];
  }
}

/** One trip in full (drives the ride screen): stops, waypoints, live wait/stop bands, phase.
 *  Build 32: `undefined` = the read FAILED (network / server) — keep the screen as it is;
 *  `null` = the server answered "no such trip for this driver". */
export async function fetchMyTripDetail(bookingId: string, driverId: string): Promise<any | null | undefined> {
  try {
    const { data, error } = await supabase.rpc('my_trip_detail', {
      p_booking_id: bookingId, p_driver_id: driverId,
    });
    if (error) { console.warn('my_trip_detail error:', error.message); return undefined; }
    return Array.isArray(data) ? (data[0] ?? null) : (data ?? null);
  } catch (e) {
    console.warn('my_trip_detail threw:', e);
    return undefined;
  }
}

/** His driver profile (name, phone, vehicle, status, photo). */
export async function fetchMyProfile(driverId: string): Promise<any | null> {
  try {
    const { data, error } = await supabase.rpc('my_profile', { p_driver_id: driverId });
    if (error) { console.warn('my_profile error:', error.message); return null; }
    return Array.isArray(data) ? (data[0] ?? null) : (data ?? null);
  } catch (e) {
    console.warn('my_profile threw:', e);
    return null;
  }
}

/** Earnings summary for a window (defaults to this Dubai month server-side). */
export async function fetchMyEarnings(driverId: string, from?: string, to?: string): Promise<any | null> {
  const params: Record<string, any> = { p_driver_id: driverId };
  if (from) params.p_from = from;
  if (to)   params.p_to = to;
  try {
    const { data, error } = await supabase.rpc('my_earnings', params);
    if (error) { console.warn('my_earnings error:', error.message); return null; }
    return Array.isArray(data) ? (data[0] ?? null) : (data ?? null);
  } catch (e) {
    console.warn('my_earnings threw:', e);
    return null;
  }
}

/** Completed-trip history (capped at 30 days server-side; max 500 rows). */
export async function fetchMyHistory(driverId: string, from?: string, to?: string): Promise<any[]> {
  const params: Record<string, any> = { p_driver_id: driverId };
  if (from) params.p_from = from;
  if (to)   params.p_to = to;
  try {
    const { data, error } = await supabase.rpc('my_history', params);
    if (error) { console.warn('my_history error:', error.message); return []; }
    return (data ?? []) as any[];
  } catch (e) {
    console.warn('my_history threw:', e);
    return [];
  }
}
