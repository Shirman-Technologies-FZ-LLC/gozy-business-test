import { useEffect, useState } from 'react'
import { Card, Stat, Table, PhasePill, Spinner, Notice, useData, Button } from '@shared/ui'
import { dayTime, dayLabel } from '@shared/format'
import { O } from '../lib'
import { AssignTrip } from './AssignTrip'

export function Live({ go }: { go: (to: string) => void }) {
  const { data: d, error, reload } = useData(() => O.get('/api/ops/b/overview'))
  const [assign, setAssign] = useState<any>(null)
  const [msg, setMsg] = useState<string | null>(null)
  useEffect(() => { const t = setInterval(reload, 20_000); return () => clearInterval(t) }, [])
  if (error) return <Notice>{error}</Notice>
  if (!d) return <Spinner />
  return (
    <div className="space-y-6">
      <div className="flex items-end justify-between"><div><h1 className="text-xl font-semibold">Live</h1><p className="text-sm text-gozy-faint">{dayLabel(d.day)} · refreshes every 20 s</p></div>
        <Button kind="secondary" onClick={() => go('trips')}>All trips today</Button></div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <Stat label="Cars" value={d.cars.total} sub={`${d.cars.maintenance} in maintenance`} />
        <Stat label="On shift" value={d.cars.on_shift} tone="teal" />
        <Stat label="On trip" value={d.cars.on_trip} />
        <Stat label="Free" value={d.cars.free} tone="teal" />
        <Stat label="Trips today" value={d.trips.total} sub={`${d.trips.completed} done · ${d.trips.cancelled} cancelled · ${d.trips.no_show} no-show`} />
        <Stat label="No driver yet" value={d.trips.no_driver} tone={d.trips.no_driver ? 'amber' : undefined} />
      </div>
      {msg && <Notice tone="green">{msg}</Notice>}
      <Card title="Needs a driver (next 3 hours)">
        <Table head={['Pickup', 'Trip', 'Company', 'User', 'Route', 'Car type', 'Status', '']} empty="Every trip in the next 3 hours has a driver ✓"
          rows={d.needsDriver.map((t: any) => [dayTime(t.at), <span className="font-mono text-xs">{t.ref}</span>, t.company.name, t.user.name, `${t.from} → ${t.to}`,
            t.vehicleType, <PhasePill phase={t.phase} />, <div className="flex gap-1">
              <Button small onClick={async () => { try { const r = await O.post(`/api/ops/b/trips/${t.id}/auto-assign`); setMsg(`${t.ref}: ${r.driver} · ${r.plate} (${r.why})`); reload() } catch (e: any) { setMsg(`${t.ref}: ${e.message}`) } }}>Auto</Button>
              <Button small kind="secondary" onClick={() => setAssign(t)}>Choose</Button></div>])} />
      </Card>
      <p className="text-sm text-gozy-faint">{d.companies.active} active companies.</p>
      {assign && <AssignTrip trip={assign} onClose={() => setAssign(null)} onDone={() => { setAssign(null); reload() }} />}
    </div>
  )
}
