/**
 * profile.tsx — Gozy Driver App · Profile
 *
 * Your original design (avatar · name · status · driver info · vehicle · sign out),
 * now wired to the backend the safe way: it reads `my_profile` (a function) instead
 * of the closed `drivers` table. Until the backend `my_profile` function is live,
 * the fields show "—" gracefully — the layout is unchanged.
 *
 * Sign out unregisters this device's push token FIRST, then ends the session.
 */

import { useState, useEffect } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity,
  StyleSheet, ActivityIndicator, Alert, Image,
} from 'react-native';
import { supabase } from '../../src/lib/supabase';
import { getDriverId, clearDriverId, fetchMyProfile } from '../../src/lib/api';
import { unregisterPushToken } from '../../src/services/notifications';

// ─── Brand tokens ─────────────────────────────────────────────────────────────
const T = {
  ink:      '#0E1F22',
  card:     '#112228',
  border:   '#1A3035',
  teal:     '#1F7A82',
  tealGlow: '#2EA0A8',
  tealSoft: '#7AC8CF',
  tealDeep: '#0F4A50',
  surface:  '#FBFAF7',
  muted:    '#5C6F72',
  sub:      '#93A6A6',   // lighter secondary text — readable on dark
  error:    '#B23A3A',
};

type DriverProfile = {
  name:          string;
  phone:         string;
  vehicle_model: string | null;
  vehicle_plate: string | null;
  vehicle_color: string | null;
  status:        string;
  photo_url:     string | null;
};

// Fallback phone from the login email (971XXXXXXXXX@drivers.gozy.ae), shown until
// the my_profile function returns the real record.
function phoneFromEmail(email: string | undefined | null): string {
  const digits = (email?.split('@')[0] ?? '').replace(/\D/g, '');
  return digits ? digits : '';
}

// ─── Main screen ──────────────────────────────────────────────────────────────
export default function ProfileScreen() {
  const [loading,    setLoading]    = useState(true);
  const [signingOut, setSigningOut] = useState(false);
  const [driver,     setDriver]     = useState<DriverProfile | null>(null);
  const [fallbackPhone, setFallbackPhone] = useState('');
  const [photoUri,   setPhotoUri]   = useState<string | null>(null);

  useEffect(() => { fetchProfile(); }, []);

  // Resolve the driver photo. The driver-photos bucket is private, so for a stored
  // path we ask Supabase for a short-lived signed URL; a full http(s) URL is used as-is.
  useEffect(() => {
    let active = true;
    (async () => {
      const path = driver?.photo_url;
      if (!path) { setPhotoUri(null); return; }
      if (/^https?:\/\//.test(path)) { setPhotoUri(path); return; }
      const { data, error } = await supabase.storage
        .from('driver-photos')
        .createSignedUrl(path, 60 * 60);
      if (active) setPhotoUri(error ? null : data?.signedUrl ?? null);
    })();
    return () => { active = false; };
  }, [driver?.photo_url]);

  async function fetchProfile() {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      setFallbackPhone(phoneFromEmail(session?.user?.email));

      const driverId = await getDriverId();
      if (!driverId) return;

      const row = await fetchMyProfile(driverId);
      if (row) setDriver(row as DriverProfile);
    } catch (err) {
      console.warn('Profile fetch error:', err);
    } finally {
      setLoading(false);
    }
  }

  function handleSignOut() {
    Alert.alert('Sign out', 'Are you sure you want to sign out?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: async () => {
          if (signingOut) return;
          setSigningOut(true);
          try {
            // Remove this device's push token FIRST, while the session is still valid.
            const driverId = await getDriverId();
            if (driverId) { try { await unregisterPushToken(driverId); } catch (_) {} }
          } finally {
            clearDriverId();
            const { error } = await supabase.auth.signOut();   // the entry gate then returns to login
            setSigningOut(false);
            // Build 32: with no network the sign-out cannot reach the server and the
            // session stays — say so instead of silently doing nothing.
            if (error) Alert.alert('No connection', 'Sign out needs an internet connection. Please try again when you are online.');
          }
        },
      },
    ]);
  }

  const name   = driver?.name ?? '—';
  const phone  = driver?.phone ? `+${driver.phone}` : (fallbackPhone ? `+${fallbackPhone}` : '—');
  const status = driver?.status ?? null;

  // ── Loading ────────────────────────────────────────────────
  if (loading) {
    return (
      <View style={s.loadWrap}>
        <View style={s.skel} />
        <View style={[s.skel, { height: 80 }]} />
        <View style={[s.skel, { height: 80 }]} />
        <ActivityIndicator color={T.teal} style={{ marginTop: 16 }} />
      </View>
    );
  }

  // ── Render ─────────────────────────────────────────────────
  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={s.content}
      showsVerticalScrollIndicator={false}
    >
      {/* Header */}
      <View style={s.header}>
        <Image source={require('../../assets/gozy-icon.png')} style={s.hLogo} />
        <Text style={s.screenTitle}>Profile</Text>
      </View>

      {/* ── DRIVER AVATAR ─────────────────────────────────── */}
      <View style={s.avatarWrap}>
        <View style={s.avatar}>
          {photoUri ? (
            <Image source={{ uri: photoUri }} style={s.avatarImg} onError={() => setPhotoUri(null)} />
          ) : (
            <Text style={s.avatarInitial}>
              {driver?.name?.charAt(0)?.toUpperCase() ?? '?'}
            </Text>
          )}
        </View>
        <Text style={s.avatarName}>{name}</Text>
        <View style={[
          s.statusBadge,
          status === 'active' ? s.statusActive : s.statusOther,
        ]}>
          <Text style={[
            s.statusText,
            status === 'active' ? s.statusTextActive : s.statusTextOther,
          ]}>
            {status?.toUpperCase() ?? 'DRIVER'}
          </Text>
        </View>
      </View>

      {/* ── DRIVER INFO ───────────────────────────────────── */}
      <View style={s.section}>
        <Text style={s.sectionLabel}>DRIVER</Text>
        <View style={s.card}>
          <View style={s.row}>
            <Text style={s.rowLabel}>Name</Text>
            <Text style={s.rowValue}>{name}</Text>
          </View>
          <View style={[s.row, { borderBottomWidth: 0 }]}>
            <Text style={s.rowLabel}>Phone</Text>
            <Text style={s.rowValue}>{phone}</Text>
          </View>
        </View>
      </View>

      {/* ── VEHICLE INFO ──────────────────────────────────── */}
      <View style={s.section}>
        <Text style={s.sectionLabel}>VEHICLE</Text>
        <View style={s.card}>
          <View style={s.row}>
            <Text style={s.rowLabel}>Model</Text>
            <Text style={s.rowValue}>
              {driver?.vehicle_model ?? '—'}{driver?.vehicle_color ? ` · ${driver.vehicle_color}` : ''}
            </Text>
          </View>
          <View style={[s.row, { borderBottomWidth: 0 }]}>
            <Text style={s.rowLabel}>Plate</Text>
            <Text style={[s.rowValue, s.plate]}>{driver?.vehicle_plate ?? '—'}</Text>
          </View>
        </View>
      </View>

      {/* ── SIGN OUT ──────────────────────────────────────── */}
      <View style={s.section}>
        <TouchableOpacity
          style={s.signOutBtn}
          onPress={handleSignOut}
          disabled={signingOut}
          activeOpacity={0.8}
        >
          {signingOut
            ? <ActivityIndicator color={T.error} size="small" />
            : <Text style={s.signOutText}>Sign out</Text>
          }
        </TouchableOpacity>
      </View>

      {/* Footer line */}
      <Text style={s.version}>Gozy driver app, go easy habibi!</Text>

      <View style={{ height: 14 }} />
    </ScrollView>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  screen:      { flex: 1, backgroundColor: T.ink },
  // Compact so the whole profile fits one screen without scrolling (Fix 13).
  content:     { padding: 16, paddingTop: 40 },
  loadWrap:    { flex: 1, backgroundColor: T.ink, padding: 16, paddingTop: 40, gap: 10 },
  skel:        { height: 60, backgroundColor: T.card, borderRadius: 12, opacity: 0.6 },

  header:      { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  hLogo:       { width: 34, height: 34, borderRadius: 17, marginRight: 10 },
  // One standard, professional headline size across all pages.
  screenTitle: { fontSize: 17, fontWeight: '700', color: T.surface },

  // Avatar
  avatarWrap:  { alignItems: 'center', marginBottom: 12 },
  avatar:      { width: 72, height: 72, borderRadius: 36, backgroundColor: T.tealDeep, borderWidth: 2.5, borderColor: T.teal, alignItems: 'center', justifyContent: 'center', marginBottom: 9, overflow: 'hidden' },
  avatarImg:   { width: '100%', height: '100%' },
  avatarInitial:{ fontSize: 28, fontWeight: '800', color: T.tealGlow },
  avatarName:  { fontSize: 18, fontWeight: '800', color: T.surface, marginBottom: 7 },
  statusBadge: { paddingHorizontal: 16, paddingVertical: 6, borderRadius: 99 },
  statusActive:{ backgroundColor: '#0A2A1A' },
  statusOther: { backgroundColor: '#2A1A0A' },
  statusText:  { fontSize: 13, fontFamily: 'monospace', letterSpacing: 1, fontWeight: '800' },
  statusTextActive:{ color: '#5DCAA5' },
  statusTextOther: { color: '#C68A3B' },

  // Sections
  section:     { marginBottom: 10 },
  sectionLabel:{ fontSize: 12, fontFamily: 'monospace', letterSpacing: 1, color: T.sub, fontWeight: '700', marginBottom: 7 },

  // Info card
  card:        { backgroundColor: T.card, borderWidth: 1, borderColor: T.border, borderRadius: 14, overflow: 'hidden' },
  row:         { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: T.border, gap: 12 },
  rowLabel:    { fontSize: 15, color: T.sub },
  rowValue:    { fontSize: 16, fontWeight: '700', color: T.surface, flexShrink: 1, textAlign: 'right' },
  plate:       { fontSize: 16, fontFamily: 'monospace', letterSpacing: 1, color: T.tealGlow, fontWeight: '800' },

  // Sign out
  signOutBtn:  { backgroundColor: T.card, borderWidth: 1.5, borderColor: T.error, borderRadius: 14, paddingVertical: 14, alignItems: 'center' },
  signOutText: { fontSize: 16, fontWeight: '800', color: '#E07070' },

  version:     { textAlign: 'center', fontSize: 13, fontFamily: 'monospace', color: T.sub, marginTop: 10 },
});
