import { useEffect, useState, useRef } from 'react';
import { View, Text, StyleSheet, Animated, Vibration } from 'react-native';
import { Colors, TimerBg } from '@/theme/tokens';

export type TimerPhase = 'free' | 'charged' | 'warning';

interface WaitTimerProps {
  arrivedAt: string;          // ISO timestamp when driver arrived
  freeMinutes: number;        // minutes before charging starts
  chargedMinutes: number;     // minutes of charging before warning
  onPhaseChange?: (phase: TimerPhase) => void;
  onExpire?: () => void;
}

function pad(n: number): string {
  return n.toString().padStart(2, '0');
}

function formatCountdown(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${pad(m)}:${pad(s)}`;
}

export default function WaitTimer({
  arrivedAt,
  freeMinutes,
  chargedMinutes,
  onPhaseChange,
  onExpire,
}: WaitTimerProps) {
  const freeSeconds    = freeMinutes * 60;
  const chargedSeconds = chargedMinutes * 60;
  const totalSeconds   = freeSeconds + chargedSeconds + 60; // +60 for warning

  const [elapsed, setElapsed]   = useState(0);
  const [phase, setPhase]       = useState<TimerPhase>('free');
  const pulseAnim               = useRef(new Animated.Value(1)).current;
  const prevPhase               = useRef<TimerPhase>('free');

  // Calculate elapsed from arrivedAt timestamp
  useEffect(() => {
    const initialElapsed = Math.floor(
      (Date.now() - new Date(arrivedAt).getTime()) / 1000,
    );
    setElapsed(Math.max(0, initialElapsed));

    const interval = setInterval(() => {
      setElapsed((prev) => {
        const next = prev + 1;
        if (next >= totalSeconds) {
          clearInterval(interval);
          onExpire?.();
        }
        return next;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [arrivedAt]);

  // Phase transitions
  useEffect(() => {
    let newPhase: TimerPhase = 'free';
    if (elapsed >= freeSeconds + chargedSeconds) newPhase = 'warning';
    else if (elapsed >= freeSeconds) newPhase = 'charged';

    if (newPhase !== prevPhase.current) {
      prevPhase.current = newPhase;
      setPhase(newPhase);
      onPhaseChange?.(newPhase);
      if (newPhase === 'warning') {
        Vibration.vibrate([0, 400, 200, 400, 200, 400]);
      } else if (newPhase === 'charged') {
        Vibration.vibrate([0, 300, 100, 300]);
      }
    }
  }, [elapsed, freeSeconds, chargedSeconds]);

  // Pulse animation for warning
  useEffect(() => {
    if (phase === 'warning') {
      Animated.loop(
        Animated.sequence([
          Animated.timing(pulseAnim, { toValue: 1.03, duration: 500, useNativeDriver: true }),
          Animated.timing(pulseAnim, { toValue: 1, duration: 500, useNativeDriver: true }),
        ]),
      ).start();
    } else {
      pulseAnim.stopAnimation();
      pulseAnim.setValue(1);
    }
  }, [phase]);

  const remaining = Math.max(0, totalSeconds - elapsed);
  const progress  = Math.min(1, elapsed / totalSeconds);

  const bgColor     = phase === 'free' ? TimerBg.free : phase === 'charged' ? TimerBg.charged : TimerBg.warning;
  const color       = phase === 'free' ? Colors.success : phase === 'charged' ? Colors.warning : Colors.error;
  const borderColor = color + '33';

  const phaseLabel = phase === 'free'
    ? 'FREE WAIT WINDOW'
    : phase === 'charged'
    ? '0.5 RIDES CHARGED'
    : 'RELEASE IN';

  return (
    <Animated.View style={[
      styles.container,
      { backgroundColor: bgColor, borderColor, transform: [{ scale: pulseAnim }] },
    ]}>
      <Text style={[styles.phaseLabel, { color: color + 'AA' }]}>{phaseLabel}</Text>
      <Text style={[styles.countdown, { color }]}>{formatCountdown(remaining)}</Text>
      <View style={styles.progressBar}>
        <View style={[styles.progressFill, { width: `${progress * 100}%`, backgroundColor: color }]} />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container:    { borderRadius: 16, padding: 24, alignItems: 'center', borderWidth: 1, marginVertical: 6 },
  phaseLabel:   { fontSize: 10, fontFamily: 'monospace', letterSpacing: 1.5, textTransform: 'uppercase', marginBottom: 8 },
  countdown:    { fontSize: 64, fontWeight: '700', fontFamily: 'monospace', letterSpacing: -2 },
  progressBar:  { height: 3, width: '100%', backgroundColor: '#ffffff11', borderRadius: 2, marginTop: 16, overflow: 'hidden' },
  progressFill: { height: '100%', borderRadius: 2 },
});
