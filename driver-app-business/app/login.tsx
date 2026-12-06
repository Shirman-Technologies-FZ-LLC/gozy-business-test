import { useState } from 'react'
import { KeyboardAvoidingView, Platform, Text, TextInput, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Driver, saveToken } from '../src/api'
import { loginEvents } from '../src/events'
import { Btn, Err, s } from '../src/ui'
import { C } from '../src/theme'

export default function Login() {
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [step, setStep] = useState<'phone' | 'code'>('phone')
  const [testCode, setTestCode] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const ask = async () => {
    setBusy(true); setErr(null)
    try { const r = await Driver.askCode(phone); setTestCode(r.testCode ?? null); setStep('code') } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  const verify = async () => {
    setBusy(true); setErr(null)
    try { const r = await Driver.verify(phone, code); await saveToken(r.token); loginEvents.emit() } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  return (
    <SafeAreaView style={s.screen}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={[s.pad, { flex: 1, justifyContent: 'center' }]}>
        <View style={{ alignItems: 'center', marginBottom: 24 }}>
          <View style={{ width: 64, height: 64, borderRadius: 18, backgroundColor: C.teal, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: '#fff', fontSize: 32, fontWeight: '800' }}>G</Text></View>
          <Text style={[s.h1, { marginTop: 12 }]}>Gozy Business Driver</Text>
        </View>
        {step === 'phone' ? <>
          <Text style={s.muted}>Your phone number</Text>
          <TextInput style={s.input} value={phone} onChangeText={setPhone} keyboardType="phone-pad" placeholder="+971 50 123 4567" placeholderTextColor={C.faint} autoFocus />
          <Err text={err} />
          <Btn title="Send me a code" onPress={ask} busy={busy} disabled={phone.replace(/\D/g, '').length < 9} />
        </> : <>
          <Text style={s.muted}>We sent a 6-digit code by WhatsApp to {phone}.</Text>
          {testCode && <Text style={{ color: C.amber, fontSize: 15 }}>TEST server — your code is {testCode}</Text>}
          <TextInput style={[s.input, { letterSpacing: 6, fontSize: 22, textAlign: 'center' }]} value={code} onChangeText={t => setCode(t.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={6} autoFocus />
          <Err text={err} />
          <Btn title="Log in" onPress={verify} busy={busy} disabled={code.length !== 6} />
          <Btn title="Back" kind="secondary" onPress={() => { setStep('phone'); setErr(null) }} />
        </>}
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}
