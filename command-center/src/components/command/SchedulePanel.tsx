import { useState, useMemo, useEffect, useRef } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { Booking, BookingStatus } from '../../types'
import { TripChip } from '../TripChip'
import { dubaiTimeShort, shortAddress, getRoute, dubaiHourNow, parseWaypoints } from '../../lib/utils'
import { DotState, dotState, DOT_META } from '../../lib/tripState'
import { LiveLine } from '../../lib/journey'

// Keyed by string so any real status value (incl. future 'in_progress'/'delayed') is handled.
const STATUS_CONFIG: Record<string, { label:string; color:string; bg:string; border:string }> = {
  completed:       { label:'DONE',        color:'#94a3b8', bg:'#f1f5f9', border:'#e2e8f0' },
  journey_started: { label:'IN PROGRESS', color:'#16a34a', bg:'#f0fdf4', border:'#bbf7d0' },
  in_progress:     { label:'IN PROGRESS', color:'#16a34a', bg:'#f0fdf4', border:'#bbf7d0' },
  back_in_car:     { label:'BACK IN CAR', color:'#7c3aed', bg:'#f5f3ff', border:'#ddd6fe' },
  on_the_way:      { label:'ON THE WAY',  color:'#00a589', bg:'#f0fdfa', border:'#99f6e4' },
  arrived:         { label:'ARRIVED',     color:'#d97706', bg:'#fffbeb', border:'#fde68a' },
  waiting:         { label:'WAITING',     color:'#ea580c', bg:'#fff7ed', border:'#fed7aa' },
  activated:       { label:'ACTIVATED',   color:'#7c3aed', bg:'#f5f3ff', border:'#ddd6fe' },
  assigned:        { label:'ASSIGNED',    color:'#2563eb', bg:'#eff6ff', border:'#bfdbfe' },
  scheduled:       { label:'SCHEDULED',   color:'#2563eb', bg:'#eff6ff', border:'#bfdbfe' },
  confirmed:       { label:'CONFIRMED',   color:'#2563eb', bg:'#eff6ff', border:'#bfdbfe' },
  delayed:         { label:'DELAYED',     color:'#d97706', bg:'#fffbeb', border:'#fde68a' },
  reset:           { label:'RESET',       color:'#94a3b8', bg:'#f1f5f9', border:'#e2e8f0' },
  cancelled:       { label:'CANCELLED',   color:'#94a3b8', bg:'#f1f5f9', border:'#e2e8f0' },
}

const LEFT_BORDER: Record<string, string> = {
  done:       '#e2e8f0',
  unassigned: '#dc2626',
  conflict:   '#d97706',
  active:     '#16a34a',
  upcoming:   '#2563eb',
}

function rideState(b: Booking) {
  if (b.status === 'completed' || b.status === 'reset' || b.status === 'cancelled') return 'done'
  if (!b.driver_id) return 'unassigned'
  if (['in_progress','journey_started','on_the_way','arrived','waiting','back_in_car','activated'].includes(b.status)) return 'active'
  return 'upcoming'
}

// dotState / DOT_META / DotState now live in ../../lib/tripState so the top-bar
// counts and these calendar dots share one source of truth.
function isDelayed(b: Booking) { return dotState(b) === 'delayed' }

// Dubai date key YYYY-MM-DD for a booking
function dubaiKey(iso: string) {
  return new Date(iso).toLocaleDateString('en-CA', { timeZone:'Asia/Dubai' })
}

// ─── One ride card in the list ────────────────────────────────
function RideCard({ b, selected, onSelect }: { b: Booking; selected?: string; onSelect: (b: Booking) => void }) {
  const rs    = rideState(b)
  const sc    = STATUS_CONFIG[b.status] ?? { label: b.status.toUpperCase(), color: '#94a3b8', bg: '#f1f5f9', border: '#e2e8f0' }
  const route = getRoute(b.waypoints)
  // The stops in between, as the place name or the address before the first comma.
  const wps   = parseWaypoints(b.waypoints)
  const stopCount = Math.max(0, wps.length - 2)
  const isCancelled  = b.status === 'cancelled'
  const isUnassigned = !b.driver_id && b.status !== 'completed' && b.status !== 'reset' && !isCancelled
  const borderColor  = isUnassigned && rs==='unassigned' ? '#dc2626' : LEFT_BORDER[rs]
  return (
    <button onClick={() => onSelect(b)}
      className={`w-full text-left border-b border-gozy-border/60 px-3 py-2.5 transition-colors hover:bg-slate-50 ${selected===b.id?'bg-slate-50':''}`}
      style={{ borderLeft:`3px solid ${borderColor}` }}>
      <div className="flex items-center justify-between mb-1 gap-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`font-mono text-[12px] font-bold ${rs==='done'?'text-gozy-ghost':'text-gozy-text'} ${isCancelled?'line-through':''}`}>
            {dubaiTimeShort(b.scheduled_for)}
          </span>
          <TripChip booking={b} />
        </div>
        <span className="flex items-center gap-1 flex-shrink-0">
          {isDelayed(b) && <span className="text-[8px] font-bold px-1.5 py-0.5 rounded-md" style={{ color:'#d97706', background:'#fffbeb', border:'1px solid #fde68a' }}>LATE</span>}
          <span className="text-[8px] font-bold px-1.5 py-0.5 rounded-md"
            style={{ color:sc.color, background:sc.bg, border:`1px solid ${sc.border}` }}>
            {isUnassigned&&rs==='unassigned'?'NEEDS DRIVER': isUnassigned?'CONFLICT': sc.label}
          </span>
        </span>
      </div>
      <div className={`text-[12px] font-medium mb-0.5 ${rs==='done'?'text-gozy-ghost':'text-gozy-text'} ${isCancelled?'line-through':''}`}>
        {b.subscribers?.name ?? '—'}
      </div>
      <div className={`text-[10px] mb-0.5 ${isUnassigned&&rs==='unassigned'?'text-red-500 font-semibold':rs==='done'?'text-gozy-ghost':'text-gozy-muted'}`}>
        {isCancelled ? 'Trip cancelled' : isUnassigned&&rs==='unassigned' ? 'No driver assigned' : b.drivers?.name ?? '—'}
      </div>
      {/* pickup → N stops → drop-off */}
      <div className="text-[10px] text-gozy-ghost truncate">
        {shortAddress(route.origin)}
        {stopCount > 0 && ` → ${stopCount} stop${stopCount === 1 ? '' : 's'}`}
        {' → '}{shortAddress(route.dest)}
      </div>
    </button>
  )
}

// ─── Month calendar pop-up ────────────────────────────────────
const DOW = ['MON','TUE','WED','THU','FRI','SAT','SUN']

function CalendarModal({ bookings, today, onPick, onClose }: {
  bookings: Booking[]; today: string; onPick: (dateKey: string) => void; onClose: () => void
}) {
  // Ride count + unassigned flag per Dubai date
  const counts = useMemo(() => {
    const m: Record<string, { n:number; un:boolean }> = {}
    bookings.forEach(b => {
      const key = dubaiKey(b.scheduled_for)
      const un  = !b.driver_id && b.status !== 'completed' && b.status !== 'reset' && b.status !== 'cancelled'
      if (!m[key]) m[key] = { n:0, un:false }
      m[key].n++; if (un) m[key].un = true
    })
    return m
  }, [bookings])

  // Base month = today's month (Dubai); allow paging forward to cover the ~1 month window
  const dubaiNow = new Date(new Date().toLocaleString('en-US', { timeZone:'Asia/Dubai' }))
  const baseY = dubaiNow.getFullYear(), baseM = dubaiNow.getMonth()
  const dubaiEnd = new Date(new Date(Date.now() + 31 * 86400000).toLocaleString('en-US', { timeZone:'Asia/Dubai' }))
  const maxOffset = Math.max(1, (dubaiEnd.getFullYear() - baseY) * 12 + (dubaiEnd.getMonth() - baseM))

  const [offset, setOffset] = useState(0)
  const shown = new Date(baseY, baseM + offset, 1)
  const year = shown.getFullYear(), month = shown.getMonth()
  const monthLabel = shown.toLocaleDateString('en-GB', { month:'long', year:'numeric' }).toUpperCase()

  const startDow    = (new Date(year, month, 1).getDay() + 6) % 7   // Monday-first
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const cells: (number | null)[] = [
    ...Array(startDow).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ]

  return (
    <div className="fixed inset-0 bg-slate-900/45 flex items-center justify-center z-50" onClick={onClose}>
      <div className="bg-white border border-gozy-border rounded-2xl w-[520px] max-w-[92%] shadow-xl overflow-hidden" onClick={e => e.stopPropagation()}>
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gozy-border">
          <div className="flex items-center gap-3">
            <button onClick={() => setOffset(o => Math.max(0, o - 1))} disabled={offset === 0}
              className="w-7 h-7 rounded-lg border border-gozy-border flex items-center justify-center text-gozy-muted hover:bg-gozy-surface2 disabled:opacity-30 disabled:cursor-default">
              <ChevronLeft size={15} />
            </button>
            <span className="font-mono text-[15px] font-bold text-gozy-text">{monthLabel}</span>
            <button onClick={() => setOffset(o => Math.min(maxOffset, o + 1))} disabled={offset >= maxOffset}
              className="w-7 h-7 rounded-lg border border-gozy-border flex items-center justify-center text-gozy-muted hover:bg-gozy-surface2 disabled:opacity-30 disabled:cursor-default">
              <ChevronRight size={15} />
            </button>
          </div>
          <button onClick={onClose} className="text-gozy-ghost hover:text-gozy-muted"><X size={16} /></button>
        </div>

        {/* Weekday row */}
        <div className="grid grid-cols-7 gap-1.5 px-4 pt-3 pb-1">
          {DOW.map(d => <span key={d} className="text-center text-[9px] font-bold tracking-[0.08em] text-gozy-ghost">{d}</span>)}
        </div>

        {/* Day grid */}
        <div className="grid grid-cols-7 gap-1.5 px-4 pb-4">
          {cells.map((d, i) => {
            if (d === null) return <div key={`b${i}`} className="aspect-[1/0.9] rounded-lg bg-slate-50/60" />
            const key   = `${year}-${String(month+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`
            const info  = counts[key]
            const isToday = key === today
            return (
              <button key={key} onClick={() => onPick(key)}
                className={`aspect-[1/0.9] rounded-lg border p-1.5 flex flex-col justify-between text-left transition-colors hover:border-gozy-teal hover:bg-teal-50/40 ${
                  isToday ? 'border-gozy-teal' : 'border-gozy-border'
                }`}
                style={isToday ? { boxShadow:'inset 0 0 0 1px #00a589' } : undefined}>
                <span className={`font-mono text-[12px] font-bold ${isToday ? 'text-gozy-teal' : 'text-gozy-text'}`}>{d}</span>
                <span className="flex items-center gap-1">
                  {info
                    ? <span className="text-[9px] font-bold px-1.5 rounded-full bg-sky-100 text-sky-700">{info.n}</span>
                    : <span className="text-[9px] text-gozy-ghost">·</span>}
                  {info?.un && <span className="w-1.5 h-1.5 rounded-full bg-red-500" />}
                </span>
              </button>
            )
          })}
        </div>

        {/* Legend */}
        <div className="flex items-center gap-4 px-5 py-2.5 border-t border-gozy-border bg-slate-50/60 text-[10px] text-gozy-muted">
          <span className="flex items-center gap-1.5"><span className="text-[9px] font-bold px-1.5 rounded-full bg-sky-100 text-sky-700">3</span> rides that day</span>
          <span className="flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full bg-red-500" /> has an unassigned ride</span>
        </div>
      </div>
    </div>
  )
}

// ─── ON THE ROAD: the rides happening right now, pinned above the timeline ──
export interface LiveRow { b: Booking; driver: string; line: LiveLine }

const TONE: Record<LiveLine['tone'], string> = { green: '#16a34a', amber: '#d97706', red: '#dc2626' }

function LiveCard({ row, selected, onSelect }: { row: LiveRow; selected?: string; onSelect: (b: Booking) => void }) {
  const { b, driver, line } = row
  const c = TONE[line.tone]
  return (
    <button onClick={() => onSelect(b)}
      className={`w-full text-left border-b border-gozy-border/60 px-3 py-2 transition-colors hover:bg-slate-50 ${selected===b.id?'bg-slate-50':''}`}
      style={{ borderLeft:`3px solid ${c}` }}>
      <div className="flex items-center justify-between gap-1.5">
        <span className="text-[12px] font-semibold text-gozy-text truncate">{b.subscribers?.name ?? '—'} · {driver}</span>
        <span className="font-mono text-[10px] text-gozy-muted flex-shrink-0">{dubaiTimeShort(b.scheduled_for)}</span>
      </div>
      <div className="h-1 rounded-full bg-gozy-surface2 overflow-hidden my-1">
        <div className="h-full rounded-full" style={{ width:`${Math.round(line.frac * 100)}%`, background:c }} />
      </div>
      <div className="text-[10px] text-gozy-muted leading-snug">{line.text}</div>
    </button>
  )
}

// ─── Schedule panel ───────────────────────────────────────────
interface Props { bookings: Booking[]; onSelect: (b: Booking) => void; selected?: string; live?: LiveRow[] }

export default function SchedulePanel({ bookings, onSelect, selected, live = [] }: Props) {
  const [view, setView]                 = useState<'today'|'tomorrow'|'day'>('today')
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [calOpen, setCalOpen]           = useState(false)

  const today    = new Date().toLocaleDateString('en-CA', { timeZone:'Asia/Dubai' })
  const tomorrow = new Date(Date.now()+86400000).toLocaleDateString('en-CA', { timeZone:'Asia/Dubai' })

  const targetDate = view === 'today' ? today : view === 'tomorrow' ? tomorrow : selectedDate
  const filtered   = bookings.filter(b => dubaiKey(b.scheduled_for) === targetDate)

  // Group the day's rides by Dubai hour, so the panel stays tidy with many customers.
  const dubaiHourOf = (iso: string) => parseInt(new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Dubai' }), 10)
  const byHour = useMemo(() => {
    const m = new Map<number, Booking[]>()
    filtered.forEach(b => { const h = dubaiHourOf(b.scheduled_for); const a = m.get(h) ?? []; a.push(b); m.set(h, a) })
    return m
  }, [filtered])

  // Full-day timeline (00–23). On "today" the current hour opens by default; collapse on day change.
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  useEffect(() => { setExpanded(view === 'today' ? new Set([dubaiHourNow()]) : new Set()) }, [targetDate, view])
  const nowH = dubaiHourNow()
  const nowRef = useRef<HTMLDivElement>(null)
  // Scroll the current hour into view when showing today.
  useEffect(() => {
    if (view !== 'today') return
    const t = setTimeout(() => nowRef.current?.scrollIntoView({ block: 'center' }), 60)
    return () => clearTimeout(t)
  }, [targetDate, view])

  const headerLabel =
    view === 'today'    ? "TODAY'S SCHEDULE" :
    view === 'tomorrow' ? "TOMORROW'S SCHEDULE" :
    selectedDate ? new Date(selectedDate + 'T00:00:00').toLocaleDateString('en-GB', { weekday:'short', day:'2-digit', month:'short' }).toUpperCase() : 'SCHEDULE'

  function pickDay(dateKey: string) {
    setSelectedDate(dateKey)
    setView('day')
    setCalOpen(false)
  }

  return (
    <div className="flex flex-col h-full bg-white">
      {calOpen && <CalendarModal bookings={bookings} today={today} onPick={pickDay} onClose={() => setCalOpen(false)} />}

      {/* Rides on the road right now — always on top, whatever day the timeline shows. */}
      {live.length > 0 && (
        <div className="flex-shrink-0 border-b border-gozy-border max-h-[40%] overflow-y-auto">
          <div className="px-3 pt-2.5 pb-1 text-[10px] font-bold tracking-[0.12em]" style={{ color:'#0f6e56' }}>
            ON THE ROAD · {live.length}
          </div>
          {live.map(r => <LiveCard key={r.b.id} row={r} selected={selected} onSelect={onSelect} />)}
        </div>
      )}

      <div className="px-3 pt-3 pb-2 border-b border-gozy-border flex-shrink-0">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[10px] text-gozy-faint font-bold tracking-[0.12em]">{headerLabel}</span>
          <span className="text-[10px] text-gozy-ghost">{filtered.length} ride{filtered.length===1?'':'s'}</span>
        </div>
        <div className="flex gap-1">
          <button onClick={() => setView('today')}
            className={`text-[10px] font-semibold px-2.5 py-1 rounded-md transition-colors ${view==='today' ? 'bg-gozy-teal text-white' : 'text-gozy-faint hover:bg-gozy-surface2'}`}>
            Today
          </button>
          <button onClick={() => setView('tomorrow')}
            className={`text-[10px] font-semibold px-2.5 py-1 rounded-md transition-colors ${view==='tomorrow' ? 'bg-gozy-teal text-white' : 'text-gozy-faint hover:bg-gozy-surface2'}`}>
            Tomorrow
          </button>
          <button onClick={() => setCalOpen(true)}
            className={`text-[10px] font-semibold px-2.5 py-1 rounded-md transition-colors ${view==='day' ? 'bg-gozy-teal text-white' : 'text-gozy-faint hover:bg-gozy-surface2'}`}>
            This month
          </button>
        </div>
        {view === 'day' && (
          <button onClick={() => setView('today')} className="mt-2 inline-flex items-center gap-1 text-[10px] text-gozy-teal font-semibold hover:opacity-80">
            <ChevronLeft size={11} /> back to today
          </button>
        )}
      </div>

      <div className="overflow-y-auto flex-1">
        {Array.from({ length: 24 }, (_, hour) => {
          const rides = byHour.get(hour) ?? []
          const has = rides.length > 0
          const states = rides.map(dotState)
          const unassigned = states.filter(s => s === 'needs_driver').length
          const late = states.filter(s => s === 'delayed').length
          const isExp = expanded.has(hour)
          const isNow = view === 'today' && hour === nowH
          const nowStyle = isNow ? { boxShadow: 'inset 3px 0 0 #00a589' } : undefined
          return (
            <div key={hour} ref={isNow ? nowRef : undefined}>
              {has ? (
                <button onClick={() => setExpanded(prev => { const n = new Set(prev); n.has(hour) ? n.delete(hour) : n.add(hour); return n })}
                  style={nowStyle}
                  className={`w-full flex items-center gap-2 px-3 py-2 border-b border-gozy-border/60 hover:bg-slate-50 transition-colors text-left ${isNow ? 'bg-teal-50/40' : ''}`}>
                  <span className="font-mono text-[12px] font-bold text-gozy-text w-11 flex-shrink-0">{String(hour).padStart(2, '0')}:00</span>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full flex-shrink-0 bg-slate-100 text-slate-600">{rides.length}</span>
                  <span className="flex items-center gap-0.5 flex-shrink-0">
                    {rides.slice(0, 6).map((_, idx) => <span key={idx} className="w-1.5 h-1.5 rounded-full" style={{ background: DOT_META[states[idx]].c }} />)}
                    {rides.length > 6 && <span className="text-[9px] text-gozy-ghost">+{rides.length - 6}</span>}
                  </span>
                  {unassigned > 0
                    ? <span className="text-[10px] text-red-600 font-medium truncate">{unassigned} need driver</span>
                    : late > 0
                      ? <span className="text-[10px] text-amber-600 font-medium truncate">{late} late</span>
                      : null}
                  {isNow && <span className="text-[8px] font-bold text-gozy-teal flex-shrink-0">NOW</span>}
                  <ChevronRight size={13} className={`ml-auto flex-shrink-0 text-gozy-ghost transition-transform ${isExp ? 'rotate-90' : ''}`} />
                </button>
              ) : (
                <div style={nowStyle}
                  className={`flex items-center gap-2 px-3 py-1.5 border-b border-gozy-border/40 ${isNow ? 'bg-teal-50/40' : ''}`}>
                  <span className="font-mono text-[11px] font-medium text-gozy-ghost w-11 flex-shrink-0">{String(hour).padStart(2, '0')}:00</span>
                  {isNow && <span className="text-[8px] font-bold text-gozy-teal">NOW</span>}
                </div>
              )}
              {has && isExp && rides.map(b => <RideCard key={b.id} b={b} selected={selected} onSelect={onSelect} />)}
            </div>
          )
        })}
      </div>

      {/* Legend for the status dots */}
      <div className="flex-shrink-0 border-t border-gozy-border px-3 py-1.5 flex flex-wrap gap-x-2.5 gap-y-1">
        {(['needs_driver', 'delayed', 'ongoing', 'upcoming', 'done', 'cancelled'] as DotState[]).map(s => (
          <span key={s} className="flex items-center gap-1 text-[9px] text-gozy-muted">
            <span className="w-1.5 h-1.5 rounded-full" style={{ background: DOT_META[s].c }} /> {DOT_META[s].label}
          </span>
        ))}
      </div>
    </div>
  )
}
