// Start shift: scan the QR code inside the car (or type the code under it).
import { useRef, useState } from 'react'
import { Text, TextInput, View } from 'react-native'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { useRouter } from 'expo-router'
import { Driver } from '../src/api'
import { Btn, Err, s } from '../src/ui'
import { C } from '../src/theme'

export default function Scan() {
  const router = useRouter()
  const [perm, ask] = useCameraPermissions()
  const [code, setCode] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const start = async (qr: string) => {
    if (lock.current) return
    lock.current = true; setBusy(true); setErr(null)
    try { await Driver.startShift(qr.trim()); router.back() } catch (e: any) { setErr(e.message); setTimeout(() => { lock.current = false }, 2500) } finally { setBusy(false) }
  }
  return (
    <View style={[s.screen, s.pad]}>
      {perm?.granted ? (
        <View style={{ height: 320, borderRadius: 16, overflow: 'hidden', borderWidth: 2, borderColor: C.teal }}>
          <CameraView style={{ flex: 1 }} barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={r => start(r.data)} />
        </View>
      ) : <Btn title="Allow camera to scan" onPress={ask} />}
      <Text style={s.muted}>Or type the code printed under the QR:</Text>
      <TextInput style={[s.input, { fontFamily: 'monospace', letterSpacing: 2 }]} value={code} onChangeText={t => setCode(t.toUpperCase())} autoCapitalize="characters" placeholder="A1B2C3D4E5" placeholderTextColor={C.faint} />
      <Err text={err} />
      <Btn title="Start shift" onPress={() => start(code)} busy={busy} disabled={code.length < 4} />
    </View>
  )
}
