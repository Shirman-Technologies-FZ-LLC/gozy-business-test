// TimerBox — timer A for the trip page card slot (Build 25).
//
//   ┌──────────────────────┐
//   │        04:12         │   big number
//   │     Free waiting     │   one line
//   └──────────────────────┘
//
// Backend owns the clock: `minutesNow` + `band` come from my_trip_detail and are
// refreshed by the 5 s poll. We tick seconds LOCALLY between polls purely for
// smoothness, re-anchoring whenever the backend minute changes (same approach as
// the current WaitTimer). No charging threshold is ever computed in the app.
//
// band  'free'    → green   "Free waiting" / "Free stop"
//       'charged' → orange  "Charged waiting" / "Charged stop"
//       'warning' → red     "No-show — cancel" (pickup) / "Stop time over — Cancel › End here" (stop):
//                            the 20-min point; the Cancel sheet does the action.
//
// Early arrival (pickup only): free time starts at the BOOKING time, not at arrival
// (arrive 16:50 for 17:00 → free until 17:10). While now < scheduledFor the box is
// grey and counts DOWN to the booking time: "Pickup at 17:00 · starts in 09:30".
// Display only — the backend decides when the real count begins.

import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Colors } from '../theme/tokens';

export type TimerBand = 'free' | 'charged' | 'warning';
export type TimerKind = 'pickup' | 'stop';

interface TimerBoxProps {
  kind: TimerKind;
  band: TimerBand | null | undefined;
  minutesNow: number | null | undefined;
  scheduledFor?: string | null;   // ISO; used only for the early-arrival countdown (pickup)
}

const DUBAI_MS = 4 * 60 * 60 * 1000;
function dubaiHHMM(ms: number): string {
  const d = new Date(ms + DUBAI_MS);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export default function TimerBox({ kind, band, minutesNow, scheduledFor }: TimerBoxProps) {
  const safeBand: TimerBand = band === 'charged' || band === 'warning' ? band : 'free';
  const mins0 = Number.isFinite(minutesNow as number) && (minutesNow as number) > 0 ? Math.floor(minutesNow as number) : 0;

  const [, force] = useState(0);
  const anchorRef = useRef<{ minutes: number; at: number }>({ minutes: mins0, at: Date.now() });
  if (anchorRef.current.minutes !== mins0) {
    anchorRef.current = { minutes: mins0, at: Date.now() };
  }
  useEffect(() => {
    const iv = setInterval(() => force(x => x + 1), 1000);
    return () => clearInterval(iv);
  }, []);

  // Count UP: backend minutes + locally ticked seconds, capped at 59 s so we never
  // show a minute the backend has not confirmed yet.
  const localSecs = Math.min(59, Math.max(0, Math.floor((Date.now() - anchorRef.current.at) / 1000)));
  const mm = String(mins0).padStart(2, '0');
  const ss = String(localSecs).padStart(2, '0');

  // Early arrival: before the booking time nothing counts yet (pickup only, free band only).
  const schedMs = kind === 'pickup' && scheduledFor ? new Date(scheduledFor).getTime() : NaN;
  const now = Date.now();
  const early = safeBand === 'free' && mins0 === 0 && Number.isFinite(schedMs) && schedMs > now + 1000;
  if (early) {
    // Keep the count-up anchor fresh so it starts at 00:00 the moment the countdown ends.
    anchorRef.current = { minutes: mins0, at: Date.now() };
    const left = Math.max(0, Math.floor((schedMs - now) / 1000));
    const lm = String(Math.floor(left / 60)).padStart(2, '0');
    const ls = String(left % 60).padStart(2, '0');
    return (
      <View style={[st.box, { borderColor: '#3D5559' }]} accessibilityRole="timer"
            accessibilityLabel={`Pickup at ${dubaiHHMM(schedMs)}, waiting starts in ${lm} minutes ${ls} seconds`}>
        <Text style={st.earlyTop}>Pickup at {dubaiHHMM(schedMs)}</Text>
        <Text style={[st.time, { color: '#93A6A6' }]} numberOfLines={1} adjustsFontSizeToFit>{lm}:{ls}</Text>
        <Text style={[st.line, { color: '#93A6A6' }]}>Waiting starts at pickup time</Text>
      </View>
    );
  }

  const color = safeBand === 'free' ? '#5DCAA5' : safeBand === 'charged' ? Colors.warning : Colors.error;
  const noun  = kind === 'pickup' ? 'waiting' : 'stop';
  const line  = safeBand === 'free'    ? `Free ${noun}`
              : safeBand === 'charged' ? `Charged ${noun}`
              : kind === 'pickup'      ? 'No-show — cancel'
              :                          'Stop time over — Cancel › End here';

  return (
    <View
      style={[st.box, { borderColor: color }]}
      accessibilityRole="timer"
      accessibilityLabel={`${line}, ${mins0} minutes ${localSecs} seconds`}
    >
      <Text style={[st.time, { color }]} numberOfLines={1} adjustsFontSizeToFit>{mm}:{ss}</Text>
      <Text style={[st.line, { color }]}>{line}</Text>
    </View>
  );
}

const st = StyleSheet.create({
  box: {
    flex: 1,
    backgroundColor: Colors.card,
    borderWidth: 2,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    minHeight: 110,
  },
  time: {
    fontSize: 64,
    fontWeight: '700',
    letterSpacing: -1,
    fontVariant: ['tabular-nums'],
  },
  line: {
    fontSize: 14,
    fontWeight: '600',
    marginTop: 4,
  },
  earlyTop: {
    color: Colors.surface,
    fontSize: 14,
    fontWeight: '800',
    marginBottom: 2,
  },
});
