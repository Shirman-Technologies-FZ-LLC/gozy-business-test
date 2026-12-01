import { useEffect, useState } from 'react'
import { Search, X, ChevronRight, Car, CheckCircle } from 'lucide-react'
import { useScheduleGroups, daysLabel, SchedulePlan, DriverLite } from '../hooks/useScheduleGroups'
import { supabase } from '../lib/supabase'
import { TripChip } from '../components/TripChip'
import { getRoute, shortAddress } from '../lib/utils'

// ─── Dubai time helpers (DB is UTC; Dubai = UTC+4) ────────────
function dubaiFull(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '—'
  return d.toLocaleString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dubai' })
}
function dubaiTime(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '—'
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dubai' })
}

// occurrence status → badge
function occBadge(st: string): { label: string; c: string; bg: string } {
  switch (st) {
    case 'completed': return { label: 'Done',     c: '#166534', bg: '#f0fdf4' }
    case 'cancelled': return { label: 'Cancelled', c: '#991b1b', bg: '#fef2f2' }
    case 'skipped':   return { label: 'Skipped',  c: '#7c3aed', bg: '#f5f3ff' }
    case 'pending':   return { label: 'Planned',  c: '#64748b', bg: '#f1f5f9' }
    case 'failed':    return { label: 'Failed',   c: '#991b1b', bg: '#fef2f2' }
    default:          return { label: 'Booked',   c: '#1d4ed8', bg: '#eff6ff' }   // booked/materializing
  }
}

const DAY_PILLS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']

type Occ = { child_ref: string | null; pickup_at: string; status: string; booking_id: string | null; waypoints?: unknown }
type BookingLite = { id: string; driver_id: string | null; status: string; drivers?: { name?: string } | null }

// ─── Detail drawer for one plan ───────────────────────────────
function ScheduleDetail({ plan, drivers, onClose, onChanged, onToast }: {
  plan: SchedulePlan
  drivers: DriverLite[]
  onClose: () => void
  onChanged: () => void
  onToast: (m: string) => void
}) {
  const [occ, setOcc]         = useState<Occ[] | null>(null)
  const [err, setErr]         = useState(false)
  const [bookings, setBookings] = useState<Map<string, BookingLite>>(new Map())
  const [confirmDriver, setConfirmDriver] = useState<DriverLite | null>(null)
  const [saving, setSaving]   = useState(false)

  useEffect(() => {
    let alive = true
    setOcc(null); setErr(false)
    Promise.all([
      supabase.from('schedule_occurrences').select('child_ref,pickup_at,status,booking_id,waypoints').eq('group_ref', plan.group_ref).order('pickup_at', { ascending: true }),
      supabase.from('bookings').select('id,driver_id,status,drivers(name)').eq('group_ref', plan.group_ref),
    ]).then(([o, b]) => {
      if (!alive) return
      if (o.error) { setErr(true); setOcc([]); return }
      setOcc((o.data as Occ[]) ?? [])
      setBookings(new Map(((b.data as BookingLite[]) ?? []).map(bk => [bk.id, bk])))
    })
    return () => { alive = false }
  }, [plan.group_ref])

  const isRoutine = plan.group_type === 'routine'

  // Trips this action will touch: FUTURE, non-terminal, and already materialized
  // (has a booking_id). Future-only means we never touch a ride that's in progress
  // right now, and updating these exact booking ids is what the dialog promises.
  const now = Date.now()
  const assignable = (occ ?? []).filter(o =>
    !!o.booking_id &&
    new Date(o.pickup_at).getTime() > now &&
    !['cancelled', 'completed', 'skipped'].includes(o.status)
  )
  // Who's currently on those upcoming trips (usually the customer's main driver, set at creation).
  const currentDrivers = [...new Set(assignable.map(o => bookings.get(o.booking_id!)?.drivers?.name).filter(Boolean) as string[])]
  const currentLabel = currentDrivers.length === 0 ? 'no driver' : currentDrivers.length === 1 ? currentDrivers[0] : 'mixed'

  async function assignAll(driverId: string) {
    const ids = assignable.map(o => o.booking_id as string)
    if (ids.length === 0) { setConfirmDriver(null); onToast('No upcoming trips to assign'); return }
    setSaving(true)
    // Update exactly those booking rows — by id — so nothing outside the count is touched.
    const { data, error } = await supabase.from('bookings')
      .update({ driver_id: driverId })
      .in('id', ids)
      .select('id')
    setSaving(false)
    setConfirmDriver(null)
    if (error) { onToast('Could not assign — try again'); return }
    const n  = data?.length ?? 0
    const nm = drivers.find(d => d.id === driverId)?.name ?? 'Driver'
    onToast(n === 0 ? 'No trips were updated' : `Driver changed to ${nm} on ${n} trip${n === 1 ? '' : 's'} of ${plan.group_ref}`)
    // Refresh this drawer's driver data (guarded — ignore if the drawer changed plan).
    const gref = plan.group_ref
    const b = await supabase.from('bookings').select('id,driver_id,status,drivers(name)').eq('group_ref', gref)
    if (gref === plan.group_ref) {
      setBookings(new Map(((b.data as BookingLite[]) ?? []).map(bk => [bk.id, bk])))
    }
    onChanged()
  }

  return (
    <div className="h-full flex flex-col bg-white border-l border-gozy-border">
      {/* header */}
      <div className="px-4 py-4 border-b border-gozy-border flex-shrink-0">
        <div className="flex items-start justify-between mb-3">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <TripChip booking={{ group_ref: plan.group_ref, booking_ref: plan.group_ref }} size="md" />
              <span className="text-[13px] font-semibold text-gozy-text">{plan.customerName}</span>
            </div>
            <div className="text-[11px] text-gozy-muted">
              {isRoutine ? `Routine · ${daysLabel(plan.days) || '—'}` : 'One-day schedule'}
              {plan.times.length > 0 && ` · ${plan.times.join(' & ')}`}
            </div>
          </div>
          <button onClick={onClose} className="text-gozy-ghost hover:text-gozy-muted mt-0.5"><X size={15} /></button>
        </div>

        {isRoutine && (
          <div className="flex gap-1.5 mb-3">
            {DAY_PILLS.map((d, i) => {
              const on = plan.days.includes(i)
              return <div key={i} className={`w-7 h-7 rounded-lg flex items-center justify-center text-[10px] font-bold border ${on ? 'bg-teal-50 text-teal-700 border-teal-200' : 'bg-white text-gozy-ghost border-gozy-border'}`}>{d}</div>
            })}
          </div>
        )}

        {/* Assign driver to the whole schedule */}
        <div className="bg-gozy-surface2 rounded-lg px-3 py-2.5">
          <div className="text-[9px] text-gozy-ghost font-semibold tracking-wide mb-1 flex items-center gap-1"><Car size={10} /> CHANGE DRIVER FOR ALL TRIPS</div>
          <div className="text-[10px] text-gozy-muted mb-1.5">Currently: <b className="text-gozy-text">{currentLabel}</b></div>
          <select
            value=""
            disabled={saving}
            onChange={e => { const d = drivers.find(x => x.id === e.target.value); if (d) setConfirmDriver(d) }}
            className="w-full text-[11px] font-medium border border-gozy-border rounded-lg px-2 py-2 bg-white text-gozy-text outline-none focus:border-gozy-teal disabled:opacity-50">
            <option value="">Change driver for the whole schedule…</option>
            {drivers.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          <div className="text-[10px] text-gozy-ghost mt-1">Changes the driver on {assignable.length} upcoming trip{assignable.length === 1 ? '' : 's'}.</div>
        </div>
      </div>

      {/* trips */}
      <div className="px-4 py-3 flex-1 overflow-y-auto">
        <div className="text-[9px] text-gozy-faint font-bold tracking-wide mb-2">TRIPS ({occ?.length ?? '…'})</div>
        {occ === null ? (
          <div className="text-[11px] text-gozy-ghost py-2">Loading…</div>
        ) : err ? (
          <div className="text-[11px] text-red-600 py-2">Couldn't load trips</div>
        ) : occ.length === 0 ? (
          <div className="text-[11px] text-gozy-ghost py-2">No trips yet</div>
        ) : occ.map((o, i) => {
          const bk = o.booking_id ? bookings.get(o.booking_id) : undefined
          const drvName = bk?.drivers?.name ?? null
          const b = occBadge(o.status)
          const rt = getRoute(o.waypoints as never)
          return (
            <div key={i} className="py-2 border-b border-gozy-border/60 last:border-0">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-mono font-semibold text-gozy-text">{dubaiFull(o.pickup_at)}</span>
                <span className="text-[9px] font-bold px-2 py-0.5 rounded-full flex-shrink-0" style={{ color: b.c, background: b.bg }}>{b.label}</span>
              </div>
              <div className="text-[11px] text-gozy-muted mt-0.5 truncate">📍 {shortAddress(rt.origin)} → {shortAddress(rt.dest)}</div>
              <div className="flex items-center justify-between gap-2 mt-0.5">
                <span className="text-[10px] font-medium" style={{ color: drvName ? '#16a34a' : '#dc2626' }}>🚗 {drvName ?? 'no driver'}</span>
                <span className="text-[9px] font-mono text-gozy-ghost">{o.child_ref ?? plan.group_ref}</span>
              </div>
            </div>
          )
        })}
      </div>

      {/* confirm dialog */}
      {confirmDriver && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center z-50" onClick={() => !saving && setConfirmDriver(null)}>
          <div className="bg-white border border-gozy-border rounded-2xl w-[380px] max-w-[92%] shadow-xl p-5" onClick={e => e.stopPropagation()}>
            <div className="text-[14px] font-semibold text-gozy-text mb-1">Change driver to {confirmDriver.name}?</div>
            <div className="text-[12px] text-gozy-muted mb-4">
              This sets <b>{confirmDriver.name}</b> on all <b>{assignable.length}</b> upcoming trip{assignable.length === 1 ? '' : 's'} of <span className="font-mono">{plan.group_ref}</span> ({plan.customerName}), replacing <b>{currentLabel}</b>. You can still change any single trip afterwards.
            </div>
            <div className="flex gap-2">
              <button onClick={() => assignAll(confirmDriver.id)} disabled={saving}
                className="flex-1 bg-gozy-teal text-white text-[12px] font-bold py-2.5 rounded-xl hover:opacity-90 disabled:opacity-50">
                {saving ? 'Changing…' : 'Change driver'}
              </button>
              <button onClick={() => setConfirmDriver(null)} disabled={saving}
                className="px-4 bg-gozy-surface2 text-gozy-muted text-[12px] rounded-xl border border-gozy-border hover:bg-gozy-border">Back</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Schedules page ───────────────────────────────────────────
export default function Schedules() {
  const { plans, drivers, loading, error, reload } = useScheduleGroups()
  const [selected, setSelected] = useState<SchedulePlan | null>(null)
  const [filter, setFilter]     = useState<'all' | 'routine' | 'schedule'>('all')
  const [search, setSearch]     = useState('')
  const [toast, setToast]       = useState<string | null>(null)

  function showToast(m: string) { setToast(m); setTimeout(() => setToast(null), 4000) }

  const routineCount = plans.filter(p => p.group_type === 'routine').length
  const scheduleCount = plans.filter(p => p.group_type === 'schedule').length

  const shown = plans.filter(p => {
    const matchType = filter === 'all' || p.group_type === filter
    const q = search.toLowerCase()
    const matchSearch = !q || p.customerName.toLowerCase().includes(q) || p.group_ref.toLowerCase().includes(q)
    return matchType && matchSearch
  })

  if (loading) return (
    <div className="flex-1 flex items-center justify-center bg-gozy-bg">
      <div className="flex items-center gap-3"><div className="w-2 h-2 bg-gozy-teal rounded-full animate-pulse2" /><span className="text-gozy-muted text-sm">Loading schedules…</span></div>
    </div>
  )

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-gozy-bg">
      {/* header */}
      <div className="bg-white border-b border-gozy-border px-4 py-3 flex-shrink-0 shadow-sm">
        <div className="flex items-center justify-between mb-3">
          <span className="text-[15px] font-semibold text-gozy-text">Schedules</span>
          <span className="text-[11px] text-gozy-ghost">{plans.length} plan{plans.length === 1 ? '' : 's'}</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex-1 flex items-center gap-2 bg-gozy-surface2 border border-gozy-border rounded-lg px-3 py-2">
            <Search size={13} className="text-gozy-ghost flex-shrink-0" />
            <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search customer or reference…"
              className="flex-1 bg-transparent text-[12px] text-gozy-text placeholder-gozy-ghost outline-none" />
            {search && <button onClick={() => setSearch('')} className="text-gozy-ghost hover:text-gozy-muted"><X size={11} /></button>}
          </div>
          <div className="flex gap-1">
            {[{ k: 'all', l: `All (${plans.length})` }, { k: 'routine', l: `Routines (${routineCount})` }, { k: 'schedule', l: `Schedules (${scheduleCount})` }].map(f => (
              <button key={f.k} onClick={() => setFilter(f.k as typeof filter)}
                className={`text-[10px] px-2.5 py-1.5 rounded-lg transition-colors whitespace-nowrap font-medium ${filter === f.k ? 'bg-gozy-teal text-white' : 'bg-white text-gozy-muted border border-gozy-border hover:bg-gozy-surface2'}`}>
                {f.l}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error ? (
        <div className="flex-1 flex items-center justify-center">
          <div className="text-center">
            <div className="text-gozy-muted text-sm mb-2">Couldn't load schedules.</div>
            <button onClick={reload} className="text-[12px] text-gozy-teal font-semibold">Retry</button>
          </div>
        </div>
      ) : (
        <div className="flex-1 grid overflow-hidden" style={{ gridTemplateColumns: selected ? '1fr 340px' : '1fr', gap: '1px', background: '#e2e8f0' }}>
          {/* list */}
          <div className="bg-white flex flex-col overflow-hidden">
            <div className="grid px-4 py-2 border-b border-gozy-border bg-gozy-surface2 flex-shrink-0" style={{ gridTemplateColumns: '128px 1fr 140px 118px 118px 28px' }}>
              {['PLAN', 'CUSTOMER', 'PATTERN', 'MAIN DRIVER', 'SCHEDULE DRIVER', ''].map(h => <span key={h} className="text-[9px] text-gozy-faint font-bold tracking-[0.1em]">{h}</span>)}
            </div>
            <div className="overflow-y-auto flex-1">
              {shown.length === 0 ? (
                <div className="p-8 text-center text-gozy-muted text-sm">No schedules found</div>
              ) : shown.map(p => {
                const isSel = selected?.group_ref === p.group_ref
                const pattern = p.group_type === 'routine'
                  ? [daysLabel(p.days), p.times.join(' & ')].filter(Boolean).join(' · ') || 'routine'
                  : 'One-day'
                return (
                  <div key={p.group_ref} onClick={() => setSelected(prev => prev?.group_ref === p.group_ref ? null : p)}
                    className={`grid px-4 py-3 border-b border-gozy-border cursor-pointer transition-colors items-center ${isSel ? 'bg-slate-50' : 'hover:bg-slate-50'}`}
                    style={{ gridTemplateColumns: '128px 1fr 140px 118px 118px 28px' }}>
                    <div><TripChip booking={{ group_ref: p.group_ref, booking_ref: p.group_ref }} /></div>
                    <div className="min-w-0"><span className="text-[12px] font-medium text-gozy-text truncate block">{p.customerName}</span></div>
                    <div className="min-w-0"><span className="text-[11px] text-gozy-muted truncate block">{pattern}</span></div>
                    <div className="min-w-0"><span className="text-[11px] truncate block" style={{ color: p.mainDriverName ? '#0f172a' : '#94a3b8' }}>{p.mainDriverName ?? '—'}</span></div>
                    <div className="min-w-0"><span className="text-[11px] truncate block font-medium" style={{ color: p.scheduleDriverName === 'Mixed' ? '#d97706' : p.scheduleDriverName ? '#00786a' : '#94a3b8' }}>{p.scheduleDriverName ?? '—'}</span></div>
                    <div className="flex justify-end"><ChevronRight size={14} className="text-gozy-ghost" /></div>
                  </div>
                )
              })}
            </div>
          </div>
          {selected && (
            <div className="overflow-hidden bg-white">
              <ScheduleDetail key={selected.group_ref} plan={selected} drivers={drivers} onClose={() => setSelected(null)} onChanged={reload} onToast={showToast} />
            </div>
          )}
        </div>
      )}

      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50">
          <div className="bg-gozy-teal text-white text-[12px] font-semibold px-6 py-3 rounded-full flex items-center gap-2 shadow-lg">
            <CheckCircle size={14} /> {toast}
          </div>
        </div>
      )}
    </div>
  )
}
