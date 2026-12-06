import { useState } from 'react'
import { Card, Stat, Table, Spinner, Notice, useData, Input } from '@shared/ui'
import { dayTime, num, REASON, monthLabel, dubaiDay } from '@shared/format'
import { P } from '../lib'

export function Tokens() {
  const [month, setMonth] = useState(dubaiDay().slice(0, 7))
  const { data: d, error } = useData(() => P.get(`/api/portal/tokens?month=${month}`), [month])
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between"><h1 className="text-xl font-semibold">Tokens · {monthLabel(month)}</h1>
        <Input type="month" value={month} onChange={e => setMonth(e.target.value)} className="max-w-[180px]" /></div>
      <Notice>{error}</Notice>
      {!d ? <Spinner /> : <>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Used" value={num(d.used)} sub={`of ${num(d.base, 0)} in the base`} tone="teal" />
          <Stat label="Left in the base" value={num(Math.max(0, d.base - d.used))} />
          <Stat label="Km" value={num(d.km, 0)} sub={`of ${num(d.kmPool, 0)} km included`} />
          <Stat label="Above the base" value={num(Math.max(0, d.used - d.base))} sub="first 20% at the normal price" tone={d.used > d.base ? 'amber' : undefined} />
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="By person"><Table head={['Person', 'Gozy ID', 'Trips', 'Km', 'Tokens']} rows={d.byUser.map((u: any) => [u.full_name, <span className="font-mono text-xs">{u.gozy_id}</span>, u.trips, num(u.km), num(u.tokens)])} /></Card>
          <Card title="By kind"><Table head={['Kind', 'Count', 'Tokens']} rows={d.byReason.map((r: any) => [REASON[r.reason] ?? r.reason, r.n, num(r.tokens)])} /></Card>
        </div>
        <Card title="Every token (newest first)"><Table head={['When', 'Trip', 'Person', 'Kind', 'Km', 'Tokens']}
          rows={d.rows.map((r: any) => [dayTime(r.created_at), <span className="font-mono text-xs">{r.booking_ref ?? '—'}</span>, r.full_name ?? '—', REASON[r.reason] ?? r.reason, r.km != null ? num(r.km) : '—', num(r.tokens)])} /></Card>
      </>}
    </div>
  )
}
