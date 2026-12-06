import { useState } from 'react'
import { Card, Table, Spinner, Notice, useData, Button, Input, Select, Field, Pill } from '@shared/ui'
import { O } from '../lib'

const EMIRATES = ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Umm Al Quwain', 'Ras Al Khaimah', 'Fujairah'].map(e => [e, e] as [string, string])

export function Hubs() {
  const { data, error, reload } = useData(() => O.get('/api/ops/b/hubs'))
  const [h, setH] = useState({ name: '', emirate: 'Dubai', address: '', parkingSpots: '' })
  const [s, setS] = useState({ name: '', emirate: 'Dubai', hub: '', address: '', parkingSpots: '' })
  const [err, setErr] = useState<string | null>(null)
  const d = data as any
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Hubs & sites</h1>
      <p className="text-sm text-gozy-faint">Hub = where cars park and charge (DH01). Site = parking near company offices (DS01). Each office is mapped to one site, each site to one hub.</p>
      <Notice>{error ?? err}</Notice>
      {!d ? <Spinner /> : <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Hubs"><Table head={['Code', 'Name', 'Emirate', 'Parking', 'Charging']} rows={d.hubs.map((x: any) => [<span className="font-mono">{x.code}</span>, x.name, x.emirate, x.parking_spots ?? '—', x.charging ? <Pill tone="green">yes</Pill> : 'no'])} />
          <div className="mt-4 grid gap-2 border-t border-gozy-border pt-4 sm:grid-cols-2">
            <Field label="New hub name"><Input value={h.name} onChange={e => setH({ ...h, name: e.target.value })} /></Field>
            <Field label="Emirate"><Select value={h.emirate} onChange={v => setH({ ...h, emirate: v })} options={EMIRATES} /></Field>
            <Field label="Address"><Input value={h.address} onChange={e => setH({ ...h, address: e.target.value })} /></Field>
            <Field label="Parking spots"><Input type="number" value={h.parkingSpots} onChange={e => setH({ ...h, parkingSpots: e.target.value })} /></Field>
          </div>
          <div className="mt-2"><Button small disabled={!h.name} onClick={async () => { try { await O.post('/api/ops/b/hubs', { ...h, parkingSpots: h.parkingSpots ? Number(h.parkingSpots) : null }); setH({ ...h, name: '', address: '' }); reload() } catch (e: any) { setErr(e.message) } }}>Add hub</Button></div>
        </Card>
        <Card title="Sites"><Table head={['Code', 'Name', 'Hub', 'Offices mapped', 'Parking']} rows={d.sites.map((x: any) => [<span className="font-mono">{x.code}</span>, x.name, x.hub ?? '—', x.offices ?? '—', x.parking_spots ?? '—'])} />
          <div className="mt-4 grid gap-2 border-t border-gozy-border pt-4 sm:grid-cols-2">
            <Field label="New site name"><Input value={s.name} onChange={e => setS({ ...s, name: e.target.value })} /></Field>
            <Field label="Hub"><Select value={s.hub} onChange={v => setS({ ...s, hub: v })} options={[['', '—'], ...d.hubs.map((x: any) => [x.code, `${x.code} ${x.name}`])]} /></Field>
            <Field label="Emirate"><Select value={s.emirate} onChange={v => setS({ ...s, emirate: v })} options={EMIRATES} /></Field>
            <Field label="Address"><Input value={s.address} onChange={e => setS({ ...s, address: e.target.value })} /></Field>
          </div>
          <div className="mt-2"><Button small disabled={!s.name} onClick={async () => { try { await O.post('/api/ops/b/sites', { ...s, parkingSpots: s.parkingSpots ? Number(s.parkingSpots) : null }); setS({ ...s, name: '', address: '' }); reload() } catch (e: any) { setErr(e.message) } }}>Add site</Button></div>
        </Card>
      </div>}
    </div>
  )
}
