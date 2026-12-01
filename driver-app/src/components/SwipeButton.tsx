// SwipeButton — one swipe-to-confirm bar used for every trip step (Build 25).
//
// Why swipe: drivers tap by mistake; a swipe needs intent, so no "Are you sure?"
// pop-ups. Built with core React Native only (PanResponder + Animated) — no new
// native dependency, no rebuild risk.
//
// Behaviour
//  • Drag the knob to the right. Past 80 % of the track → onComplete() fires once,
//    short vibration, knob stays at the end while `busy` is true.
//  • Released early → knob springs back, nothing fires.
//  • `disabled` → greyed, no gesture.
//  • `busy` → knob parked at the end, label "…", gesture blocked (prevents double RPC).
//    IMPORTANT: the parent must set busy=true synchronously inside onComplete, then
//    busy=false when the server call resolves (success or failure) — that resets the knob.
//  • Vertical drags are left to the parent ScrollView (we only claim horizontal moves).

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  LayoutChangeEvent,
  PanResponder,
  StyleSheet,
  Text,
  Vibration,
  View,
} from 'react-native';
import { Colors } from '../theme/tokens';

export type SwipeTone = 'go' | 'step' | 'danger';

interface SwipeButtonProps {
  label: string;
  onComplete: () => void;
  tone?: SwipeTone;         // go = green (default), step = teal, danger = red
  icon?: string;            // knob glyph, default '›'
  disabled?: boolean;
  busy?: boolean;           // RPC in flight — lock the bar
  height?: number;          // default 56
}

const TONE_BG: Record<SwipeTone, string> = {
  go:     '#22B14C',
  step:   Colors.teal,
  danger: Colors.error,
};

const KNOB_PAD = 5;
const COMPLETE_RATIO = 0.8;

export default function SwipeButton({
  label,
  onComplete,
  tone = 'go',
  icon = '›',
  disabled = false,
  busy = false,
  height = 56,
}: SwipeButtonProps) {
  const knob = height - KNOB_PAD * 2;
  const [trackW, setTrackW] = useState(0);
  const maxX = Math.max(0, trackW - knob - KNOB_PAD * 2);

  const x = useRef(new Animated.Value(0)).current;
  const firedRef = useRef(false);
  const maxXRef = useRef(0);
  const lockedRef = useRef(disabled || busy);
  const onCompleteRef = useRef(onComplete);
  const busyRef = useRef(busy);
  const safetyRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { maxXRef.current = maxX; }, [maxX]);
  useEffect(() => { lockedRef.current = disabled || busy; }, [disabled, busy]);
  useEffect(() => { onCompleteRef.current = onComplete; }, [onComplete]);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  useEffect(() => () => { if (safetyRef.current) clearTimeout(safetyRef.current); }, []);

  // Safety: if the parent never flips `busy` (sync handler / early return), re-arm after 1.5 s.
  const armSafety = () => {
    if (safetyRef.current) clearTimeout(safetyRef.current);
    safetyRef.current = setTimeout(() => {
      safetyRef.current = null;
      if (!busyRef.current && firedRef.current) {
        firedRef.current = false;
        Animated.spring(x, { toValue: 0, useNativeDriver: true, bounciness: 6 }).start();
      }
    }, 1500);
  };

  // When the parent clears `busy` (RPC done, or failed), reset the knob.
  useEffect(() => {
    if (!busy) {
      firedRef.current = false;
      Animated.spring(x, { toValue: 0, useNativeDriver: true, bounciness: 6 }).start();
    }
  }, [busy, x]);

  const armSafetyRef = useRef(armSafety);
  useEffect(() => { armSafetyRef.current = armSafety; });

  // Built ONCE (empty deps): a re-created responder mid-gesture would lose its
  // start point and could fire from an unfinished swipe. Callbacks go through refs.
  const pan = useMemo(() => PanResponder.create({
    // Start on the move test only, so a vertical drag that begins on the knob still scrolls the page.
    onStartShouldSetPanResponder: () => false,
    // Claim only clearly-horizontal moves so a ScrollView above can still scroll.
    onMoveShouldSetPanResponder: (_, g) =>
      !lockedRef.current && !firedRef.current && Math.abs(g.dx) > 6 && Math.abs(g.dx) > Math.abs(g.dy) * 1.5,
    onPanResponderMove: (_, g) => {
      if (lockedRef.current || firedRef.current) return;
      const nx = Math.min(Math.max(0, g.dx), maxXRef.current);
      x.setValue(nx);
    },
    onPanResponderRelease: (_, g) => {
      if (lockedRef.current || firedRef.current) return;
      const m = maxXRef.current;
      if (m > 0 && g.dx >= m * COMPLETE_RATIO) {
        firedRef.current = true;
        Animated.timing(x, { toValue: m, duration: 120, useNativeDriver: true }).start();
        Vibration.vibrate(30);
        onCompleteRef.current();
        armSafetyRef.current();
      } else {
        Animated.spring(x, { toValue: 0, useNativeDriver: true, bounciness: 6 }).start();
      }
    },
    onPanResponderTerminate: () => {
      if (firedRef.current) return;
      Animated.spring(x, { toValue: 0, useNativeDriver: true, bounciness: 6 }).start();
    },
    onPanResponderTerminationRequest: () => false,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);

  const onLayout = (e: LayoutChangeEvent) => setTrackW(e.nativeEvent.layout.width);

  // Label fades out as the knob travels (memoised: the parent re-renders every poll).
  const labelOpacity = useMemo(
    () => (maxX > 0
      ? x.interpolate({ inputRange: [0, maxX * 0.6], outputRange: [1, 0], extrapolate: 'clamp' })
      : 1),
    [x, maxX],
  );

  const bg = TONE_BG[tone];
  const dim = disabled ? 0.35 : 1;

  return (
    <View
      onLayout={onLayout}
      style={[styles.track, { height, borderRadius: height / 2, backgroundColor: bg, opacity: dim }]}
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled || busy }}
      accessibilityLabel={label}
      accessibilityHint="Swipe right to confirm"
      accessibilityActions={[{ name: 'activate' }]}
      onAccessibilityAction={() => { if (!lockedRef.current && !firedRef.current) { firedRef.current = true; onCompleteRef.current(); armSafety(); } }}
    >
      <Animated.Text
        style={[styles.label, { opacity: busy ? 1 : labelOpacity, paddingLeft: knob }]}
        numberOfLines={1}
      >
        {busy ? '…' : label}
      </Animated.Text>

      <Animated.View
        {...(disabled || busy ? {} : pan.panHandlers)}
        style={[
          styles.knob,
          { width: knob, height: knob, borderRadius: knob / 2, left: KNOB_PAD, top: KNOB_PAD },
          { transform: [{ translateX: busy ? maxX : x }] },
        ]}
      >
        <Text style={[styles.knobIcon, { color: bg }]}>{icon}</Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    width: '100%',
    justifyContent: 'center',
  },
  label: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800',
    textAlign: 'center',
    letterSpacing: 0.2,
  },
  knob: {
    position: 'absolute',
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  knobIcon: {
    fontSize: 24,
    fontWeight: '800',
    marginTop: -2,
  },
});
