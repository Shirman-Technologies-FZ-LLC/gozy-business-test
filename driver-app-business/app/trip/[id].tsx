// One trip. One big button for the next step (drivers acknowledge, they cannot decline — B5):
//   Got it → I'm on my way → Arrived → Start trip → (stops: Arrived at stop / Leave stop) → Complete trip
// No-show only after the free waiting time (pickup 20 min, airport 40 min). Navigate / call / WhatsApp the user.
import { useCallback, useEffect, useState } from 'react'
import { Alert, Linking, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { Driver, Place, Trip } from '../../src/api'
import { setTripGps } from '../../src/location'
import { Btn, Card, Err, Label, s } from '../../src/ui'
import { C, PHASE, dayClock } from '../../src/theme'

function nav(p: Place | null) {
  if (!p) return
  const q = p.lat != null ? `${p.lat},${p.lng}` : encodeURIComponent(p.address)
  Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${q}&travelmode=driving`)
}

export default function TripScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const [t, setT] = useState<Trip | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(Date.now())
  const load = useCallback(async () => { try { setT(await Driver.trip(id)); setErr(null) } catch (e: any) { setErr(e.message) } }, [id])
  useFocusEffect(useCallback(() => { load(); const a = setInterval(load, 15_000); const b = setInterval(() => setNow(Date.now()), 1000); return () => { clearInterval(a); clearInterval(b) } }, [load]))
  useEffect(() => { if (t) setTripGps(['to_pickup', 'at_pickup', 'driving'].includes(t.phase)) }, [t?.phase])

  const step = async (action: string, sequence?: number) => {
    setBusy(true); setErr(null)
    try { setT((await Driver.step(id, action, sequence)).trip) } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  if (!t) return <View style={[s.screen, s.pad]}><Err text={err} /><Text style={s.muted}>Loading…</Text></View>

  const nextStop = t.stops.find(x => !x.departedAt)
  const atStop = nextStop?.arrivedAt && !nextStop.departedAt
  let main: { title: string; run: () => void } | null = null
  if (t.phase === 'new') main = { title: 'Got it', run: () => step('ack') }
  else if (t.phase === 'acknowledged') main = { title: "I'm on my way", run: () => step('start') }
  else if (t.phase === 'to_pickup') main = { title: 'Arrived at pickup', run: () => step('arrive') }
  else if (t.phase === 'at_pickup') main = { title: 'User is in — start trip', run: () => step('begin') }
  else if (t.phase === 'driving' && nextStop && !atStop) main = { title: `Arrived at stop ${nextStop.sequence}`, run: () => step('arrive_stop', nextStop.sequence) }
  else if (t.phase === 'driving' && nextStop && atStop) main = { title: `Leave stop ${nextStop.sequence}`, run: () => step('depart_stop', nextStop.sequence) }
  else if (t.phase === 'driving') main = { title: 'Complete trip', run: () => Alert.alert('Complete the trip?', 'The user has reached the destination.', [{ text: 'Not yet' }, { text: 'Complete', onPress: () => step('complete') }]) }

  const navTo = t.phase === 'driving' ? (nextStop && !atStop ? nextStop : t.destination) : t.pickup
  const phone = t.user.phone?.replace(/\D/g, '')
  return (
    <ScrollView style={s.screen} contentContainerStyle={s.pad} refreshControl={<RefreshControl refreshing={false} onRefresh={load} tintColor={C.teal} />}>
      <Stack.Screen options={{ title: t.ref }} />
      <Card>
        <Label>{PHASE[t.phase]}</Label>
        <Text style={s.h1}>{dayClock(t.scheduledFor)}</Text>
        <Text style={s.muted}>{t.company} · {t.vehicleType === 'executive' ? 'Executive car' : 'Team car'}</Text>
        {t.flightNo && <Text style={{ color: C.blue }}>✈ Flight {t.flightNo}</Text>}
        {t.note && <Text style={{ color: C.amber }}>📝 {t.note}</Text>}
      </Card>
      <Card>
        <Label>User</Label>
        <Text style={s.h2}>{t.user.name}</Text>
        {phone && <View style={[s.row, { marginTop: 6 }]}>
          <Btn title="Call" kind="secondary" onPress={() => Linking.openURL(`tel:+${phone}`)} style={{ flex: 1 }} />
          <Btn title="WhatsApp" kind="secondary" onPress={() => Linking.openURL(`https://wa.me/${phone}`)} style={{ flex: 1 }} /></View>}
      </Card>
      <Card>
        <Label>Route</Label>
        <Stop icon="📍" p={t.pickup} done={['driving', 'completed'].includes(t.phase)} />
        {t.stops.map(x => <Stop key={x.sequence} icon="➕" p={x} done={!!x.departedAt} />)}
        <Stop icon="🏁" p={t.destination} done={t.phase === 'completed'} />
      </Card>
      {t.phase === 'at_pickup' && <Waiting since={t} now={now} />}
      <Err text={err} />
      {main && <Btn title={main.title} onPress={main.run} busy={busy} />}
      {navTo && !['completed', 'cancelled', 'no_show'].includes(t.phase) && <Btn title={`Navigate to ${navTo.place_name}`} kind="secondary" onPress={() => nav(navTo)} />}
      {t.phase === 'at_pickup' && <Btn title="User did not come (no-show)" kind="danger" disabled={busy}
        onPress={() => Alert.alert('Mark as no-show?', 'Only after you waited and tried to call the user.', [{ text: 'Keep waiting' }, { text: 'No-show', style: 'destructive', onPress: () => step('no_show') }])} />}
      {t.phase === 'completed' && <Card><Text style={s.h2}>Trip complete ✓</Text><Text style={s.muted}>{t.km != null ? `${t.km} km` : ''}</Text></Card>}
      {t.phase === 'cancelled' && <Card><Text style={[s.h2, { color: C.red }]}>This trip was cancelled.</Text></Card>}
    </ScrollView>
  )
}

function Stop({ icon, p, done }: { icon: string; p: Place | null; done: boolean }) {
  if (!p) return null
  return <View style={{ flexDirection: 'row', gap: 10, paddingVertical: 6, opacity: done ? 0.5 : 1 }}><Text style={{ fontSize: 18 }}>{icon}</Text>
    <View style={{ flex: 1 }}><Text style={s.text}>{p.place_name}</Text><Text style={s.faint}>{p.address}</Text></View></View>
}

function Waiting({ since, now }: { since: Trip; now: number }) {
  const start = since.arrivedAt ? new Date(since.arrivedAt).getTime() : now
  const secs = Math.max(0, Math.floor((now - start) / 1000))
  const free = since.airportPickup ? 40 : 20
  return <Card><Label>Waiting</Label><Text style={[s.h1, { color: secs > free * 60 ? C.amber : C.text }]}>{Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}</Text>
    <Text style={s.muted}>Free waiting {free} min. After that the company is charged per started 30 min. No-show is possible after {free} min.</Text></Card>
}
