import { useEffect, useState } from 'react';
import { Redirect } from 'expo-router';
import { View, Text, ActivityIndicator, StyleSheet, TouchableOpacity } from 'react-native';
import { supabase } from '../src/lib/supabase';
import { getDriverId, clearDriverId, driverIdReadFailed } from '../src/lib/api';   // Build 32: driverIdReadFailed

type State = 'checking' | 'login' | 'tabs' | 'not_linked';

export default function Index() {
  const [state, setState] = useState<State>('checking');

  useEffect(() => {
    let mounted = true;

    async function resolve() {
      const { data: { session } } = await supabase.auth.getSession();
      if (!mounted) return;
      if (!session) { clearDriverId(); setState('login'); return; }

      // Signed in — but is this session linked to a driver the backend knows?
      const driverId = await getDriverId(true);
      if (!mounted) return;
      // Build 32: with no network the read fails — that is not "not linked". A saved
      // session goes to the tabs (they reload by themselves); never offer sign-out.
      if (!driverId && driverIdReadFailed()) { setState('tabs'); return; }
      setState(driverId ? 'tabs' : 'not_linked');
    }

    resolve();

    // Re-resolve whenever login/logout happens while this screen shows.
    // IMPORTANT: defer the work out of the auth callback. Calling awaited Supabase
    // functions directly inside onAuthStateChange can deadlock (supabase-js v2), which
    // would strand the app on the login screen after a cold start even though the
    // session is saved. setTimeout(0) lets the callback return first, then we resolve.
    const { data: sub } = supabase.auth.onAuthStateChange(() => {
      clearDriverId();
      if (mounted) { setState('checking'); setTimeout(() => { if (mounted) resolve(); }, 0); }
    });

    return () => { mounted = false; sub.subscription.unsubscribe(); };
  }, []);

  if (state === 'checking') {
    return (
      <View style={styles.center}>
        <ActivityIndicator color="#1F7A82" size="large" />
      </View>
    );
  }

  // Signed in but the backend doesn't recognise this account — ops must link it,
  // OR this is an old/wrong login. Give a way out: sign out → back to login.
  if (state === 'not_linked') {
    return (
      <View style={[styles.center, { padding: 28 }]}>
        <Text style={styles.title}>Account not set up</Text>
        <Text style={styles.body}>
          You're signed in, but this account isn't linked to a driver yet. If you used the wrong
          number, sign out and try again. Otherwise contact Gozy ops to set it up.
        </Text>
        <TouchableOpacity
          style={styles.btn}
          onPress={() => { clearDriverId(); supabase.auth.signOut(); }}
          activeOpacity={0.85}
        >
          <Text style={styles.btnTxt}>Sign out and use another number</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return <Redirect href={state === 'tabs' ? '/(tabs)/today' : '/(auth)/login'} />;
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: '#0E1F22', alignItems: 'center', justifyContent: 'center' },
  title:  { color: '#FBFAF7', fontSize: 20, fontWeight: '700', marginBottom: 10, textAlign: 'center' },
  body:   { color: '#7C9195', fontSize: 14, lineHeight: 21, textAlign: 'center', maxWidth: 320 },
  btn:    { marginTop: 26, borderWidth: 1, borderColor: '#1F7A82', borderRadius: 12, paddingVertical: 14, paddingHorizontal: 24 },
  btnTxt: { color: '#2EA0A8', fontSize: 15, fontWeight: '700' },
});
