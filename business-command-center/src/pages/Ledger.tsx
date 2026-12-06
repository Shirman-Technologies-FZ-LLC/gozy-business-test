import { useState } from 'react'
import { Card, Table, Spinner, Notice, useData, Button, Select, Input } from '@shared/ui'
import { dayTime, num, REASON } from '@shared/format'
import { O } from '../lib'

export function Ledger() {
  const cos = useData(() => O.get('/api/ops/b/companies'))
  const [co, setCo] = useState('')
  const { data, error } = useData(() => O.get(`/api/ops/b/ledger${co ? `?company=${co}` : ''}`), [co])
  const [month, setMonth] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Tokens</h1>
      <Card><div className="flex flex-wrap items-end gap-3">
        <Select value={co} onChange={setCo} className="max-w-xs" options={[['', 'All companies'], ...((cos.data ?? []) as any[]).map(c => [c.id, `${c.account_id} ${c.name}`] as [string, string])]} />
        <div className="ml-auto flex items-end gap-2"><Input type="month" value={month} onChange={e => setMonth(e.target.value)} className="max-w-[170px]" />
          <Button kind="secondary" onClick={async () => { const r = await O.post('/api/ops/b/month-end', { month: month || undefined }); setMsg(`Month end ${r.month}: ${r.invoices} new invoices`) }}>Run month end</Button></div>
      </div><p className="mt-2 text-xs text-gozy-faint">Month end runs by itself on the 1st. Running it again never makes a second invoice.</p></Card>
      {msg && <Notice tone="green">{msg}</Notice>}
      <Notice>{error}</Notice>
      <Card title="Ledger (newest first, max 500)">{!data ? <Spinner /> : <Table head={['When', 'Company', 'Trip', 'Person', 'Kind', 'Detail', 'Km', 'Tokens']}
        rows={(data as any[]).map(r => [dayTime(r.created_at), r.company, <span className="font-mono text-xs">{r.booking_ref ?? '—'}</span>, r.full_name ?? '—', REASON[r.reason] ?? r.reason,
          <span className="font-mono text-xs text-gozy-faint">{r.ref || ''}</span>, r.km != null ? num(Number(r.km)) : '—', num(Number(r.tokens))])} />}</Card>
    </div>
  )
}
