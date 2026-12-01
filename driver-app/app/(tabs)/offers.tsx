/**
 * offers.tsx — Gozy Driver App · Live Offers
 *
 * Trips offered to this driver (main or backup). Reads `my_offers`, shows a live
 * countdown to expires_at, and answers with `respond_offer`.
 *
 *   accepted      → trip is his → go to Today
 *   declined      → close the card
 *   already_taken → another driver was faster — calm, NOT an error
 *   offer_expired / offer_closed / offer_not_found → close the card quietly
 *   forbidden     → force re-login
 *
 * The card closes itself the second the countdown hits zero — never waits on the
 * server. On every open / focus it re-reads offers (push can be missed).
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity,
  StyleSheet, RefreshControl, ActivityIndicator, Alert, Platform, AppState,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import * as Notifications from 'expo-notifications';   // Build 29: reload offers when a push arrives
import { supabase } from '../../src/lib/supabase';
import { getDriverId, fetchMyOffers } from '../../src/lib/api';
import { nameAndAddress } from '../../src/components/TripRouteCard';   // Build 29: same door · place · address rule as the trip page

// ─── Brand tokens ─────────────────────────────────────────────────────────────
const T = {
  ink:      '#0E1F22', card:     '#112228', border:   '#1A3035',
  teal:     '#1F7A82', tealGlow: '#2EA0A8', tealSoft: '#7AC8CF',
  tealDeep: '#0F4A50', surface:  '#FBFAF7', muted:    '#5C6F72',
  success:  '#2A8A5F', warning:  '#C68A3B', error:    '#B23A3A',
  gold:     '#E6B36A',
};

const DUBAI_MS = 4 * 60 * 60 * 1000;

type Offer = {
  offer_id: string;
  booking_id: string;
  stage: string;               // 'main' | 'backup'
  offered_at: string;
  expires_at: string;
  booking_ref?: string | null;
  scheduled_for: string;
  slot_code?: string | null;
  waypoints: any[] | null;
  km_estimated?: number | null;
};

// Big pickup time, e.g. "8:00 AM" (Dubai).
function pickupTime(iso: string): string {
  const d = new Date(new Date(iso).getTime() + DUBAI_MS);
  let h = d.getUTCHours(); const m = d.getUTCMinutes();
  const ap = h < 12 ? 'AM' : 'PM'; h = h % 12; if (h === 0) h = 12;
  return `${h}:${String(m).padStart(2,'0')} ${ap}`;
}
// Pickup date, e.g. "Mon, 7 Sep" (Dubai).
function pickupDate(iso: string): string {
  const d = new Date(new Date(iso).getTime() + DUBAI_MS);
  return d.toLocaleDateString('en-AE', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
// Build 29: route points for the card (trip-card style). Pickup = first
// pickup/origin (else wp[0]); drop = last destination (else the last item);
// stops = items typed 'stop'. The text itself comes from nameAndAddress.
function pickupOf(wp: any[] | null): any | null {
  if (!Array.isArray(wp) || !wp.length) return null;   // Build 33: never trust the shape
  return wp.find((w: any) => w?.type === 'pickup' || w?.type === 'origin') ?? wp[0] ?? null;
}
function dropOf(wp: any[] | null): any | null {
  if (!Array.isArray(wp) || !wp.length) return null;
  const d = [...wp].reverse().find((w: any) => w?.type === 'destination') ?? wp[wp.length - 1] ?? null;
  return d === pickupOf(wp) ? null : d;   // never draw the same point twice
}
function stopCountOf(wp: any[] | null): number {
  return Array.isArray(wp) ? wp.filter((w: any) => w?.type === 'stop').length : 0;
}
// Build 33 (AK, 15 Oct): the stops row between pickup and drop-off shows only the
// SHORT name of each stop (place name, else the first part of the address — same
// rule as nameAndAddress), never the full address. Empty names are skipped.
function stopNamesOf(wp: any[] | null): string[] {
  return (Array.isArray(wp) ? wp : [])
    .filter((w: any) => w?.type === 'stop')
    .map((w: any) => { const { place } = nameAndAddress(w ?? { address: '' }); return String(place ?? '').trim(); })
    .filter((t: string) => t.length > 0 && t !== '—');   // nameAndAddress returns '—' for an empty address
}
// Build 29: one route point on the offer card — kind label, place line (door in gold), address.
function OfferPoint({ kind, color, point }: { kind: string; color: string; point: any }) {
  const { door, place, addr } = nameAndAddress(point ?? { address: '' });
  return (
    <View style={s.rpRow}>
      <View style={[s.rpDot, { backgroundColor: color }]} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[s.rpKind, { color }]}>{kind}</Text>
        <Text style={s.rpPlace} numberOfLines={2}>
          {door ? <Text style={{ color: T.gold }}>{door}, </Text> : null}
          {place}
        </Text>
        {addr ? <Text style={s.rpAddr} numberOfLines={2}>{addr}</Text> : null}
      </View>
    </View>
  );
}
// Seconds left until expiry, floored at 0.
function secsLeft(expiresAt: string): number {
  return Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
}
function mmss(total: number): string {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2,'0')}`;
}

export default function OffersScreen() {
  const [driverId,   setDriverId]   = useState<string | null>(null);
  const [loading,    setLoading]    = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [offers,     setOffers]     = useState<Offer[]>([]);
  const [now,        setNow]        = useState(Date.now());   // ticks the countdowns
  const [acting,     setActing]     = useState<string | null>(null);   // offer_id being answered

  const tick = useRef<any>(null);
  // Build 29: driver id as a ref too — the once-registered AppState / push listeners
  // read it from here, never from a stale closure.
  const driverIdRef = useRef<string | null>(null);

  // Build 29: offers the driver has already answered on this screen. A background
  // read that started before his answer must not re-add the card for 10 s.
  const answeredRef = useRef<Set<string>>(new Set());

  async function load(dId: string) {
    const rows = await fetchMyOffers(dId);
    // Drop any already-expired offers up front (and ones he already answered — Build 29).
    setOffers((rows as Offer[]).filter(o => secsLeft(o.expires_at) > 0 && !answeredRef.current.has(o.offer_id)));
  }

  async function init(isRefresh = false) {
    isRefresh ? setRefreshing(true) : setLoading(true);
    try {
      const dId = await getDriverId();
      if (!dId) return;
      driverIdRef.current = dId;   // Build 29
      setDriverId(dId);
      await load(dId);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => { init(); }, []);

  // Re-read offers each time the driver opens this tab (push can be dropped).
  // Build 29: and every 10 s while the tab is focused (cleared on blur) — the
  // backend re-rings the same offer every 30 s and may add a backup offer; the
  // list must never depend on a push getting through.
  useFocusEffect(useCallback(() => {
    if (driverId) load(driverId);
    const iv = setInterval(() => { if (driverId) load(driverId).catch(() => {}); }, 10000);
    return () => clearInterval(iv);
  }, [driverId]));

  // Build 29: reload when the app comes back to the foreground …
  useEffect(() => {
    const sub = AppState.addEventListener('change', st => {
      if (st !== 'active') return;
      const dId = driverIdRef.current;
      if (dId) load(dId).catch(() => {});
    });
    return () => sub.remove();
  }, []);
  // … and when any push arrives while the app is open (an offer push lands here
  // via _layout; this just makes sure the card appears without waiting 10 s).
  useEffect(() => {
    const sub = Notifications.addNotificationReceivedListener(() => {
      const dId = driverIdRef.current;
      if (dId) load(dId).catch(() => {});
    });
    return () => sub.remove();
  }, []);

  // One-second ticker for the countdowns; also drops offers as they hit zero.
  useEffect(() => {
    tick.current = setInterval(() => {
      setNow(Date.now());
      setOffers(prev => prev.filter(o => secsLeft(o.expires_at) > 0));
    }, 1000);
    return () => { if (tick.current) clearInterval(tick.current); };
  }, []);

  async function answer(offer: Offer, accept: boolean) {
    if (!driverId || acting) return;
    setActing(offer.offer_id);
    try {
      const { data, error } = await supabase.rpc('respond_offer', {
        p_offer_id:  offer.offer_id,
        p_driver_id: driverId,
        p_accept:    accept,
      });
      if (error) { Alert.alert('Please try again', 'Could not send your answer.'); return; }

      if (data === 'forbidden') { await supabase.auth.signOut(); return; }

      // Remove this offer from the list either way.
      answeredRef.current.add(offer.offer_id);   // Build 29: keep it out of later background reads too
      setOffers(prev => prev.filter(o => o.offer_id !== offer.offer_id));

      if (data === 'accepted') {
        // Confirm it worked AND take him straight to the trip he just accepted,
        // so it never feels like it vanished (it may be days away on the schedule).
        Alert.alert('✅ Confirmed', 'This trip is now yours.', [
          { text: 'View trip', onPress: () => router.push({ pathname: '/(tabs)/future-ride', params: { id: offer.booking_id } }) },
        ]);
      } else if (data === 'already_taken') {
        // Completely normal — both backups were offered at once.
        Alert.alert('Trip taken', 'Another driver got there first.');
      }
      // declined / offer_expired / offer_closed / offer_not_found → just close, no noise.
    } finally {
      setActing(null);
    }
  }

  if (loading) {
    return (
      <View style={s.center}>
        <ActivityIndicator color={T.teal} size="large" />
      </View>
    );
  }

  return (
    <View style={s.screen}>
      <View style={[s.header, { paddingTop: Platform.OS === 'ios' ? 56 : 28 }]}>
        <Text style={s.hSub}>LIVE OFFERS</Text>
        <Text style={s.hTitle}>Offers</Text>
      </View>

      <ScrollView
        style={s.list}
        contentContainerStyle={s.listInner}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => init(true)} tintColor={T.teal} />}
      >
        {offers.length === 0 ? (
          <View style={s.empty}>
            <Text style={s.emptyIcon}>⚡</Text>
            <Text style={s.emptyTxt}>No offers right now</Text>
            <Text style={s.emptySub}>When a trip is offered to you, it appears here and your phone rings.</Text>
          </View>
        ) : offers.map(o => {
          const left     = secsLeft(o.expires_at);   // recomputed each render via `now`
          const urgent   = left <= 30;
          const isActing = acting === o.offer_id;
          // Build 29: trip-card style route + meta line + stage tag
          const pickupPt = pickupOf(o.waypoints);
          const dropPt   = dropOf(o.waypoints);
          const stops    = stopCountOf(o.waypoints);
          const stopNames = stops > 0 ? stopNamesOf(o.waypoints) : [];
          const isBackup = o.stage === 'backup';
          // Build 33: the stop count moved into its own row (below); meta = ref · km
          const metaLine = [
            o.booking_ref || null,
            o.km_estimated != null ? `~${Number(o.km_estimated).toFixed(1)} KM` : null,
          ].filter(Boolean).join(' · ');
          return (
            <View key={o.offer_id} style={[s.card, urgent && s.cardUrgent]}>
              {/* Countdown ring + big pickup time & date (Option B) */}
              <View style={s.topRow}>
                <View style={[s.ring, urgent && s.ringUrgent]}>
                  <Text style={[s.ringTime, urgent && s.ringTimeUrgent]}>{mmss(left)}</Text>
                  <Text style={s.ringLbl}>TO ACCEPT</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={s.bigTime}>{pickupTime(o.scheduled_for)}</Text>
                  <Text style={s.bigDate}>{pickupDate(o.scheduled_for)}</Text>
                </View>
              </View>

              {/* Build 29: who this offer is for — main customer (teal) or backup (gold) */}
              <View style={[s.stageTag, isBackup ? s.stageTagBackup : s.stageTagMain]}>
                <Text style={[s.stageTagTxt, { color: isBackup ? T.gold : T.tealSoft }]} numberOfLines={1} adjustsFontSizeToFit>
                  {isBackup ? 'BACKUP — MAIN DRIVER DID NOT ANSWER' : 'YOUR CUSTOMER'}
                </Text>
              </View>

              {/* Route — Build 29: PICKUP / DROP-OFF with door · place · address (trip-card style) */}
              <View style={s.routeStack}>
                <OfferPoint kind="PICKUP"   color={T.success}  point={pickupPt} />
                {/* Build 33: stops row — count big in gold + short stop names, no addresses */}
                {stops > 0 ? (
                  <View style={s.stopsRow}>
                    <View style={[s.rpDot, { backgroundColor: T.gold }]} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={s.stopsCount}>{stops} STOP{stops > 1 ? 'S' : ''}</Text>
                      {stopNames.length > 0
                        ? <Text style={s.stopsNames} numberOfLines={1}>{stopNames.join(' · ')}</Text>
                        : null}
                    </View>
                  </View>
                ) : null}
                {dropPt ? <OfferPoint kind="DROP-OFF" color={T.tealGlow} point={dropPt} /> : null}
              </View>

              {/* meta: ref · stops · km (Build 29) */}
              {metaLine ? <Text style={s.meta} numberOfLines={1}>{metaLine}</Text> : null}

              {/* Actions — Accept (green) + Pass (amber, clearly a button) */}
              <View style={s.actions}>
                <TouchableOpacity
                  style={[s.accept, isActing && s.dim]}
                  onPress={() => answer(o, true)}
                  disabled={isActing}
                  activeOpacity={0.85}
                >
                  {isActing ? <ActivityIndicator color={T.surface} /> : <Text style={s.acceptTxt}>Accept</Text>}
                </TouchableOpacity>
                <TouchableOpacity
                  style={[s.decline, isActing && s.dim]}
                  onPress={() => answer(o, false)}
                  disabled={isActing}
                  activeOpacity={0.85}
                >
                  <Text style={s.declineTxt}>Pass</Text>
                </TouchableOpacity>
              </View>
            </View>
          );
        })}
        <View style={{ height: 32 }} />
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create({
  screen:     { flex: 1, backgroundColor: T.ink },
  center:     { flex: 1, backgroundColor: T.ink, alignItems: 'center', justifyContent: 'center' },

  header:     { paddingHorizontal: 16, paddingBottom: 10 },
  hSub:       { fontSize: 10, fontFamily: 'monospace', letterSpacing: 1, color: T.muted, marginBottom: 2 },
  hTitle:     { fontSize: 22, fontWeight: '700', color: T.surface },

  list:       { flex: 1 },
  listInner:  { padding: 12 },

  empty:      { alignItems: 'center', paddingVertical: 64, paddingHorizontal: 32 },
  emptyIcon:  { fontSize: 40, marginBottom: 12, opacity: 0.6 },
  emptyTxt:   { fontSize: 15, fontWeight: '700', color: T.surface, marginBottom: 6 },
  emptySub:   { fontSize: 13, color: T.muted, textAlign: 'center', lineHeight: 19 },

  card:       { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 14, padding: 16, marginBottom: 12 },
  cardUrgent: { borderColor: T.gold },

  // Option B — countdown ring + big pickup time/date
  topRow:     { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 12 },
  ring:       { width: 66, height: 66, borderRadius: 33, borderWidth: 5, borderColor: T.warning, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  ringUrgent: { borderColor: T.gold },
  ringTime:   { fontSize: 17, fontWeight: '800', fontFamily: 'monospace', color: T.gold, lineHeight: 20 },
  ringTimeUrgent: { color: T.gold },
  ringLbl:    { fontSize: 7, fontWeight: '700', letterSpacing: 0.5, color: T.muted, marginTop: 1 },
  bigTime:    { fontSize: 24, fontWeight: '800', color: T.gold },
  bigDate:    { fontSize: 13, fontWeight: '800', color: T.tealSoft, marginTop: 1 },

  // Build 29: stage tag (main = teal, backup = gold)
  stageTag:       { alignSelf: 'flex-start', borderRadius: 6, paddingHorizontal: 9, paddingVertical: 4, marginBottom: 10, maxWidth: '100%' },
  stageTagMain:   { backgroundColor: T.tealDeep },
  stageTagBackup: { backgroundColor: '#3A2A0A' },
  stageTagTxt:    { fontSize: 11, fontFamily: 'monospace', fontWeight: '800', letterSpacing: 0.5 },

  // Build 29: route points — trip-card style (kind label, place line, address line)
  routeStack: { marginBottom: 8 },
  rpRow:      { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginBottom: 10 },
  rpDot:      { width: 11, height: 11, borderRadius: 6, marginTop: 3, flexShrink: 0 },
  rpKind:     { fontSize: 10, fontFamily: 'monospace', fontWeight: '800', letterSpacing: 1, marginBottom: 2 },
  rpPlace:    { fontSize: 15, fontWeight: '800', color: T.surface, lineHeight: 19 },
  rpAddr:     { fontSize: 12, color: '#93A6A6', lineHeight: 16, marginTop: 1 },
  meta:       { fontSize: 12, fontFamily: 'monospace', color: T.muted },
  // Build 33: stops row (between pickup and drop-off)
  stopsRow:   { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginBottom: 10, backgroundColor: '#1B2E12', borderWidth: 1, borderColor: '#3A5A1A', borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8 },
  stopsCount: { fontSize: 15, fontWeight: '800', color: T.gold, lineHeight: 19 },
  stopsNames: { fontSize: 12, color: '#C9D4D4', lineHeight: 16, marginTop: 1 },

  actions:    { flexDirection: 'row', gap: 10, marginTop: 14 },
  accept:     { flex: 2, backgroundColor: T.success, borderRadius: 12, paddingVertical: 15, alignItems: 'center' },
  acceptTxt:  { fontSize: 16, fontWeight: '800', color: T.surface },
  // Pass — solid amber background so it's clearly a button (not invisible)
  decline:    { flex: 1, backgroundColor: '#3A2A0A', borderRadius: 12, paddingVertical: 15, alignItems: 'center' },
  declineTxt: { fontSize: 15, fontWeight: '800', color: T.gold },
  dim:        { opacity: 0.5 },
});
