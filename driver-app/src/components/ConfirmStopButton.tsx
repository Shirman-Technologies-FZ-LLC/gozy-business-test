import { useEffect, useRef } from 'react';
import { Animated, TouchableOpacity, Text, StyleSheet, Vibration } from 'react-native';
import { Colors } from '@/theme/tokens';

interface ConfirmStopButtonProps {
  address: string;
  onConfirm: () => void;
  loading?: boolean;
}

export default function ConfirmStopButton({ address, onConfirm, loading }: ConfirmStopButtonProps) {
  // Three pulsing rings
  const ring1 = useRef(new Animated.Value(0)).current;
  const ring2 = useRef(new Animated.Value(0)).current;
  const ring3 = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    // Vibrate when button appears
    Vibration.vibrate([0, 300, 100, 300, 100, 300]);

    // Staggered pulse animation for 3 rings
    function pulse(anim: Animated.Value, delay: number) {
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(anim, { toValue: 1, duration: 1200, useNativeDriver: true }),
          Animated.timing(anim, { toValue: 0, duration: 600, useNativeDriver: true }),
        ]),
      ).start();
    }

    pulse(ring1, 0);
    pulse(ring2, 400);
    pulse(ring3, 800);
  }, []);

  const ringStyle = (anim: Animated.Value) => ({
    position: 'absolute' as const,
    width: 140,
    height: 140,
    borderRadius: 70,
    borderWidth: 2,
    borderColor: Colors.warning,
    opacity: anim.interpolate({ inputRange: [0, 1], outputRange: [0.6, 0] }),
    transform: [{ scale: anim.interpolate({ inputRange: [0, 1], outputRange: [1, 1.6] }) }],
  });

  return (
    <TouchableOpacity
      style={styles.wrapper}
      onPress={onConfirm}
      disabled={loading}
      activeOpacity={0.85}
    >
      {/* Pulsing rings */}
      <Animated.View style={ringStyle(ring1)} />
      <Animated.View style={ringStyle(ring2)} />
      <Animated.View style={ringStyle(ring3)} />

      {/* Main button */}
      <Animated.View style={styles.button}>
        <Text style={styles.icon}>📍</Text>
        <Text style={styles.label}>CONFIRM</Text>
        <Text style={styles.label}>STOP</Text>
      </Animated.View>

      {/* Address below button */}
      <Text style={styles.address} numberOfLines={2}>{address}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  wrapper:  { alignItems: 'center', paddingVertical: 24 },
  button:   {
    width: 140, height: 140, borderRadius: 70,
    backgroundColor: Colors.warning,
    alignItems: 'center', justifyContent: 'center',
    shadowColor: Colors.warning, shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.5, shadowRadius: 20,
    elevation: 10,
  },
  icon:     { fontSize: 28, marginBottom: 4 },
  label:    { color: Colors.ink, fontSize: 13, fontWeight: '800', fontFamily: 'monospace', letterSpacing: 1, lineHeight: 16 },
  address:  { color: Colors.mutedSoft, fontSize: 12, marginTop: 16, textAlign: 'center', maxWidth: 260, lineHeight: 18 },
});
