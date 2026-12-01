import { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet,
  KeyboardAvoidingView, Platform, ActivityIndicator, Alert,
  Image, Dimensions,
} from 'react-native';
import { useRouter } from 'expo-router';
import { supabase } from '@/lib/supabase';
import { phoneToEmail } from '@/lib/phone';
import { Colors, Space, Radius, FontSize } from '@/theme/tokens';

const { width } = Dimensions.get('window');

export default function LoginScreen() {
  const router = useRouter();
  const [phone, setPhone]       = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading]   = useState(false);

  async function signIn() {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 9) {
      Alert.alert('Enter your mobile number');
      return;
    }
    if (!password) {
      Alert.alert('Enter your password');
      return;
    }

    setLoading(true);
    try {
      const email = phoneToEmail(phone);
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) {
        Alert.alert('Could not sign in', 'Check your number and password, or contact Gozy ops.');
        return;
      }
      // Route through the entry gate — it checks the account is linked before the tabs.
      router.replace('/');
    } catch (e) {
      Alert.alert('Could not sign in', 'Network problem — please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.logoArea}>
        <Image
          source={require('../../assets/gozy-logo-alpha.png')}
          style={styles.logo}
          resizeMode="contain"
        />
        <View style={styles.driverBadge}>
          <Text style={styles.driverLabel}>DRIVER</Text>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>Welcome back.</Text>
        <Text style={styles.subtitle}>Sign in with your phone number and password.</Text>

        <Text style={styles.fieldLabel}>Mobile number</Text>
        <View style={styles.inputRow}>
          <TextInput
            style={styles.input}
            placeholder="050 123 4567"
            placeholderTextColor={Colors.muted}
            keyboardType="phone-pad"
            value={phone}
            onChangeText={setPhone}
            maxLength={18}
            autoFocus
            returnKeyType="next"
          />
        </View>

        <Text style={styles.fieldLabel}>Password</Text>
        <View style={styles.inputRow}>
          <TextInput
            style={styles.input}
            placeholder="Your password"
            placeholderTextColor={Colors.muted}
            secureTextEntry
            value={password}
            onChangeText={setPassword}
            returnKeyType="done"
            onSubmitEditing={signIn}
          />
        </View>

        <TouchableOpacity
          style={[styles.btn, loading && styles.btnDisabled]}
          onPress={signIn}
          disabled={loading}
        >
          {loading
            ? <ActivityIndicator color={Colors.surface} />
            : <Text style={styles.btnText}>Sign in</Text>
          }
        </TouchableOpacity>

        <Text style={styles.footNote}>
          Registered drivers only. Forgot your password? Contact Gozy ops to reset it.
        </Text>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container:    { flex: 1, backgroundColor: Colors.ink, justifyContent: 'center', paddingHorizontal: Space.page },
  logoArea:     { alignItems: 'center', marginBottom: 40 },
  logo:         { width: width * 0.52, height: 72 },
  driverBadge:  { marginTop: 10, borderWidth: 1, borderColor: Colors.border, borderRadius: Radius.full, paddingVertical: 4, paddingHorizontal: 14 },
  driverLabel:  { color: Colors.muted, fontSize: 10, letterSpacing: 3, fontFamily: 'monospace' },
  card:         { backgroundColor: Colors.card, borderRadius: Radius.xl, padding: Space.xxl, borderWidth: 1, borderColor: Colors.border },
  title:        { color: Colors.surface, fontSize: FontSize.h2, fontWeight: '600', marginBottom: 6 },
  subtitle:     { color: Colors.muted, fontSize: FontSize.body, marginBottom: 20, lineHeight: 22 },
  fieldLabel:   { color: Colors.mutedSoft, fontSize: FontSize.cap, fontFamily: 'monospace', letterSpacing: 0.5, textTransform: 'uppercase', marginBottom: 7 },
  inputRow:     { flexDirection: 'row', alignItems: 'center', backgroundColor: Colors.inkSoft, borderRadius: Radius.md, borderWidth: 1, borderColor: Colors.border, paddingLeft: 14, marginBottom: 16 },
  input:        { flex: 1, color: Colors.surface, fontSize: FontSize.bodyL, paddingVertical: 16, paddingRight: 14 },
  btn:          { backgroundColor: Colors.teal, borderRadius: Radius.md, paddingVertical: 18, alignItems: 'center', marginBottom: 12, marginTop: 4 },
  btnDisabled:  { opacity: 0.5 },
  btnText:      { color: Colors.surface, fontSize: FontSize.bodyL, fontWeight: '600' },
  footNote:     { color: Colors.muted, fontSize: 11, textAlign: 'center', lineHeight: 17, marginTop: 4 },
});
