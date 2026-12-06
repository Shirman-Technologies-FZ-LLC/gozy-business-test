import { Card, Stat, Table, PhasePill, Pill, Spinner, Notice, useData, Button } from '@shared/ui'
import { dayTime, num, dayLabel, dubaiDay } from '@shared/format'
import { P } from '../lib'

export function Home({ go }: { go: (to: string) => void }) {
  const { data: d, error } = useData(() => P.get('/api/portal/dashboard'))
  if (error) return <Notice>{error}</Notice>
  if (!d) return <Spinner />
  const m = d.month
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-xl font-semibold">Good day 👋</h1><p className="text-sm text-gozy-faint">{dayLabel(dubaiDay())} · {d.company.name}</p></div>
        <div className="flex gap-2"><Button kind="secondary" onClick={() => go('people?add=1')}>Add person</Button><Button onClick={() => go('trips')}>See trips</Button></div>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Tokens used this month" value={`${num(m.used)} / ${num(m.base, 0)}`} sub={`${m.pct}% · ${num(m.left)} left in the base`} tone={m.pct > 100 ? 'amber' : 'teal'} />
        <Stat label="Km this month" value={num(m.km, 0)} sub={`of ${num(m.kmPool, 0)} km in the package`} />
        <Stat label="Trips today" value={d.today.total} sub={`${d.today.completed} done · ${d.today.on_trip} on trip · ${d.today.upcoming} coming`} />
        <Stat label="People" value={d.people.active} sub={`${d.people.invited} invited, not active yet`} />
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-gozy-surface2"><div className="h-full bg-gozy-teal" style={{ width: `${Math.min(100, m.pct)}%` }} /></div>
      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Next trips" className="lg:col-span-2" right={<a href="#/trips" className="text-sm text-gozy-teal">All trips →</a>}>
          <Table head={['Time', 'Trip', 'Who', 'Route', 'Status']} empty="No trips coming up."
            rows={d.next.map((t: any) => [dayTime(t.at), <span className="font-mono text-xs">{t.ref}</span>, t.user.name, `${t.from} → ${t.to}`, <PhasePill phase={t.phase} />])} />
        </Card>
        <Card title="Cars serving you now">
          {d.cars.length ? <ul className="space-y-3">{d.cars.map((c: any) => (
            <li key={c.plate} className="flex items-center justify-between gap-2 text-sm">
              <div><div className="font-medium">{c.plate}</div><div className="text-xs text-gozy-faint">{c.make_model ?? (c.vehicle_type === 'executive' ? 'Executive car' : 'Team car')} · {c.driver ?? 'no driver'}</div></div>
              <div className="flex gap-1">{c.dedicated && <Pill tone="blue">Dedicated</Pill>}{c.on_trip ? <Pill tone="teal">On trip {c.on_trip}</Pill> : c.on_shift ? <Pill tone="green">Free</Pill> : <Pill>Off shift</Pill>}</div>
            </li>))}</ul> : <p className="text-sm text-gozy-faint">No car is on a trip for you right now.</p>}
          {d.package && <p className="mt-4 border-t border-gozy-border pt-3 text-xs text-gozy-faint">Package: {d.package.baseTokens} tokens / month · {d.package.teamCars} team + {d.package.executiveCars} executive dedicated cars</p>}
        </Card>
      </div>
    </div>
  )
}
