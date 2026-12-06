import { useEffect, useState } from 'react'
import { Card, Table, Spinner, Notice, useData, Button, Input, Select, Field, Pill, Modal } from '@shared/ui'
import { O } from '../lib'

export function Cars() {
  const { data, error, reload } = useData(() => O.get('/api/ops/b/vehicles'))
  const hubs = useData(() => O.get('/api/ops/b/hubs'))
  const [add, setAdd] = useState(false)
  const [qr, setQr] = useState<any>(null)
  const [f, setF] = useState({ plate: '', vehicleType: 'team', makeModel: '', color: '', partner: '', hub: '', site: '' })
  const [err, setErr] = useState<string | null>(null)
  const H = hubs.data as any
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between"><h1 className="text-xl font-semibold">Cars</h1><Button onClick={() => setAdd(true)}>Add car</Button></div>
      <Notice>{error}</Notice>
      <Card>{!data ? <Spinner /> : <Table head={['Plate', 'Type', 'Model', 'Hub / site', 'Driver now', 'Dedicated to', 'In-car QR', 'Status', '']}
        rows={(data as any[]).map(v => [<b>{v.plate}</b>, <Pill tone={v.vehicle_type === 'executive' ? 'blue' : 'grey'}>{v.vehicle_type}</Pill>, `${v.make_model ?? ''} ${v.color ?? ''}`,
          `${v.hub ?? '—'} / ${v.site ?? '—'}`, v.driver ?? '—', v.dedicated_to ?? '—', <button className="font-mono text-xs text-gozy-teal underline" onClick={() => setQr(v)}>{v.qr_code}</button>,
          <Pill tone={v.status === 'active' ? 'green' : v.status === 'maintenance' ? 'amber' : 'grey'}>{v.status}</Pill>,
          <Select value={v.status} onChange={async s => { await O.patch(`/api/ops/b/vehicles/${v.id}`, { status: s }); reload() }} className="max-w-[140px] py-1 text-xs"
            options={[['active', 'Active'], ['maintenance', 'Maintenance'], ['archived', 'Archived']]} />])} />}</Card>
      {add && <Modal title="Add car" onClose={() => setAdd(false)}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Plate"><Input value={f.plate} onChange={e => setF({ ...f, plate: e.target.value })} placeholder="Dubai A 12345" /></Field>
          <Field label="Type"><Select value={f.vehicleType} onChange={v => setF({ ...f, vehicleType: v })} options={[['team', 'Team car'], ['executive', 'Executive car']]} /></Field>
          <Field label="Model"><Input value={f.makeModel} onChange={e => setF({ ...f, makeModel: e.target.value })} placeholder="BYD Atto 3" /></Field>
          <Field label="Colour"><Input value={f.color} onChange={e => setF({ ...f, color: e.target.value })} /></Field>
          <Field label="Fleet partner"><Input value={f.partner} onChange={e => setF({ ...f, partner: e.target.value })} /></Field>
          <Field label="Hub"><Select value={f.hub} onChange={v => setF({ ...f, hub: v })} options={[['', '—'], ...((H?.hubs ?? []) as any[]).map(h => [h.code, `${h.code} ${h.name}`] as [string, string])]} /></Field>
          <Field label="Site"><Select value={f.site} onChange={v => setF({ ...f, site: v })} options={[['', '—'], ...((H?.sites ?? []) as any[]).map(s => [s.code, `${s.code} ${s.name}`] as [string, string])]} /></Field>
        </div>
        <div className="mt-3"><Notice>{err}</Notice></div>
        <div className="mt-4"><Button onClick={async () => { try { await O.post('/api/ops/b/vehicles', f); setAdd(false); reload() } catch (e: any) { setErr(e.message) } }}>Add</Button></div></Modal>}
      {qr && <Modal title={`In-car QR · ${qr.plate}`} onClose={() => setQr(null)}>
        <div className="text-center"><QrImg id={qr.id} />
          <div className="mt-2 font-mono text-lg">{qr.qr_code}</div><p className="mt-2 text-xs text-gozy-faint">Print and stick it inside the car. The driver scans it (or types the code) to start the shift.</p></div></Modal>}
    </div>
  )
}

function QrImg({ id }: { id: string }) {
  const [u, setU] = useState<string | null>(null)
  useEffect(() => { O.blobUrl(`/api/ops/b/vehicles/${id}/qr.png`).then(setU) }, [id])
  return u ? <img className="mx-auto w-56" alt="QR" src={u} /> : <Spinner />
}
