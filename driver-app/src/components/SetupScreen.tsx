// SetupScreen — Build 35 (AK, 16 Oct 2026): plain version. Mockup: gozy_setup_simple.html.
//
// One screen, one note, two buttons. Shown after login while a permission the
// app can verify is missing: location "all the time", notifications, or
// battery optimisation (Android). "Open settings" opens Gozy's own settings
// page on the phone; when the driver comes back the app re-checks by itself and
// the screen closes when everything is on. "Continue" ALWAYS opens the app
// (never blocks — a bug can at most show this screen one extra time); if
// something is still off the screen returns at the next app open.
//
// This component is also the app's SELF-CHECK (unchanged from Build 34):
// mounted for the whole login, it re-reads the status on every return to the
// foreground and every 20 s, starts GPS when location is allowed, and keeps the
// push token saved and confirmed by the server (register_device, retried). A
// token problem never blocks the app.
//
// Never shown over a ride page, the Offers tab, a live ride, or the login screen.
// 'unknown' (the phone cannot answer) never blocks. If only the battery item
// stays "optimised" after the driver opened settings twice, the screen stops
// insisting (some phones never report it) — GPS keeps working either way.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Modal, Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Colors } from '../theme/tokens';
import { getSetupStatus, openPhoneSettings, withTimeout, type SetupStatus, type StepState } from '../services/setup';
import { ensurePushRegistered } from '../services/notifications';
import { startAlwaysOnLocation, getLocationHealth, getActiveTrip } from '../services/location';

const RECHECK_MS = 20_000;
const RETRY_MS = [10_000, 30_000, 60_000];
const fine = (st: StepState) => st === 'ok' || st === 'unknown';

export default function SetupScreen({ driverId, pathname }: { driverId: string | null; pathname: string }) {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState(0);                // how many times "Open settings" was used this login
  const [dismissed, setDismissed] = useState(false);      // "Continue" tapped: never block — show again at the next app open
  const rejectedRef = useRef(false);                      // server refused this phone — stop retrying the token
  const seqRef = useRef(0);
  const loginRef = useRef(0);                             // bumped on every logout/login: a stale run must never act for a previous driver
  const aliveRef = useRef(true);
  const prevLocRef = useRef<StepState | null>(null);
  const retryRef = useRef<{ n: number; timer: ReturnType<typeof setTimeout> | null }>({ n: 0, timer: null });
  const insets = useSafeAreaInsets();

  // ── read + repair ────────────────────────────────────────────────────────
  // 'wake' = mount / return to the foreground / after the button → full check incl. token
  // 'tick' = 20 s interval → status; token only if a retry is not already scheduled
  const refresh = useCallback(async (reason: 'wake' | 'tick' = 'wake') => {
    const seq = ++seqRef.current;
    const login = loginRef.current;
    if (!driverId) { if (aliveRef.current) setStatus(null); return; }
    const s = await getSetupStatus(driverId);
    if (!aliveRef.current || seq !== seqRef.current || login !== loginRef.current) return;
    setStatus(s);

    // Self-repair 1: location allowed → GPS running. Only on a change, or on a
    // wake when the service is down. Never on the tick, never on the first read
    // (the login chain already started it).
    const locOk = s.location === 'ok' || (s.location !== 'denied' && getLocationHealth().permission === 'while_using');
    const first = prevLocRef.current === null;
    const onScreen = AppState.currentState === 'active';   // the OS refuses a service start from the background
    if (locOk && !first && onScreen && (prevLocRef.current !== s.location || (reason === 'wake' && !getLocationHealth().running))) {
      startAlwaysOnLocation(driverId).catch(() => {});
    }
    if (onScreen || first) prevLocRef.current = s.location;   // a change seen in the background is re-evaluated on the next wake

    // Self-repair 2: notifications allowed → token saved and confirmed by the server.
    const retryPending = retryRef.current.timer !== null;
    const wantEnsure = s.notifications === 'ok' && !rejectedRef.current
      && (reason === 'wake' ? true : (!s.tokenConfirmed && !retryPending));
    if (!wantEnsure) return;
    const r = await withTimeout(ensurePushRegistered(driverId), 40_000, 'failed');
    if (!aliveRef.current || login !== loginRef.current) return;   // (a later tick must not discard this answer; a new login must)
    if (r === 'ok') {
      retryRef.current.n = 0;
      if (retryRef.current.timer) { clearTimeout(retryRef.current.timer); retryRef.current.timer = null; }
      setStatus(prev => (prev ? { ...prev, tokenConfirmed: true } : prev));
    } else if (r === 'rejected') {
      rejectedRef.current = true;
    } else if (r !== 'no_permission' && !retryRef.current.timer) {
      const n = retryRef.current.n;
      retryRef.current.n = n + 1;
      retryRef.current.timer = setTimeout(() => { retryRef.current.timer = null; refresh('wake'); }, RETRY_MS[Math.min(n, RETRY_MS.length - 1)]);
    }
  }, [driverId]);

  useEffect(() => {
    aliveRef.current = true;
    let t: ReturnType<typeof setTimeout> | null = null;
    refresh('wake');
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') return;
      if (t) clearTimeout(t);
      t = setTimeout(() => refresh('wake'), 500);
    });
    const iv = setInterval(() => refresh('tick'), RECHECK_MS);
    return () => {
      aliveRef.current = false; loginRef.current += 1; sub.remove(); clearInterval(iv); if (t) clearTimeout(t);
      if (retryRef.current.timer) { clearTimeout(retryRef.current.timer); retryRef.current.timer = null; }
    };
  }, [refresh]);

  // A logout resets the per-login state.
  useEffect(() => {
    if (!driverId) { setStatus(null); setOpened(0); setDismissed(false); rejectedRef.current = false; retryRef.current.n = 0; prevLocRef.current = null; }
  }, [driverId]);

  // ── what is missing ──────────────────────────────────────────────────────
  const missingLocation = !!status && !fine(status.location);
  const missingNotif    = !!status && !fine(status.notifications);
  const missingBattery  = !!status && Platform.OS === 'android' && !fine(status.background) && opened < 2;   // stop insisting after 2 visits
  const missing = missingLocation || missingNotif || missingBattery;

  const visible = !!driverId && missing && !dismissed
    && !getActiveTrip() && !pathname.includes('ride/') && !pathname.includes('offers');

  // Hint after a visit to Settings: what is still off (plain words).
  const stillOff = [
    missingLocation ? 'Location (all the time)' : null,
    missingNotif ? 'Notifications' : null,
    missingBattery ? 'Battery' : null,
  ].filter(Boolean).join(', ');

  const onOpen = async () => {
    if (busy) return;
    setBusy(true);
    try { await openPhoneSettings(); }
    finally { if (aliveRef.current) { setBusy(false); setOpened(n => n + 1); } setTimeout(() => refresh('wake'), 300); }
  };

  return (
    <Modal visible={visible} animationType="fade" onRequestClose={() => setDismissed(true)}>
      <View style={[st.page, { paddingTop: Math.max(insets.top, 24) + 28, paddingBottom: Math.max(insets.bottom, 12) + 12 }]}>
        <View style={st.logo}><Text style={st.logoTxt}>G</Text></View>
        <Text style={st.title}>Allow permissions</Text>
        <Text style={st.desc}>Gozy needs these to track rides and ring you for offers.</Text>

        <View style={st.note}>
          <Text style={st.li}><Text style={st.b}>1. Location</Text> → Allow all the time</Text>
          <Text style={st.li}><Text style={st.b}>2. Notifications</Text> → Allow</Text>
          {Platform.OS === 'android' ? (
            <>
              <Text style={st.li}><Text style={st.b}>3. Battery</Text> → Unrestricted / Allow background</Text>
              <Text style={st.li}><Text style={st.b}>4. Auto launch</Text> → On <Text style={st.dim}>(if your phone has it)</Text></Text>
            </>
          ) : null}
        </View>

        <View style={{ flex: 1 }} />
        {opened > 0 && stillOff ? (
          <View style={st.warn}><Text style={st.warnTxt}>Still missing: {stillOff}</Text></View>
        ) : null}
        <TouchableOpacity style={[st.btn, busy && { opacity: 0.6 }]} onPress={onOpen} disabled={busy} activeOpacity={0.85} accessibilityRole="button">
          <Text style={st.btnTxt}>Open settings</Text>
        </TouchableOpacity>
        <TouchableOpacity style={st.btn2} onPress={() => setDismissed(true)} activeOpacity={0.85} accessibilityRole="button">
          <Text style={st.btn2Txt}>Continue</Text>
        </TouchableOpacity>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  page:    { flex: 1, backgroundColor: Colors.ink, paddingHorizontal: 20 },
  logo:    { width: 44, height: 44, borderRadius: 22, backgroundColor: Colors.teal, alignSelf: 'center', alignItems: 'center', justifyContent: 'center', marginBottom: 16 },
  logoTxt: { color: '#fff', fontWeight: '800', fontSize: 20 },
  title:   { fontSize: 22, fontWeight: '800', color: '#FFFFFF', textAlign: 'center' },
  desc:    { fontSize: 14, color: Colors.mutedSoft, textAlign: 'center', lineHeight: 20, marginTop: 8, marginBottom: 18 },
  note:    { backgroundColor: Colors.card, borderWidth: 1, borderColor: Colors.border, borderRadius: 14, paddingHorizontal: 16, paddingVertical: 8 },
  li:      { fontSize: 15, color: '#E8EEEE', lineHeight: 21, paddingVertical: 7 },
  b:       { fontWeight: '800', color: '#FFFFFF' },
  dim:     { color: Colors.mutedSoft, fontSize: 13 },
  btn:     { backgroundColor: Colors.teal, borderRadius: 14, paddingVertical: 16, alignItems: 'center' },
  btnTxt:  { color: '#FFFFFF', fontWeight: '800', fontSize: 17 },
  btn2:    { borderRadius: 14, paddingVertical: 13, alignItems: 'center', marginTop: 10, borderWidth: 1.5, borderColor: Colors.teal },
  btn2Txt: { color: Colors.tealSoft, fontWeight: '800', fontSize: 15 },
  warn:    { backgroundColor: '#3A1515', borderWidth: 1, borderColor: '#E07070', borderRadius: 10, paddingVertical: 9, paddingHorizontal: 12, marginBottom: 10 },
  warnTxt: { color: '#E07070', fontSize: 13, fontWeight: '700', textAlign: 'center' },
});
