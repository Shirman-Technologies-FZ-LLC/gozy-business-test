import { useState } from 'react'
import { Card, Table, Spinner, Notice, useData, Button, Input, Select, Field, Pill, Modal } from '@shared/ui'
import { dayTime } from '@shared/format'
import { O } from '../lib'

export function Drivers() {
  const { data, error, reload } = useData(() => O.get('/api/ops/b/drivers'))
  const cars = useData(() => O.get('/api/ops/b/vehicles'))
  const [add, setAdd] = useState(false)
  const [f, setF] = useState({ name: '', phone: '' })
  const [car, setCar] = useState<any>(null)
  const [err, setErr] = useState<string | null>(null)
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between"><h1 className="text-xl font-semibold">Drivers</h1><Button onClick={() => setAdd(true)}>Add driver</Button></div>
      <p className="text-sm text-gozy-faint">Drivers log in to the driver app with their phone and a code, then scan the QR code inside the car to start the shift.</p>
      <Notice>{error}</Notice>
      <Card>{!data ? <Spinner /> : <Table head={['Driver', 'Phone', 'Car now', 'Shift since', 'On trip', 'Open trips', 'Status', '']}
        rows={(data as any[]).map(d => [<b>{d.name}</b>, d.phone, d.plate ? `${d.plate} · ${d.vehicle_type}` : '—', d.shift_since ? dayTime(d.shift_since) : '—', d.on_trip ?? '—', d.open_trips,
          <Pill tone={d.status === 'active' ? 'green' : 'grey'}>{d.status}</Pill>,
          <div className="flex gap-1"><Button small kind="secondary" onClick={() => setCar(d)}>Car</Button>
            <Button small kind="ghost" onClick={async () => { await O.patch(`/api/ops/b/drivers/${d.id}`, { status: d.status === 'active' ? 'inactive' : 'active' }); reload() }}>{d.status === 'active' ? 'Deactivate' : 'Activate'}</Button></div>])} />}</Card>
      {add && <Modal title="Add driver" onClose={() => setAdd(false)}>
        <div className="space-y-3"><Field label="Name"><Input value={f.name} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="Phone (driver app login)"><Input value={f.phone} onChange={e => setF({ ...f, phone: e.target.value })} placeholder="+971 50 123 4567" /></Field>
          <Notice>{err}</Notice>
          <Button onClick={async () => { try { await O.post('/api/ops/b/drivers', f); setAdd(false); setF({ name: '', phone: '' }); reload() } catch (e: any) { setErr(e.message) } }}>Add</Button></div></Modal>}
      {car && <SetCar driver={car} cars={(cars.data ?? []) as any[]} onClose={() => setCar(null)} onDone={() => { setCar(null); reload(); cars.reload() }} />}
    </div>
  )
}

function SetCar({ driver, cars, onClose, onDone }: { driver: any; cars: any[]; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState(driver.vehicle_id ?? '')
  return (
    <Modal title={`Car for ${driver.name}`} onClose={onClose}>
      <Select value={v} onChange={setV} options={[['', 'No car (end shift)'], ...cars.filter(c => c.status === 'active').map(c => [c.id, `${c.plate} · ${c.vehicle_type}${c.driver && c.driver !== driver.name ? ` (now ${c.driver})` : ''}`] as [string, string])]} />
      <p className="mt-2 text-xs text-gozy-faint">Usually the driver scans the car QR in the app. Use this only when the app can't.</p>
      <div className="mt-4"><Button onClick={async () => { await O.post(`/api/ops/b/drivers/${driver.id}/car`, { vehicleId: v || null }); onDone() }}>Save</Button></div>
    </Modal>
  )
}
