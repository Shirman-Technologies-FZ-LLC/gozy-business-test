import { useState } from 'react'
import { Card, Table, Spinner, Notice, useData, Button, Input, Field, Pill } from '@shared/ui'
import { P } from '../lib'

export function Places() {
  const { data, error, reload } = useData(() => P.get('/api/portal/places'))
  const [f, setF] = useState({ label: '', address: '' })
  const [err, setErr] = useState<string | null>(null)
  const rows = (data ?? []) as any[]
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Places</h1>
      <p className="text-sm text-gozy-faint">People can book by these names on WhatsApp ("office", "T3 arrivals"). Offices are set up with the Gozy team.</p>
      <Notice>{error}</Notice>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Company places" className="lg:col-span-2">{!data ? <Spinner /> :
          <Table head={['Name', 'Code', 'Kind', 'Address', '']} rows={rows.map(p => [<b>{p.label}</b>, <span className="font-mono text-xs">{p.code ?? '—'}</span>,
            <Pill tone={p.kind === 'office' ? 'blue' : 'grey'}>{p.kind === 'office' ? 'Office' : 'Shared place'}</Pill>, p.address_text,
            p.kind === 'shared' ? <Button kind="ghost" small onClick={async () => { await P.del(`/api/portal/places/${p.id}`); reload() }}>Remove</Button> : null])} />}</Card>
        <Card title="Add a shared place">
          <div className="space-y-3">
            <Field label="Name people will use"><Input value={f.label} onChange={e => setF({ ...f, label: e.target.value })} placeholder="Client site JLT" /></Field>
            <Field label="Address"><Input value={f.address} onChange={e => setF({ ...f, address: e.target.value })} placeholder="Cluster X, JLT, Dubai" /></Field>
            <Notice>{err}</Notice>
            <Button disabled={!f.label || !f.address} onClick={async () => { try { await P.post('/api/portal/places', f); setF({ label: '', address: '' }); setErr(null); reload() } catch (e: any) { setErr(e.message) } }}>Add place</Button>
          </div>
        </Card>
      </div>
    </div>
  )
}
