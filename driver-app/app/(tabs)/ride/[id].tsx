// app/(tabs)/ride/[id].tsx
// Gozy Driver App — Ride Flow v2.0 LOCKED
// Full implementation: no-stops, with-stops, ad-hoc stops, child passenger, swipe-to-complete, copy address

import React, { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView,
  Alert, Linking, ActivityIndicator, Vibration, Platform,
  Image, Modal, TextInput, KeyboardAvoidingView,
} from 'react-native';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';   // Build 29: useFocusEffect
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';
import { Audio } from 'expo-av';
import { supabase } from '../../../src/lib/supabase';
import { getDriverId, fetchMyTripDetail } from '../../../src/lib/api';
import { cancelRideAlarms } from '../../../src/services/notifications';
import { setActiveTrip, getActiveTrip, prepareToLeave, checkLocationNow } from '../../../src/services/location';   // Build 32: getActiveTrip · Build 36 (C): GPS check before leaving / at Arrived & Complete
import { openGoogleRoute, saveNavApp, dismissRouteBanners, type NavPoint } from '../../../src/lib/navRoute';   // Build 39: whole route in Google Maps, remembered map, banner clean-up
// Build 25 — new trip-page building blocks
import SwipeButton from '../../../src/components/SwipeButton';
import TripProgress from '../../../src/components/TripProgress';
import TripRouteCard from '../../../src/components/TripRouteCard';
import TimerBox from '../../../src/components/TimerBox';
import { useTripChat, ChatBox, ChatSheet, b64ToBytes, type ChatMsg } from '../../../src/components/TripChat';   // Build 32: b64ToBytes

// ─── Brand tokens ─────────────────────────────────────────────
const T = {
  ink:      '#0E1F22',
  card:     '#112228',
  border:   '#1A3035',
  teal:     '#1F7A82',
  tealGlow: '#2EA0A8',
  tealDeep: '#0F4A50',
  tealSoft: '#7AC8CF',
  surface:  '#FBFAF7',
  muted:    '#5C6F72',
  sub:      '#93A6A6',   // lighter secondary text — readable on dark
  success:  '#2A8A5F',
  warning:  '#C68A3B',
  error:    '#B23A3A',
};

// ─── Damage report modal ──────────────────────────────────────
function DamageReportModal({ visible, bookingId, onSkip, onSubmitted }: {
  visible: boolean; bookingId: string; onSkip: () => void; onSubmitted: () => void;
}) {
  const [photos, setPhotos]           = useState<Array<{ uri: string; base64: string | null }>>([]);   // Build 32: keep base64 for a reliable upload
  const [description, setDescription] = useState('');
  const [uploading, setUploading]     = useState(false);

  const pickPhoto = async () => {
    if (photos.length >= 3) return;
    Alert.alert('Add photo', '', [
      {
        text: 'Take photo',
        onPress: async () => {
          const { status } = await ImagePicker.requestCameraPermissionsAsync();
          if (status !== 'granted') { Alert.alert('Camera needed', 'Go to Settings → Expo Go → Camera → Allow'); return; }
          const result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.6, base64: true });   // Build 32: base64 → never a 0-byte upload
          if (!result.canceled && result.assets[0]) setPhotos(prev => [...prev, { uri: result.assets[0].uri, base64: result.assets[0].base64 ?? null }]);
        },
      },
      {
        text: 'Choose from library',
        onPress: async () => {
          const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.6, base64: true });
          if (!result.canceled && result.assets[0]) setPhotos(prev => [...prev, { uri: result.assets[0].uri, base64: result.assets[0].base64 ?? null }]);
        },
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const submitReport = async () => {
    if (photos.length === 0 && !description.trim()) { onSkip(); return; }
    setUploading(true);
    try {
      const driverId = await getDriverId();
      if (!driverId) { throw new Error('no driver'); }
      // Photo upload to the signed-in session's storage bucket — unchanged.
      // Enforce a hard ceiling of 10 photos (the picker caps at 3; this is a guard).
      const uploadedPaths: string[] = [];
      for (const p of photos.slice(0, 10)) {
        try {
          // Build 32: bytes from the picker's base64 (fetch(file://).blob() uploads
          // 0 bytes on many Android phones); fall back to the blob only without base64.
          let body: any = null;
          if (p.base64) body = b64ToBytes(p.base64);
          else { const response = await fetch(p.uri); body = await response.blob(); }
          if (!body || (body.byteLength !== undefined && body.byteLength < 100)) continue;
          const filename = `${bookingId}/${Date.now()}.jpg`;
          const { error } = await supabase.storage.from('vehicle-incidents').upload(filename, body, { contentType: 'image/jpeg' });
          if (!error) uploadedPaths.push(filename);
        } catch (_) {}
      }
      // Record via the backend function (never a direct table write).
      const { data } = await supabase.rpc('report_incident', {
        p_booking_id: bookingId, p_driver_id: driverId,
        p_description: description.trim() || null, p_photo_paths: uploadedPaths,
      });
      const res = typeof data === 'string' ? data : Array.isArray(data) ? data[0] : data;
      if (res === 'forbidden') { await supabase.auth.signOut(); return; }
      if (res !== 'ok' && res !== 'already_reported') { throw new Error(String(res ?? 'unknown')); }
      setPhotos([]); setDescription('');
      Alert.alert('✅ Report sent', 'Ops have been notified.');
      onSubmitted();
    } catch (_) {
      Alert.alert('Could not send report', 'Please try again, or close and call ops.', [
        { text: 'Try again', style: 'cancel' },
        { text: 'Close', onPress: () => { setPhotos([]); setDescription(''); onSubmitted(); } },
      ]);
    } finally { setUploading(false); }
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onSkip} onDismiss={onSkip}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <View style={dm.container}>
          <View style={dm.header}>
            <Text style={dm.title}>Vehicle Issue Report</Text>
            <Text style={dm.sub}>Sent instantly to ops</Text>
          </View>
          <ScrollView contentContainerStyle={dm.scroll} keyboardShouldPersistTaps="handled">
            <View style={dm.warningBox}>
              <Text style={dm.warningTitle}>⚠️ What happened?</Text>
              <Text style={dm.warningDesc}>Soiling · Damage · Vomit · Other</Text>
            </View>
            <Text style={dm.fieldLabel}>DESCRIPTION</Text>
            <TextInput style={dm.textInput} placeholder="Describe what happened..." placeholderTextColor={T.muted} multiline numberOfLines={3} value={description} onChangeText={setDescription} textAlignVertical="top" />
            <Text style={dm.fieldLabel}>PHOTOS (UP TO 3)</Text>
            <View style={dm.photoRow}>
              {[0, 1, 2].map(i => (
                <View key={i} style={dm.photoSlot}>
                  {photos[i] ? (
                    <View style={dm.photoThumb}>
                      <Image source={{ uri: photos[i].uri }} style={dm.thumbImg} />
                      <TouchableOpacity style={dm.removeBtn} onPress={() => setPhotos(prev => prev.filter((_, j) => j !== i))}>
                        <Text style={dm.removeTxt}>✕</Text>
                      </TouchableOpacity>
                    </View>
                  ) : (
                    <TouchableOpacity style={[dm.addSlot, photos.length >= 3 && { opacity: 0.3 }]} onPress={pickPhoto} disabled={photos.length >= 3}>
                      <Text style={dm.addIcon}>📷</Text>
                      <Text style={dm.addTxt}>ADD</Text>
                    </TouchableOpacity>
                  )}
                </View>
              ))}
            </View>
            <Text style={dm.photoCount}>{photos.length} / 3 photos</Text>
          </ScrollView>
          <View style={dm.actions}>
            <TouchableOpacity style={[dm.btnSubmit, uploading && { opacity: 0.6 }]} onPress={submitReport} disabled={uploading}>
              {uploading ? <ActivityIndicator color={T.surface} /> : <Text style={dm.btnTxt}>{photos.length > 0 || description.trim() ? 'Send report to ops' : 'No issues — close'}</Text>}
            </TouchableOpacity>
            <TouchableOpacity style={dm.btnSkip} onPress={onSkip}>
              <Text style={dm.skipTxt}>Close without report</Text>
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
const dm = StyleSheet.create({
  container:    { flex: 1, backgroundColor: T.ink },
  header:       { paddingTop: Platform.OS === 'ios' ? 56 : 24, paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: 1, borderBottomColor: T.border },
  title:        { color: T.surface, fontSize: 20, fontWeight: '700' },
  sub:          { color: T.muted, fontSize: 13, marginTop: 3 },
  scroll:       { padding: 20, paddingBottom: 32 },
  warningBox:   { backgroundColor: '#1A0808', borderRadius: 12, borderWidth: 1, borderColor: T.error + '44', padding: 16, marginBottom: 20 },
  warningTitle: { color: T.error, fontSize: 15, fontWeight: '700', marginBottom: 4 },
  warningDesc:  { color: '#A6B4B6', fontSize: 13, lineHeight: 20 },
  fieldLabel:   { color: T.muted, fontSize: 10, fontWeight: '700', letterSpacing: 1.5, marginBottom: 8 },
  textInput:    { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 14, color: T.surface, fontSize: 14, lineHeight: 22, minHeight: 90, marginBottom: 20 },
  photoRow:     { flexDirection: 'row', gap: 10, marginBottom: 8 },
  photoSlot:    { flex: 1, aspectRatio: 1 },
  addSlot:      { flex: 1, borderRadius: 10, borderWidth: 2, borderStyle: 'dashed', borderColor: T.error + '55', backgroundColor: '#0E0404', alignItems: 'center', justifyContent: 'center', aspectRatio: 1 },
  addIcon:      { fontSize: 22, marginBottom: 4 },
  addTxt:       { color: T.error, fontSize: 9, fontWeight: '700', letterSpacing: 1 },
  photoThumb:   { flex: 1, borderRadius: 10, overflow: 'hidden', aspectRatio: 1 },
  thumbImg:     { width: '100%', height: '100%' },
  removeBtn:    { position: 'absolute', top: 4, right: 4, backgroundColor: T.error, borderRadius: 10, width: 22, height: 22, alignItems: 'center', justifyContent: 'center' },
  removeTxt:    { color: T.surface, fontSize: 11, fontWeight: '700' },
  photoCount:   { color: T.muted, fontSize: 11, marginBottom: 8 },
  actions:      { padding: 20, paddingBottom: Platform.OS === 'ios' ? 36 : 20, borderTopWidth: 1, borderTopColor: T.border },
  btnSubmit:    { backgroundColor: T.error, borderRadius: 12, paddingVertical: 16, alignItems: 'center', marginBottom: 10 },
  btnTxt:       { color: T.surface, fontSize: 15, fontWeight: '700' },
  btnSkip:      { alignItems: 'center', paddingVertical: 12 },
  skipTxt:      { color: T.muted, fontSize: 14 },
});

// ─── Types ────────────────────────────────────────────────────
type BookingStatus =
  | 'assigned' | 'activated' | 'en_route'
  | 'arrived' | 'waiting_free' | 'waiting_charged' | 'no_show_warning'
  | 'active' | 'at_stop_free' | 'at_stop_charged' | 'at_stop_warning'
  | 'completed' | 'reset';

type Band = 'free' | 'charged' | 'warning';
type Phase =
  | 'needs_confirmation' | 'not_started' | 'overdue' | 'on_the_way'
  | 'waiting' | 'driving' | 'at_stop' | 'finished' | 'cancelled';

interface Waypoint { type: string; address: string; address_full?: string | null; notes?: string; lat?: number | string | null; lng?: number | string | null; }   // Build 38: the saved pin (my_trip_detail sends it)
interface Stop {
  id: string; address: string; place_name?: string | null;
  lat?: number | null; lng?: number | null; sequence: number;
  stop_confirmed_at: string | null; departure_at: string | null;
  wait_charged_mins?: number | null;
}
interface Booking {
  id: string; status: BookingStatus; booking_type: string; scheduled_for: string;
  booking_ref?: string | null;
  waypoints: Waypoint[]; timer_start: string | null; subscriber_name: string;
  stops: Stop[]; km_actual: number | null; rides_deducted: number | null;
  // ── New backend model: the driver's live position is `phase`; status is derived. ──
  phase: Phase;
  wait_minutes_now: number | null; wait_band: Band | null;
  stop_minutes_now: number | null; stop_band: Band | null;
  open_stop_sequence: number | null;
  adult_confirmed_at: string | null; no_show_open: boolean;
  arrived_at: string | null;
}

// Map the backend live phase onto the existing display `status` so the render stays identical.
function statusFromPhase(phase: Phase, waitBand: Band | null, stopBand: Band | null): BookingStatus {
  switch (phase) {
    case 'needs_confirmation': return 'assigned';
    case 'not_started':        return 'assigned';
    case 'overdue':            return 'assigned';
    case 'on_the_way':         return 'en_route';
    case 'waiting':            return waitBand === 'warning' ? 'no_show_warning' : waitBand === 'charged' ? 'waiting_charged' : 'waiting_free';
    case 'driving':            return 'active';
    case 'at_stop':            return stopBand === 'warning' ? 'at_stop_warning' : stopBand === 'charged' ? 'at_stop_charged' : 'at_stop_free';
    case 'finished':           return 'completed';
    case 'cancelled':          return 'reset';
    default:                   return 'assigned';
  }
}

async function playConfirmStopBeep() {
  try {
    await Audio.setAudioModeAsync({ playsInSilentModeIOS: true, shouldDuckAndroid: false });
    const { sound } = await Audio.Sound.createAsync(
      { uri: 'https://cdn.pixabay.com/download/audio/2022/03/24/audio_805cb9eadd.mp3' },
      { shouldPlay: true, volume: 1.0 },
    );
    setTimeout(() => sound.unloadAsync(), 3000);
  } catch (_) {}
}

// ─── Main screen ──────────────────────────────────────────────
export default function RideScreen() {
  const { id, chat: chatParam } = useLocalSearchParams<{ id: string; chat?: string }>();
  const router  = useRouter();

  const [booking, setBooking]               = useState<Booking | null>(null);
  const [loading, setLoading]               = useState(true);
  const [showDamage, setShowDamage]         = useState(false);
  const [adultConfirmed, setAdultConfirmed] = useState<boolean | null>(null);
  const [showChildCard, setShowChildCard]   = useState(false);
  const [newStopBanner, setNewStopBanner]   = useState<string | null>(null);
  const [handingBack, setHandingBack]       = useState(false);
  // Build 25 cancel sheet: null → closed · 'reasons' → pick a reason · 'confirm' → red swipe
  const [cancelStage, setCancelStage]       = useState<null | 'reasons' | 'confirm'>(null);
  const [cancelReason, setCancelReason]     = useState<{ code: CancelCode; label: string } | null>(null);
  const [cancelOther, setCancelOther]       = useState('');
  const [busy, setBusy]                     = useState(false);   // swipe lock while an RPC runs
  const insets = useSafeAreaInsets();

  const driverIdRef      = useRef<string | null>(null);
  const hadBookingRef    = useRef(false);               // a booking was shown at least once
  const newStopTimerRef  = useRef<ReturnType<typeof setTimeout> | null>(null);
  const knownStopKeysRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    (async () => {
      // Resolve the driver via current_driver_id() (login is phone+password now).
      driverIdRef.current = await getDriverId();
    })();
  }, []);

  // (The old "flag a late driver" listener is gone — the backend now computes the
  //  `overdue` phase itself, so the app just shows the red Start button.)

  const readSeqRef = useRef(0);   // Build 32: only the LATEST read may update the screen
  const fetchBooking = useCallback(async () => {
    if (!id) return;
    const mySeq = ++readSeqRef.current;
    const dId = driverIdRef.current ?? (await getDriverId());
    if (!dId) return;
    driverIdRef.current = dId;

    // Primary (and only) read: the backend-owned trip detail. It returns `phase`
    // (the driver's live position) plus the recomputed wait/stop clock. The DB
    // `status` is never read for the driving UI — we derive display status from phase.
    const row: any = await fetchMyTripDetail(id, dId);
    if (mySeq !== readSeqRef.current) return;                        // a newer read (e.g. after Complete) already landed
    // Build 32: `undefined` = the read FAILED (tunnel, no network). Keep the screen
    // and the GPS tag exactly as they are; the 5-s poll tries again.
    if (row === undefined) return;
    if (!row) {
      // The trip is no longer his (ops reassigned / handed back elsewhere): leave, don't poll a ghost.
      if (hadBookingRef.current) {
        hadBookingRef.current = false;
        stopGPS();                                                   // Build 32: only if the tag is this trip's
        try { router.back(); } catch (_) {}
        setTimeout(() => Alert.alert('Trip updated', 'This trip is no longer on your schedule.'), 400);
      }
      return;
    }
    hadBookingRef.current = true;

    const waitBand: Band | null = row.wait_band ?? null;
    const stopBand: Band | null = row.stop_band ?? null;
    const phase: Phase = row.phase as Phase;

    const stops: Stop[] = ((row.stops ?? []) as Stop[])
      .slice()
      .sort((a: Stop, b: Stop) => a.sequence - b.sequence);

    // Added stops now arrive via the 5s poll (not realtime) — detect + banner them.
    const keys = new Set(stops.map(st => String(st.sequence)));
    if (knownStopKeysRef.current) {
      const added = stops.find(st => !knownStopKeysRef.current!.has(String(st.sequence)));
      if (added) {
        setNewStopBanner(added.address);
        if (newStopTimerRef.current) clearTimeout(newStopTimerRef.current);
        newStopTimerRef.current = setTimeout(() => setNewStopBanner(null), 5000);
        Vibration.vibrate([0, 200, 100, 200]);
      }
    }
    knownStopKeysRef.current = keys;

    setBooking({
      id: row.id ?? id,
      status: statusFromPhase(phase, waitBand, stopBand),
      booking_type: row.booking_type,
      booking_ref: row.booking_ref ?? null,
      scheduled_for: row.scheduled_for,
      waypoints: Array.isArray(row.waypoints) ? row.waypoints : [],
      timer_start: null,
      subscriber_name: (row.customer_first_name ?? 'Subscriber') as string,
      stops,
      km_actual: row.km_actual ?? null,
      rides_deducted: row.rides_deducted ?? null,
      phase,
      wait_minutes_now: row.wait_minutes_now ?? null,
      wait_band: waitBand,
      stop_minutes_now: row.stop_minutes_now ?? null,
      stop_band: stopBand,
      open_stop_sequence: row.open_stop_sequence ?? null,
      adult_confirmed_at: row.adult_confirmed_at ?? null,
      no_show_open: !!row.no_show_open,
      arrived_at: row.arrived_at ?? null,
    });

    // Reflect a backend-confirmed adult, but never reset the child-card UI on a poll.
    if (row.adult_confirmed_at) setAdultConfirmed(true);
  }, [id]);

  // Build 32: this hidden tab is REUSED for every trip (it stays mounted), so when
  // the id changes, forget everything about the previous trip before reading.
  const lastIdRef = useRef<string | undefined>(undefined);
  if (lastIdRef.current !== id) {
    lastIdRef.current = id;
    hadBookingRef.current = false;
    knownStopKeysRef.current = null;
  }
  useEffect(() => {
    setBooking(null); setLoading(true); setAdultConfirmed(null); setShowChildCard(false);
    setNewStopBanner(null); setChatSheet(false); setCancelStage(null); setCancelReason(null); setCancelOther('');
  }, [id]);
  useEffect(() => { fetchBooking().finally(() => setLoading(false)); }, [fetchBooking]);
  // Build 29: this tab stays mounted (href:null) — when it is re-focused with the SAME
  // id (e.g. back from Schedule / Offers, or future-ride auto-switched here), the
  // [fetchBooking] effect above does not re-run, so re-read the trip on focus.
  useFocusEffect(useCallback(() => { fetchBooking(); }, [fetchBooking]));
  // After a ride completes, the server calculates km ~1-2s later (webhook).
  // Re-fetch once to pull the server-calculated km_actual onto the screen.
  // Build 25c: a second read at 8 s — billing (rides used) can take longer than km.
  useEffect(() => {
    if (booking?.status !== 'completed') return;
    const t1 = setTimeout(() => { fetchBooking(); }, 2500);
    const t2 = setTimeout(() => { fetchBooking(); }, 8000);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [booking?.status, fetchBooking]);

  // Poll — while the trip is live, re-read my_trip_detail every 5s. This is how the
  // live wait/stop clock and any WhatsApp-added stops now reach the screen (there is
  // no realtime subscription anymore).
  const focusedRef = useRef(false);   // Build 32: poll only while this tab is on screen (it stays mounted)
  useFocusEffect(useCallback(() => { focusedRef.current = true; return () => { focusedRef.current = false; }; }, []));
  useEffect(() => {
    const p = booking?.phase;
    if (!p) return;
    const livePhases: Phase[] = ['on_the_way', 'waiting', 'driving', 'at_stop'];
    if (!livePhases.includes(p)) return;
    const iv = setInterval(() => { if (focusedRef.current) fetchBooking(); }, 5000);
    return () => clearInterval(iv);
  }, [booking?.phase, fetchBooking]);

  // Location is now handled app-wide (always-on, once per second, via
  // update_my_location). The ride screen no longer writes location itself — it
  // only tells the tracker which trip is live so each ping carries the right
  // booking_id. Writing driver_locations here too would duplicate the trail.
  // Build 32 (AK, 15 Oct): the tag is set ONCE when start_trip succeeds and cleared
  // ONCE when complete_trip (or a cancel / no-show / hand-back) succeeds. It is no
  // longer tied to this screen's state, so leaving the screen, a status re-read or
  // Google Maps coming to the front can never drop the tag mid-ride. The server
  // list corrects it on every re-read (retag below) and on app launch (_layout).
  const startGPS = useCallback(() => { setActiveTrip(id!); }, [id]);
  const stopGPS  = useCallback(() => { if (getActiveTrip() === id) setActiveTrip(null); }, [id]);

  useEffect(() => {
    if (!booking) return;
    const active: BookingStatus[] = ['en_route', 'arrived', 'waiting_free', 'waiting_charged', 'no_show_warning', 'active', 'at_stop_free', 'at_stop_charged', 'at_stop_warning'];
    if (active.includes(booking.status)) {
      if (getActiveTrip() !== id) startGPS();                      // server says in progress → make sure it is tagged
    } else if (booking.status === 'completed' || booking.status === 'reset') {
      stopGPS();                                                   // server says finished → clear (only if it is ours)
    }
    if (['completed', 'reset', 'cancelled'].includes(String(booking.status))) dismissRouteBanners(String(id));   // Build 39: no "Route updated" left over
    // 'assigned' (not started yet): leave the tag as it is — Start sets it.
  }, [booking?.status, id]);

  useEffect(() => () => { if (newStopTimerRef.current) clearTimeout(newStopTimerRef.current); }, []);

  // Build 25: the old pulsing CONFIRM STOP button vibrated + beeped when the at-stop
  // screen appeared. Keep that cue (drivers may not be looking at the phone).
  const atStopNow = booking?.phase === 'at_stop';
  useEffect(() => {
    if (!atStopNow) return;
    Vibration.vibrate([0, 300, 100, 300, 100, 600]);
    playConfirmStopBeep();
  }, [atStopNow]);

  // ── Build 25 trip chat (Build 24): open from Go to pickup until Start journey ──
  const chatOpen = booking?.phase === 'on_the_way' || booking?.phase === 'waiting';
  const getDriverIdStable = useCallback(async () => {
    if (!driverIdRef.current) driverIdRef.current = await getDriverId();
    return driverIdRef.current;
  }, []);
  // Driver-only note, not sent to the customer: shown once he has swiped Arrived.
  const arrivedNote = useMemo<ChatMsg[]>(() => (
    booking?.arrived_at && chatOpen
      ? [{ id: 'note-arrived', sender: 'note', body: "I've arrived at pickup", photo_path: null, created_at: booking.arrived_at }]
      : []
  ), [booking?.arrived_at, chatOpen]);
  const chat = useTripChat({ bookingId: id ?? null, getDriverId: getDriverIdStable, enabled: chatOpen, localNotes: arrivedNote });
  const [chatSheet, setChatSheet] = useState(false);
  useEffect(() => { if (!chatOpen) setChatSheet(false); }, [chatOpen]);               // Start journey closes the big chat
  // Opened from a "passenger message" notification → show the big chat once the window is confirmed open.
  // `chat` is a nonce from the root layout, so a second notification tap re-opens it without a remount.
  const chatParamUsed = useRef<string | null>(null);
  useEffect(() => {
    if (chatParam && chatOpen && chatParamUsed.current !== chatParam) { chatParamUsed.current = chatParam; setChatSheet(true); }
  }, [chatParam, chatOpen]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- markSeen is re-created with the count we want
  useEffect(() => { if (chatSheet) chat.markSeen(); }, [chatSheet, chat.messages.length]); // reading = seen

  // Every driving action goes through a backend RPC. Shared response handling:
  //   forbidden → sign out.  busy → wait 1s + retry once, then a gentle alert.
  //   already_* → success (the tap landed, the reply was lost).
  // On any resolved (non-forbidden) result we re-read my_trip_detail to refresh.
  const callAction = useCallback(async (fn: string, extra: Record<string, any> = {}): Promise<string | null> => {
    if (!id) return null;
    const driverId = driverIdRef.current ?? (await getDriverId());
    if (!driverId) return null;
    driverIdRef.current = driverId;
    const params = { p_booking_id: id, p_driver_id: driverId, ...extra };
    const run = async (): Promise<string | null> => {
      const { data, error } = await supabase.rpc(fn, params);
      if (error) throw error;
      return (typeof data === 'string' ? data : Array.isArray(data) ? data[0] : data) ?? null;
    };
    let result: string | null;
    try {
      result = await run();
    } catch (_) {
      Alert.alert('Action failed', 'Please try again.');
      return null;
    }
    if (result === 'forbidden') { await supabase.auth.signOut(); return null; }
    if (result === 'busy') {
      await new Promise(r => setTimeout(r, 1000));
      try { result = await run(); } catch (_) { result = 'busy'; }
      if (result === 'forbidden') { await supabase.auth.signOut(); return null; }
      if (result === 'busy') { Alert.alert('Please try again', 'The system is busy right now.'); return 'busy'; }
    }
    await fetchBooking();
    return result;
  }, [id, fetchBooking]);

  // Build 38 (AK, 27 Oct 2026): navigate to the saved PIN, never to the address words.
  // Before: Google Maps / Waze were given the address TEXT ("JVC - Dubai") and
  // searched it themselves → a point km away from the customer (S4096-01: 1,051 m).
  // Now: the place's lat/lng (the pin the customer gave) is sent; the text is used
  // only when a place carries no pin at all. Same pop-up, same buttons.
  type NavPlace = { lat?: number | string | null; lng?: number | string | null; address?: string | null; address_full?: string | null };
  const navPin = (p?: NavPlace | null): { lat: number; lng: number } | null => {
    if (!p) return null;
    const lat = Number(p.lat), lng = Number(p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
    return { lat, lng };
  };
  const navText = (p?: NavPlace | null): string => String(p?.address_full ?? p?.address ?? '').trim();
  // A stop: its own row first, else the booking waypoint at the same index (same pin), else the text.
  const stopPlace = (s: Stop): NavPlace => {
    if (navPin(s)) return s;
    const w = booking?.waypoints?.[s.sequence];                       // stop row k ↔ waypoint k (pickup is 0)
    return w && w.type === 'stop' ? { ...s, lat: w.lat, lng: w.lng } : s;
  };
  // Build 39: from stop `first` (null = no stop left): that stop, every later stop not left yet, then the drop-off.
  const legsFrom = (first: Stop | null): NavPlace[] => {
    const out: NavPlace[] = [];
    if (first) {
      out.push(stopPlace(first));
      allStops.filter(st => st.sequence > first.sequence && !st.departure_at)
              .sort((a, b) => a.sequence - b.sequence)
              .forEach(st => out.push(stopPlace(st)));
    }
    if (destination) out.push(destination);
    return out;
  };

  // Build 39 (23 Nov 2026): `after` = the places that follow (stops not reached, then the
  // drop-off). Google Maps gets them ALL in one route; Waze gets `place` only (Waze cannot
  // take several stops from another app). The pick is remembered for the push banner.
  const openNav = (place?: NavPlace | null, after: NavPlace[] = []) => {
    const pin  = navPin(place);
    const text = navText(place);
    if (!pin && !text) return;
    if (id) dismissRouteBanners(String(id));                        // Build 39: he navigates from here → the banner is done
    // Google: a "lat,lng" destination is used as the exact point (no search).
    // Waze: ll= is the exact point; q= would be a search.
    const gDest = pin ? `${pin.lat},${pin.lng}` : encodeURIComponent(text);
    const wArg  = pin ? `ll=${pin.lat},${pin.lng}` : `q=${encodeURIComponent(text)}`;
    const by    = pin ? 'pin' : 'text';
    // Build 36 (C): make sure GPS is running before Gozy goes behind Maps / Waze.
    // Healthy → opens at once; otherwise waits at most ~4 s. Maps ALWAYS opens.
    const leave = (target: string, open: () => void) => { prepareToLeave(target, { by }).then(open, open); };
    Alert.alert('Navigate with', '', [
      { text: 'Google Maps', onPress: () => leave('maps', () => {
          saveNavApp('maps');
          if (after.length > 0) { openGoogleRoute([place as NavPoint, ...after]).catch(() => {}); return; }   // Build 39: whole route
          Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${gDest}&travelmode=driving`).catch(() => {});
        }) },
      { text: 'Waze',        onPress: () => leave('waze', () => { saveNavApp('waze'); Linking.openURL(`waze://?${wArg}&navigate=yes`).catch(() => Linking.openURL(`https://waze.com/ul?${wArg}&navigate=yes`).catch(() => {})); }) },   // Build 32: no Waze installed → web link
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  // Derived
  const pickup      = booking?.waypoints.find(w => w.type === 'pickup');
  const destination = booking?.waypoints.find(w => w.type === 'destination');
  const allStops    = booking?.stops ?? [];
  // The stop the driver is currently parked at (backend-owned via open_stop_sequence).
  const openStop    = booking?.open_stop_sequence != null
    ? allStops.find(s => s.sequence === booking.open_stop_sequence) ?? null
    : null;
  const nextStop    = allStops.find(s => !s.stop_confirmed_at);

  // Handlers — every one calls a backend RPC via callAction (which re-reads on success).
  const handleStartNavigate = async () => {
    // Backend replies: en_route | already_en_route | too_early | not_confirmed |
    // trip_finished | not_startable | busy | forbidden (busy/forbidden handled in callAction).
    const r = await callAction('start_trip');
    if (r === 'en_route' || r === 'already_en_route') {
      startGPS();            // Build 32: tag every point with this ride from now on
      cancelRideAlarms(id!); // trip is live → clear its departure reminders
      setTimeout(() => openNav(pickup), 300);   // Build 38: the pickup pin (Build 39: pickup only, no route yet)
      return;
    }
    // Refused → tell the driver why, instead of the button silently doing nothing.
    if (r === 'too_early') {
      Alert.alert('Too early to start', 'You can start this trip within 1 hour of the pickup time. Please try again closer to pickup.');
    } else if (r === 'not_confirmed') {
      Alert.alert('Confirm first', 'Please confirm this trip before starting it.');
    } else if (r === 'trip_finished') {
      Alert.alert('Trip closed', 'This trip is already finished or cancelled.');
    } else if (r === 'not_startable') {
      Alert.alert("Can't start yet", "This trip can't be started right now.");
    }
  };

  // Hand back a trip he already confirmed — ONLY before Start. The customer's trip is
  // NOT cancelled: he comes off it, it goes back to "waiting for a driver", ops is
  // alerted. Handles all eight backend replies. On success we leave the screen and stop
  // GPS so his phone never keeps driving the customer's map marker.
  const handleHandBack = async (reason: string) => {
    setCancelStage(null);
    if (handingBack) return;
    setHandingBack(true);
    const driverId = driverIdRef.current ?? (await getDriverId());
    if (!driverId) { setHandingBack(false); return; }

    const call = async (): Promise<string | null> => {
      const { data, error } = await supabase.rpc('cancel_confirmed_trip', {
        p_booking_id: id, p_driver_id: driverId, p_reason: reason,
      });
      if (error) throw error;
      return (typeof data === 'string' ? data : Array.isArray(data) ? data[0] : data) ?? null;
    };

    const alertSoon = (t: string, m: string) => setTimeout(() => Alert.alert(t, m), 400);  // after the sheet closes (iOS)
    let res: string | null;
    try { res = await call(); }
    catch (_) { setHandingBack(false); alertSoon('Could not hand back', 'Please try again.'); return; }
    if (res === 'busy') { await new Promise(r => setTimeout(r, 1000)); try { res = await call(); } catch { res = 'busy'; } }
    setHandingBack(false);

    const leave = (title: string, msg: string) => {
      stopGPS();
      router.back();
      alertSoon(title, msg);
    };

    switch (res) {
      case 'released':
      case 'already_released':
        leave('Handed back', "Ops has been told and will re-cover this trip. It is not cancelled — the customer still gets a car.");
        break;
      case 'already_started':
        alertSoon('Already started', 'This trip has already been started — please call ops to hand it back.');
        break;
      case 'not_confirmed': {
        // He never confirmed it → the correct call is decline_trip.
        const { data } = await supabase.rpc('decline_trip', { p_booking_id: id, p_driver_id: driverId });
        const d = typeof data === 'string' ? data : Array.isArray(data) ? data[0] : data;
        if (d === 'forbidden') { await supabase.auth.signOut(); return; }
        leave('Passed on', 'Ops has been told.');
        break;
      }
      case 'trip_finished':
      case 'not_cancellable':
        leave('Trip updated', 'This trip is no longer yours — returning to your schedule.');
        break;
      case 'forbidden':
        await supabase.auth.signOut();
        break;
      case 'busy':
        alertSoon('Please try again', 'The system is busy right now.');
        break;
      default:
        leave('Trip updated', 'Returning to your schedule.');
    }
  };

  // ── Build 25: cancel / end AFTER Go to pickup → driver_abort_trip (SQL A, live 1 Oct) ──
  // released | no_show_closed | ended | too_early_no_show | not_started | trip_finished |
  // not_abortable | busy | forbidden
  const handleAbort = async (code: CancelCode, freeText: string) => {
    setCancelStage(null);
    if (handingBack || !booking) return;

    // Reason for the live hand-back function (before Start): codes it knows, else free text ≤200.
    const mapped = code === 'car' || code === 'emergency' ? code
                 : code === 'late' ? "can't make it on time"
                 : (freeText.trim().slice(0, 200) || 'other');

    // Before Go to pickup the live hand-back function is the right one (unchanged).
    if (booking.status === 'assigned' || booking.status === 'activated') {
      await handleHandBack(mapped);
      return;
    }

    setHandingBack(true);
    const driverId = driverIdRef.current ?? (await getDriverId());
    if (!driverId) { setHandingBack(false); return; }
    const reason = code === 'other' && freeText.trim() ? freeText.trim().slice(0, 200) : code;

    const call = async (): Promise<string | null> => {
      const { data, error } = await supabase.rpc('driver_abort_trip', {
        p_booking_id: id, p_driver_id: driverId, p_reason: reason,
      });
      if (error) throw error;
      return (typeof data === 'string' ? data : Array.isArray(data) ? data[0] : data) ?? null;
    };

    let res: string | null;
    try { res = await call(); }
    catch (_) { setHandingBack(false); setTimeout(() => Alert.alert('Could not cancel', 'Please try again.'), 400); return; }
    if (res === 'busy') { await new Promise(r => setTimeout(r, 1000)); try { res = await call(); } catch { res = 'busy'; } }
    setHandingBack(false);

    const alertSoon = (t: string, m: string) => setTimeout(() => Alert.alert(t, m), 400);
    const leave = (title: string, msg: string) => {
      stopGPS();
      router.back();
      alertSoon(title, msg);
    };

    switch (res) {
      case 'released':
        leave('Trip handed back', 'Gozy ops have been told and will find another driver. The customer still gets a car.');
        break;
      case 'no_show_closed':
        leave('No-show recorded', 'The trip is closed. Gozy ops have been notified.');
        break;
      case 'ended':
        // Trip is now completed on the server → the poll/re-read shows the Ride complete page.
        stopGPS();
        await fetchBooking();
        alertSoon('Ride ended', 'The ride is billed up to here. Gozy ops have been notified.');
        break;
      case 'too_early_no_show':
        alertSoon('Not yet', 'You can report a no-show 20 minutes after the pickup time.');
        break;
      case 'not_started':
        await handleHandBack(mapped);
        break;
      case 'trip_finished':
      case 'not_abortable':
        await fetchBooking();
        alertSoon('Trip updated', 'This trip has changed — please check the screen.');
        break;
      case 'forbidden':
        await supabase.auth.signOut();
        break;
      case 'busy':
        alertSoon('Please try again', 'The system is busy right now.');
        break;
      default:
        await fetchBooking();
    }
  };

  const handleAdultConfirm = async () => {
    setAdultConfirmed(true);
    await callAction('confirm_adult_present'); // 'ok' | 'already_confirmed' | 'bad_trip' | 'forbidden'
  };

  const handleNoAdult = async () => {
    setAdultConfirmed(false);
    await callAction('report_child_alone'); // 'ok' | 'already_reported' | 'bad_trip' | 'forbidden'
    Alert.alert('⚠️ Ops Notified', 'Do not proceed. Wait for instructions from Gozy ops.', [{ text: 'OK' }]);
  };

  // ── Build 25 swipe helpers ─────────────────────────────────
  // One swipe per step. `busy` locks the bar while the RPC runs (SwipeButton
  // resets its knob when busy goes back to false — success or failure).
  const runSwipe = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      // 25 s guard: a dead network must never leave the swipe parked forever.
      await Promise.race([
        fn(),
        new Promise<void>((_, rej) => setTimeout(() => rej(new Error('timeout')), 25000)),
      ]);
    } catch (e: any) {
      if (e?.message === 'timeout') Alert.alert('Still working…', 'No answer from the server yet. Please check your connection and try again.');
    } finally { setBusy(false); }
  };

  // Refusals the swipe must explain (a knob that springs back silently confuses drivers).
  const explain = (r: string | null) => {
    switch (r) {
      case 'no_show_open':   Alert.alert('No-show open', 'A no-show was reported. Waiting for Gozy ops to clear it.'); break;
      case 'not_arrivable':  Alert.alert("Can't mark arrived", 'Start the trip first.'); break;
      case 'not_beginnable': Alert.alert("Can't start journey", 'Mark Arrived at pickup first.'); break;
      case 'not_driving':    Alert.alert("Can't mark stop", 'The ride has not started yet.'); break;
      case 'not_at_stop':    Alert.alert('Not at a stop', 'Mark Arrived at stop first.'); break;
      case 'not_completable':Alert.alert("Can't complete yet", 'Start the journey first.'); break;
      case 'not_confirmed':  Alert.alert('Confirm first', 'Please confirm this trip first.'); break;
      case 'trip_finished':  Alert.alert('Trip closed', 'This trip is already finished or cancelled.'); break;
      case 'bad_stop':       Alert.alert('Stops changed', 'The stop list was updated — please check the route and try again.'); break;
      default: break;
    }
  };

  // After Start journey → open the map for the next place (first stop not yet departed, else drop-off).
  const startJourneyAndNavigate = async () => {
    const firstOpen = allStops.find(st => !st.departure_at);
    const legs = legsFrom(firstOpen ?? null);                       // Build 39: next place + the ones after it
    const next: NavPlace | null = legs[0] ?? null;                  // Build 38: pins
    const r = await callAction('begin_ride'); // 'driving' | 'already_started' | 'no_show_open' | 'not_beginnable' | …
    if ((r === 'driving' || r === 'already_started' || r === 'active') && next) { setTimeout(() => openNav(next, legs.slice(1)), 300); return; }
    explain(r);
  };

  // After Continue (depart current stop) → open the map for the next stop, else drop-off.
  const continueAndNavigate = async () => {
    const seq = booking?.open_stop_sequence ?? openStop?.sequence;
    if (seq == null) {
      await fetchBooking();
      Alert.alert('One moment', 'Refreshing the stop — please try again.');
      return;
    }
    const after = allStops.filter(st => st.sequence > seq && !st.departure_at).sort((a, b) => a.sequence - b.sequence)[0];
    const legs = legsFrom(after ?? null);                           // Build 39: next place + the ones after it
    const next: NavPlace | null = legs[0] ?? null;                  // Build 38: pins
    const r = await callAction('depart_stop', { p_sequence: seq }); // 'resumed' | 'already_departed' | ...
    if ((r === 'resumed' || r === 'already_departed') && next) { setTimeout(() => openNav(next, legs.slice(1)), 300); return; }
    explain(r);
  };

  // Complete ride — no pop-up (design). Vehicle issue report lives on the completed page.
  const completeRide = async () => {
    checkLocationNow('complete');                // Build 36 (C): quick GPS check, never waits
    const r = await callAction('complete_trip'); // 'completed' | 'already_completed' | 'no_show_open' | 'not_completable' | …
    if (r === 'completed' || r === 'already_completed') { stopGPS(); return; }
    explain(r);
  };
  const arrivedPickup = async () => { checkLocationNow('arrived'); const r = await callAction('arrive_pickup'); if (r !== 'arrived' && r !== 'already_arrived') explain(r); };   // Build 36 (C)
  const arrivedStop = async () => {
    if (!nextStop) return;
    checkLocationNow('arrived_stop');            // Build 36 (C): quick GPS check, never waits
    const r = await callAction('arrive_stop', { p_sequence: nextStop.sequence });
    if (r !== 'at_stop' && r !== 'already_at_stop') explain(r);
  };
  // Complete while stops remain (passenger skipped a stop) — backend closes open stops itself.
  const completeSkippingStops = () => Alert.alert('Complete ride now?', 'Remaining stops will be skipped.', [
    { text: 'Back', style: 'cancel' },
    { text: 'Complete ride', onPress: () => runSwipe(completeRide) },
  ]);
  // Re-open the map for the current leg (driver closed Maps, or a stop was added mid-ride).
  const navTarget = (): NavPlace[] => {   // Build 38: the place (pin + text) · Build 39: + the places after it
    if (!booking) return [];
    if (['assigned', 'activated', 'en_route'].includes(booking.status)) return pickup ? [pickup] : [];
    const open = allStops.find(st => !st.departure_at);
    return legsFrom(open ?? null);
  };

  // Cancel link (Step 5 interim — Step 6 brings the full reason sheet + driver_abort_trip).
  const onCancelLink = () => {
    if (!booking || handingBack || busy) return;
    setCancelReason(null); setCancelOther('');
    setCancelStage('reasons');
  };

  // "Passenger didn't come" is active only 20 min after max(booking time, arrival) — display
  // rule; the server (driver_abort_trip) is the real judge and answers too_early_no_show.
  const noShowAllowed = (() => {
    if (!booking || !['waiting_free', 'waiting_charged', 'no_show_warning'].includes(booking.status)) return false;
    const waited = (booking.wait_minutes_now ?? 0) >= 20;
    const sinceBooking = Date.now() - new Date(booking.scheduled_for).getTime() >= 20 * 60000;
    return waited && sinceBooking;
  })();

  // ── Render ──────────────────────────────────────────────────
  if (loading) return <View style={[s.container, s.centered]}><ActivityIndicator color={T.teal} size="large" /></View>;

  if (!booking) return (
    <View style={[s.container, s.centered]}>
      <Text style={{ color: T.error, marginBottom: 20 }}>Ride not found.</Text>
      <TouchableOpacity onPress={() => router.back()}><Text style={{ color: T.teal }}>← Back</Text></TouchableOpacity>
    </View>
  );

  const { status } = booking;
  const back = () => router.back();
  // The tab bar (72px) sits below this screen and already covers the system nav inset.
  const footPad  = { paddingBottom: 12 };                               // page footer: tab bar covers the nav inset
  const sheetPad = { paddingBottom: Math.max(insets.bottom, 12) + 6 };  // modal sheet: nothing below it
  const tripTypeLabel = booking.booking_type === 'recurring' ? 'Routine' : booking.booking_type === 'on_demand' ? 'On demand' : null;

  // Chat box (display only). Closed states show one line; open state shows the last messages.
  const chatBox = (closedText: string) => (
    <ChatBox
      name={booking.subscriber_name}
      open={chat.open}
      closedText={closedText}
      messages={chat.messages}
      unread={chat.unread}
      signedUrl={chat.signedUrl}
      onOpen={() => { chat.markSeen(); setChatSheet(true); }}
    />
  );

  // ── Completed ──
  if (status === 'completed') return (
    <View style={s.container}>
      <TripProgress scheduledFor={booking.scheduled_for} waypoints={booking.waypoints} phase="finished" onBack={back} />
      <DamageReportModal
        visible={showDamage}
        bookingId={booking.id}
        onSkip={() => setShowDamage(false)}
        onSubmitted={() => setShowDamage(false)}
      />
      <View style={n.body}>
        <View style={n.slot}>
          <View style={[n.summary]}>
            <Text style={{ fontSize: 46 }}>✅</Text>
            <Text style={n.summaryH}>Ride complete</Text>
            <Text style={n.summarySub}>{booking.subscriber_name}</Text>
            <View style={n.statRow}>
              <View style={n.statBox}>
                <Text style={n.statVal}>{booking.km_actual != null ? Number(booking.km_actual).toFixed(1) : '…'}</Text>
                <Text style={n.statUnit}>km</Text>
              </View>
              <View style={n.statBox}>
                <Text style={[n.statVal, booking.rides_deducted && booking.rides_deducted > 1 ? { color: T.warning } : {}]}>
                  {booking.rides_deducted != null ? Number(booking.rides_deducted).toFixed(1) : '…'}
                </Text>
                <Text style={n.statUnit}>rides used</Text>
              </View>
            </View>
          </View>
        </View>
        {chatBox('Trip finished. Chat is closed.')}
      </View>
      <View style={[n.foot, footPad]}>
        <TouchableOpacity style={n.bigBtn} onPress={back} activeOpacity={0.85}>
          <Text style={n.bigBtnTxt}>Back to schedule</Text>
        </TouchableOpacity>
        <TouchableOpacity style={n.cancelLink} onPress={() => setShowDamage(true)} activeOpacity={0.7}>
          <Text style={[n.cancelTxt, { color: T.sub }]}>⚠️ Report vehicle issue</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  // ── Reset (no-show / cancelled) ──
  if (status === 'reset') return (
    <View style={s.container}>
      <TripProgress scheduledFor={booking.scheduled_for} waypoints={booking.waypoints} phase={booking.phase} onBack={back} />
      <View style={n.body}>
        <View style={n.slot}>
          <View style={n.summary}>
            <Text style={{ fontSize: 46 }}>🔁</Text>
            <Text style={n.summaryH}>Trip cancelled</Text>
            <Text style={n.summarySub}>Gozy ops have been notified.{'\n'}This trip is removed from your schedule.</Text>
          </View>
        </View>
        {chatBox('Chat is closed.')}
      </View>
      <View style={[n.foot, footPad]}>
        <TouchableOpacity style={n.bigBtn} onPress={back} activeOpacity={0.85}>
          <Text style={n.bigBtnTxt}>Back to schedule</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  // ── Live trip ──
  const showPickupTimer = ['waiting_free', 'waiting_charged', 'no_show_warning'].includes(status);
  const showStopTimer   = status.startsWith('at_stop');

  type SwipeCfg = { label: string; tone: 'go' | 'step'; icon?: string; disabled?: boolean; onComplete: () => void };
  let swipe: SwipeCfg | null = null;
  const needsConfirm = booking.phase === 'needs_confirmation';
  if (needsConfirm) {
    swipe = null;   // footer shows a Confirm button instead (below)
  } else if (status === 'assigned' || status === 'activated') {
    swipe = { label: 'Go to pickup', tone: 'go', onComplete: () => runSwipe(handleStartNavigate) };
  } else if (status === 'en_route') {
    swipe = { label: 'Arrived at pickup', tone: 'step', onComplete: () => runSwipe(arrivedPickup) };
  } else if (showPickupTimer) {
    swipe = { label: 'Start journey', tone: 'go', disabled: adultConfirmed === false, onComplete: () => runSwipe(startJourneyAndNavigate) };
  } else if (status === 'active') {
    swipe = nextStop
      ? { label: 'Arrived at stop', tone: 'step', onComplete: () => runSwipe(arrivedStop) }
      : { label: 'Complete ride', tone: 'go', icon: '✓', onComplete: () => runSwipe(completeRide) };
  } else if (showStopTimer) {
    swipe = { label: 'Continue', tone: 'go', onComplete: () => runSwipe(continueAndNavigate) };
  }

  return (
    <View style={s.container}>
      <TripProgress scheduledFor={booking.scheduled_for} waypoints={booking.waypoints} phase={booking.phase} onBack={back} />

      {/* Build 25b: fixed frame — nothing on the page scrolls. Card slot grows to fill;
          chat box is a fixed-height box; footer is pinned. Only the route card itself may
          scroll (inside its own area) on a very small phone with many stops. */}
      <View style={n.body}>
        {/* New stop banner (WhatsApp ad-hoc) */}
        {newStopBanner && (
          <View style={s.newStopBanner}>
            <Text style={s.newStopIcon}>📍</Text>
            <Text style={s.newStopText}>New stop added — {newStopBanner}</Text>
          </View>
        )}

        {/* Card slot: timer (with the child-passenger cards under it) or the route card.
            Takes all free space; its CONTENT may scroll inside the slot on a small phone,
            so the chat box and the swipe button below never move off-screen. */}
        <View style={n.slotFill}>
          {(showPickupTimer || showStopTimer) ? (
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }} showsVerticalScrollIndicator bounces={false} nestedScrollEnabled>
              <View style={n.timerWrap}>
                {showPickupTimer
                  ? <TimerBox kind="pickup" band={booking.wait_band} minutesNow={booking.wait_minutes_now} scheduledFor={booking.scheduled_for} />
                  : <TimerBox kind="stop" band={booking.stop_band} minutesNow={booking.stop_minutes_now} />}
              </View>
              {/* Child passenger — waiting screen only, collapsed by default (unchanged logic) */}
              {showPickupTimer && (
                <>
            {adultConfirmed === null && !showChildCard && (
              <TouchableOpacity style={[s.card, n.compactCard, { flexDirection: 'row', alignItems: 'center', gap: 10 }]} onPress={() => setShowChildCard(true)} activeOpacity={0.7}>
                <Text style={{ fontSize: 16 }}>🎒</Text>
                <Text style={[s.muted, { fontSize: 13, flex: 1 }]}>Child passenger on board?</Text>
                <Text style={[s.muted, { fontSize: 16 }]}>›</Text>
              </TouchableOpacity>
            )}
            {adultConfirmed === null && showChildCard && (
              <View style={[s.card, n.compactCard, { borderColor: T.warning, borderWidth: 1.5 }]}>
                <Text style={[s.label, { color: T.warning, marginBottom: 8 }]}>🎒 CHILD PASSENGER</Text>
                <Text style={[s.muted, { marginBottom: 10, lineHeight: 20 }]}>Is a responsible adult present at handover?</Text>
                <TouchableOpacity style={[s.btn, n.smallBtn, { backgroundColor: T.success }]} onPress={handleAdultConfirm}>
                  <Text style={s.btnText}>✓ Adult present — confirmed</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[s.btn, n.smallBtn, { backgroundColor: T.error, marginBottom: 0 }]} onPress={handleNoAdult}>
                  <Text style={s.btnText}>⚠️ No adult — child alone</Text>
                </TouchableOpacity>
              </View>
            )}
            {adultConfirmed === true && (
              <View style={[s.card, n.compactCard, { borderColor: T.success, borderWidth: 1.5, flexDirection: 'row', alignItems: 'center', gap: 10 }]}>
                <Text style={{ fontSize: 18 }}>✅</Text>
                <Text style={{ color: T.success, fontSize: 13, fontWeight: '600' }}>Adult present — confirmed and logged</Text>
              </View>
            )}
            {adultConfirmed === false && (
              <View style={[s.card, n.compactCard, { borderColor: T.error, borderWidth: 1.5 }]}>
                <Text style={{ color: T.error, fontSize: 13, fontWeight: '700', marginBottom: 4 }}>⚠️ No adult — ops notified</Text>
                <Text style={[s.muted, { fontSize: 12, marginBottom: 10 }]}>Do not start ride. Await ops instructions.</Text>
                <TouchableOpacity style={[s.btn, n.smallBtn, { backgroundColor: T.success }]} onPress={handleAdultConfirm}>
                  <Text style={s.btnText}>✓ Adult arrived — continue ride</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[s.btn, n.smallBtn, { backgroundColor: T.error, marginBottom: 0 }]} onPress={() => Alert.alert('Await ops', 'Ops have been notified about the child being alone. Do not cancel yourself — wait for their instructions.', [{ text: 'Stay on this ride', style: 'cancel' }, { text: 'Back to schedule', onPress: () => { router.back(); } }   /* Build 32: the ride is still live — keep the tag */])}>
                  <Text style={s.btnText}>Cancel ride</Text>
                </TouchableOpacity>
              </View>
            )}
                </>
              )}
            </ScrollView>
          ) : (
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 0 }} showsVerticalScrollIndicator bounces={false} nestedScrollEnabled>
              <TripRouteCard
                bookingRef={booking.booking_ref}
                customerFirstName={booking.subscriber_name}
                tripTypeLabel={tripTypeLabel}
                waypoints={booking.waypoints}
                stops={booking.stops}
                phase={booking.phase}
                onNavigate={(status === 'en_route' || status === 'active') ? () => { const t = navTarget(); openNav(t[0] ?? null, t.slice(1)); } : undefined}
              />
              {pickup?.notes ? (
                <View style={n.notes}>
                  <Text style={n.notesLbl}>SPECIAL REQUESTS</Text>
                  <Text style={n.notesTxt}>{pickup.notes}</Text>
                </View>
              ) : null}
            </ScrollView>
          )}
        </View>

        {/* Child status on active ride (read-only) */}
        {status === 'active' && adultConfirmed === true && (
          <View style={[s.card, n.compactCardBelow, { borderColor: T.success, borderWidth: 1.5, flexDirection: 'row', alignItems: 'center', gap: 10 }]}>
            <Text style={{ fontSize: 18 }}>✅</Text>
            <Text style={{ color: T.success, fontSize: 13, fontWeight: '600' }}>Child passenger — adult confirmed</Text>
          </View>
        )}
        {status === 'active' && adultConfirmed === false && (
          <View style={[s.card, n.compactCardBelow, { borderColor: T.error, borderWidth: 1.5 }]}>
            <Text style={{ color: T.error, fontSize: 13, fontWeight: '700', marginBottom: 4 }}>⚠️ No adult — ops notified</Text>
            <Text style={[s.muted, { fontSize: 12 }]}>Do not proceed. Await ops instructions.</Text>
          </View>
        )}

        {/* Chat box (placeholder until Step 7) */}
        {chatBox(booking.phase === 'driving' || booking.phase === 'at_stop' ? 'Passenger is in the car.' : 'Chat opens after Go to pickup.')}
      </View>

      <ChatSheet
        visible={chatSheet && chat.open}
        name={booking.subscriber_name}
        messages={chat.messages}
        sending={chat.sending}
        signedUrl={chat.signedUrl}
        onSend={chat.send}
        onClose={() => setChatSheet(false)}
        bottomInset={insets.bottom}
        topInset={insets.top}
        photoError={chat.lastPhotoError}
      />

      {/* Footer: one swipe + small links (Cancel · Complete ✓ when stops remain). Pinned. */}
      <View style={[n.foot, footPad]}>
        {needsConfirm && (
          <TouchableOpacity style={n.bigBtn} activeOpacity={0.85}
            onPress={() => router.replace({ pathname: '/(tabs)/future-ride', params: { id: String(id) } })}>
            <Text style={n.bigBtnTxt}>Confirm this trip first →</Text>
          </TouchableOpacity>
        )}
        {swipe && (
          <SwipeButton
            label={swipe.label}
            tone={swipe.tone}
            icon={swipe.icon}
            disabled={swipe.disabled}
            busy={busy || handingBack}
            onComplete={swipe.onComplete}
          />
        )}
        <View style={n.linkRow}>
          {/* Build 25b: no Map link — tap the next place on the route card to re-open Maps/Waze */}
          <View style={n.sideLink} />
          <TouchableOpacity style={n.cancelLink} onPress={onCancelLink} disabled={handingBack || busy} activeOpacity={0.7}>
            {handingBack
              ? <ActivityIndicator color="#C06060" />
              : <Text style={n.cancelTxt}>Cancel</Text>}
          </TouchableOpacity>
          {(status === 'active' && nextStop) ? (
            <TouchableOpacity style={n.sideLink} onPress={completeSkippingStops} disabled={busy} activeOpacity={0.7}>
              <Text style={[n.sideTxt, { textAlign: 'right' }]}>Complete ✓</Text>
            </TouchableOpacity>
          ) : <View style={n.sideLink} />}
        </View>
      </View>

      {/* ── Build 25 Cancel sheet: one sheet, 3 groups → red swipe → result ── */}
      <Modal visible={cancelStage !== null} transparent animationType="slide" statusBarTranslucent onRequestClose={() => setCancelStage(null)}>
        <TouchableOpacity style={s.sheetDim} activeOpacity={1} onPress={() => setCancelStage(null)} />
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={[s.sheet, sheetPad]}>
          {cancelStage === 'reasons' && (
            <>
              <Text style={s.sheetTitle}>Cancel — why?</Text>

              {(['waiting_free', 'waiting_charged', 'no_show_warning'].includes(status) || booking.phase === 'driving' || booking.phase === 'at_stop') && (
                <>
                  <Text style={cs.group}>PASSENGER</Text>
                  {['waiting_free', 'waiting_charged', 'no_show_warning'].includes(status) && (
                    <TouchableOpacity
                      style={[s.reasonRow, cs.red, !noShowAllowed && cs.dim]}
                      disabled={!noShowAllowed}
                      onPress={() => { setCancelReason({ code: 'no_show', label: "Passenger didn't come" }); setCancelStage('confirm'); }}
                      activeOpacity={0.8}
                    >
                      <Text style={[s.reasonTxt, cs.redTxt]}>🙅 Passenger didn't come</Text>
                      {!noShowAllowed && <Text style={cs.hint}>available 20 min after pickup time (or your arrival, if later)</Text>}
                    </TouchableOpacity>
                  )}
                  {(booking.phase === 'driving' || booking.phase === 'at_stop') && (
                    <TouchableOpacity style={s.reasonRow} onPress={() => { setCancelReason({ code: 'passenger_end', label: 'Passenger asked to end here' }); setCancelStage('confirm'); }} activeOpacity={0.8}>
                      <Text style={s.reasonTxt}>🧍 Passenger asked to end here</Text>
                    </TouchableOpacity>
                  )}
                </>
              )}

              <Text style={cs.group}>ME / CAR</Text>
              <TouchableOpacity style={s.reasonRow} onPress={() => { setCancelReason({ code: 'car', label: 'Car problem' }); setCancelStage('confirm'); }} activeOpacity={0.8}>
                <Text style={s.reasonTxt}>🚗 Car problem</Text>
              </TouchableOpacity>
              <TouchableOpacity style={s.reasonRow} onPress={() => { setCancelReason({ code: 'emergency', label: 'Emergency' }); setCancelStage('confirm'); }} activeOpacity={0.8}>
                <Text style={s.reasonTxt}>🚨 Emergency</Text>
              </TouchableOpacity>
              {['assigned', 'activated', 'en_route'].includes(status) && (
                <TouchableOpacity style={s.reasonRow} onPress={() => { setCancelReason({ code: 'late', label: "I can't make it on time" }); setCancelStage('confirm'); }} activeOpacity={0.8}>
                  <Text style={s.reasonTxt}>⏰ I can't make it on time</Text>
                </TouchableOpacity>
              )}

              <Text style={cs.group}>OTHER</Text>
              <TouchableOpacity style={s.reasonRow} onPress={() => { setCancelReason({ code: 'other', label: 'Other' }); setCancelStage('confirm'); }} activeOpacity={0.8}>
                <Text style={s.reasonTxt}>✎ Other…</Text>
              </TouchableOpacity>

              <TouchableOpacity style={cs.back} onPress={() => setCancelStage(null)} activeOpacity={0.7}>
                <Text style={cs.backTxt}>Back</Text>
              </TouchableOpacity>
            </>
          )}

          {cancelStage === 'confirm' && cancelReason && (
            <>
              <Text style={s.sheetTitle}>
                {cancelReason.code === 'no_show' ? 'Report no-show and close the trip?'
                 : booking.phase === 'driving' || booking.phase === 'at_stop' ? 'End the ride here?'
                 : 'Cancel this trip?'}
              </Text>
              <Text style={s.sheetSub}>
                Reason: {cancelReason.label}. Gozy ops will be told now
                {cancelReason.code === 'no_show' ? ' and 1 ride is charged to the passenger.'
                 : booking.phase === 'driving' || booking.phase === 'at_stop' ? '. The ride is billed up to here.'
                 : ' and will find another driver for the passenger.'}
              </Text>
              {cancelReason.code === 'other' && (
                <TextInput
                  style={cs.input}
                  placeholder="What happened? (optional)"
                  placeholderTextColor={T.muted}
                  value={cancelOther}
                  onChangeText={setCancelOther}
                  maxLength={200}
                  multiline
                />
              )}
              <SwipeButton
                label={cancelReason.code === 'no_show' ? 'Swipe to close trip' : booking.phase === 'driving' || booking.phase === 'at_stop' ? 'Swipe to end ride' : 'Swipe to cancel'}
                tone="danger"
                busy={handingBack}
                onComplete={() => { handleAbort(cancelReason.code, cancelOther); }}
              />
              <TouchableOpacity style={cs.back} onPress={() => setCancelStage('reasons')} activeOpacity={0.7}>
                <Text style={cs.backTxt}>Keep the trip</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

// Cancel-sheet reason codes (sent to the server as p_reason)
type CancelCode = 'no_show' | 'passenger_end' | 'car' | 'emergency' | 'late' | 'other';

const cs = StyleSheet.create({
  group:   { color: T.sub, fontSize: 10, fontWeight: '800', letterSpacing: 1, marginTop: 10, marginBottom: 6 },
  red:     { borderColor: T.error, backgroundColor: '#3A1414' },
  redTxt:  { color: '#F09090', fontWeight: '700' },
  dim:     { opacity: 0.45 },
  hint:    { color: T.sub, fontSize: 10, marginTop: 3 },
  back:    { alignItems: 'center', paddingVertical: 12 },
  backTxt: { color: T.sub, fontSize: 13, fontWeight: '600' },
  input:   { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 12, color: T.surface, fontSize: 14, minHeight: 64, marginBottom: 12, textAlignVertical: 'top' },
});

// ─── Build 25 layout: header · card slot · chat box · footer ───
const SLOT_H = 290;
const n = StyleSheet.create({
  body:        { flex: 1, paddingHorizontal: 12, paddingTop: 10, overflow: 'hidden' },
  linkRow:     { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sideLink:    { width: 96, paddingVertical: 8, minHeight: 34, justifyContent: 'center' },
  sideTxt:     { color: T.tealSoft, fontSize: 13, fontWeight: '700' },
  slot:        { height: SLOT_H, marginBottom: 10 },
  slotFill:    { flex: 1, minHeight: 120, marginBottom: 10, overflow: 'hidden' },
  smallBtn:    { paddingVertical: 9, marginBottom: 6 },
  compactCard: { marginTop: 10, marginBottom: 0, paddingVertical: 10 },
  timerWrap:   { height: 150 },
  compactCardBelow: { marginTop: 0, marginBottom: 10, paddingVertical: 8 },
  notes:       { backgroundColor: T.tealDeep, borderRadius: 10, paddingVertical: 6, paddingHorizontal: 10, marginTop: 8 },
  notesLbl:    { color: T.tealSoft, fontSize: 9, fontWeight: '800', letterSpacing: 1, marginBottom: 2 },
  notesTxt:    { color: T.surface, fontSize: 12, lineHeight: 16 },
  foot:        { paddingHorizontal: 12, paddingTop: 8, borderTopWidth: 1, borderTopColor: T.border, backgroundColor: '#0C1A1D' },
  cancelLink:  { alignItems: 'center', paddingVertical: 8, minHeight: 34 },
  cancelTxt:   { color: '#E07070', fontSize: 13, fontWeight: '600', textDecorationLine: 'underline' },
  bigBtn:      { backgroundColor: T.teal, borderRadius: 28, height: 56, alignItems: 'center', justifyContent: 'center' },
  bigBtnTxt:   { color: '#FFFFFF', fontSize: 16, fontWeight: '800' },
  summary:     { flex: 1, backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 14, alignItems: 'center', justifyContent: 'center', padding: 14 },
  summaryH:    { color: T.surface, fontSize: 20, fontWeight: '800', marginTop: 6 },
  summarySub:  { color: T.sub, fontSize: 12, textAlign: 'center', marginTop: 4, lineHeight: 18 },
  statRow:     { flexDirection: 'row', gap: 8, marginTop: 14, width: '100%' },
  statBox:     { flex: 1, backgroundColor: T.ink, borderRadius: 10, padding: 10, alignItems: 'center' },
  statVal:     { color: T.surface, fontSize: 22, fontWeight: '800' },
  statUnit:    { color: T.sub, fontSize: 10, marginTop: 2 },
});

const s = StyleSheet.create({
  container:    { flex: 1, backgroundColor: T.ink },
  centered:     { alignItems: 'center', justifyContent: 'center' },
  card:         { backgroundColor: T.card, borderRadius: 12, padding: 16, borderWidth: 1, borderColor: T.border, marginBottom: 12 },
  label:        { color: T.sub, fontSize: 12, fontWeight: '800', letterSpacing: 1.2, marginBottom: 6 },
  h1:           { fontSize: 26, fontWeight: '800', color: T.surface, marginBottom: 4 },
  h2:           { fontSize: 20, fontWeight: '800', color: T.surface, marginBottom: 4 },
  muted:        { color: T.sub, fontSize: 15 },

  btn:          { borderRadius: 14, paddingVertical: 20, alignItems: 'center', marginBottom: 10 },

  btnText:      { color: T.surface, fontSize: 17, fontWeight: '700', textAlign: 'center' },
  newStopBanner:{ backgroundColor: '#0A1C08', borderWidth: 1.5, borderColor: '#4CAF50', borderRadius: 10, padding: 12, flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  newStopIcon:  { fontSize: 18 },
  newStopText:  { color: T.tealSoft, fontSize: 13, fontWeight: '600', flex: 1 },

  // Reason sheet
  sheetDim:      { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet:         { backgroundColor: '#15272B', borderTopWidth: 1, borderTopColor: T.border, borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 16, paddingBottom: Platform.OS === 'ios' ? 28 : 20 },
  sheetTitle:    { color: T.surface, fontSize: 16, fontWeight: '700', marginBottom: 3 },
  sheetSub:      { color: T.muted, fontSize: 12, marginBottom: 12 },
  reasonRow:     { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 14, marginBottom: 8 },
  reasonTxt:     { color: '#D7E0E0', fontSize: 14 },
});
