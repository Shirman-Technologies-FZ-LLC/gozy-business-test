/**
 * ride-history.tsx — Gozy Driver App
 * Ride history screen — this month and last month.
 * Accessed via "View ride history" button on earnings tab.
 */

import { useState, useEffect, useCallback } from 'react';
import {
  View, Text, ScrollView, StyleSheet, Platform,
  RefreshControl, ActivityIndicator, TouchableOpacity,
} from 'react-native';
import { router } from 'expo-router';
import { getDriverId, fetchMyHistory, fetchMyEarnings } from '../../src/lib/api';

// Dubai (UTC+4) month keys, to split the last-30-days history into months.
const DUBAI_MS = 4 * 60 * 60 * 1000;
function dubaiMonthKey(iso: string): string {
  const d = new Date(new Date(iso).getTime() + DUBAI_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function thisDubaiMonthKey(): string {
  const d = new Date(Date.now() + DUBAI_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function lastDubaiMonthKey(): string {
  const d = new Date(Date.now() + DUBAI_MS);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// ─── Brand tokens ─────────────────────────────────────────────────────────────
const T = {
  ink:      '#0E1F22',
  card:     '#112228',
  border:   '#1A3035',
  teal:     '#1F7A82',
  tealGlow: '#2EA0A8',
  tealSoft: '#7AC8CF',
  surface:  '#FBFAF7',
  muted:    '#5C6F72',
  sub:      '#93A6A6',   // lighter secondary text — readable on dark
  success:  '#2A8A5F',
  warning:  '#C68A3B',
};

// ─── Fallback rate ────────────────────────────────────────────────────────────
const DEFAULT_RATE = 40;

// ─── Types ────────────────────────────────────────────────────────────────────
type Waypoint = {
  seq: number;
  address: string;
  lat: number;
  lng: number;
  type: 'origin' | 'stop' | 'destination';
};

type RideRow = {
  id: string;
  completed_at: string | null;
  waypoints: Waypoint[] | null;
  status: string;
  customer_first_name?: string | null;
};

type HistoryState = {
  loading: boolean;
  refreshing: boolean;
  rate: number;
  thisMonth: RideRow[];
  lastMonth: RideRow[];
};

// ─── Date helpers ─────────────────────────────────────────────────────────────
const monthStart     = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toISOString(); };
const monthEnd       = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59).toISOString(); };
const lastMonthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth() - 1, 1).toISOString(); };
const lastMonthEnd   = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 0, 23, 59, 59).toISOString(); };

// Short month format with a middle dot, e.g. "Sep · 2026" (matches the Earnings header).
function shortMonth(d: Date) {
  return `${d.toLocaleDateString('en-AE', { month: 'short' })} · ${d.getFullYear()}`;
}
function currentMonthName() {
  return shortMonth(new Date());
}
function lastMonthName() {
  const d = new Date();
  return shortMonth(new Date(d.getFullYear(), d.getMonth() - 1, 1));
}

function formatRideTime(iso: string) {
  const d         = new Date(iso);
  const now       = new Date();
  const today     = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = today - 86400000;
  const rideDay   = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const time      = d.toLocaleTimeString('en-AE', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (rideDay === today)     return `Today · ${time}`;
  if (rideDay === yesterday) return `Yesterday · ${time}`;
  return `${d.getDate()} ${d.toLocaleDateString('en-AE', { month: 'short' })} · ${time}`;
}

function pickupArea(waypoints: Waypoint[] | null): string {
  if (!waypoints?.length) return 'Unknown';
  const origin = waypoints.find(w => w.type === 'origin') ?? waypoints[0];
  return origin?.address?.split(',')[0]?.trim() || origin?.address || 'Unknown';
}

function dropoffArea(waypoints: Waypoint[] | null): string {
  if (!waypoints?.length) return 'Unknown';
  const dest = [...waypoints].reverse().find(w => w.type === 'destination')
    ?? waypoints[waypoints.length - 1];
  return dest?.address?.split(',')[0]?.trim() || dest?.address || 'Unknown';
}

// ─── Main screen ──────────────────────────────────────────────────────────────
export default function RideHistoryScreen() {
  const [state, setState] = useState<HistoryState>({
    loading: true,
    refreshing: false,
    rate: DEFAULT_RATE,
    thisMonth: [],
    lastMonth: [],
  });

  const fetchData = useCallback(async (isRefresh = false) => {
    setState(s => ({ ...s, loading: !isRefresh, refreshing: isRefresh }));
    try {
      const driverId = await getDriverId();   // via current_driver_id()
      if (!driverId) { setState(s => ({ ...s, loading: false, refreshing: false })); return; }

      // my_history is the last 30 days (backend cap). my_earnings gives the pay rate.
      const [rows, earn] = await Promise.all([
        fetchMyHistory(driverId),
        fetchMyEarnings(driverId),
      ]);
      const rate = Number(earn?.rate_per_trip ?? DEFAULT_RATE);

      // Split the 30-day window into this Dubai month vs last Dubai month.
      const mk = thisDubaiMonthKey();
      const lmk = lastDubaiMonthKey();
      const all = (rows as RideRow[])
        .filter(r => r.completed_at)
        .sort((a, b) => new Date(b.completed_at!).getTime() - new Date(a.completed_at!).getTime());

      setState({
        loading: false,
        refreshing: false,
        rate,
        thisMonth: all.filter(r => dubaiMonthKey(r.completed_at!) === mk),
        lastMonth: all.filter(r => dubaiMonthKey(r.completed_at!) === lmk),
      });
    } catch (err) {
      console.error('Ride history fetch error:', err);
      setState(s => ({ ...s, loading: false, refreshing: false }));
    }
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);

  const { loading, refreshing, rate, thisMonth, lastMonth } = state;

  // ── Loading ──────────────────────────────────────────────────
  if (loading) {
    return (
      <View style={s.loadWrap}>
        <ActivityIndicator color={T.teal} />
      </View>
    );
  }

  // ── Render ───────────────────────────────────────────────────
  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={s.content}
      showsVerticalScrollIndicator={false}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => fetchData(true)}
          tintColor={T.teal}
        />
      }
    >
      {/* Header */}
      <View style={s.header}>
        <TouchableOpacity
          onPress={() => router.navigate('/(tabs)/earnings')}
          style={s.backBtn}
          activeOpacity={0.7}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
        >
          <Text style={s.backArrow}>←</Text>
          <Text style={s.backText}>Earnings</Text>
        </TouchableOpacity>
        <Text style={s.title}>Ride History</Text>
      </View>

      {/* THIS MONTH */}
      <View style={s.sectionHeader}>
        <Text style={s.sectionTitle}>{currentMonthName()}</Text>
        <Text style={s.sectionCount}>
          {thisMonth.length} ride{thisMonth.length !== 1 ? 's' : ''} · AED {(thisMonth.length * rate).toLocaleString()}
        </Text>
      </View>

      <View style={s.card}>
        {thisMonth.length === 0 ? (
          <Text style={s.emptyText}>No completed rides this month yet</Text>
        ) : (
          thisMonth.map((ride, idx) => (
            <RideItem
              key={ride.id}
              ride={ride}
              rate={rate}
              isLast={idx === thisMonth.length - 1}
            />
          ))
        )}
      </View>

      {/* LAST MONTH */}
      <View style={s.sectionHeader}>
        <Text style={s.sectionTitle}>{lastMonthName()}</Text>
        <Text style={s.sectionCount}>
          {lastMonth.length} ride{lastMonth.length !== 1 ? 's' : ''} · AED {(lastMonth.length * rate).toLocaleString()}
        </Text>
      </View>

      <View style={s.card}>
        {lastMonth.length === 0 ? (
          <Text style={s.emptyText}>No rides last month</Text>
        ) : (
          lastMonth.map((ride, idx) => (
            <RideItem
              key={ride.id}
              ride={ride}
              rate={rate}
              isLast={idx === lastMonth.length - 1}
            />
          ))
        )}
      </View>

      <View style={{ height: 32 }} />
    </ScrollView>
  );
}

// ─── Ride row component ───────────────────────────────────────────────────────
function RideItem({ ride, rate, isLast }: { ride: RideRow; rate: number; isLast: boolean }) {
  const isDone = ride.status === 'completed';
  return (
    <View style={[r.item, isLast && { borderBottomWidth: 0 }]}>
      <View style={[r.dot, { backgroundColor: isDone ? T.success : T.warning }]} />
      <View style={r.info}>
        <Text style={r.route}>
          {pickupArea(ride.waypoints)} → {dropoffArea(ride.waypoints)}
        </Text>
        <Text style={r.meta}>
          {ride.completed_at ? formatRideTime(ride.completed_at) : '—'}
          {!isDone ? ' · no-show' : ''}
        </Text>
      </View>
      <Text style={[r.aed, !isDone && { color: T.warning }]}>
        {isDone ? `AED ${rate}` : 'AED 0'}
      </Text>
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  screen:        { flex: 1, backgroundColor: T.ink },
  // Top safe-area padding so the back button clears the status bar and is easy to tap.
  content:       { paddingHorizontal: 16, paddingTop: Platform.OS === 'ios' ? 52 : 28, paddingBottom: 16 },
  loadWrap:      { flex: 1, backgroundColor: T.ink, justifyContent: 'center', alignItems: 'center' },

  header:        { marginBottom: 20 },
  backBtn:       { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 14, paddingVertical: 6, alignSelf: 'flex-start' },
  backArrow:     { fontSize: 24, color: T.tealGlow, fontWeight: '700' },
  backText:      { fontSize: 17, fontWeight: '700', color: T.tealGlow },
  title:         { fontSize: 26, fontWeight: '800', color: T.surface },

  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  sectionTitle:  { fontSize: 13, fontFamily: 'monospace', letterSpacing: 1, color: T.tealSoft },
  sectionCount:  { fontSize: 13, fontWeight: '600', color: T.sub },

  card:          { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 14, padding: 16, marginBottom: 18 },
  emptyText:     { fontSize: 14, color: T.sub, textAlign: 'center', paddingVertical: 12 },
});

const r = StyleSheet.create({
  item:  { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: T.border },
  dot:   { width: 8, height: 8, borderRadius: 4, flexShrink: 0 },
  info:  { flex: 1 },
  route: { fontSize: 14, fontWeight: '700', color: T.surface, lineHeight: 19 },
  meta:  { fontSize: 12, color: T.sub, marginTop: 2 },
  aed:   { fontSize: 15, fontWeight: '800', color: T.tealGlow },
});
