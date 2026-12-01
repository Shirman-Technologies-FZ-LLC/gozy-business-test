/**
 * flag-confirm.tsx — Gozy Driver App · Flag Conflict Confirm
 *
 * LOCKED RULES:
 * - Works for single ride (from future-ride tap) and multiple (from select mode)
 * - Urgency fetched from DB (not URL params — those get URL-mangled)
 * - Same-day → red urgent banner
 * - Tomorrow → amber banner
 * - 2+ days → no banner
 * - All state resets on every new bookingIds (fixes Expo Router component reuse)
 * - Done screen shows reason + manual "Back to Schedule" button (no auto-navigate)
 */

import { useState, useEffect } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity,
  StyleSheet, ActivityIndicator,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { supabase } from '../../src/lib/supabase';
import { getDriverId, fetchMyTrips } from '../../src/lib/api';

// App urgency → the backend's enum (normal | high | urgent).
function urgencyForBackend(u: string): string {
  if (u === 'urgent_same_day') return 'urgent';
  if (u === 'urgent_tomorrow') return 'high';
  return 'normal';
}

const T = {
  ink:      '#0E1F22', card:     '#112228', border:   '#1A3035',
  teal:     '#1F7A82', tealGlow: '#2EA0A8', tealSoft: '#7AC8CF',
  surface:  '#FBFAF7', muted:    '#5C6F72', success:  '#2A8A5F',
  warning:  '#C68A3B', error:    '#B23A3A',
};

const REASONS = [
  'Personal appointment',
  'Vehicle maintenance',
  'Family emergency',
  'Other',
];

type Urgency = 'urgent_same_day' | 'urgent_tomorrow' | 'normal';

function toDubai(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 4 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}

// Dubai (UTC+4) day keys — must match toDubai(), independent of the phone's timezone.
function todayKey(): string {
  const d = new Date(Date.now() + 4 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}

function tomorrowKey(): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000 + 4 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}

function getUrgency(iso: string): Urgency {
  const day = toDubai(iso);
  if (day === todayKey())    return 'urgent_same_day';
  if (day === tomorrowKey()) return 'urgent_tomorrow';
  return 'normal';
}

function worstUrgency(isos: string[]): Urgency {
  const all = isos.map(getUrgency);
  if (all.includes('urgent_same_day'))  return 'urgent_same_day';
  if (all.includes('urgent_tomorrow'))  return 'urgent_tomorrow';
  return 'normal';
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-AE', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-AE', { weekday: 'short', day: 'numeric', month: 'short' });
}

function firstName(name?: string): string {
  return name?.split(' ')[0] || 'Passenger';
}

function pickupArea(wp: any[] | null): string {
  if (!wp?.length) return '—';
  const o = wp.find((w: any) => w.type === 'origin') ?? wp[0];
  return o?.address?.split(',')[0]?.trim() || '—';
}

function dropArea(wp: any[] | null): string {
  if (!wp?.length) return '—';
  const d = [...wp].reverse().find((w: any) => w.type === 'destination') ?? wp[wp.length-1];
  return d?.address?.split(',')[0]?.trim() || '—';
}

// ─── Main screen ──────────────────────────────────────────────────────────────
export default function FlagConfirmScreen() {
  const { bookingIds, driverId } =
    useLocalSearchParams<{ bookingIds: string; driverId: string }>();

  const ids = bookingIds?.split(',').filter(Boolean) ?? [];

  const [loading,    setLoading]    = useState(true);
  const [rides,      setRides]      = useState<any[]>([]);
  const [urgency,    setUrgency]    = useState<Urgency>('normal');
  const [reason,     setReason]     = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [done,       setDone]       = useState(false);
  const [error,      setError]      = useState('');

  // Reset ALL state every time bookingIds changes.
  // Critical: Expo Router reuses component instances, so without this reset,
  // done=true from a previous flag would show immediately on next use.
  useEffect(() => {
    setLoading(true);
    setRides([]);
    setUrgency('normal');
    setReason(null);
    setSubmitting(false);
    setDone(false);
    setError('');

    if (!ids.length) { router.back(); return; }
    fetchRides();
  }, [bookingIds]);

  async function fetchRides() {
    try {
      const dId = driverId || (await getDriverId()) || '';
      const trips = (dId ? await fetchMyTrips(dId) : []) ?? [];   // Build 32: null = read failed
      // Preserve original order; keep only the flagged ids.
      const sorted = ids
        .map(id => (trips as any[]).find((r: any) => r.id === id))
        .filter(Boolean);

      setRides(sorted);

      // Urgency from the trips' real times (not URL params).
      const sfos = sorted.map((r: any) => r.scheduled_for).filter(Boolean);
      setUrgency(worstUrgency(sfos));
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirm() {
    if (submitting || rides.length === 0) return;
    setError('');
    setSubmitting(true);
    try {
      const dId = driverId || (await getDriverId());
      if (!dId) { setError('Please sign in again.'); return; }

      const bookingIdsArr = rides.map((r: any) => r.id).slice(0, 50);   // backend cap = 50
      const { data, error: rpcErr } = await supabase.rpc('flag_conflict', {
        p_driver_id:   dId,
        p_booking_ids: bookingIdsArr,
        p_reason:      reason ?? null,
        p_urgency:     urgencyForBackend(urgency),
      });

      if (rpcErr) { setError('Something went wrong. Please try again.'); return; }
      if (data === 'forbidden') { await supabase.auth.signOut(); return; }
      // 'flagged' and 'already_flagged' are both success. 'none_flagged'/'too_many' → tell the driver.
      if (data === 'none_flagged') { setError('These trips can’t be flagged.'); return; }
      if (data === 'too_many')     { setError('Too many trips selected at once.'); return; }

      setDone(true);
    } finally {
      setSubmitting(false);
    }
  }

  // ── Done screen ──────────────────────────────────────────────
  if (done) {
    return (
      <View style={s.screen}>
        <View style={s.doneWrap}>
          <View style={s.doneIcon}>
            <Text style={s.doneIconTxt}>✓</Text>
          </View>
          <Text style={s.doneTitle}>Ops notified</Text>
          <Text style={s.doneSub}>
            {ids.length === 1
              ? 'A backup driver will be arranged.'
              : `Backup drivers will be arranged for ${ids.length} rides.`}
          </Text>
          {reason && (
            <View style={s.doneReasonBox}>
              <Text style={s.doneReasonLabel}>REASON SUBMITTED</Text>
              <Text style={s.doneReasonTxt}>{reason}</Text>
            </View>
          )}
          <TouchableOpacity
            style={s.doneBtn}
            onPress={() => router.navigate('/(tabs)/today')}
            activeOpacity={0.8}
          >
            <Text style={s.doneBtnTxt}>Back to Schedule</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // ── Form screen ──────────────────────────────────────────────
  return (
    <View style={s.screen}>

      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn}>
          <Text style={s.backArrow}>←</Text>
          <Text style={s.backTxt}>Back</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        style={s.body}
        contentContainerStyle={s.bodyContent}
        showsVerticalScrollIndicator={false}
      >
        <Text style={s.title}>
          {ids.length === 1 ? "Can't do this ride?" : `Can't do these ${ids.length} rides?`}
        </Text>

        {/* Urgency banners */}
        {urgency === 'urgent_same_day' && (
          <View style={[s.banner, s.bannerRed]}>
            <Text style={[s.bannerTitle, { color: '#E07070' }]}>Same-day — urgent</Text>
            <Text style={[s.bannerSub, { color: '#E07070' }]}>
              This is a same-day conflict. Ops will be alerted immediately to find a replacement.
            </Text>
          </View>
        )}
        {urgency === 'urgent_tomorrow' && (
          <View style={[s.banner, s.bannerAmber]}>
            <Text style={[s.bannerTitle, { color: T.warning }]}>Short notice — tomorrow</Text>
            <Text style={[s.bannerSub, { color: T.warning }]}>
              Ops will be notified as a priority.
            </Text>
          </View>
        )}

        {/* Rides list */}
        {loading ? (
          <ActivityIndicator color={T.teal} style={{ marginVertical: 20 }} />
        ) : rides.map((ride: any, idx: number) => (
          <View
            key={ride.id}
            style={[s.rideRow, idx === rides.length - 1 && { borderBottomWidth: 0 }]}
          >
            <View style={s.rideRowDot} />
            <View style={s.rideRowInfo}>
              <Text style={s.rideRowName}>{firstName(ride.customer_first_name)}</Text>
              <Text style={s.rideRowMeta}>
                {fmtDate(ride.scheduled_for)} · {fmtTime(ride.scheduled_for)}
              </Text>
              <Text style={s.rideRowRoute}>
                {pickupArea(ride.waypoints)} → {dropArea(ride.waypoints)}
              </Text>
            </View>
          </View>
        ))}

        {/* Reason picker */}
        <View style={s.reasonBox}>
          <Text style={s.reasonLabel}>REASON (OPTIONAL)</Text>
          {REASONS.map(r => (
            <TouchableOpacity
              key={r}
              style={[s.reasonOpt, reason === r && s.reasonOptSel]}
              onPress={() => setReason(prev => prev === r ? null : r)}
              activeOpacity={0.8}
            >
              <Text style={[s.reasonOptTxt, reason === r && s.reasonOptTxtSel]}>{r}</Text>
              {reason === r && <Text style={s.reasonCheck}>✓</Text>}
            </TouchableOpacity>
          ))}
        </View>

        {/* Error */}
        {!!error && <Text style={s.errorTxt}>{error}</Text>}

        {/* Confirm */}
        <TouchableOpacity
          style={[s.confirmBtn, submitting && s.confirmBtnOff]}
          onPress={handleConfirm}
          disabled={submitting}
          activeOpacity={0.8}
        >
          {submitting
            ? <ActivityIndicator color={T.surface} size="small" />
            : <Text style={s.confirmBtnTxt}>Confirm — notify ops</Text>
          }
        </TouchableOpacity>

        {/* Cancel */}
        <TouchableOpacity
          style={s.cancelBtn}
          onPress={() => router.back()}
          activeOpacity={0.8}
        >
          <Text style={s.cancelBtnTxt}>
            Cancel — keep {ids.length === 1 ? 'this ride' : 'these rides'}
          </Text>
        </TouchableOpacity>

        <View style={{ height: 32 }} />
      </ScrollView>
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  screen:    { flex: 1, backgroundColor: T.ink },

  header:    { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 6 },
  backBtn:   { flexDirection: 'row', alignItems: 'center', gap: 6 },
  backArrow: { fontSize: 18, color: T.tealGlow },
  backTxt:   { fontSize: 13, color: T.tealGlow },

  body:      { flex: 1 },
  bodyContent:{ padding: 16 },

  title:     { fontSize: 18, fontWeight: '700', color: T.surface, marginBottom: 16 },

  banner:      { borderRadius: 10, padding: 12, marginBottom: 14, borderWidth: 1 },
  bannerRed:   { backgroundColor: '#1A0808', borderColor: '#B23A3A44' },
  bannerAmber: { backgroundColor: '#1A1208', borderColor: '#C68A3B44' },
  bannerTitle: { fontSize: 12, fontWeight: '700', marginBottom: 3 },
  bannerSub:   { fontSize: 11, fontFamily: 'monospace', opacity: 0.85, lineHeight: 17 },

  rideRow:     { flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: T.border },
  rideRowDot:  { width: 7, height: 7, borderRadius: 4, backgroundColor: T.error, marginTop: 6, flexShrink: 0 },
  rideRowInfo: { flex: 1 },
  rideRowName: { fontSize: 15, fontWeight: '700', color: T.surface, marginBottom: 2 },
  rideRowMeta: { fontSize: 11, fontFamily: 'monospace', color: T.tealGlow, marginBottom: 2 },
  rideRowRoute:{ fontSize: 11, fontFamily: 'monospace', color: T.muted },

  reasonBox:       { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 14, marginTop: 16, marginBottom: 14 },
  reasonLabel:     { fontSize: 9, fontFamily: 'monospace', letterSpacing: 1, color: T.muted, marginBottom: 12 },
  reasonOpt:       { paddingVertical: 11, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: T.border, marginBottom: 6, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  reasonOptSel:    { borderColor: T.error, backgroundColor: '#1A0A0A' },
  reasonOptTxt:    { fontSize: 14, fontFamily: 'monospace', color: T.surface },
  reasonOptTxtSel: { color: '#E07070' },
  reasonCheck:     { fontSize: 13, color: '#E07070', fontWeight: '700' },

  errorTxt:    { fontSize: 12, color: T.error, textAlign: 'center', marginBottom: 10, fontFamily: 'monospace' },

  confirmBtn:    { backgroundColor: T.error, borderRadius: 10, padding: 15, alignItems: 'center', marginBottom: 8 },
  confirmBtnOff: { opacity: 0.5 },
  confirmBtnTxt: { fontSize: 15, fontWeight: '700', color: T.surface },

  cancelBtn:    { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 13, alignItems: 'center' },
  cancelBtnTxt: { fontSize: 13, color: T.muted },

  // Done state
  doneWrap:        { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 14, paddingHorizontal: 32 },
  doneIcon:        { width: 60, height: 60, borderRadius: 30, backgroundColor: '#0F3A30', alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  doneIconTxt:     { fontSize: 26, color: T.success },
  doneTitle:       { fontSize: 22, fontWeight: '700', color: T.surface },
  doneSub:         { fontSize: 14, color: T.muted, fontFamily: 'monospace', textAlign: 'center' },
  doneReasonBox:   { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 14, alignItems: 'center', width: '100%' },
  doneReasonLabel: { fontSize: 9, fontFamily: 'monospace', letterSpacing: 1, color: T.muted, marginBottom: 5 },
  doneReasonTxt:   { fontSize: 15, fontWeight: '600', color: T.surface },
  doneBtn:         { backgroundColor: T.teal, borderRadius: 10, paddingVertical: 14, paddingHorizontal: 36, marginTop: 4 },
  doneBtnTxt:      { fontSize: 15, fontWeight: '700', color: T.surface },
});
