import { useState } from 'react'
import { Card, Table, PhasePill, Pill, Spinner, Notice, useData, Button, Input, Select, Modal } from '@shared/ui'
import { dayTime, num, dubaiDay, addDays } from '@shared/format'
import { P } from '../lib'

export function Trips({ q }: { q: URLSearchParams }) {
  const [from, setFrom] = useState(q.get('from') ?? dubaiDay())
  const [to, setTo] = useState(q.get('to') ?? addDays(dubaiDay(), 7))
  const [status, setStatus] = useState('')
  const [cancel, setCancel] = useState<any>(null)
  const { data, error, loading, reload } = useData(() => P.get(`/api/portal/trips?from=${from}&to=${to}&status=${status}`), [from, to, status])
  const rows = (data ?? []) as any[]
  const used = rows.reduce((s, t) => s + (t.tokensUsed ?? 0), 0)
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Trips</h1>
      <Card>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-gozy-muted">From<Input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label className="text-xs text-gozy-muted">To<Input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
          <label className="text-xs text-gozy-muted">Status<Select value={status} onChange={setStatus} options={[['', 'All'], ['scheduled', 'Coming'], ['on_trip', 'On trip'], ['completed', 'Completed'], ['cancelled', 'Cancelled'], ['no_show', 'No-show']]} /></label>
          <div className="flex gap-1">
            <Button kind="ghost" small onClick={() => { setFrom(dubaiDay()); setTo(dubaiDay()) }}>Today</Button>
            <Button kind="ghost" small onClick={() => { setFrom(addDays(dubaiDay(), -30)); setTo(dubaiDay()) }}>Last 30 days</Button>
          </div>
          <div className="ml-auto text-sm text-gozy-muted">{rows.length} trips · {num(used)} tokens used</div>
        </div>
      </Card>
      <Notice>{error}</Notice>
      <Card>{loading && !data ? <Spinner /> :
        <Table head={['Time', 'Trip', 'Who', 'Route', 'Driver / car', 'Status', 'Km', 'Tokens', '']} empty="No trips in these days."
          rows={rows.map(t => [dayTime(t.at), <span className="font-mono text-xs">{t.ref}</span>, <div>{t.user.name}<div className="text-xs text-gozy-faint">{t.user.gozyId}</div></div>,
            <div>{t.from} → {t.to}{t.stops.length > 0 && <div className="text-xs text-gozy-faint">via {t.stops.join(', ')}</div>}
            <div className="mt-1 flex flex-wrap gap-1">{t.outsideAccess && <Pill tone="amber">Outside access</Pill>}{t.come && <Pill tone="blue">Come</Pill>}
              {t.routine && <Pill>Routine {t.routine}</Pill>}{t.task && <Pill>Task {t.task}</Pill>}{t.bookedBy && <Pill>By {t.bookedBy}</Pill>}</div></div>,
            t.driver ? <div>{t.driver.name}<div className="text-xs text-gozy-faint">{t.car?.plate}</div></div> : '—', <PhasePill phase={t.phase} />,
            t.km != null ? num(t.km) : '—', t.tokensUsed != null ? num(t.tokensUsed) : '—',
            ['no_driver', 'assigned', 'acknowledged', 'on_the_way', 'at_pickup'].includes(t.phase) ? <Button kind="danger" small onClick={() => setCancel(t)}>Cancel</Button> : null])} />}
      </Card>
      {cancel && <CancelTrip trip={cancel} onClose={() => setCancel(null)} onDone={() => { setCancel(null); reload() }} />}
    </div>
  )
}

function CancelTrip({ trip, onClose, onDone }: { trip: any; onClose: () => void; onDone: () => void }) {
  const { data } = useData(() => P.get(`/api/portal/trips/${trip.id}/cancel-quote`))
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  return (
    <Modal title={`Cancel trip ${trip.ref}?`} onClose={onClose}>
      <p className="text-sm">{dayTime(trip.at)} · {trip.user.name} · {trip.from} → {trip.to}</p>
      <p className="mt-2 text-sm text-gozy-muted">{data ? (data.tokens > 0 ? `Driver is already on the way, so cancelling uses ${data.tokens} tokens.` : 'Cancelling now is free.') : '…'} {trip.user.name} gets a WhatsApp message.</p>
      <Notice>{err}</Notice>
      <div className="mt-4 flex gap-2"><Button kind="danger" disabled={busy} onClick={async () => { setBusy(true); try { await P.post(`/api/portal/trips/${trip.id}/cancel`); onDone() } catch (e: any) { setErr(e.message) } finally { setBusy(false) } }}>Yes, cancel</Button>
        <Button kind="secondary" onClick={onClose}>Keep it</Button></div>
    </Modal>
  )
}
