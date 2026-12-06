import { useState } from 'react'
import { Modal, Table, Button, Notice, Spinner, useData, Pill } from '@shared/ui'
import { dayTime } from '@shared/format'
import { O } from '../lib'

/** Assign a driver to a trip: engine's suggestions first, then every driver. */
export function AssignTrip({ trip, onClose, onDone }: { trip: any; onClose: () => void; onDone: () => void }) {
  const cand = useData(() => O.get(`/api/ops/b/trips/${trip.id}/candidates`))
  const all = useData(() => O.get('/api/ops/b/drivers'))
  const [err, setErr] = useState<string | null>(null)
  const assign = async (driverId: string) => { try { await O.post(`/api/ops/b/trips/${trip.id}/assign`, { driverId }); onDone() } catch (e: any) { setErr(e.message) } }
  const best = new Set(((cand.data ?? []) as any[]).map(c => c.driverId))
  return (
    <Modal title={`Assign trip ${trip.ref}`} onClose={onClose} wide>
      <p className="text-sm text-gozy-muted">{dayTime(trip.at)} · {trip.company.name} · {trip.user.name} · {trip.from} → {trip.to} · {trip.vehicleType === 'executive' ? 'Executive car' : 'Team car'}</p>
      <Notice>{err}</Notice>
      <h4 className="mb-1 mt-4 text-sm font-semibold">Engine suggests (free, right car type)</h4>
      {!cand.data ? <Spinner /> : <Table head={['Driver', 'Car', 'Why', '']} empty="No free car of this type."
        rows={(cand.data as any[]).map(c => [c.driverName, c.plate, <Pill tone={c.rank <= 2 ? 'green' : 'grey'}>{c.why}</Pill>, <Button small onClick={() => assign(c.driverId)}>Assign</Button>])} />}
      <h4 className="mb-1 mt-5 text-sm font-semibold">All drivers (the Gozy team decides)</h4>
      {!all.data ? <Spinner /> : <Table head={['Driver', 'Car now', 'On trip', 'Open trips', '']}
        rows={(all.data as any[]).filter(d => d.status === 'active' && !best.has(d.id)).map(d => [d.name, d.plate ? `${d.plate} · ${d.vehicle_type}` : 'no car', d.on_trip ?? '—', d.open_trips,
          <Button small kind="secondary" onClick={() => assign(d.id)}>Assign</Button>])} />}
    </Modal>
  )
}
