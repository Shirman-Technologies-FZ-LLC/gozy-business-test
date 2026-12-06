import { useState } from 'react'
import { Card, Table, PhasePill, Pill, Spinner, Notice, useData, Button, Input, Select, Modal } from '@shared/ui'
import { time, num, dubaiDay, addDays, dayLabel } from '@shared/format'
import { O } from '../lib'
import { AssignTrip } from './AssignTrip'

export function Trips({ q }: { q: URLSearchParams }) {
  const [day, setDay] = useState(q.get('day') ?? dubaiDay())
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const [assign, setAssign] = useState<any>(null)
  const [cancel, setCancel] = useState<any>(null)
  const { data, error, reload } = useData(() => O.get(`/api/ops/b/trips?day=${day}&status=${status}&q=${encodeURIComponent(search)}`), [day, status, search])
  const rows = (data ?? []) as any[]
  const open = (t: any) => !['completed', 'cancelled', 'no_show', 'on_trip'].includes(t.phase)
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Trips · {dayLabel(day)}</h1>
      <Card><div className="flex flex-wrap items-end gap-3">
        <Button kind="ghost" small onClick={() => setDay(addDays(day, -1))}>← Day before</Button>
        <Input type="date" value={day} onChange={e => setDay(e.target.value)} className="max-w-[170px]" />
        <Button kind="ghost" small onClick={() => setDay(addDays(day, 1))}>Next day →</Button>
        <Select value={status} onChange={setStatus} className="max-w-[180px]" options={[['', 'All'], ['no_driver', 'Finding car'], ['assigned', 'Driver set'], ['acknowledged', 'Driver confirmed'],
          ['on_the_way', 'On the way'], ['at_pickup', 'At pickup'], ['on_trip', 'On trip'], ['completed', 'Completed'], ['cancelled', 'Cancelled'], ['no_show', 'No-show']]} />
        <Input placeholder="Trip code or name" value={search} onChange={e => setSearch(e.target.value)} className="max-w-[200px]" />
        <span className="ml-auto text-sm text-gozy-muted">{rows.length} trips</span>
      </div></Card>
      <Notice>{error}</Notice>
      <Card>{!data ? <Spinner /> : <Table head={['Pickup', 'Trip', 'Company', 'User', 'Route', 'Car', 'Driver', 'Status', 'Tokens', '']}
        rows={rows.map(t => [time(t.at), <span className="font-mono text-xs">{t.ref}</span>, <div>{t.company.name}<div className="text-xs text-gozy-faint">{t.company.accountId}</div></div>,
          <div>{t.user.name}<div className="text-xs text-gozy-faint">{t.user.phone}</div></div>,
          <div>{t.from} → {t.to}{t.stops.length > 0 && <div className="text-xs text-gozy-faint">via {t.stops.join(', ')}</div>}
            <div className="mt-1 flex flex-wrap gap-1">{t.outsideAccess && <Pill tone="amber">Outside access</Pill>}{t.come && <Pill tone="blue">Come</Pill>}
              {t.routine && <Pill>Routine {t.routine}</Pill>}{t.task && <Pill>Task {t.task}</Pill>}{t.bookedBy && <Pill>By {t.bookedBy}</Pill>}</div>{t.flightNo && <div className="text-xs text-gozy-faint">✈ {t.flightNo}</div>}</div>,
          t.vehicleType, t.driver ? <div>{t.driver.name}<div className="text-xs text-gozy-faint">{t.car?.plate}</div></div> : '—', <PhasePill phase={t.phase} />,
          t.tokensUsed != null ? num(t.tokensUsed) : t.estTokens != null ? <span className="text-gozy-faint">~{num(t.estTokens)}</span> : '—',
          open(t) ? <div className="flex gap-1"><Button small kind="secondary" onClick={() => setAssign(t)}>{t.driver ? 'Change' : 'Assign'}</Button>
            <Button small kind="danger" onClick={() => setCancel(t)}>Cancel</Button></div> : null])} />}</Card>
      {assign && <AssignTrip trip={assign} onClose={() => setAssign(null)} onDone={() => { setAssign(null); reload() }} />}
      {cancel && <Modal title={`Cancel ${cancel.ref}?`} onClose={() => setCancel(null)}>
        <p className="text-sm">The Gozy team cancels for free. {cancel.user.name} gets a WhatsApp message.</p>
        <div className="mt-4 flex gap-2"><Button kind="danger" onClick={async () => { await O.post(`/api/ops/b/trips/${cancel.id}/cancel`); setCancel(null); reload() }}>Yes, cancel</Button>
          <Button kind="secondary" onClick={() => setCancel(null)}>Keep it</Button></div></Modal>}
    </div>
  )
}
