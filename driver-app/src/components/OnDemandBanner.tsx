/**
 * components/OnDemandBanner.tsx — Gozy Driver App
 * T10: On-demand 90-second accept/decline banner.
 *
 * Completely self-contained modal — renders on top of everything.
 * Zero connection to any other screen.
 * Deleting this file breaks nothing else.
 *
 * Flow:
 *   Backend creates booking with booking_type='on_demand', status='assigned'
 *   → Realtime fires → this modal appears
 *   → Accept: status → 'activated', modal closes
 *   → Decline: status → 'reset', modal closes
 *   → 90s expires: status → 'reset', modal closes
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Modal, View, Text, TouchableOpacity,
  StyleSheet, Animated, Easing,
} from 'react-native';
import { supabase } from '../lib/supabase';

// ─── Brand tokens — amber theme for on-demand ─────────────────────────────────
const T = {
  bg:       '#140900',
  card:     '#1A1002',
  border:   '#3A2200',
  amber:    '#C68A3B',
  amberSoft:'#8A6030',
  surface:  '#FBFAF7',
  muted:    '#5C6F72',
  teal:     '#1F7A82',
  tealGlow: '#2EA0A8',
  error:    '#B23A3A',
};

const TIMEOUT_SECS = 90;

/** Format UTC ISO → Dubai time display e.g. "14:45" */
function fmtDubaiTime(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 4 * 60 * 60 * 1000);
  return `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`;
}

export type OnDemandRide = {
  id:              string;
  subscriberName:  string;
  pickupAddress:   string;
  destAddress:     string;
  estimatedMins:   number | null;
  scheduledFor:    string; // UTC ISO — displayed in Dubai time
};

type Props = {
  ride:    OnDemandRide | null;
  onClose: () => void;
};

// ─── Banner modal ─────────────────────────────────────────────────────────────
export default function OnDemandBanner({ ride, onClose }: Props) {
  const [secsLeft,    setSecsLeft]    = useState(TIMEOUT_SECS);
  const [responding,  setResponding]  = useState(false);
  const [expired,     setExpired]     = useState(false);
  const progressAnim = useRef(new Animated.Value(1)).current;
  const intervalRef  = useRef<ReturnType<typeof setInterval> | null>(null);
  const expiredRef   = useRef(false);

  // ── Start countdown when ride arrives ─────────────────────────────────────
  useEffect(() => {
    if (!ride) return;

    // Reset state for each new ride
    setSecsLeft(TIMEOUT_SECS);
    setResponding(false);
    setExpired(false);
    expiredRef.current = false;

    // Animate progress bar
    progressAnim.setValue(1);
    Animated.timing(progressAnim, {
      toValue:         0,
      duration:        TIMEOUT_SECS * 1000,
      easing:          Easing.linear,
      useNativeDriver: false,
    }).start();

    // Countdown
    intervalRef.current = setInterval(() => {
      setSecsLeft(prev => {
        if (prev <= 1) {
          clearInterval(intervalRef.current!);
          if (!expiredRef.current) {
            expiredRef.current = true;
            handleExpire();
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
      progressAnim.stopAnimation();
    };
  }, [ride?.id]);

  // ── Auto-close after expire screen shown ─────────────────────────────────
  useEffect(() => {
    if (!expired) return;
    const t = setTimeout(() => onClose(), 2500);
    return () => clearTimeout(t);
  }, [expired]);

  // ── Expire — no response ──────────────────────────────────────────────────
  const handleExpire = useCallback(async () => {
    if (!ride) return;
    setExpired(true);
    try {
      await supabase
        .from('bookings')
        .update({ status: 'reset' })
        .eq('id', ride.id);
    } catch (err) {
      console.error('OnDemand expire error:', err);
    }
  }, [ride]);

  // ── Accept ────────────────────────────────────────────────────────────────
  const handleAccept = useCallback(async () => {
    if (!ride || responding) return;
    if (intervalRef.current) clearInterval(intervalRef.current);
    expiredRef.current = true;
    setResponding(true);
    try {
      await supabase
        .from('bookings')
        .update({ status: 'activated' })
        .eq('id', ride.id);
      onClose();
    } catch (err) {
      console.error('OnDemand accept error:', err);
      setResponding(false);
    }
  }, [ride, responding, onClose]);

  // ── Decline ───────────────────────────────────────────────────────────────
  const handleDecline = useCallback(async () => {
    if (!ride || responding) return;
    if (intervalRef.current) clearInterval(intervalRef.current);
    expiredRef.current = true;
    setResponding(true);
    try {
      await supabase
        .from('bookings')
        .update({ status: 'reset' })
        .eq('id', ride.id);
      onClose();
    } catch (err) {
      console.error('OnDemand decline error:', err);
      setResponding(false);
    }
  }, [ride, responding, onClose]);

  if (!ride) return null;

  // ── Timer color ───────────────────────────────────────────────────────────
  const timerColor =
    secsLeft <= 15 ? T.error :
    secsLeft <= 30 ? T.amber :
    T.tealGlow;

  const mins = Math.floor(secsLeft / 60);
  const secs = secsLeft % 60;
  const timerDisplay = `${mins}:${String(secs).padStart(2, '0')}`;

  return (
    <Modal
      visible={!!ride}
      animationType="slide"
      transparent={false}
      statusBarTranslucent
    >
      <View style={s.screen}>

        {/* ── EXPIRED STATE ─────────────────────────────────── */}
        {expired ? (
          <View style={s.expiredWrap}>
            <View style={s.expiredIcon}>
              <Text style={s.expiredIconText}>✕</Text>
            </View>
            <Text style={s.expiredTitle}>Time expired</Text>
            <Text style={s.expiredSub}>
              No response in 90 seconds.{'\n'}Ops will assign another driver.
            </Text>
          </View>
        ) : (

          /* ── ACTIVE STATE ────────────────────────────────── */
          <View style={s.content}>

            {/* Badge */}
            <Text style={s.badge}>⚡ ON-DEMAND RIDE</Text>

            {/* Subscriber name */}
            <Text style={s.name}>{ride.subscriberName.split(' ')[0]}</Text>

            {/* Route */}
            <Text style={s.route}>
              {ride.pickupAddress}{'\n'}→ {ride.destAddress}
            </Text>

            {/* Pickup time — prominent */}
            <View style={s.pickupTimeWrap}>
              <Text style={s.pickupTimeLabel}>PICKUP AT</Text>
              <Text style={s.pickupTimeValue}>{fmtDubaiTime(ride.scheduledFor)}</Text>
            </View>

            {/* Meta row */}
            <View style={s.metaRow}>
              {ride.estimatedMins && (
                <Text style={s.metaItem}>~{ride.estimatedMins} min ride</Text>
              )}
              <Text style={[s.metaItem, { color: T.muted }]}>respond now</Text>
            </View>

            {/* Timer */}
            <View style={s.timerWrap}>
              <Text style={[s.timer, { color: timerColor }]}>
                {timerDisplay}
              </Text>
              <Text style={[s.timerLabel, { color: timerColor }]}>
                TO RESPOND
              </Text>
            </View>

            {/* Progress bar */}
            <View style={s.progressTrack}>
              <Animated.View
                style={[
                  s.progressFill,
                  {
                    width: progressAnim.interpolate({
                      inputRange:  [0, 1],
                      outputRange: ['0%', '100%'],
                    }),
                    backgroundColor: timerColor,
                  },
                ]}
              />
            </View>

            {/* Accept button */}
            <TouchableOpacity
              style={[s.acceptBtn, responding && s.btnDisabled]}
              onPress={handleAccept}
              disabled={responding}
              activeOpacity={0.85}
            >
              <Text style={s.acceptBtnText}>
                {responding ? 'Confirming...' : 'Accept ride'}
              </Text>
            </TouchableOpacity>

            {/* Decline */}
            <TouchableOpacity
              onPress={handleDecline}
              disabled={responding}
              activeOpacity={0.7}
              style={s.declineBtn}
            >
              <Text style={s.declineBtnText}>Can't do it</Text>
            </TouchableOpacity>

          </View>
        )}
      </View>
    </Modal>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  screen:         { flex: 1, backgroundColor: T.bg },
  content:        { flex: 1, padding: 24, paddingTop: 60, justifyContent: 'center' },

  badge:          { fontSize: 11, fontFamily: 'monospace', letterSpacing: 1.2, color: T.amber, marginBottom: 16 },
  name:           { fontSize: 32, fontWeight: '700', color: T.surface, marginBottom: 6 },
  route:          { fontSize: 14, fontFamily: 'monospace', color: '#A6B4B6', lineHeight: 22, marginBottom: 14 },

  metaRow:        { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: T.card, borderWidth: 1, borderColor: T.amber + '22', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8, marginBottom: 28 },
  metaItem:       { fontSize: 11, fontFamily: 'monospace', color: T.amber },

  pickupTimeWrap: { backgroundColor: T.card, borderWidth: 1, borderColor: T.amber + '55', borderRadius: 10, paddingHorizontal: 16, paddingVertical: 10, marginBottom: 12, alignItems: 'center' },
  pickupTimeLabel:{ fontSize: 9, fontFamily: 'monospace', letterSpacing: 1.5, color: T.amber, opacity: 0.7, marginBottom: 2 },
  pickupTimeValue:{ fontSize: 36, fontWeight: '700', fontFamily: 'monospace', color: T.amber, letterSpacing: -1 },

  timerWrap:      { alignItems: 'center', marginBottom: 16 },
  timer:          { fontSize: 64, fontWeight: '700', fontFamily: 'monospace', letterSpacing: -2, lineHeight: 68 },
  timerLabel:     { fontSize: 9, fontFamily: 'monospace', letterSpacing: 1.5, marginTop: 4, opacity: 0.7 },

  progressTrack:  { height: 4, backgroundColor: '#3A2200', borderRadius: 2, marginBottom: 28, overflow: 'hidden' },
  progressFill:   { height: '100%', borderRadius: 2 },

  acceptBtn:      { backgroundColor: T.teal, borderRadius: 12, padding: 16, alignItems: 'center', marginBottom: 10 },
  acceptBtnText:  { fontSize: 16, fontWeight: '700', color: T.surface },
  btnDisabled:    { opacity: 0.5 },

  declineBtn:     { padding: 12, alignItems: 'center' },
  declineBtnText: { fontSize: 12, fontFamily: 'monospace', color: T.muted, letterSpacing: 0.3 },

  // Expired
  expiredWrap:    { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 12 },
  expiredIcon:    { width: 56, height: 56, borderRadius: 28, backgroundColor: '#1A0808', borderWidth: 1, borderColor: T.error + '44', alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  expiredIconText:{ fontSize: 22, color: T.error, fontWeight: '700' },
  expiredTitle:   { fontSize: 20, fontWeight: '700', color: T.surface },
  expiredSub:     { fontSize: 13, fontFamily: 'monospace', color: T.muted, textAlign: 'center', lineHeight: 20 },
});
