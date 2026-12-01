// TripProgress — header line + PICKUP · RIDE · DONE bar for the trip page (Build 25).
//
// Header:  ‹  08:30 · Downtown → DIFC
//   • time   = Dubai time of scheduled_for (same rule as the schedule page)
//   • areas  = waypoint `area` field, same helper logic as the schedule card
//              (area → place_name → first part of address).
// Bar: three segments. grey = not yet · teal = now · green ✓ = done.
//   phase (backend)                 PICKUP   RIDE   DONE
//   needs_confirmation/not_started/overdue   grey    grey   grey
//   on_the_way / waiting                     now     grey   grey
//   driving / at_stop                        done    now    grey
//   finished                                 done    done   done
//   cancelled / declined                     grey    grey   grey (page shows result instead)

import React from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Colors } from '../theme/tokens';

const DUBAI_MS = 4 * 60 * 60 * 1000;

export function dubaiHHMM(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '--:--';
  const d = new Date(t + DUBAI_MS);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// Same rule as today.tsx areaOf(): backend area is the source of truth.
export function areaOf(w: any): string {
  const addr = typeof w?.address === 'string' ? w.address : '';
  return (w?.area || w?.place_name || addr.split(',')[0]?.trim() || addr || '—');
}
export function pickupArea(wp: any[] | null | undefined): string {
  if (!Array.isArray(wp) || !wp.length) return '—';
  const o = wp.find((w: any) => w?.type === 'pickup' || w?.type === 'origin') ?? wp[0];
  return areaOf(o);
}
export function dropArea(wp: any[] | null | undefined): string {
  if (!Array.isArray(wp) || !wp.length) return '—';
  const d = [...wp].reverse().find((w: any) => w?.type === 'destination') ?? wp[wp.length - 1];
  return areaOf(d);
}

type Seg = 'todo' | 'now' | 'done';

export function progressFromPhase(phase: string | null | undefined): [Seg, Seg, Seg] {
  switch (phase) {
    case 'on_the_way':
    case 'waiting':
      return ['now', 'todo', 'todo'];
    case 'driving':
    case 'at_stop':
      return ['done', 'now', 'todo'];
    case 'finished':
      return ['done', 'done', 'done'];
    default:
      return ['todo', 'todo', 'todo'];
  }
}

interface TripProgressProps {
  scheduledFor: string;
  waypoints: any[] | null | undefined;
  phase: string | null | undefined;
  onBack: () => void;
  rightSlot?: React.ReactNode;   // reserved (e.g. ⋯) — empty by design today
}

export default function TripProgress({ scheduledFor, waypoints, phase, onBack, rightSlot }: TripProgressProps) {
  const insets = useSafeAreaInsets();
  const [p, r, d] = progressFromPhase(phase);
  const title = `${dubaiHHMM(scheduledFor)} · ${pickupArea(waypoints)} → ${dropArea(waypoints)}`;

  return (
    <View style={st.wrap}>
      <View style={[st.header, { paddingTop: Math.max(insets.top, Platform.OS === 'ios' ? 20 : 12) + 2 }]}>
        <TouchableOpacity
          onPress={onBack}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <Text style={st.back}>‹</Text>
        </TouchableOpacity>
        <Text style={st.title} numberOfLines={1}>{title}</Text>
        <View style={st.right}>{rightSlot ?? null}</View>
      </View>

      <View style={st.bar}>
        <Segment label="PICKUP" state={p} />
        <Segment label="RIDE" state={r} />
        <Segment label="DONE" state={d} />
      </View>
    </View>
  );
}

function Segment({ label, state }: { label: string; state: Seg }) {
  const line = state === 'done' ? Colors.success : state === 'now' ? Colors.tealSoft : '#26383D';
  const txt  = state === 'done' ? '#5DCAA5'      : state === 'now' ? Colors.tealSoft : '#3D5559';
  return (
    <View style={st.seg}>
      <View style={[st.segLine, { backgroundColor: line }]} />
      <Text style={[st.segTxt, { color: txt }]}>{state === 'done' ? `${label} ✓` : label}</Text>
    </View>
  );
}

const st = StyleSheet.create({
  wrap: {
    backgroundColor: Colors.ink,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingBottom: 4,
  },
  back:  { color: Colors.tealSoft, fontSize: 28, fontWeight: '600', width: 28, marginTop: -4 },
  title: {
    flex: 1,
    textAlign: 'center',
    color: '#93A6A6',
    fontSize: 14,
    fontWeight: '700',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  right: { width: 28, alignItems: 'flex-end' },
  bar: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 16,
    paddingBottom: 7,
  },
  seg:     { flex: 1, alignItems: 'center' },
  segLine: { height: 3, width: '100%', borderRadius: 2, marginBottom: 3 },
  segTxt:  { fontSize: 9, fontWeight: '800', letterSpacing: 0.8 },
});
