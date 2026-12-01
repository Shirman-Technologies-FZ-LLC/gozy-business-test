// ============================================================
// GOZY — Rides page: every ride, flexible choices, totals, summaries, download
// File: gozy-ops/src/pages/Rides.tsx   (NEW, 21 Nov 2026 — task 9, approved by AK)
// Read only: this page changes nothing.
// ============================================================

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Phone, Search, X } from 'lucide-react'
import { useRidesData, RideCustomer, loadRideDetails } from '../hooks/useRidesData'
import { hhmm as clock } from '../lib/journey'
import { dubaiParts } from '../lib/dcmRules'
import {
  Filters, GroupBy, GROUPS, NO_DRIVER, NO_FILTERS, Names, PRESETS, Period, Preset, Ride, RideState, STATE, STATES, TIMES, Totals,
  applyFilters, dayCount, fileName, isLow, rideLog, ridesFullCsv, LOW_RATING_MAX, utcTime, ChangeRow, periodYearMonth, presetPeriod, ridesCsv, showDay, showMonth, summarize, summaryCsv, totalsOf, validDay, yearMonthPeriod,
} from '../lib/ridesView'

const TEAL = '#217a81'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const SHOW_STEP = 200
const MAX_DAYS = 731
const LBL = 'text-[9px] font-extrabold tracking-[0.1em] text-gozy-ghost'

function Chip({ on, onClick, children, k }: { on: boolean; onClick: () => void; children: React.ReactNode; k?: string }) {
  return (
    <button onClick={onClick} data-chip={k} data-on={on ? '1' : undefined} className="text-[11px] font-bold rounded-full px-3 py-1 whitespace-nowrap transition-colors"
      style={on ? { background: TEAL, color: '#fff', border: `1px solid ${TEAL}` } : { background: '#fff', color: '#64748b', border: '1px solid #e2e8f0' }}>{children}</button>
  )
}
const boxStyle = (on: boolean) => (on ? { border: `1.5px solid ${TEAL}`, background: '#eef7f6' } : { border: '1px solid #cbd5e1', background: '#fff' })

/** Customer / driver box: press → a list with a search field → press one. ✕ = everyone again. */
function Picker({ label, k, value, text, options, placeholder, onPick }: {
  label: string; k: string; value: string | null; text: string
  options: { id: string; name: string; right?: string; find: string }[]; placeholder: string; onPick: (id: string | null) => void }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = options.filter(o => words.every(w => o.find.includes(w))).slice(0, 200)
  return (
    <div ref={box} className="relative" data-picker={k}>
      <div className="flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] cursor-pointer" style={boxStyle(!!value)} onClick={() => { setOpen(o => !o); setQ('') }} data-picker-box>
        <span className={LBL}>{label}</span>
        <span className={value ? 'font-bold text-gozy-text' : 'text-gozy-text'}>{text}</span>
        {value
          ? <button onClick={e => { e.stopPropagation(); onPick(null); setOpen(false) }} className="text-gozy-muted hover:text-gozy-text ml-1" aria-label={`All ${label.toLowerCase()}s`} data-clear><X size={12}/></button>
          : <ChevronDown size={12} className="text-gozy-ghost"/>}
      </div>
      {open && (
        <div className="absolute left-0 mt-1 bg-white rounded-xl overflow-hidden z-30" style={{ width: 320, border: '1px solid #cbd5e1', boxShadow: '0 8px 24px rgba(15,23,42,0.14)' }} data-picker-list>
          <div className="flex items-center gap-2 px-3 py-2 border-b border-gozy-border">
            <Search size={12} className="text-gozy-ghost flex-shrink-0"/>
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={placeholder} className="flex-1 text-[12px] text-gozy-text placeholder-gozy-ghost outline-none bg-transparent"/>
          </div>
          <div className="overflow-y-auto" style={{ maxHeight: 300 }}>
            {!words.length && <div onClick={() => { onPick(null); setOpen(false) }} className="px-3 py-2 text-[12px] font-bold cursor-pointer hover:bg-slate-50" style={{ color: TEAL }} data-option="all">All {label.toLowerCase()}s</div>}
            {shown.map(o => (
              <div key={o.id} onClick={() => { onPick(o.id); setOpen(false) }} data-option={o.id}
                className="flex items-center justify-between gap-3 px-3 py-2 text-[12px] cursor-pointer hover:bg-slate-50 border-t border-gozy-border/50" style={o.id === value ? { background: '#eef7f6' } : undefined}>
                <b className="font-semibold text-gozy-text truncate">{o.name}</b>{o.right && <span className="font-mono text-[10.5px] text-gozy-muted whitespace-nowrap">{o.right}</span>}
              </div>
            ))}
            {!shown.length && <div className="px-3 py-3 text-[12px] text-gozy-ghost">Nobody found</div>}
          </div>
        </div>
      )}
    </div>
  )
}

const fmt = (n: number) => n.toLocaleString('en-US')
const RED = '#b91c1c'
const starsOf = (n: number) => '★'.repeat(Math.round(n)) + '☆'.repeat(5 - Math.round(n))
const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** One ride, step by step: every place with its full address and times, the rating and comment, the changes. Read only. */
function RideDetail({ r, names, onClose }: { r: Ride; names: Names; onClose: () => void }) {
  const [data, setData] = useState<{ stops: import('../lib/journey').StopRow[]; changes: ChangeRow[] } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    setData(null); setErr(null)
    loadRideDetails([r.id]).then(d => { if (alive) setData({ stops: d.stops[r.id] ?? [], changes: d.changes[r.id] ?? [] }) })
      .catch(e => { if (alive) setErr(e instanceof Error ? e.message : 'Could not load the ride log') })
    return () => { alive = false }
  }, [r.id])
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k) }, [onClose])
  const c = names.customer(r.customerId), st = STATE[r.state]
  const log = rideLog(r, data?.stops ?? [], data?.changes ?? [])
  const p = dubaiParts(r.at)
  const lab = 'text-[11px] font-extrabold tracking-[0.08em] text-gozy-faint'
  const dot = (k: string) => (k === 'pickup' ? TEAL : k === 'stop' ? '#f59e0b' : '#0f172a')
  const rated = utcTime(r.raw.rated_at)
  const phoneBtn = (label: string, phone: string | undefined, k: string) => phone
    ? <a href={`tel:+${phone.replace(/\D/g, '')}`} data-call={k} className="flex-1 flex items-center justify-center gap-1.5 rounded-lg py-2 text-[13px] font-bold text-gozy-text bg-white" style={{ border: '1px solid #e2e8f0' }}><Phone size={14}/> {label}</a>
    : <span className="flex-1 text-center rounded-lg py-2 text-[13px] text-gozy-ghost" style={{ border: '1px solid #e2e8f0' }}>{label}: no phone</span>
  return (
    <div data-detail={r.id} className="absolute top-3 right-4 bottom-3 bg-white rounded-xl overflow-y-auto z-20 px-5 py-4" style={{ width: 470, maxWidth: 'calc(100% - 32px)', border: '1px solid #cbd5e1', boxShadow: '0 12px 32px rgba(15,23,42,0.18)' }}>
      <div className="flex items-start justify-between gap-3">
        <div><div className="text-[18px] font-bold text-gozy-text font-mono">{r.ref || '—'}</div>
          <div className="text-[13px] text-gozy-ghost">{WEEK[p.dow]} {showDay(r.day)} · pickup {r.time} · {r.commute ? 'Commute' : 'On demand'}</div></div>
        <div className="flex items-center gap-2"><span className="text-[10px] font-extrabold rounded-full px-2 py-0.5" style={{ color: st.color, background: st.bg, border: `1px solid ${st.bd}` }}>{st.label.toUpperCase()}</span>
          <button onClick={onClose} className="text-gozy-ghost hover:text-gozy-text" aria-label="Close" data-close><X size={18}/></button></div>
      </div>
      <div className="mt-2 text-[13px] text-gozy-text leading-relaxed">
        <div><span className="text-gozy-ghost">Customer</span> <b>{c.name}</b>{c.gozyId ? ` · ${c.gozyId}` : ''}{c.phone ? ` · ${c.phone}` : ''}</div>
        <div><span className="text-gozy-ghost">Driver</span> <b>{names.driver(r.driverId)}</b>{names.driverPhone?.(r.driverId) ? ` · ${names.driverPhone(r.driverId)}` : ''}</div>
      </div>
      {r.rating != null && (
        <div data-rating className="mt-3 rounded-lg px-3.5 py-2.5" style={isLow(r) ? { background: '#fef2f2', border: '1px solid #fecaca' } : { background: '#f0fdf4', border: '1px solid #bbf7d0' }}>
          <div className="flex items-baseline gap-2"><span className={lab} style={{ color: isLow(r) ? RED : '#15803d' }}>CUSTOMER RATING</span>
            <b className="text-[18px]" style={{ color: isLow(r) ? RED : '#15803d' }}>{starsOf(r.rating)} {r.rating}</b></div>
          {r.feedback ? <div className="text-[14px] mt-1" style={{ color: isLow(r) ? '#7f1d1d' : '#14532d' }}>"{r.feedback}"</div>
            : isLow(r) ? <div className="text-[13px] mt-1 text-gozy-ghost">No comment written</div> : null}
          {rated != null && <div className="text-[12px] text-gozy-ghost mt-0.5">rated {showDay(dubaiParts(rated).ymd)} {clock(rated)}</div>}
        </div>)}
      <div className={`${lab} mt-4 mb-2`}>THE RIDE, STEP BY STEP</div>
      {err ? <div className="text-[13px] text-red-600" data-log-error>{err}</div> : !data ? <div className="text-[13px] text-gozy-ghost">Loading…</div> : (
        <div className="relative ml-2 pl-6" style={{ borderLeft: '3px solid #e2e8f0' }} data-log>
          {log.onTheWay != null && <div className="relative mb-3"><span className="absolute rounded-full" style={{ left: -33, top: 3, width: 15, height: 15, background: '#cbd5e1', border: '3px solid #fff' }}/>
            <div className={lab}>DRIVER ON THE WAY</div><div className="text-[14px] font-mono">{clock(log.onTheWay)}</div></div>}
          {log.points.map((pt, i) => (
            <div key={i} className="relative mb-3" data-point={pt.kind}>
              <span className="absolute rounded-full" style={{ left: -33, top: 3, width: 15, height: 15, background: dot(pt.kind), border: '3px solid #fff', boxShadow: `0 0 0 2px ${dot(pt.kind)}` }}/>
              <div className={lab}>{pt.kind === 'pickup' ? 'PICKUP' : pt.kind === 'dropoff' ? 'DROP-OFF' : `STOP ${pt.n}`}</div>
              <div className="text-[15px] font-bold text-gozy-text">{pt.place}</div>
              {pt.address && <div className="text-[13px] text-gozy-ghost">{pt.address}</div>}
              <div className="text-[14px] text-gozy-text mt-0.5">
                {pt.kind === 'pickup' ? (<>
                  <div>Planned <b className="font-mono">{r.time}</b>{pt.arrived != null ? <> · arrived <b className="font-mono">{clock(pt.arrived)}</b> {log.lateMin ? <b style={{ color: RED }}>{log.lateMin} min late</b> : <b style={{ color: '#15803d' }}>on time</b>}</> : <span className="text-gozy-ghost"> · no arrival</span>}</div>
                  {pt.left != null && <div>Customer in the car <b className="font-mono">{clock(pt.left)}</b>{log.waitedMin != null ? ` · waited ${log.waitedMin} min` : ''}</div>}
                </>) : pt.kind === 'stop' ? (
                  pt.arrived != null || pt.left != null
                    ? <div>Arrived <b className="font-mono">{pt.arrived != null ? clock(pt.arrived) : '—'}</b>{pt.left != null ? <> · left <b className="font-mono">{clock(pt.left)}</b></> : ''}{pt.arrived != null && pt.left != null ? ` · ${Math.max(0, Math.round((pt.left - pt.arrived) / 60000))} min` : ''}</div>
                    : <span className="text-gozy-ghost">no times</span>
                ) : (pt.arrived != null ? <div>Arrived <b className="font-mono">{clock(pt.arrived)}</b> · ride ended</div> : <span className="text-gozy-ghost">not reached</span>)}
              </div>
            </div>))}
          {!log.points.length && <div className="text-[13px] text-gozy-ghost">No places saved on this ride</div>}
        </div>)}
      <div className="mt-2 text-[14px]">
        {[['In the car', log.inCar ? `${log.inCar.min} min (${clock(log.inCar.from)} → ${clock(log.inCar.to)})` : '—'],
          ['Km · tokens', `${r.km == null ? '—' : `${Math.round(r.km)} km`} · ${r.tokens ?? '—'} token${r.tokens === 1 ? '' : 's'}`],
          ['Changes during the ride', !data ? '…' : log.changes.length ? log.changes.map(x => `${x.at != null ? clock(x.at) : ''} ${x.text}${x.failed ? ' (failed)' : ''}`).join(' · ') : 'none']]
          .map(([k, v]) => <div key={k} className="flex justify-between gap-4 py-1.5" style={{ borderTop: '1px solid #f1f5f9' }}><span className="text-gozy-ghost whitespace-nowrap">{k}</span><b className="text-right text-gozy-text">{v}</b></div>)}
      </div>
      <div className="flex gap-2 mt-3">{phoneBtn('Call customer', c.phone, 'customer')}{phoneBtn('Call driver', names.driverPhone?.(r.driverId), 'driver')}</div>
    </div>
  )
}
const NUM_COLS: { key: 'rides' | RideState | 'tokens' | 'km'; label: string }[] = [
  { key: 'rides', label: 'RIDES' }, { key: 'completed', label: 'COMPLETED' }, { key: 'coming', label: 'COMING' }, { key: 'on_road', label: 'ON THE ROAD' }, { key: 'cancelled', label: 'CANCELLED' },
  { key: 'no_show', label: 'NO-SHOW' }, { key: 'not_closed', label: 'NOT CLOSED' }, { key: 'tokens', label: 'TOKENS USED' }, { key: 'km', label: 'KM DRIVEN' },
]
const numOf = (t: Totals, k: typeof NUM_COLS[number]['key']): number => (k === 'rides' ? t.rides : k === 'tokens' ? t.tokens : k === 'km' ? t.km : t.by[k])

export default function Rides() {
  // opened from the Performance page: /rides?driver=…&from=…&to=…  or  ?customer=…
  const [urlAsk] = useState(() => new URLSearchParams(window.location.search))
  const [period, setPeriod] = useState<Period>(() => {
    const f = urlAsk.get('from') ?? '', t = urlAsk.get('to') ?? ''
    return validDay(f) && validDay(t) && f <= t && dayCount(f, t) <= MAX_DAYS ? { from: f, to: t } : presetPeriod('month')
  })
  const [from, setFrom] = useState(period.from)            // what is typed in the two date boxes
  const [to, setTo] = useState(period.to)
  const [filters, setFilters] = useState<Filters>(() => ({ ...NO_FILTERS, customerId: urlAsk.get('customer') || null, driverId: urlAsk.get('driver') || null }))
  const [group, setGroup] = useState<GroupBy>('rides')
  const [show, setShow] = useState(SHOW_STEP)
  const [openId, setOpenId] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)        // the full download is being prepared / failed
  const { rides, customers, drivers, customerById, driverById, loading, loaded, error } = useRidesData(period)

  const choose = (p: Period) => { setPeriod(p); setFrom(p.from); setTo(p.to); setShow(SHOW_STEP) }
  const dateProblem = !validDay(from) || !validDay(to) ? 'Pick both dates.' : from > to ? '"From" is after "To".' : dayCount(from, to) > MAX_DAYS ? 'Choose at most 2 years.' : null
  // the two date boxes: applied as soon as both are fine
  useEffect(() => { if (!dateProblem && (from !== period.from || to !== period.to)) { setPeriod({ from, to }); setShow(SHOW_STEP) } }, [from, to])   // eslint-disable-line react-hooks/exhaustive-deps
  const set = (patch: Partial<Filters>) => { setFilters(f => ({ ...f, ...patch })); setShow(SHOW_STEP) }

  const names: Names = useMemo(() => ({
    customer: id => { const c = id ? customerById.get(id) : undefined; return { name: c?.name ?? (id ? 'Unknown customer' : '—'), gozyId: c?.gozyId ?? '', pkg: c?.pkg ?? '', phone: c?.phone ?? '' } },
    driver: id => (id ? driverById.get(id)?.name ?? 'Unknown driver' : 'No driver'),
    driverPhone: id => (id ? driverById.get(id)?.phone ?? '' : ''),
  }), [customerById, driverById])

  const list = useMemo(() => applyFilters(rides, filters), [rides, filters])
  useEffect(() => { setBusy(b => (b === 'Preparing…' ? b : null)) }, [list])     // an old download error goes away when the choices change
  const totals = useMemo(() => totalsOf(list), [list])
  const lines = useMemo(() => (group === 'rides' ? [] : summarize(list, group)), [list, group])
  const ym = periodYearMonth(period)
  const thisYear = +dubaiParts(Date.now()).ymd.slice(0, 4)
  const years = [...new Set([2026, thisYear - 1, thisYear, thisYear + 1, +period.from.slice(0, 4)])].filter(y => y >= 2026).sort()
  const preset = PRESETS.find(p => { const x = presetPeriod(p.key); return x.from === period.from && x.to === period.to })?.key ?? null
  const customer = filters.customerId ? customerById.get(filters.customerId) : undefined

  async function download() {
    let csv: string
    if (group === 'rides') {
      // every ride with all its places and times: the stops and changes are read for the rides in the list
      setBusy('Preparing…')
      try { const d = await loadRideDetails(list.map(r => r.id)); csv = ridesFullCsv(list, names, d.stops, d.changes); setBusy(null) }
      catch (e) { setBusy(e instanceof Error ? e.message : 'Download failed'); return }
    } else csv = summaryCsv(lines, group, totals, names)
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = fileName(period, group, customer?.name); a.click()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }

  const custOptions = useMemo(() => customers.map((c: RideCustomer) => ({ id: c.id, name: c.name, right: c.gozyId, find: `${c.name} ${c.gozyId} ${c.phone} ${c.phone.replace(/\D/g, '')}`.toLowerCase() })), [customers])
  const drvOptions = useMemo(() => [{ id: NO_DRIVER, name: 'No driver', find: 'no driver' }, ...drivers.map(d => ({ id: d.id, name: d.name, find: d.name.toLowerCase() }))], [drivers])
  const inp = 'text-[12px] text-gozy-text bg-transparent outline-none'
  const tiles: { k: string; label: string; v: string; color?: string }[] = [
    { k: 'rides', label: 'RIDES', v: fmt(totals.rides) },
    ...STATES.filter(s => ['completed', 'coming', 'cancelled', 'no_show'].includes(s.key) || totals.by[s.key] > 0).map(s => ({ k: s.key, label: s.label.toUpperCase(), v: fmt(totals.by[s.key]), color: s.color })),
    { k: 'tokens', label: 'TOKENS USED', v: fmt(totals.tokens) }, { k: 'km', label: 'KM DRIVEN', v: fmt(totals.km) },
    { k: 'rating', label: 'RATING', v: totals.rating == null ? '—' : `★ ${totals.rating.toFixed(1)}` },
    { k: 'low', label: 'LOW RATING', v: fmt(totals.low), color: totals.low ? RED : undefined },
  ]
  const LIST_COLS = '106px 72px minmax(100px,1fr) 94px minmax(120px,1fr) minmax(180px,2fr) 80px 56px 44px 60px 100px'
  const link = 'font-semibold underline cursor-pointer truncate'

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-gozy-bg">
      <div className="bg-white border-b border-gozy-border px-4 py-3 flex-shrink-0 shadow-sm">
        <div className="flex items-center gap-3 mb-2.5">
          <span className="text-[15px] font-semibold text-gozy-text">Rides</span>
          <span className="text-[11px] text-gozy-ghost" data-sub>{showDay(period.from)} – {showDay(period.to)} · {loading ? `loading… ${fmt(loaded)}` : `${fmt(totals.rides)} ride${totals.rides === 1 ? '' : 's'}`}</span>
          {error && <span className="text-[10px] text-red-700 bg-red-50 border border-red-200 px-2 py-0.5 rounded-full font-semibold" data-error>{error}</span>}
          <span className="flex-1"/>
          {busy && <span className="text-[11px] font-semibold" style={{ color: busy === 'Preparing…' ? '#64748b' : RED }} data-busy>{busy}</span>}
          <button onClick={() => { void download() }} disabled={loading || !!error || !list.length || busy === 'Preparing…'} data-download className="text-[12px] font-bold rounded-lg px-4 py-1.5 text-white disabled:opacity-40" style={{ background: TEAL }}>Download</button>
        </div>
        <div className="flex items-center gap-2 flex-wrap mb-2">
          <span className={LBL} style={{ width: 52 }}>PERIOD</span>
          {PRESETS.map(p => <Chip key={p.key} k={`p-${p.key}`} on={preset === p.key} onClick={() => choose(presetPeriod(p.key as Preset))}>{p.label}</Chip>)}
          <label className="flex items-center gap-1.5 rounded-lg px-2.5 py-1" style={boxStyle(false)}><span className={LBL}>YEAR</span>
            <select data-year value={ym.year} onChange={e => e.target.value && choose(yearMonthPeriod(+e.target.value, ym.month && ym.month !== '0' ? +ym.month : 0))} className={inp}>
              {!ym.year && <option value=""></option>}{years.map(y => <option key={y} value={y}>{y}</option>)}</select></label>
          <label className="flex items-center gap-1.5 rounded-lg px-2.5 py-1" style={boxStyle(false)}><span className={LBL}>MONTH</span>
            <select data-month value={ym.month} onChange={e => e.target.value !== '' && choose(yearMonthPeriod(+(ym.year || period.from.slice(0, 4)), +e.target.value))} className={inp}>
              {ym.month === '' && <option value=""></option>}<option value="0">All</option>{MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select></label>
          <label className="flex items-center gap-1.5 rounded-lg px-2.5 py-1" style={boxStyle(false)}><span className={LBL}>FROM</span><input data-from type="date" value={from} onChange={e => setFrom(e.target.value)} className={inp}/></label>
          <label className="flex items-center gap-1.5 rounded-lg px-2.5 py-1" style={boxStyle(false)}><span className={LBL}>TO</span><input data-to type="date" value={to} onChange={e => setTo(e.target.value)} className={inp}/></label>
          {dateProblem && <span className="text-[11px] text-red-600" data-date-problem>{dateProblem}</span>}
        </div>
        <div className="flex items-center gap-2 flex-wrap mb-2">
          <span className={LBL} style={{ width: 52 }}>WHO</span>
          <Picker label="CUSTOMER" k="customer" value={filters.customerId} text={customer ? `${customer.name}${customer.gozyId ? ` · ${customer.gozyId}` : ''}` : 'All'} options={custOptions}
            placeholder="Type a name, phone or Gozy ID…" onPick={id => set({ customerId: id })}/>
          <Picker label="DRIVER" k="driver" value={filters.driverId} text={filters.driverId ? names.driver(filters.driverId === NO_DRIVER ? null : filters.driverId) : 'All'} options={drvOptions}
            placeholder="Type a name…" onPick={id => set({ driverId: id })}/>
          <span className={`${LBL} ml-3`}>TIME</span>
          {TIMES.map(t => <Chip key={t.key} k={`t-${t.key}`} on={filters.time === t.key} onClick={() => set({ time: t.key })}>{t.label}</Chip>)}
          <span className={`${LBL} ml-3`}>TYPE</span>
          {([['all', 'All'], ['commute', 'Commute'], ['on_demand', 'On demand']] as const).map(([k, l]) => <Chip key={k} k={`y-${k}`} on={filters.type === k} onClick={() => set({ type: k })}>{l}</Chip>)}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <span className={LBL} style={{ width: 52 }}>STATUS</span>
          <Chip k="s-all" on={filters.state === 'all'} onClick={() => set({ state: 'all' })}>All</Chip>
          {STATES.map(s => <Chip key={s.key} k={`s-${s.key}`} on={filters.state === s.key} onClick={() => set({ state: s.key })}>{s.label}</Chip>)}
          <button onClick={() => set({ state: filters.state === 'low_rating' ? 'all' : 'low_rating' })} data-chip="s-low_rating" data-on={filters.state === 'low_rating' ? '1' : undefined}
            className="text-[11px] font-bold rounded-full px-3 py-1 whitespace-nowrap" title={`Rides rated 1–${LOW_RATING_MAX} stars`}
            style={filters.state === 'low_rating' ? { background: RED, color: '#fff', border: `1px solid ${RED}` } : { background: '#fff', color: RED, border: `1px solid ${RED}` }}>★ Low rating (1–{LOW_RATING_MAX})</button>
          <span className={`${LBL} ml-3`}>SHOW</span>
          {GROUPS.map(g => <Chip key={g.key} k={`g-${g.key}`} on={group === g.key} onClick={() => { setGroup(g.key); setShow(SHOW_STEP) }}>{g.label}</Chip>)}
        </div>
      </div>

      <div className="flex gap-2 px-4 pt-3 flex-shrink-0 flex-wrap">
        {tiles.map(t => (
          <div key={t.k} data-tile={t.k} onClick={t.k === 'low' && totals.low ? () => set({ state: 'low_rating' }) : undefined} className={`rounded-xl px-3.5 py-2 flex-1 ${t.k === 'low' && totals.low ? 'cursor-pointer' : ''}`}
            style={t.k === 'low' && totals.low ? { border: `1.5px solid ${RED}`, background: '#fef2f2', minWidth: 104 } : { border: '1px solid #e2e8f0', background: '#fff', minWidth: 104 }}>
            <div className="text-[9px] font-extrabold tracking-[0.1em] text-gozy-faint">{t.label}</div>
            <div className="text-[20px] font-extrabold leading-tight" style={{ color: t.color ?? '#0f172a' }}>{t.v}</div>
          </div>
        ))}
      </div>

      <div className="flex-1 overflow-hidden px-4 py-3 relative">
        <div className="bg-white rounded-xl h-full flex flex-col overflow-hidden" style={{ border: '1px solid #e2e8f0' }}>
          <div className="overflow-auto flex-1" data-table={group}>
            {loading ? <div className="p-8 text-center text-gozy-muted text-sm">Loading rides… {fmt(loaded)}</div>
              : error ? <div className="p-8 text-center text-red-600 text-sm">{error}</div>
              : !list.length ? <div className="p-8 text-center text-gozy-muted text-sm" data-empty>No rides for these choices</div>
              : group === 'rides' ? (
                <div style={{ minWidth: 1080 }}>
                  <div className="grid gap-2 px-4 py-2 border-b border-gozy-border sticky top-0 z-10" style={{ gridTemplateColumns: LIST_COLS, background: '#f1f5f9' }}>
                    {['DATE · TIME', 'REF NO.', 'CUSTOMER', 'GOZY ID', 'DRIVER', 'FROM → TO', 'TYPE', 'TOKENS', 'KM', 'RATING', 'STATUS'].map(h => <span key={h} className="text-[9px] text-gozy-faint font-bold tracking-[0.1em]">{h}</span>)}
                  </div>
                  {list.slice(0, show).map((r: Ride) => {
                    const c = names.customer(r.customerId), st = STATE[r.state], planned = r.state === 'coming' || r.state === 'on_road' || r.state === 'not_closed'
                    const low = isLow(r)
                    return (
                      <div key={r.id} data-ride={r.state} data-ride-id={r.id} onClick={() => setOpenId(r.id)} className="border-b border-gozy-border/70 cursor-pointer hover:bg-slate-50"
                        style={openId === r.id ? { background: '#eef7f6', boxShadow: `inset 3px 0 0 ${TEAL}` } : undefined}>
                      <div className="grid gap-2 px-4 py-2 items-center text-[12px]" style={{ gridTemplateColumns: LIST_COLS }}>
                        <span className="font-mono text-[11px] text-gozy-text whitespace-nowrap">{r.day.slice(8, 10)} {MONTHS[+r.day.slice(5, 7) - 1]}{r.day.slice(0, 4) !== String(thisYear) ? ` ${r.day.slice(2, 4)}` : ''} {r.time}</span>
                        <span className="font-mono text-[10.5px] text-gozy-ghost truncate">{r.ref || '—'}</span>
                        {r.customerId ? <span onClick={e => { e.stopPropagation(); set({ customerId: r.customerId }) }} className={link} style={{ color: TEAL }} title={c.name} data-pick-customer>{c.name}</span> : <span className="text-gozy-ghost">—</span>}
                        <span className="font-mono text-[10.5px] text-gozy-text truncate">{c.gozyId || '—'}</span>
                        {r.driverId ? <span onClick={e => { e.stopPropagation(); set({ driverId: r.driverId }) }} className={link} style={{ color: TEAL }} title={names.driver(r.driverId)} data-pick-driver>{names.driver(r.driverId)}</span>
                          : <span className="text-red-600 font-semibold">No driver</span>}
                        <span className="truncate text-gozy-text" title={`${r.from} → ${r.to}`}>{r.from} → {r.to}{r.stops > 0 && <span className="text-gozy-ghost"> · {r.stops} stop{r.stops > 1 ? 's' : ''}</span>}</span>
                        <span><span className="text-[10px] font-bold rounded px-1.5 py-0.5" style={r.commute ? { color: TEAL, background: `${TEAL}18` } : { color: '#7c3aed', background: '#7c3aed14' }}>{r.commute ? 'Commute' : 'On demand'}</span></span>
                        <span className="font-mono text-[11px]" style={{ color: planned ? '#94a3b8' : '#0f172a' }} title={planned ? 'planned' : 'charged'}>{r.tokens ?? '—'}</span>
                        <span className="font-mono text-[11px]" style={{ color: planned ? '#94a3b8' : '#0f172a' }} title={planned ? 'planned' : 'driven'}>{r.km == null ? '—' : Math.round(r.km)}</span>
                        <span data-rating-cell>{r.rating == null ? <span className="text-gozy-ghost">—</span>
                          : low ? <span className="text-[11px] font-extrabold rounded-md px-1.5 py-0.5 text-white" style={{ background: RED }}>★ {r.rating}</span>
                          : <b className="text-[11px]">★ {r.rating}</b>}</span>
                        <span><span className="text-[9px] font-extrabold rounded-full px-2 py-0.5 whitespace-nowrap" style={{ color: st.color, background: st.bg, border: `1px solid ${st.bd}` }}>{st.label.toUpperCase()}</span></span>
                      </div>
                      {low && r.feedback && <div data-feedback className="mx-4 mb-2 rounded-md px-3 py-1.5 text-[12px]" style={{ marginLeft: 194, background: '#fef2f2', border: '1px solid #fecaca', color: '#7f1d1d' }}><b>Customer said:</b> "{r.feedback}"</div>}
                      </div>
                    )
                  })}
                  {list.length > show && (
                    <div className="flex items-center justify-between px-4 py-2.5 text-[12px]" style={{ background: '#f8fafc' }}>
                      <button onClick={() => setShow(s => s + SHOW_STEP)} className="font-bold" style={{ color: TEAL }} data-more>Show {Math.min(SHOW_STEP, list.length - show)} more</button>
                      <span className="text-gozy-ghost">{fmt(show)} of {fmt(list.length)} shown · Download has all {fmt(list.length)}</span>
                    </div>
                  )}
                </div>
              ) : (() => {
                const head = group === 'customer' ? ['CUSTOMER', 'GOZY ID', 'PACKAGE'] : group === 'driver' ? ['DRIVER'] : group === 'day' ? ['DATE'] : ['MONTH']
                const cols = NUM_COLS.filter(c => !['coming', 'on_road', 'not_closed'].includes(c.key) || numOf(totals, c.key) > 0)
                const tpl = `${group === 'customer' ? 'minmax(140px,1.3fr) 110px 120px' : 'minmax(160px,1.3fr)'} repeat(${cols.length}, minmax(84px,1fr))`
                return (
                  <div style={{ minWidth: 900 }}>
                    <div className="grid gap-2 px-4 py-2 border-b border-gozy-border sticky top-0 z-10" style={{ gridTemplateColumns: tpl, background: '#f1f5f9' }}>
                      {[...head, ...cols.map(c => c.label)].map(h => <span key={h} className="text-[9px] text-gozy-faint font-bold tracking-[0.1em]">{h}</span>)}
                    </div>
                    {lines.slice(0, show).map(l => {
                      const c = group === 'customer' ? names.customer(l.key || null) : null
                      return (
                        <div key={l.key} data-line className="grid gap-2 px-4 py-2 border-b border-gozy-border/70 items-center text-[12px]" style={{ gridTemplateColumns: tpl }}>
                          {group === 'customer' ? (<>
                            <span onClick={() => { if (l.key) { set({ customerId: l.key }); setGroup('rides') } }} className={link} style={{ color: TEAL }} data-pick-customer>{c!.name}</span>
                            <span className="font-mono text-[10.5px] text-gozy-text truncate">{c!.gozyId || '—'}</span><span className="text-gozy-text truncate">{c!.pkg || '—'}</span>
                          </>) : group === 'driver' ? (
                            <span onClick={() => { set({ driverId: l.key }); setGroup('rides') }} className={link} style={{ color: l.key === NO_DRIVER ? '#b91c1c' : TEAL }} data-pick-driver>{names.driver(l.key === NO_DRIVER ? null : l.key)}</span>
                          ) : <span className="font-mono text-[11px] text-gozy-text">{group === 'day' ? showDay(l.key) : showMonth(l.key)}</span>}
                          {cols.map(k => <span key={k.key} className="font-mono text-[11px] text-gozy-text">{fmt(numOf(l.totals, k.key))}</span>)}
                        </div>
                      )
                    })}
                    {lines.length > show && <div className="px-4 py-2.5" style={{ background: '#f8fafc' }}><button onClick={() => setShow(s => s + SHOW_STEP)} className="text-[12px] font-bold" style={{ color: TEAL }} data-more>Show {Math.min(SHOW_STEP, lines.length - show)} more</button></div>}
                    <div data-total className="grid gap-2 px-4 py-2.5 items-center text-[12px] font-extrabold sticky bottom-0" style={{ gridTemplateColumns: tpl, background: '#f8fafc', borderTop: '1px solid #e2e8f0' }}>
                      <span>TOTAL · {fmt(lines.length)} {group === 'customer' ? 'customer' : group}{lines.length === 1 ? '' : 's'}</span>{head.slice(1).map(h => <span key={h}/>)}
                      {cols.map(k => <span key={k.key} className="font-mono text-[11px]">{fmt(numOf(totals, k.key))}</span>)}
                    </div>
                  </div>
                )
              })()}
          </div>
        </div>
        {(() => { const r = openId ? rides.find(x => x.id === openId) : undefined; return r ? <RideDetail r={r} names={names} onClose={() => setOpenId(null)}/> : null })()}
      </div>
    </div>
  )
}
