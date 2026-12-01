/**
 * earnings.tsx — Gozy Driver App
 * Task 7: Full earnings tab
 *
 * Config fetched from Supabase app_config table.
 * History moved to separate ride-history.tsx screen.
 */

import { useState, useEffect, useCallback } from 'react';
import {
  View, Text, ScrollView, StyleSheet, Image, Platform,
  RefreshControl, ActivityIndicator, TouchableOpacity,
} from 'react-native';
import { router } from 'expo-router';
import { getDriverId, fetchMyEarnings, fetchMyTrips } from '../../src/lib/api';

// Dubai (UTC+4) month key for a UTC ISO timestamp — to count trips booked this month.
const DUBAI_MS = 4 * 60 * 60 * 1000;
function dubaiMonthKey(iso: string): string {
  const d = new Date(new Date(iso).getTime() + DUBAI_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function thisDubaiMonthKey(): string {
  const d = new Date(Date.now() + DUBAI_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// ─── Fallback defaults ────────────────────────────────────────────────────────
const DEFAULTS = {
  rate_per_trip: 40,
  history_limit: 30,
};

// ─── Brand tokens ─────────────────────────────────────────────────────────────
const T = {
  ink:      '#0E1F22',
  card:     '#112228',
  border:   '#1A3035',
  input:    '#1A2F33',
  teal:     '#1F7A82',
  tealGlow: '#2EA0A8',
  tealSoft: '#7AC8CF',
  tealDeep: '#0F4A50',
  surface:  '#FBFAF7',
  muted:    '#5C6F72',
  sub:      '#93A6A6',   // lighter secondary text — readable on dark
  success:  '#2A8A5F',
  warning:  '#C68A3B',
};

type AppConfig = { rate_per_trip: number; history_limit: number };

type EarningsState = {
  loading: boolean;
  refreshing: boolean;
  config: AppConfig;
  todayRides: number;
  monthCompleted: number;
  monthAssigned: number;
  subscriberCount: number;
  lastMonthCompleted: number;
};

// ─── Date helpers ─────────────────────────────────────────────────────────────
const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toISOString(); };
const monthEnd   = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59).toISOString(); };
const lastMonthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth() - 1, 1).toISOString(); };
const lastMonthEnd   = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 0, 23, 59, 59).toISOString(); };
const todayStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString(); };
const todayEnd   = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59).toISOString(); };

function formatMonthYear() {
  // Short format with a middle dot, e.g. "Sep · 2026"
  const d = new Date();
  const mon = d.toLocaleDateString('en-AE', { month: 'short' });
  return `${mon} · ${d.getFullYear()}`;
}

function vsLastMonth(current: number, last: number): string | null {
  if (last === 0) return null;
  const pct = Math.round(((current - last) / last) * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

// ─── Main screen ──────────────────────────────────────────────────────────────
export default function EarningsScreen() {
  const [state, setState] = useState<EarningsState>({
    loading: true,
    refreshing: false,
    config: { ...DEFAULTS },
    todayRides: 0,
    monthCompleted: 0,
    monthAssigned: 0,
    subscriberCount: 0,
    lastMonthCompleted: 0,
  });

  const fetchData = useCallback(async (isRefresh = false) => {
    setState(s => ({ ...s, loading: !isRefresh, refreshing: isRefresh }));
    try {
      const driverId = await getDriverId();   // via current_driver_id()
      if (!driverId) { setState(s => ({ ...s, loading: false, refreshing: false })); return; }

      // Real numbers from the backend: this month (default), today, last month.
      // Plus my_trips to count trips still booked for this Dubai month.
      const [thisM, todayE, lastM, trips] = await Promise.all([
        fetchMyEarnings(driverId),
        fetchMyEarnings(driverId, todayStart(), todayEnd()),
        fetchMyEarnings(driverId, lastMonthStart(), lastMonthEnd()),
        fetchMyTrips(driverId).then((t) => t ?? []),   // Build 32: null = read failed → treat as none for the sums
      ]);

      const rate           = Number(thisM?.rate_per_trip ?? DEFAULTS.rate_per_trip);
      const monthCompleted = Number(thisM?.trips_completed ?? 0);
      // Booked this month = completed + still-upcoming trips whose Dubai month is this month.
      const mk = thisDubaiMonthKey();
      const upcoming = (trips as any[]).filter(t =>
        t?.scheduled_for && dubaiMonthKey(t.scheduled_for) === mk &&
        t.phase !== 'finished' && t.phase !== 'cancelled'
      ).length;

      setState({
        loading: false,
        refreshing: false,
        config: { rate_per_trip: rate, history_limit: DEFAULTS.history_limit },
        todayRides:          Number(todayE?.trips_completed ?? 0),
        monthCompleted,
        monthAssigned:       monthCompleted + upcoming,
        subscriberCount:     Number(thisM?.unique_customers ?? 0),
        lastMonthCompleted:  Number(lastM?.trips_completed ?? 0),
      });
    } catch (err) {
      console.error('Earnings fetch error:', err);
      setState(s => ({ ...s, loading: false, refreshing: false }));
    }
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);

  const {
    loading, refreshing, config,
    todayRides, monthCompleted, monthAssigned,
    subscriberCount, lastMonthCompleted,
  } = state;

  const { rate_per_trip } = config;
  const todayAED      = todayRides     * rate_per_trip;
  const earnedAED     = monthCompleted * rate_per_trip;
  const potentialAED  = monthAssigned  * rate_per_trip;
  const ridesAhead    = Math.max(0, monthAssigned - monthCompleted);
  const progress      = monthAssigned > 0 ? monthCompleted / monthAssigned : 0;
  const allDone       = monthCompleted > 0 && ridesAhead === 0;
  const trend         = vsLastMonth(monthCompleted, lastMonthCompleted);
  const trendPositive = trend ? !trend.startsWith('-') : true;

  if (loading) {
    return (
      <View style={s.loadWrap}>
        <View style={s.skeleton} />
        <View style={[s.skeleton, { height: 90 }]} />
        <View style={[s.skeleton, { height: 110 }]} />
        <ActivityIndicator color={T.teal} style={{ marginTop: 16 }} />
      </View>
    );
  }

  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={s.content}
      showsVerticalScrollIndicator={false}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => fetchData(true)} tintColor={T.teal} />}
    >
      {/* Header */}
      <View style={s.header}>
        <Image source={require('../../assets/gozy-icon.png')} style={s.hLogo} />
        <View style={s.hTitleRow}>
          <Text style={s.title}>Earnings</Text>
          <Text style={s.month}>{formatMonthYear()}</Text>
        </View>
      </View>

      {/* TODAY */}
      <View style={s.card}>
        <Text style={s.todayBadge}>TODAY</Text>
        <View style={s.todayRow}>
          <View style={[s.todayTile, { flex: 2 }]}>
            <Text style={s.todayVal}>AED {todayAED.toLocaleString()}</Text>
            <Text style={s.todaySub}>earned today</Text>
          </View>
          <View style={s.todayTile}>
            <Text style={s.todayVal}>{todayRides}</Text>
            <Text style={s.todaySub}>rides done</Text>
          </View>
        </View>
      </View>

      {/* MONTHLY EARNED */}
      <View style={s.card}>
        <Text style={s.cardLabel}>EARNED THIS MONTH</Text>
        <Text style={[s.bigAED, allDone && s.bigAEDGreen]}>
          AED {earnedAED.toLocaleString()}
        </Text>
        {allDone ? (
          <Text style={s.subLine}>all rides fulfilled — best possible month</Text>
        ) : monthCompleted === 0 ? (
          <Text style={s.subLine}>fulfil all rides → AED {potentialAED.toLocaleString()} this month</Text>
        ) : (
          <Text style={s.subLine}>complete all rides → AED {potentialAED.toLocaleString()} this month</Text>
        )}
      </View>

      {/* REGULAR CUSTOMERS */}
      <View style={s.card}>
        <Text style={s.cardLabel}>REGULAR CUSTOMERS</Text>
        <View style={s.custRow}>
          <Text style={s.custNum}>{subscriberCount}</Text>
          <View>
            <Text style={s.custPrimary}>people rely on you</Text>
            <Text style={s.custSec}>{monthAssigned} rides booked this month</Text>
          </View>
        </View>
        <View style={s.barTrack}>
          <View style={[
            s.barFill,
            { width: `${Math.round(progress * 100)}%` as any },
            allDone && s.barFillGreen,
          ]} />
        </View>
        <View style={s.barLabels}>
          <Text style={[s.barLeft, allDone && { color: T.success }]}>{monthCompleted} fulfilled</Text>
          <Text style={[s.barRight, allDone && { color: T.success }]}>{allDone ? 'all done' : `${ridesAhead} still ahead`}</Text>
        </View>
      </View>

      {/* (Fix 13) The extra stat tiles + motivational banner were removed so the whole
          page fits one screen — those numbers already appear in the cards above. */}

      {/* VIEW HISTORY BUTTON */}
      <TouchableOpacity
        style={s.histBtn}
        onPress={() => router.push('/(tabs)/ride-history')}
        activeOpacity={0.8}
      >
        <Text style={s.histBtnText}>View ride history</Text>
        <Text style={s.histBtnArrow}>→</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  screen:       { flex: 1, backgroundColor: T.ink },
  // Header aligned with the Schedule page; compact spacing so the whole page fits
  // on one screen without scrolling.
  content:      { paddingHorizontal: 16, paddingTop: Platform.OS === 'ios' ? 54 : 40, paddingBottom: 14 },
  loadWrap:     { flex: 1, backgroundColor: T.ink, padding: 16, paddingTop: Platform.OS === 'ios' ? 54 : 40, gap: 10 },
  skeleton:     { height: 64, backgroundColor: T.card, borderRadius: 12, opacity: 0.6 },

  // Same header as Profile: small professional headline, matching logo.
  header:       { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  hLogo:        { width: 34, height: 34, borderRadius: 17, marginRight: 10 },
  hTitleRow:    { flex: 1, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  // One standard, professional headline size across all pages — matches Profile.
  title:        { fontSize: 17, fontWeight: '700', color: T.surface, letterSpacing: 0.3 },
  // "Sep · 2026" — same size/font as the title, kept teal
  month:        { fontSize: 17, fontWeight: '700', color: T.tealSoft, letterSpacing: 0.3, marginLeft: 10 },

  card:         { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 14, padding: 14, marginBottom: 10 },
  cardLabel:    { fontSize: 11, fontFamily: 'monospace', letterSpacing: 1, color: T.sub, marginBottom: 8 },

  todayBadge:   { fontSize: 11, fontFamily: 'monospace', letterSpacing: 1, color: T.tealGlow, marginBottom: 8 },
  todayRow:     { flexDirection: 'row', gap: 8 },
  todayTile:    { flex: 1, backgroundColor: T.ink, borderWidth: 1, borderColor: T.teal, borderRadius: 10, paddingVertical: 12, paddingHorizontal: 10, alignItems: 'center' },
  todayVal:     { fontSize: 26, fontWeight: '800', fontFamily: 'monospace', color: T.tealGlow },
  todaySub:     { fontSize: 12, color: T.sub, marginTop: 4 },

  bigAED:       { fontSize: 34, fontWeight: '800', fontFamily: 'monospace', color: T.tealGlow, lineHeight: 40 },
  bigAEDGreen:  { color: T.success },
  subLine:      { fontSize: 13, color: T.sub, marginTop: 6 },

  custRow:      { flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 10 },
  custNum:      { fontSize: 34, fontWeight: '800', fontFamily: 'monospace', color: T.surface },
  custPrimary:  { fontSize: 15, fontWeight: '700', color: T.surface },
  custSec:      { fontSize: 12, color: T.sub, marginTop: 2 },

  barTrack:     { height: 8, backgroundColor: T.input, borderRadius: 4, overflow: 'hidden', marginBottom: 6 },
  barFill:      { height: '100%', backgroundColor: T.teal, borderRadius: 4 },
  barFillGreen: { backgroundColor: T.success },
  barLabels:    { flexDirection: 'row', justifyContent: 'space-between' },
  barLeft:      { fontSize: 12, fontWeight: '700', color: T.tealGlow },
  barRight:     { fontSize: 12, fontWeight: '700', color: T.sub },

  tilesRow:     { flexDirection: 'row', gap: 8, marginBottom: 10 },
  tile:         { flex: 1, backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  tileVal:      { fontSize: 26, fontWeight: '800', fontFamily: 'monospace' },
  tileSub:      { fontSize: 12, color: T.sub, marginTop: 4 },

  banner:       { backgroundColor: T.tealDeep, borderWidth: 1, borderColor: `${T.teal}44`, borderRadius: 14, padding: 12, marginBottom: 10 },
  bannerGreen:  { backgroundColor: '#0A3020', borderColor: `${T.success}44` },
  bannerTitle:  { fontSize: 14, fontWeight: '800', color: T.tealSoft, marginBottom: 4 },
  bannerSub:    { fontSize: 12, color: T.tealSoft, opacity: 0.85, lineHeight: 17 },

  histBtn:      { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 14, paddingVertical: 14, paddingHorizontal: 16, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  histBtnText:  { fontSize: 15, fontWeight: '700', color: T.tealGlow },
  histBtnArrow: { fontSize: 20, color: T.tealGlow },
});
