// Home: shift (car) + my trips. Pull down to refresh; refreshes itself every 20 s.
import { useCallback, useEffect, useState } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { useFocusEffect, useRouter } from 'expo-router'
import { Driver, Me, Trip, saveToken } from '../src/api'
import { startForegroundGps, stopForegroundGps } from '../src/location'
import { Btn, Card, Err, Label, s } from '../src/ui'
import { C, PHASE, clock, dayClock } from '../src/theme'
import { loginEvents } from '../src/events'

export default function Home() {
  const router = useRouter()
  const [me, setMe] = useState<Me | null>(null)
  const [trips, setTrips] = useState<Trip[]>([])
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    try { const [m, t] = await Promise.all([Driver.me(), Driver.trips()]); setMe(m); setTrips(t); setErr(null) } catch (e: any) { setErr(e.message) }
  }, [])
  useFocusEffect(useCallback(() => { load(); const t = setInterval(load, 20_000); return () => clearInterval(t) }, [load]))
  useEffect(() => { if (me?.car) startForegroundGps(); else stopForegroundGps() }, [me?.car?.id])

  const open = trips.filter(t => !['completed', 'cancelled', 'no_show'].includes(t.phase))
  const done = trips.filter(t => ['completed', 'no_show'].includes(t.phase))
  const endShift = () => Alert.alert('End shift?', 'You leave the car. New trips will not come to you.', [{ text: 'Keep driving' },
    { text: 'End shift', style: 'destructive', onPress: async () => { setBusy(true); try { await Driver.endShift(); await load() } catch (e: any) { setErr(e.message) } finally { setBusy(false) } } }])
  return (
    <ScrollView style={s.screen} contentContainerStyle={s.pad} refreshControl={<RefreshControl refreshing={false} onRefresh={load} tintColor={C.teal} />}>
      <Text style={s.h1}>Hi {me?.name?.split(' ')[0] ?? ''} 👋</Text>
      <Err text={err} />
      <Card>
        <Label>Shift</Label>
        {me?.car ? <>
          <Text style={s.h2}>{me.car.plate}</Text>
          <Text style={s.muted}>{me.car.make_model ?? ''} {me.car.color ?? ''} · {me.car.vehicle_type === 'executive' ? 'Executive car' : 'Team car'} · since {clock(me.car.started_at)}</Text>
          <Btn title="End shift" kind="danger" onPress={endShift} busy={busy} style={{ marginTop: 8 }} />
        </> : <>
          <Text style={s.muted}>You are not in a car. Scan the QR code inside the car to start your shift.</Text>
          <Btn title="Scan car QR" onPress={() => router.push('/scan')} style={{ marginTop: 8 }} />
        </>}
      </Card>
      <Label>Trips ({open.length})</Label>
      {open.length === 0 && <Text style={s.muted}>No trips right now. New trips appear here and on your phone.</Text>}
      {open.map(t => <TripRow key={t.id} t={t} onPress={() => router.push(`/trip/${t.id}`)} />)}
      {done.length > 0 && <><Label>Done today</Label>{done.map(t => <TripRow key={t.id} t={t} onPress={() => router.push(`/trip/${t.id}`)} />)}</>}
      <Pressable onPress={async () => { await saveToken(null); loginEvents.emit(); router.replace('/login') }} style={{ marginTop: 24, alignSelf: 'center' }}>
        <Text style={s.faint}>Log out</Text></Pressable>
    </ScrollView>
  )
}

function TripRow({ t, onPress }: { t: Trip; onPress: () => void }) {
  const tone = t.phase === 'new' ? C.amber : ['completed'].includes(t.phase) ? C.green : t.phase === 'no_show' ? C.red : C.teal
  return (
    <Pressable onPress={onPress}>
      <Card style={{ borderLeftWidth: 4, borderLeftColor: tone }}>
        <View style={[s.row, { justifyContent: 'space-between' }]}><Text style={s.h2}>{dayClock(t.scheduledFor)}</Text><Text style={[s.faint, { fontFamily: 'monospace' }]}>{t.ref}</Text></View>
        <Text style={s.text}>{t.pickup?.place_name} → {t.destination?.place_name}</Text>
        {t.stops.length > 0 && <Text style={s.faint}>via {t.stops.map(x => x.place_name).join(', ')}</Text>}
        <Text style={s.muted}>{t.user.name} · {t.company}</Text>
        <Text style={{ color: tone, fontWeight: '600' }}>{PHASE[t.phase]}</Text>
      </Card>
    </Pressable>
  )
}
