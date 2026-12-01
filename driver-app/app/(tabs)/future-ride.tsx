/**
 * future-ride.tsx — Gozy Driver App · Trip detail + Confirm / Decline
 *
 * Reads the trip through my_trips (tables are closed); confirm/decline go through
 * confirm_trip / decline_trip.
 * Build 25c: the route is drawn from my_trip_detail (same data as the trip page:
 * door · place name · full address) when the trip is his; my_trips is the
 * fallback (e.g. a trip he declined, which my_trip_detail no longer returns). A confirmed trip is read-only here (a driver can't
 * self-cancel a confirmed trip — ops handles that). The app never writes status.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity,
  StyleSheet, ActivityIndicator, Alert, Modal, Platform,
} from 'react-native';
import { router, useLocalSearchParams, useFocusEffect } from 'expo-router';
import * as Notifications from 'expo-notifications';   // Build 29: re-read the trip when a push arrives
import { supabase } from '../../src/lib/supabase';
import { getDriverId, fetchMyTrips, fetchMyTripDetail } from '../../src/lib/api';
import { getActiveTrip } from '../../src/services/location';   // Build 29
import TripRouteCard from '../../src/components/TripRouteCard';   // Build 31: same route block as the trip page
import { markConfirmed, isConfirmedOverride, clearConfirmed } from '../../src/lib/tripOverrides';   // Build 29: clearConfirmed

const T = {
  ink:      '#0E1F22', card:     '#112228', border:   '#1A3035',
  teal:     '#1F7A82', tealGlow: '#2EA0A8', tealSoft: '#7AC8CF',
  tealDeep: '#0F4A50', surface:  '#FBFAF7', muted:    '#5C6F72',
  sub:      '#93A6A6',   // lighter secondary text — readable on dark
  rail:     '#26383D',   // route connector line
  success:  '#2A8A5F', warning:  '#C68A3B', error:    '#B23A3A',
};

const ACTIVE_PHASES = new Set(['on_the_way', 'waiting', 'driving', 'at_stop']);

const REASONS = [
  'Too far from me',
  'Vehicle problem',
  'Personal emergency',
  'Already on another ride',
  "Can't reach in time / traffic",
  'Other',
];

// All dates in Dubai time (UTC+4), independent of the phone's own timezone.
const DUBAI_MS = 4 * 60 * 60 * 1000;
function toDubai(iso: string): string {
  const d = new Date(new Date(iso).getTime() + DUBAI_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}
function todayKey(): string {
  const d = new Date(Date.now() + DUBAI_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}
function formatDateTime(iso: string): string {
  const d    = new Date(new Date(iso).getTime() + DUBAI_MS);
  const time = `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`;
  const date = d.toLocaleDateString('en-AE', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${time} · ${date}`;
}

// Build 31: route rows are drawn by TripRouteCard (shared with the trip page).
function typeLabel(t: string): string {
  if (t === 'recurring') return 'Regular — recurring ride';
  if (t === 'on_demand') return 'On demand';
  return 'Booked — one-time ride';
}

// Build 29 — ONE rule for "is this trip confirmed", used by the badge, the banner,
// the Confirm button and the auto-switch to the ride page:
//   confirmed  ⇐  the driver just confirmed it here (optimistic override)
//              OR my_trip_detail says status ∈ {assigned, confirmed}
//              OR my_trips' phase is already past needs_confirmation (and not dead).
// Display-only: the backend remains the judge; this just reads it consistently.
const AUTO_SWITCH_MS = 60 * 60 * 1000;   // pickup within 60 min → open the ride page
function deriveStatus(ride: any, detail: any, id: string) {
  const serverConfirmed = !!detail && ['assigned', 'confirmed'].includes(String(detail.status ?? ''));
  const phase: string   = (ride.phase === 'needs_confirmation' && (isConfirmedOverride(id) || serverConfirmed))
                            ? 'not_started' : ride.phase;
  const isScheduled = phase === 'needs_confirmation';
  const inProgress  = ACTIVE_PHASES.has(phase);
  const isConfirmed = !isScheduled && !inProgress
    && phase !== 'finished' && phase !== 'cancelled' && phase !== 'declined';
  return { phase, isScheduled, inProgress, isConfirmed };
}

export default function FutureRideScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();

  const [loading,    setLoading]    = useState(true);
  const [ride,       setRide]       = useState<any>(null);
  const [detail,     setDetail]     = useState<any>(null);   // Build 25c: my_trip_detail (route with place names)
  const [driverId,   setDriverId]   = useState<string | null>(null);
  const [isPast,     setIsPast]     = useState(false);
  const [acting,     setActing]     = useState(false);
  const [showReason, setShowReason] = useState(false);
  const [showHandBack, setShowHandBack] = useState(false);   // hand back a confirmed trip

  // Build 29: refs for the long-lived listeners (focus / push / 30 s tick) so they
  // never act on a stale `id`, and so an older read can never overwrite a newer one.
  // NOTE: every tab here is a Tabs.Screen with href:null, so this screen stays
  // MOUNTED after the driver leaves it — "once" must mean once per VISIT (focus),
  // and nothing may navigate or poll while the screen is hidden.
  const idRef           = useRef<string | undefined>(id);
  idRef.current = id;
  const seqRef          = useRef(0);       // read sequence: only the latest read may commit
  const hasRideRef      = useRef(false);   // has any read for the current id landed yet?
  const focusedRef      = useRef(false);   // is this screen the one on screen right now?
  const autoSwitchedRef = useRef(false);   // auto-switch to the ride page: once per visit
  const [swTick, setSwTick] = useState(0); // re-evaluates the auto-switch every 30 s (while focused)

  useEffect(() => {
    setLoading(true); setRide(null); setDetail(null); setIsPast(false); setActing(false); setShowReason(false); setShowHandBack(false);
    hasRideRef.current = false;        // Build 29
    autoSwitchedRef.current = false;   // Build 29
    if (!id) { router.back(); return; }
    fetchRide();
  }, [id]);

  // Build 29: on every focus → mark visible, re-arm the auto-switch (once per visit),
  // re-read the trip, and run the 30 s tick ONLY while focused. Cleanup on blur
  // marks hidden and clears the tick, so a hidden tab can never switch the ride
  // tab underneath a live trip (that would stop its GPS).
  useFocusEffect(useCallback(() => {
    focusedRef.current = true;
    autoSwitchedRef.current = false;
    if (idRef.current) fetchRide().catch(() => {});
    const iv = setInterval(() => setSwTick(x => x + 1), 30000);
    return () => { focusedRef.current = false; clearInterval(iv); };
  }, []));

  // Build 29: a push arriving while this page is VISIBLE (schedule_assigned,
  // trip_cancelled, …) → quiet re-read so the badge reflects the server.
  useEffect(() => {
    const sub = Notifications.addNotificationReceivedListener(() => {
      if (focusedRef.current && idRef.current) fetchRide().catch(() => {});
    });
    return () => sub.remove();
  }, []);

  // One read = my_trips (+ my_trip_detail). Reads are sequenced: after every await
  // a read that is no longer the latest (or whose id changed) drops its result, so
  // a slow old read never overwrites a newer one and never clears `loading` early.
  // Only the FIRST read for an id leaves the screen when the trip is not his;
  // later re-reads (focus / push) just refresh what is shown.
  async function fetchRide() {
    const seq = ++seqRef.current;
    const bid = idRef.current;
    const stale = () => seqRef.current !== seq || idRef.current !== bid;
    try {
      const dId = await getDriverId();
      if (stale()) return;
      if (!dId) { if (!hasRideRef.current) router.back(); return; }
      setDriverId(dId);
      const trips = await fetchMyTrips(dId);
      if (stale()) return;
      if (trips === null) { return; }                                 // Build 32: read failed (network) — keep what is shown
      const found = trips.find((t: any) => t.id === bid);
      if (!found) { if (!hasRideRef.current) router.back(); return; }
      hasRideRef.current = true;
      setRide(found);
      setIsPast(toDubai(found.scheduled_for) < todayKey());
      // Build 25c: full route (door · place · address) — same read as the trip page.
      // Null when the trip is not his any more (declined); the card then falls
      // back to the my_trips waypoints, exactly as before.
      const d = await fetchMyTripDetail(String(bid), dId);
      if (stale()) return;
      setDetail(d && Array.isArray(d.waypoints) ? d : null);
    } finally {
      if (seqRef.current === seq) setLoading(false);   // only the latest read ends "loading"
    }
  }

  // Build 29 — AUTO-SWITCH: a CONFIRMED (single rule), not-in-progress, not-past trip
  // whose pickup is within 60 min replaces this page with the ride page. Runs on
  // every data arrival and on the 30 s tick, fires at most once per visit, and
  // ONLY while this screen is focused. An unconfirmed trip never switches.
  useEffect(() => {
    if (!focusedRef.current || !ride || !id || autoSwitchedRef.current) return;
    if (getActiveTrip()) return;   // Build 29: never retarget the ride tab while another trip is live
    if (showReason || showHandBack || acting) return;   // don't yank the page out from under a sheet / an RPC
    const { isConfirmed, inProgress } = deriveStatus(ride, detail, id);
    if (!isConfirmed || inProgress || isPast) return;
    const msToPickup = new Date(ride.scheduled_for).getTime() - Date.now();
    if (!Number.isFinite(msToPickup) || msToPickup > AUTO_SWITCH_MS) return;
    autoSwitchedRef.current = true;
    router.replace({ pathname: '/(tabs)/ride/[id]', params: { id } });
  }, [ride, detail, isPast, swTick, id, showReason, showHandBack, acting]);

  async function handleConfirm() {
    if (!id || !driverId || acting) return;
    setActing(true);
    const { data, error } = await supabase.rpc('confirm_trip', { p_booking_id: id, p_driver_id: driverId });
    setActing(false);
    if (error) { Alert.alert('Could not confirm', 'Please try again.'); return; }
    if (data === 'forbidden') { await supabase.auth.signOut(); return; }
    if (data === 'confirmed' || data === 'already_confirmed') {
      markConfirmed(id);   // optimistic: show CONFIRMED instantly, even if the backend read lags
      // Build 29: re-read before the alert so this page itself shows CONFIRMED
      // (and, if pickup is within the hour, auto-switches to the ride page).
      try { await fetchRide(); } catch (_) { /* optimistic override already covers the badge */ }
      // If the auto-switch already replaced this page with the ride page, or this
      // screen is no longer the visible one, OK must not pop another page — just dismiss.
      Alert.alert('✅ Confirmed', "You're on this trip.", [{ text: 'OK', onPress: () => { if (!autoSwitchedRef.current && focusedRef.current) router.back(); } }]);
    } else {
      Alert.alert('Trip changed', 'This trip is no longer available — refreshing your schedule.',
        [{ text: 'OK', onPress: () => { if (focusedRef.current) router.back(); } }]);
    }
  }

  async function handleDecline(reason: string) {
    if (!id || !driverId || acting) return;
    setShowReason(false);
    setActing(true);
    const { data, error } = await supabase.rpc('decline_trip', { p_booking_id: id, p_driver_id: driverId });
    setActing(false);
    if (error) { Alert.alert('Could not decline', 'Please try again.'); return; }
    if (data === 'forbidden') { await supabase.auth.signOut(); return; }
    if (data === 'released') {
      clearConfirmed(id);   // Build 29: no stale optimistic "confirmed" after a release
      Alert.alert('Passed to backup drivers', 'Thanks for letting us know.',
        [{ text: 'OK', onPress: () => { if (focusedRef.current) router.back(); } }]);
    } else {
      Alert.alert("Can't decline", 'This trip is already confirmed or no longer yours.',
        [{ text: 'OK', onPress: () => { if (focusedRef.current) router.back(); } }]);
    }
  }

  // Hand back a trip he already CONFIRMED (before Start). The customer's trip is not
  // cancelled — it goes back to waiting for a driver and ops is alerted.
  async function handleHandBack(reason: string) {
    setShowHandBack(false);
    if (!id || !driverId || acting) return;
    setActing(true);
    const call = async (): Promise<string | null> => {
      const { data, error } = await supabase.rpc('cancel_confirmed_trip', { p_booking_id: id, p_driver_id: driverId, p_reason: reason });
      if (error) throw error;
      return (typeof data === 'string' ? data : Array.isArray(data) ? data[0] : data) ?? null;
    };
    let res: string | null;
    try { res = await call(); }
    catch (_) { setActing(false); Alert.alert('Could not hand back', 'Please try again.'); return; }
    if (res === 'busy') { await new Promise(r => setTimeout(r, 1000)); try { res = await call(); } catch { res = 'busy'; } }
    setActing(false);
    const leave = (title: string, msg: string) => Alert.alert(title, msg, [{ text: 'OK', onPress: () => { if (focusedRef.current) router.back(); } }]);
    if (res === 'released' || res === 'already_released' || res === 'not_confirmed') clearConfirmed(id);   // Build 29
    switch (res) {
      case 'released':
      case 'already_released':
        leave('Handed back', "Ops has been told and will re-cover this trip. It is not cancelled — the customer still gets a car.");
        break;
      case 'already_started':
        Alert.alert('Already started', 'This trip has already been started — please call ops to hand it back.');
        break;
      case 'not_confirmed': {
        const { data } = await supabase.rpc('decline_trip', { p_booking_id: id, p_driver_id: driverId });
        const d = typeof data === 'string' ? data : Array.isArray(data) ? data[0] : data;
        if (d === 'forbidden') { await supabase.auth.signOut(); return; }
        leave('Passed on', 'Ops has been told.');
        break;
      }
      case 'trip_finished':
      case 'not_cancellable':
        leave('Trip updated', 'This trip is no longer yours — refreshing your schedule.');
        break;
      case 'forbidden':
        await supabase.auth.signOut();
        break;
      case 'busy':
        Alert.alert('Please try again', 'The system is busy right now.');
        break;
      default:
        leave('Trip updated', 'Returning to your schedule.');
    }
  }

  if (loading) return <View style={s.loadWrap}><ActivityIndicator color={T.teal} /></View>;
  if (!ride) return null;

  // Build 25c: route points come from my_trip_detail when we have it (place
  // names + full address, like the trip page), else from my_trips as before.
  const wps: any[]  = (detail?.waypoints ?? ride.waypoints ?? []).filter(Boolean);
  const stops: any[] = Array.isArray(detail?.stops) && detail.stops.length
    ? [...detail.stops].sort((a: any, b: any) => (a.sequence ?? 0) - (b.sequence ?? 0))
    : (ride.waypoints?.filter((w: any) => w.type === 'stop') ?? []);
  // Build 29: single "confirmed" rule (override OR my_trip_detail status OR phase) —
  // see deriveStatus. Badge, banner, Confirm button and auto-switch all read it.
  const { isScheduled, inProgress, isConfirmed } = deriveStatus(ride, detail, id);
  const canConfirm  = isScheduled && !isPast && !inProgress;
  // Only today/tomorrow trips are "needs confirmation"; further out reads "Scheduled".
  const _tomorrow   = toDubai(new Date(Date.now() + 86400000).toISOString());
  const needsSoon   = isScheduled && (toDubai(ride.scheduled_for) === todayKey() || toDubai(ride.scheduled_for) === _tomorrow);

  return (
    <View style={s.screen}>
      {/* HEADER */}
      <View style={s.header}>
        <TouchableOpacity
          onPress={() => router.back()}
          style={s.backBtn}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          activeOpacity={0.7}
        >
          <Text style={s.backArrow}>←</Text>
          <Text style={s.backText}>Schedule</Text>
        </TouchableOpacity>
      </View>

      {/* Build 31 — ONE screen, no page scroll (aligned with the trip page):
            header → banner → route block (TripRouteCard, identical to the trip page)
            → buttons pinned at the bottom. Only the route block scrolls, and only
            when a trip has many stops. */}
      <View style={s.body}>
        {/* Date + type + status */}
        <View style={{ marginBottom: 10 }}>
          <Text style={s.dateTitle} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{formatDateTime(ride.scheduled_for)}</Text>
          <Text style={s.tripType}>{typeLabel(ride.booking_type)}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            {ride.booking_ref ? (
              <View style={s.refChip}><Text style={s.refChipTxt}>{ride.booking_ref}</Text></View>
            ) : null}
            <View style={[s.badge, isConfirmed ? s.badgeGreen : s.badgeAmber]}>
              <Text style={[s.badgeTxt, { color: isConfirmed ? '#5DCAA5' : T.warning }]}>
                {isConfirmed ? 'CONFIRMED' : needsSoon ? 'NEEDS CONFIRMATION' : isScheduled ? 'SCHEDULED' : String(ride.phase ?? '').replace(/_/g,' ').toUpperCase()}
              </Text>
            </View>
          </View>
        </View>

        {/* Confirmed banner */}
        {isConfirmed && !isPast && (
          <View style={[s.banner, s.bannerGreen, { paddingVertical: 10 }]}>
            <Text style={[s.bannerTitle, { color: '#5DCAA5', marginBottom: 0 }]} numberOfLines={1} adjustsFontSizeToFit>✅ Confirmed — you're on this trip</Text>
          </View>
        )}

        {/* ROUTE — the trip page's own component: same fonts, same 2-line address,
            same copy buttons. Scrolls inside itself only if the stops don't fit. */}
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 4 }} showsVerticalScrollIndicator={false} bounces={false}>
          <TripRouteCard
            bookingRef={ride.booking_ref ?? null}
            customerFirstName={String(detail?.customer_first_name ?? ride.customer_first_name ?? 'Passenger')}
            tripTypeLabel={typeLabel(ride.booking_type)}
            waypoints={wps}
            stops={stops}
            phase={null}
          />
          {isPast && !inProgress && (
            <View style={s.pastCard}><Text style={s.pastTxt}>This ride is in the past — read only</Text></View>
          )}
        </ScrollView>

        {/* Actions — pinned at the bottom, always visible */}
        {canConfirm && (
          <View style={s.actions}>
            <Text style={s.deadline}>Confirm soon — unconfirmed trips are offered to another driver</Text>
            <TouchableOpacity style={[s.btnConfirm, acting && s.btnDim]} onPress={handleConfirm} disabled={acting} activeOpacity={0.85}>
              {acting ? <ActivityIndicator color={T.surface} /> : <Text style={s.btnConfirmTxt}>✓  Confirm this trip</Text>}
            </TouchableOpacity>
            <TouchableOpacity style={[s.btnDecline, acting && s.btnDim]} onPress={() => setShowReason(true)} disabled={acting} activeOpacity={0.85}>
              <Text style={s.btnDeclineTxt}>Can't do it</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Hand back — for a trip he already confirmed, before Start */}
        {isConfirmed && !isPast && !inProgress && (
          <View style={s.actions}>
            <TouchableOpacity style={[s.btnDecline, acting && s.btnDim]} onPress={() => setShowHandBack(true)} disabled={acting} activeOpacity={0.85}>
              {acting ? <ActivityIndicator color="#E07070" /> : <Text style={s.btnDeclineTxt}>Can't make it — hand back trip</Text>}
            </TouchableOpacity>
          </View>
        )}
      </View>

      {/* REASON SHEET (decline) */}
      <Modal visible={showReason} transparent animationType="slide" onRequestClose={() => setShowReason(false)}>
        <TouchableOpacity style={s.sheetDim} activeOpacity={1} onPress={() => setShowReason(false)} />
        <View style={s.sheet}>
          <Text style={s.sheetTitle}>Why can't you do this trip?</Text>
          <Text style={s.sheetSub}>It will be offered to the backup drivers.</Text>
          {REASONS.map(r => (
            <TouchableOpacity key={r} style={s.reason} onPress={() => handleDecline(r)} activeOpacity={0.8}>
              <Text style={s.reasonTxt}>{r}</Text>
            </TouchableOpacity>
          ))}
          <Text style={s.sheetNote}>This does not cancel the customer's ride — it passes it to another driver.</Text>
        </View>
      </Modal>

      {/* HAND-BACK SHEET (confirmed trip) */}
      <Modal visible={showHandBack} transparent animationType="slide" onRequestClose={() => setShowHandBack(false)}>
        <TouchableOpacity style={s.sheetDim} activeOpacity={1} onPress={() => setShowHandBack(false)} />
        <View style={s.sheet}>
          <Text style={s.sheetTitle}>Hand back this trip?</Text>
          <Text style={s.sheetSub}>The customer still gets a car — ops is alerted and re-covers it. Why can't you make it?</Text>
          {([['Car problem', 'car'], ['Personal emergency', 'emergency'], ['Other', 'other']] as const).map(([label, val]) => (
            <TouchableOpacity key={val} style={s.reason} onPress={() => handleHandBack(val)} activeOpacity={0.8}>
              <Text style={s.reasonTxt}>{label}</Text>
            </TouchableOpacity>
          ))}
          <Text style={s.sheetNote}>This does not cancel the customer's ride.</Text>
        </View>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create({
  screen:    { flex: 1, backgroundColor: T.ink },
  loadWrap:  { flex: 1, backgroundColor: T.ink, justifyContent: 'center', alignItems: 'center' },

  header:    { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: Platform.OS === 'ios' ? 56 : 28, paddingBottom: 8 },
  backBtn:   { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8, paddingHorizontal: 8 },
  backArrow: { fontSize: 26, color: T.tealGlow, lineHeight: 28, fontWeight: '700' },
  backText:  { fontSize: 17, fontWeight: '700', color: T.tealGlow },

  body:      { flex: 1, paddingHorizontal: 16 },   // Build 31: fixed column, no page scroll
  actions:   { paddingTop: 8, paddingBottom: 10 },   // Build 31: pinned above the tab bar

  dateTitle: { fontSize: 22, fontWeight: '800', color: T.surface, letterSpacing: 0.2 },   // Build 31: 24 → 22
  tripType:  { fontSize: 14, fontWeight: '600', color: T.sub, marginTop: 3 },
  refChip:   { backgroundColor: T.tealDeep, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 5 },
  refChipTxt:{ fontSize: 14, fontFamily: 'monospace', fontWeight: '800', color: T.tealSoft, letterSpacing: 0.5 },
  badge:     { borderRadius: 6, paddingHorizontal: 11, paddingVertical: 5 },
  badgeTxt:  { fontSize: 13, fontFamily: 'monospace', fontWeight: '800', letterSpacing: 0.3 },
  badgeAmber:{ backgroundColor: '#3A2A0A' },
  badgeGreen:{ backgroundColor: '#0A2A1A' },

  banner:      { borderRadius: 14, padding: 15, marginBottom: 10, borderWidth: 1 },
  bannerGreen: { backgroundColor: '#0A2A1A', borderColor: '#2A8A5F55' },
  bannerTitle: { fontSize: 14, fontWeight: '800', marginBottom: 5 },
  bannerSub:   { fontSize: 13, opacity: 0.9, lineHeight: 19 },

  // Route timeline card
  deadline:  { color: T.warning, fontSize: 12, fontWeight: '600', textAlign: 'center', marginBottom: 8 },
  btnConfirm:{ backgroundColor: T.success, borderRadius: 14, padding: 15, alignItems: 'center', marginBottom: 8 },
  btnConfirmTxt:{ fontSize: 17, fontWeight: '800', color: T.surface },
  btnDecline:{ borderWidth: 1.5, borderColor: T.error, borderRadius: 14, padding: 13, alignItems: 'center' },
  btnDeclineTxt:{ fontSize: 16, fontWeight: '700', color: '#E07070' },
  btnDim:    { opacity: 0.5 },

  pastCard:  { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 12, padding: 14, alignItems: 'center', marginTop: 8 },
  pastTxt:   { fontSize: 14, color: T.sub },

  sheetDim:   { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet:      { backgroundColor: '#15272B', borderTopWidth: 1, borderTopColor: T.border, borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 16, paddingBottom: Platform.OS === 'ios' ? 28 : 20 },
  sheetTitle: { color: T.surface, fontSize: 18, fontWeight: '800', marginBottom: 3 },
  sheetSub:   { color: T.sub, fontSize: 13, marginBottom: 12 },
  reason:     { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 12, padding: 15, marginBottom: 8 },
  reasonTxt:  { color: '#D7E0E0', fontSize: 15, fontWeight: '600' },
  sheetNote:  { color: T.sub, fontSize: 12, textAlign: 'center', marginTop: 6 },
});
