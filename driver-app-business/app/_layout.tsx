import { useEffect, useState } from 'react'
import { Stack, useRouter, useSegments } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { View, ActivityIndicator } from 'react-native'
import { loadToken, onLoggedOut } from '../src/api'
import { C } from '../src/theme'
import '../src/location'   // registers the background GPS task
import { loginEvents } from '../src/events'

export default function Layout() {
  const [ready, setReady] = useState(false)
  const [logged, setLogged] = useState(false)
  const router = useRouter()
  const seg = useSegments()
  useEffect(() => { loadToken().then(t => { setLogged(!!t); setReady(true) }); onLoggedOut(() => setLogged(false)) }, [])
  useEffect(() => {
    if (!ready) return
    const inLogin = seg[0] === 'login'
    if (!logged && !inLogin) router.replace('/login')
    if (logged && inLogin) router.replace('/')
  }, [ready, logged, seg])
  if (!ready) return <View style={{ flex: 1, backgroundColor: C.bg, justifyContent: 'center' }}><ActivityIndicator color={C.teal} /></View>
  return (
    <>
      <StatusBar style="light" />
      <Stack screenOptions={{ headerStyle: { backgroundColor: C.bg }, headerTintColor: C.text, contentStyle: { backgroundColor: C.bg } }}>
        <Stack.Screen name="login" options={{ headerShown: false }} />
        <Stack.Screen name="index" options={{ title: 'Gozy Business' }} />
        <Stack.Screen name="scan" options={{ title: 'Start shift' }} />
        <Stack.Screen name="trip/[id]" options={{ title: 'Trip' }} />
      </Stack>
      <LoginWatcher onLogin={() => setLogged(true)} />
    </>
  )
}

// login.tsx tells the layout through this tiny event bus
function LoginWatcher({ onLogin }: { onLogin: () => void }) { useEffect(() => loginEvents.on(onLogin), []); return null }
