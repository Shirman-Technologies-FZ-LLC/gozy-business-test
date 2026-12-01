// ============================================================
// GOZY — Drivers page: manage and track every driver (rebuilt 22 Nov 2026, AK)
//
//   Needs attention · Show (by today's DCM shifts) · full list · documents ·
//   his file on the right · Pause / Left Gozy in 2 boxes · Resume · Add again
// Command Center only: the buttons use the same server routes as before
// (/api/ops/drivers/add · update · status). Nothing else is written.
// ============================================================

import { useState, useEffect, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { Phone, MessageSquare, X, Search } from 'lucide-react'
import { opsPost } from '../lib/opsApi'
import { rowOfDriver, showDate, docText, docMessage, NOW_LABEL, SOON_DAYS, type NowKey, type Doc } from '../lib/driverRegister'
import { AddDriverModal, UploadDriversModal, EditDriverModal, ConfirmModal, StatusChangeModal, BTN } from '../components/drivers/DriverForms'
import { useDriversData, DriverView } from '../hooks/useDriversData'
import { useRidesData } from '../hooks/useRidesData'
import { driverPerf, isLow, type DriverPerf } from '../lib/ridesView'
import { dubaiParts, hhmm, SHIFT_WINDOW } from '../lib/dcmRules'
import { supabase } from '../lib/supabase'

const TEAL = '#217a81'
const NOW_STYLE: Record<NowKey, { c: string; bg: string; bd: string }> = {
  on_ride:   { c: '#15803d', bg: '#f0fdf4', bd: '#bbf7d0' },
  on_shift:  { c: TEAL,      bg: '#eef7f6', bd: '#bfe0dd' },
  off_shift: { c: '#64748b', bg: '#f1f5f9', bd: '#e2e8f0' },
  day_off:   { c: '#1d4ed8', bg: '#eff6ff', bd: '#bfdbfe' },
  paused:    { c: '#b45309', bg: '#fffbeb', bd: '#fde68a' },
  left:      { c: '#b91c1c', bg: '#fef2f2', bd: '#fecaca' },
}
const DOC_COLOR = { expired: '#b91c1c', soon: '#b45309', missing: '#94a3b8', ok: '#15803d' } as const
const WEEK_MS = 7 * 86400_000
const initials = (name: string) => name.split(' ').filter(Boolean).map(n => n[0]).join('').slice(0, 2).toUpperCase()
const phoneOf = (v: DriverView): string => (v.d.status === 'removed' ? String(v.d.register?.removed_phone ?? '') : String(v.d.phone ?? ''))
const digits = (s: string) => s.replace(/\D/g, '')
function seenText(ms: number | null): string {
  if (ms == null) return 'never seen'
  if (ms < 2 * 60_000) return 'seen now'
  if (ms < 90 * 60_000) return `seen ${Math.round(ms / 60_000)} min ago`
  const at = Date.now() - ms, today = dubaiParts(Date.now()).ymd, day = dubaiParts(at).ymd
  if (day === today) return `seen ${hhmm(at)}`
  if (dubaiParts(at + 86400_000).ymd === today) return `seen yesterday ${hhmm(at)}`
  return `seen ${Math.max(2, Math.round(ms / 86400_000))} days ago`
}
const minsAgo = (ms: number | null) => (ms == null ? 'never reported' : `silent ${Math.round(ms / 60_000)} min`)

// what needs attention — each one filters the list
type Attn = 'doc_expired' | 'no_push' | 'silent' | 'app_old' | 'doc_soon' | 'no_login' | 'no_shifts'
const ATTN: { key: Attn; text: (n: number) => string; red: boolean; test: (v: DriverView) => boolean }[] = [
  { key: 'doc_expired', red: true,  text: n => `${n} with a document expired`, test: v => v.d.status !== 'removed' && v.docs.some(d => d.state === 'expired') },
  { key: 'no_push',     red: true,  text: n => `${n} no push phone — cannot get rides`, test: v => v.d.status === 'active' && v.phones === 0 },
  { key: 'silent',      red: true,  text: n => `${n} working now but app silent`, test: v => v.silent },
  { key: 'app_old',     red: false, text: n => `${n} app not opened for 7+ days`, test: v => v.d.status === 'active' && !!v.d.auth_user_id && (v.seenAgoMs == null || v.seenAgoMs > WEEK_MS) },
  { key: 'doc_soon',    red: false, text: n => `${n} with a document expiring within ${SOON_DAYS} days`, test: v => v.d.status !== 'removed' && !v.docs.some(d => d.state === 'expired') && v.docs.some(d => d.state === 'soon') },
  { key: 'no_login',    red: false, text: n => `${n} without app login`, test: v => v.d.status === 'active' && !v.d.auth_user_id },
  { key: 'no_shifts',   red: false, text: n => `${n} without shifts`, test: v => v.d.status === 'active' && !v.day.rostered && !v.day.off },
]
type Chip = 'working' | NowKey | 'documents'
// the number boxes on top (22 Nov, AK): no Paused / Left Gozy boxes — a stopped driver is grey at the bottom of "All working"
const CHIPS: { key: Chip; label: string; color: string; bg: string; bd: string }[] = [
  { key: 'working', label: 'ALL WORKING', color: TEAL, bg: '#fff', bd: '#e2e8f0' },
  { key: 'on_ride', label: 'ON RIDE', color: '#15803d', bg: '#f0fdf4', bd: '#bbf7d0' },
  { key: 'on_shift', label: 'ON SHIFT · FREE', color: TEAL, bg: '#eef7f6', bd: '#bfe0dd' },
  { key: 'off_shift', label: 'OFF SHIFT', color: '#64748b', bg: '#fff', bd: '#e2e8f0' },
  { key: 'day_off', label: 'DAY OFF', color: '#1d4ed8', bg: '#eff6ff', bd: '#bfdbfe' },
  { key: 'documents', label: 'DOCUMENTS', color: '#7c3aed', bg: '#f5f3ff', bd: '#ddd6fe' },
]
const stopped = (v: DriverView) => v.d.status !== 'active'
const docIssue = (v: DriverView) => v.d.status !== 'removed' && v.docs.some(d => d.state === 'expired' || d.state === 'soon')
const inChip = (v: DriverView, c: Chip) => (c === 'working' ? v.d.status === 'active' : c === 'documents' ? v.d.status !== 'removed' : v.now.key === c)

function NowPill({ k }: { k: NowKey }) {
  const stop = k === 'paused' || k === 'left'
  const s = stop ? { c: '#64748b', bg: '#f1f5f9', bd: '#cbd5e1' } : NOW_STYLE[k]
  return <span className="text-[10px] font-extrabold rounded-full px-2 py-0.5 whitespace-nowrap" style={{ color: s.c, background: s.bg, border: `1px solid ${s.bd}` }} data-now={k}>{stop ? 'STOPPED' : NOW_LABEL[k]}</span>
}
const waLink = (phone: string, text?: string) => `https://wa.me/${digits(phone)}${text ? `?text=${encodeURIComponent(text)}` : ''}`

export default function Drivers() {
  const { views, loading, error, warn, reload } = useDriversData()
  const nav = useNavigate()
  const [chip, setChip] = useState<Chip>('working')
  const [attn, setAttn] = useState<Attn | null>(null)
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [modal, setModal] = useState<'add' | 'upload' | null>(null)
  const [readd, setReadd] = useState<DriverView | null>(null)
  const [editId, setEditId] = useState<string | null>(null)
  const [ask, setAsk] = useState<{ id: string; to: 'suspended' | 'removed' } | null>(null)
  const [resumeId, setResumeId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  // last 30 days, from the same reader as the Rides page
  const today = dubaiParts(Date.now()).ymd
  const period = useMemo(() => { const t = Date.parse(`${today}T12:00:00+04:00`); return { from: dubaiParts(t - 29 * 86400_000).ymd, to: today } }, [today])
  const r30 = useRidesData(period)
  const perf = useMemo(() => new Map<string, DriverPerf>(driverPerf(r30.rides).map(p => [p.id, p])), [r30.rides])
  const lows = useMemo(() => { const m = new Map<string, number>(); for (const r of r30.rides) if (r.driverId && isLow(r)) m.set(r.driverId, (m.get(r.driverId) ?? 0) + 1); return m }, [r30.rides])

  const byId = useMemo(() => new Map(views.map(v => [v.d.id, v])), [views])
  const selected = selectedId ? byId.get(selectedId) ?? null : null
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const found = (v: DriverView) => {
    const hay = `${v.d.name} ${phoneOf(v)} ${digits(phoneOf(v))} ${v.d.vehicle_plate ?? ''} ${String(v.d.register?.driver_id ?? '')}`.toLowerCase()
    return words.every(w => hay.includes(w))
  }
  const attnDef = attn ? ATTN.find(a => a.key === attn)! : null
  // All working: the working drivers, then the paused ones in grey; a driver who left Gozy only when searched for
  const list = views.filter(v => found(v) && (attnDef ? attnDef.test(v)
    : chip === 'working' ? (v.d.status === 'active' || v.now.key === 'paused' || (v.now.key === 'left' && words.length > 0)) : inChip(v, chip)))
    .sort((a, b) => Number(stopped(a)) - Number(stopped(b)))
  const count = (c: Chip) => views.filter(v => (c === 'documents' ? docIssue(v) : inChip(v, c))).length
  const working = views.filter(v => v.d.status === 'active').length

  async function resume(v: DriverView) {
    setBusy(true); setErr(null)
    const a = await opsPost('/drivers/status', { driver_id: v.d.id, status: 'active' })
    setBusy(false)
    if (!a.ok) { setErr(a.error ?? 'Not changed'); return }
    setResumeId(null); setNotice(`${v.d.name}: working again — his app works and he can get rides by his DCM shifts.`); void reload()
  }

  if (loading) return <div className="flex-1 flex items-center justify-center"><span className="text-gozy-muted text-sm">Loading drivers…</span></div>

  const showDocs = chip === 'documents' && !attn
  const docRows = showDocs ? docLines(list) : []
  const COLS = 'minmax(170px,1.3fr) minmax(170px,1.3fr) 130px 140px minmax(140px,1fr) 130px 150px 110px'

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-gozy-bg" data-page="drivers">
      {/* header */}
      <div className="bg-white border-b border-gozy-border px-4 py-3 flex items-center gap-3 flex-shrink-0 shadow-sm flex-wrap">
        <span className="text-[15px] font-semibold text-gozy-text">Drivers</span>
        <span className="text-[11px] text-gozy-ghost" data-sub>now {hhmm(Date.now())} · {working} working</span>
        {error && <span className="text-[10px] text-red-700 bg-red-50 border border-red-200 px-2 py-0.5 rounded-full font-semibold" data-error>{error}</span>}
        <span className="flex-1"/>
        <div className="flex items-center gap-2 bg-gozy-surface2 border border-gozy-border rounded-lg px-3 py-1.5">
          <Search size={13} className="text-gozy-ghost"/>
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Name, phone, plate or Driver ID…" data-search className="bg-transparent text-[12px] text-gozy-text placeholder-gozy-ghost outline-none w-56"/>
        </div>
        <button onClick={() => setModal('upload')} data-open="upload" {...BTN.sec}>Upload Excel</button>
        <button onClick={() => setModal('add')} data-open="add" {...BTN.pri}>+ Add driver</button>
      </div>
      {notice && (
        <div className="flex items-center justify-between gap-3 px-4 py-2 text-[12px] flex-shrink-0" style={{ background: '#eef7f6', borderBottom: '1px solid #cfe6e4' }} data-notice>
          <span>{notice}</span><button onClick={() => setNotice(null)} className="text-gozy-ghost" aria-label="Close"><X size={13}/></button>
        </div>)}
      {warn && <div className="px-4 py-1.5 text-[11px] text-amber-800 bg-amber-50 border-b border-amber-200 flex-shrink-0" data-warn>{warn}</div>}

      {/* needs attention */}
      <div className="bg-white border-b border-gozy-border px-4 py-2.5 flex items-center gap-2 flex-wrap flex-shrink-0" data-attn>
        <span className="text-[9px] font-extrabold tracking-[0.1em] text-gozy-faint mr-1">NEEDS ATTENTION</span>
        {(() => {
          const items = ATTN.map(a => ({ a, n: views.filter(a.test).length })).filter(x => x.n > 0)
          if (!items.length) return <span className="text-[12px] font-semibold text-green-700">Nothing — all fine ✓</span>
          return items.map(({ a, n }) => {
            const on = attn === a.key
            return (
              <button key={a.key} onClick={() => setAttn(on ? null : a.key)} data-attn-item={a.key} data-on={on ? '1' : undefined}
                className="text-[12px] font-bold rounded-lg px-3 py-1.5" style={on ? { background: a.red ? '#b91c1c' : '#b45309', color: '#fff', border: '1px solid transparent' }
                  : a.red ? { background: '#fef2f2', color: '#b91c1c', border: '1px solid #fecaca' } : { background: '#fffbeb', color: '#b45309', border: '1px solid #fde68a' }}>{a.text(n)}</button>)
          })
        })()}
        {attn && <button onClick={() => setAttn(null)} className="text-[11px] font-semibold text-gozy-muted underline ml-1" data-attn-clear>show all</button>}
      </div>

      {/* the number boxes — press one → the list shows those drivers */}
      <div className="px-4 py-3 flex gap-2.5 flex-shrink-0 overflow-x-auto" data-boxes>
        {CHIPS.map(c => {
          const on = !attn && chip === c.key, n = count(c.key)
          return (
            <button key={c.key} onClick={() => { setChip(c.key); setAttn(null) }} data-chip={c.key} data-on={on ? '1' : undefined}
              className="flex-1 text-left rounded-xl px-3.5 py-2" style={{ minWidth: 120, background: on ? c.color : c.bg, border: `1px solid ${on ? c.color : c.bd}` }}>
              <div className="text-[9px] font-extrabold tracking-[0.08em]" style={{ color: on ? '#fff' : c.color }}>{c.label}</div>
              <div className="text-[26px] font-extrabold leading-tight" style={{ color: on ? '#fff' : c.color }} data-n>{n}</div>
            </button>)
        })}
      </div>

      <div className="flex-1 grid overflow-hidden px-4 pb-4 gap-3" style={{ gridTemplateColumns: selected ? 'minmax(0,1fr) 400px' : 'minmax(0,1fr)' }}>
        <div className="bg-white rounded-xl overflow-auto" style={{ border: '1px solid #e2e8f0' }}>
          {showDocs ? <DocsTable rows={docRows} onOpen={id => setSelectedId(id)} onEdit={id => setEditId(id)} onPause={id => setAsk({ id, to: 'suspended' })}/> : (
          <div style={{ minWidth: 1050 }}>
            <div className="grid gap-2 px-4 py-2 sticky top-0 z-10" style={{ gridTemplateColumns: COLS, background: '#f1f5f9' }}>
              {['DRIVER', 'NOW', 'TODAY', 'PHONE', 'CAR', 'APP', 'DOCUMENTS', '30 DAYS'].map(h => <span key={h} className="text-[9px] text-gozy-faint font-bold tracking-[0.1em]">{h}</span>)}
            </div>
            {!list.length && <div className="p-8 text-center text-gozy-muted text-sm" data-empty>{error ? 'Drivers could not be loaded.' : 'No driver here'}</div>}
            {list.map(v => {
              const p = perf.get(v.d.id), sel = selected?.d.id === v.d.id, w = v.worst
              return (
                <div key={v.d.id} data-driver={v.d.id} onClick={() => setSelectedId(sel ? null : v.d.id)} className="grid gap-2 px-4 py-2.5 border-t border-gozy-border/70 cursor-pointer hover:bg-slate-50 items-start" data-stopped={stopped(v) ? '1' : undefined}
                  style={{ gridTemplateColumns: COLS, ...(stopped(v) ? { background: '#f8fafc', opacity: 0.6 } : {}), ...(sel ? { background: '#eef7f6', boxShadow: `inset 3px 0 0 ${TEAL}`, opacity: 1 } : {}) }}>
                  <div className="min-w-0"><div className="text-[12.5px] font-semibold text-gozy-text truncate" title={v.d.name}>{v.d.name}</div><div className="text-[10.5px] font-mono text-gozy-ghost">{String(v.d.register?.driver_id ?? '') || '—'}</div></div>
                  <div className="min-w-0"><NowPill k={v.now.key}/>{v.now.text && <div className={`text-[11px] mt-0.5 ${v.now.anyTime ? 'text-amber-700 font-semibold' : 'text-gozy-muted'}`}>{v.now.text}</div>}
                    {stopped(v) && <div className="text-[11px] text-gozy-muted mt-0.5">press to bring him back</div>}
                  </div>
                  <div className="text-[11.5px] text-gozy-text">{v.d.status === 'active' ? <>{v.day.off ? 'Day off' : v.day.rostered ? shortShift(v) : <span className="text-amber-700">no shifts</span>}<div className="text-[10.5px] text-gozy-ghost">{v.today} ride{v.today === 1 ? '' : 's'}</div></> : '—'}</div>
                  <div className="font-mono text-[11.5px] text-gozy-text">{phoneOf(v) || '—'}</div>
                  <div className="min-w-0 text-[11.5px] text-gozy-text"><div className="truncate">{[v.d.vehicle_model, String(v.d.register?.color ?? '')].filter(Boolean).join(' · ') || '—'}</div><div className="font-mono text-[10.5px] text-gozy-ghost">{v.d.vehicle_plate || '—'}</div></div>
                  <div className="text-[11px]" data-app>{v.d.status === 'removed' ? <span className="text-gozy-ghost">—</span> : v.d.status !== 'active' ? <span className="text-gozy-ghost">blocked</span> : (<>
                    {!v.d.auth_user_id ? <div className="font-bold text-red-700">✗ no app login</div> : v.silent ? <div className="font-bold text-red-700">⚠ {minsAgo(v.seenAgoMs)}</div> : <div className={v.seenAgoMs != null && v.seenAgoMs < 2 * 60_000 ? 'font-bold text-green-700' : 'text-gozy-muted'}>{v.seenAgoMs != null && v.seenAgoMs < 2 * 60_000 ? '✓ ' : ''}{seenText(v.seenAgoMs)}</div>}
                    {v.phones === 0 && <div className="text-red-700 font-semibold">no push phone</div>}</>)}</div>
                  <div className="text-[11px] font-bold" style={{ color: w ? DOC_COLOR[w.state] : '#64748b' }} data-doc={w?.state}>{!w ? '—' : w.state === 'ok' ? 'all valid' : w.state === 'missing' ? 'dates not added' : `${w.label.split(' ').pop()!.toLowerCase()} ${w.state === 'expired' ? 'expired' : w.days === 0 ? 'today' : `in ${w.days} day${w.days === 1 ? '' : 's'}`}`}</div>
                  <div className="text-[11px] text-gozy-text">{p ? <>{p.rating != null ? `★ ${p.rating.toFixed(1)}` : '★ —'}<div className="text-[10.5px] text-gozy-ghost">{p.onTimePct != null ? `${p.onTimePct}% on time` : 'on time —'} · {p.done} rides</div></> : <span className="text-gozy-ghost">{r30.loading ? '…' : 'no rides'}</span>}</div>
                </div>)
            })}
          </div>)}
        </div>
        {selected && <ProfileDrawer v={selected} perf={perf.get(selected.d.id) ?? null} low={lows.get(selected.d.id) ?? 0} loading30={r30.loading}
          onClose={() => setSelectedId(null)} onEdit={() => setEditId(selected.d.id)} onAsk={to => setAsk({ id: selected.d.id, to })}
          onResume={() => { setErr(null); setResumeId(selected.d.id) }} onReadd={() => setReadd(selected)}
          onRides={() => nav(`/rides?driver=${selected.d.id}&from=${period.from}&to=${period.to}`)}/>}
      </div>

      {modal === 'add' && <AddDriverModal onClose={() => setModal(null)} onChanged={() => { void reload() }}/>}
      {modal === 'upload' && <UploadDriversModal onClose={() => setModal(null)} onChanged={() => { void reload() }}/>}
      {readd && <AddDriverModal title={`Add ${readd.d.name} again`} start={rowOfDriver({ ...readd.d, phone: phoneOf(readd) })} onClose={() => setReadd(null)} onChanged={() => { void reload() }}/>}
      {editId && byId.get(editId) && <EditDriverModal driverId={editId} start={rowOfDriver(byId.get(editId)!.d)} onClose={() => setEditId(null)}
        onChanged={msg => { const n = byId.get(editId)?.d.name; setEditId(null); setNotice(`${n}: ${msg}.`); void reload() }}/>}
      {ask && byId.get(ask.id) && <StatusChangeModal driver={byId.get(ask.id)!.d} to={ask.to} onClose={() => setAsk(null)}
        onDone={msg => { setAsk(null); setNotice(msg); void reload() }}/>}
      {resumeId && byId.get(resumeId) && <ConfirmModal title={`Resume ${byId.get(resumeId)!.d.name}?`} yes="Resume" tone="pri" busy={busy} error={err}
        onNo={() => setResumeId(null)} onYes={() => { void resume(byId.get(resumeId)!) }}
        text={<>His driver app works again and he can get rides by his DCM shifts.{byId.get(resumeId)!.docs.some(d => d.state === 'expired') ? <><br/><b style={{ color: '#b91c1c' }}>Note: a document is still expired.</b></> : null}</>}/>}
    </div>
  )
}

/** "Afternoon" / "Morning · Evening" / "Weekend 10:00–18:00" — short, for the list. */
function shortShift(v: DriverView): string {
  const s = v.day
  if (!s.rostered) return 'no shifts'
  if (s.weekendDay) return s.shifts.includes('W') ? (s.weekend ? `Weekend ${String(Math.floor(s.weekend[0] / 60)).padStart(2, '0')}:${String(s.weekend[0] % 60).padStart(2, '0')}–${String(Math.floor(s.weekend[1] / 60)).padStart(2, '0')}:${String(s.weekend[1] % 60).padStart(2, '0')}` : 'Weekend') : 'No shift today'
  const names: Record<string, string> = { M: 'Morning', A: 'Afternoon', E: 'Evening' }
  const list = (['M', 'A', 'E'] as const).filter(x => s.shifts.includes(x)).map(x => names[x])
  return list.length ? list.join(' · ') : 'No shift today'
}

// ─── documents ───────────────────────────────────────────────
interface DocLine { v: DriverView; doc: Doc | null }        // doc null = none of the 3 entered
const RANK = { expired: 0, soon: 1, missing: 2, ok: 3 } as const
function docLines(list: DriverView[]): DocLine[] {
  const out: DocLine[] = []
  for (const v of list) {
    if (v.docs.every(d => d.state === 'missing')) out.push({ v, doc: null })
    else for (const d of v.docs) out.push({ v, doc: d })
  }
  return out.sort((a, b) => {
    const ra = a.doc ? RANK[a.doc.state] : 2, rb = b.doc ? RANK[b.doc.state] : 2
    return ra - rb || (a.doc?.days ?? 99999) - (b.doc?.days ?? 99999) || a.v.d.name.localeCompare(b.v.d.name)
  })
}
function DocsTable({ rows, onOpen, onEdit, onPause }: { rows: DocLine[]; onOpen: (id: string) => void; onEdit: (id: string) => void; onPause: (id: string) => void }) {
  const expired = rows.filter(r => r.doc?.state === 'expired').length, soon = rows.filter(r => r.doc?.state === 'soon').length
  const btn = 'text-[11px] font-bold rounded-md px-2.5 py-1 whitespace-nowrap'
  return (
    <div style={{ minWidth: 900 }} data-docs>
      <div className="flex items-center gap-2 px-4 py-2.5 border-b border-gozy-border">
        <span className="text-[13px] font-bold text-gozy-text">Documents</span><span className="text-[11px] text-gozy-ghost">— soonest first · yellow {SOON_DAYS} days before, red when expired</span>
        <span className="flex-1"/>
        {expired > 0 && <span className="text-[11px] font-bold rounded-md px-2 py-0.5" style={{ color: '#b91c1c', background: '#fef2f2', border: '1px solid #fecaca' }}>{expired} expired</span>}
        {soon > 0 && <span className="text-[11px] font-bold rounded-md px-2 py-0.5" style={{ color: '#b45309', background: '#fffbeb', border: '1px solid #fde68a' }}>{soon} within {SOON_DAYS} days</span>}
      </div>
      <div className="grid gap-2 px-4 py-2" style={{ gridTemplateColumns: 'minmax(160px,1.2fr) 140px 120px 120px 170px minmax(260px,1.5fr)', background: '#f1f5f9' }}>
        {['DRIVER', 'DOCUMENT', 'NUMBER', 'EXPIRES', 'STATUS', ''].map(h => <span key={h} className="text-[9px] text-gozy-faint font-bold tracking-[0.1em]">{h}</span>)}
      </div>
      {rows.map(({ v, doc }, i) => (
        <div key={`${v.d.id}-${doc?.key ?? 'all'}-${i}`} data-doc-row={doc?.state ?? 'missing'} className="grid gap-2 px-4 py-2 border-t border-gozy-border/70 items-center text-[12px]"
          style={{ gridTemplateColumns: 'minmax(160px,1.2fr) 140px 120px 120px 170px minmax(260px,1.5fr)' }}>
          <button onClick={() => onOpen(v.d.id)} className="text-left font-semibold underline truncate" style={{ color: TEAL }}>{v.d.name}</button>
          <span>{doc ? doc.label : 'all 3'}</span>
          <span className="font-mono text-[11px]">{doc?.no || '—'}</span>
          <span className="font-mono text-[11px]">{doc?.date ? showDate(doc.date) : '—'}</span>
          <span className="font-bold" style={{ color: doc ? DOC_COLOR[doc.state] : DOC_COLOR.missing }}>{doc && doc.state !== 'missing' ? docText(doc) : 'date not added'}</span>
          <span className="flex gap-1.5 flex-wrap">
            <button onClick={() => onEdit(v.d.id)} className={btn} style={{ color: TEAL, border: `1px solid ${TEAL}66`, background: '#fff' }} data-edit-date>{doc?.state === 'missing' || !doc ? 'Add date' : 'Edit date'}</button>
            {doc && (doc.state === 'expired' || doc.state === 'soon') && phoneOf(v) && <a href={waLink(phoneOf(v), docMessage(v.d.name, doc))} target="_blank" rel="noopener noreferrer" className={btn} style={{ color: '#15803d', border: '1px solid #bbf7d0', background: '#f0fdf4' }} data-wa>WhatsApp him</a>}
            {doc?.state === 'expired' && v.d.status === 'active' && <button onClick={() => onPause(v.d.id)} className={btn} style={{ color: '#b45309', border: '1px solid #fde68a', background: '#fffbeb' }} data-pause>Pause…</button>}
          </span>
        </div>))}
      {!rows.length && <div className="p-8 text-center text-gozy-muted text-sm">No driver</div>}
    </div>
  )
}

// ─── his file ────────────────────────────────────────────────
const SEC = 'px-4 py-3 border-t border-gozy-border'
const KEY = 'text-[9px] text-gozy-faint font-extrabold tracking-[0.1em] mb-1'
const Row = ({ k, v, color }: { k: string; v: React.ReactNode; color?: string }) => (
  <div className="flex items-start justify-between gap-3 py-0.5 text-[11.5px]"><span className="text-gozy-muted whitespace-nowrap">{k}</span><b className="font-semibold text-right" style={{ color: color ?? '#0f172a' }}>{v}</b></div>)

function ProfileDrawer({ v, perf, low, loading30, onClose, onEdit, onAsk, onResume, onReadd, onRides }: {
  v: DriverView; perf: DriverPerf | null; low: number; loading30: boolean; onClose: () => void; onEdit: () => void
  onAsk: (to: 'suspended' | 'removed') => void; onResume: () => void; onReadd: () => void; onRides: () => void }) {
  const d = v.d, reg = rowOfDriver(d), phone = phoneOf(v)
  const hasRegister = !!d.register && FIELD_KEYS.some(k => String(d.register?.[k] ?? '').trim())
  const s = NOW_STYLE[v.now.key]
  return (
    <div className="bg-white rounded-xl overflow-y-auto" style={{ border: '1px solid #cbd5e1', boxShadow: '0 8px 24px rgba(15,23,42,0.10)' }} data-profile={d.id}>
      <div className="px-4 pt-4 pb-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-full flex items-center justify-center text-[12px] font-bold flex-shrink-0" style={{ background: s.bg, border: `1.5px solid ${s.bd}`, color: s.c }}>{initials(d.name)}</div>
            <div className="min-w-0"><div className="text-[14px] font-bold text-gozy-text">{d.name}</div><div className="text-[11px] text-gozy-muted font-mono">{reg.driver_id || '—'} · {phone || '—'}</div></div>
          </div>
          <button onClick={onClose} className="text-gozy-ghost hover:text-gozy-muted" aria-label="Close" data-close><X size={16}/></button>
        </div>
        <div className="mt-2 flex items-center gap-2 flex-wrap"><NowPill k={v.now.key}/>{v.now.text && <span className={`text-[11px] ${v.now.anyTime ? 'text-amber-700 font-semibold' : 'text-gozy-muted'}`}>{v.now.text}</span>}</div>
        {phone && <div className="flex gap-2 mt-3">
          <a href={`tel:+${digits(phone)}`} className="flex-1 flex items-center justify-center gap-1.5 text-[12px] font-semibold py-1.5 rounded-lg border border-gozy-border text-gozy-text"><Phone size={13}/> Call</a>
          <a href={waLink(phone)} target="_blank" rel="noopener noreferrer" className="flex-1 flex items-center justify-center gap-1.5 text-[12px] font-semibold py-1.5 rounded-lg" style={{ color: '#15803d', background: '#f0fdf4', border: '1px solid #bbf7d0' }}><MessageSquare size={13}/> WhatsApp</a>
        </div>}
      </div>
      {d.status === 'active' && <div className={SEC} data-box="today">
        <div className={KEY}>TODAY</div>
        <Row k="Shift" v={v.day.off ? 'Day off' : v.day.rostered ? shiftLine(v) : 'no shifts entered — any time'} color={!v.day.rostered && !v.day.off ? '#b45309' : undefined}/>
        <Row k="Rides" v={`${v.today}${v.next ? ` · next ${hhmm(Date.parse(v.next.scheduled_for))}${v.next.customer ? ` ${v.next.customer}` : ''}` : ''}`}/>
        <Row k="App" v={!d.auth_user_id ? 'no app login' : v.silent ? `${minsAgo(v.seenAgoMs)} — call him` : seenText(v.seenAgoMs)} color={!d.auth_user_id || v.silent ? '#b91c1c' : undefined}/>
        {v.phones === 0 && <Row k="Push" v="no phone registered — he cannot be offered rides" color="#b91c1c"/>}
      </div>}
      <div className={SEC} data-box="30days">
        <div className={KEY}>LAST 30 DAYS</div>
        {perf ? (<>
          <Row k="Rides done" v={perf.done}/>
          <Row k="On time" v={perf.onTimePct != null ? `${perf.onTimePct}%` : '—'} color={perf.onTimePct == null ? undefined : perf.onTimePct >= 90 ? '#15803d' : perf.onTimePct >= 80 ? '#b45309' : '#b91c1c'}/>
          <Row k="Rating" v={`${perf.rating != null ? `★ ${perf.rating.toFixed(1)}` : '—'}${low ? ` · ${low} low` : ''}`} color={low ? '#b91c1c' : undefined}/>
          <Row k="No-shows" v={perf.noShows}/>
        </>) : <div className="text-[11.5px] text-gozy-muted">{loading30 ? 'Loading…' : 'No rides in the last 30 days'}</div>}
        <button onClick={onRides} className="text-[11.5px] font-bold mt-1" style={{ color: TEAL }} data-his-rides>→ see his rides</button>
      </div>
      <div className={SEC} style={v.docs.some(x => x.state === 'expired' || x.state === 'soon') ? { background: '#fffbeb' } : undefined} data-box="docs">
        <div className={KEY}>DOCUMENTS</div>
        {v.docs.map(x => <Row key={x.key} k={`${x.label}${x.no ? ` · ${x.no}` : ''}`} v={x.state === 'missing' ? 'date not added' : x.state === 'expired' ? docText(x) : x.state === 'soon' ? `${showDate(x.date)} · in ${x.days} day${x.days === 1 ? '' : 's'}` : showDate(x.date)} color={DOC_COLOR[x.state]}/>)}
        <div className="text-[11px] text-gozy-muted mt-1">New date? Press Edit and change it.</div>
      </div>
      <div className={SEC} data-box="details">
        <div className={KEY}>DETAILS</div>
        {hasRegister ? (<>
          <Row k="Nationality" v={reg.nationality || '—'}/>
          <Row k="Base · areas" v={[reg.base_location, reg.usual_areas].filter(Boolean).join(' · ') || '—'}/>
          <Row k="Car" v={[reg.vehicle_make, reg.color, reg.vehicle_year].filter(Boolean).join(' · ') || '—'}/>
          <Row k="Plate" v={<span className="font-mono">{[reg.emirate, reg.plate_code, reg.plate_no].filter(Boolean).join(' ') || d.vehicle_plate || '—'}</span>}/>
          <Row k="Chassis" v={<span className="font-mono">{reg.chassis_no || '—'}</span>}/>
          <Row k="Uber rating · photo" v={`${reg.uber_rating || '—'} · ${reg.photo_received || '—'}`}/>
        </>) : <><Row k="Car" v={d.vehicle_model || '—'}/><Row k="Plate" v={<span className="font-mono">{d.vehicle_plate || '—'}</span>}/>
          <div className="text-[11px] text-amber-700 mt-1">No register details yet — press Edit and fill them.</div></>}
        <Row k="App login" v={d.auth_user_id ? '✓ linked' : '✗ none'} color={d.auth_user_id ? '#15803d' : '#b91c1c'}/>
      </div>
      <div className={`${SEC} flex gap-2`} data-box="actions">
        {d.status !== 'removed' && <button onClick={onEdit} data-act="edit" {...BTN.sec} className={`${BTN.sec.className} flex-1`}>Edit</button>}
        {d.status === 'active' && <button onClick={() => onAsk('suspended')} data-act="pause" {...BTN.am} className={`${BTN.am.className} flex-1`}>Pause…</button>}
        {d.status !== 'active' && d.status !== 'removed' && <button onClick={onResume} data-act="resume" className={`${BTN.sec.className} flex-1`} style={{ color: '#15803d', background: '#f0fdf4', border: '1px solid #bbf7d0' }}>Resume</button>}
        {d.status !== 'removed' && <button onClick={() => onAsk('removed')} data-act="left" {...BTN.rd} className={`${BTN.rd.className} flex-1`}>Left Gozy…</button>}
        {d.status === 'removed' && <button onClick={onReadd} data-act="readd" {...BTN.pri} className={`${BTN.pri.className} flex-1`}>Add again</button>}
      </div>
      {d.status !== 'removed' && <div className={SEC}><div className={KEY}>TODAY'S RIDES</div><DriverToday driverId={d.id}/></div>}
    </div>
  )
}
const FIELD_KEYS = ['driver_id', 'nationality', 'rta_permit_no', 'permit_expiry', 'licence_no', 'licence_expiry', 'color', 'plate_no', 'insurance_expiry']
function shiftLine(v: DriverView): string {
  const t = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  if (v.day.weekendDay) return shortShift(v)
  const list = (['M', 'A', 'E'] as const).filter(x => v.day.shifts.includes(x))
  if (!list.length) return 'No shift today'
  return list.map(x => `${{ M: 'Morning', A: 'Afternoon', E: 'Evening' }[x]} ${t(SHIFT_WINDOW[x].start)}–${t(SHIFT_WINDOW[x].end)}`).join(' · ')
}

// His rides today, as before.
function DriverToday({ driverId }: { driverId: string }) {
  const [rows, setRows] = useState<{ scheduled_for: string; status: string; booking_ref: string | null; subscribers?: { name?: string } }[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })
    supabase.from('bookings').select('scheduled_for,status,booking_ref,subscribers(name)').eq('driver_id', driverId)
      .gte('scheduled_for', `${today}T00:00:00+04:00`).lte('scheduled_for', `${today}T23:59:59+04:00`).order('scheduled_for', { ascending: true })
      .then(({ data, error }: { data: unknown; error: { message: string } | null }) => {
        if (!alive) return
        if (error) { setErr(error.message); setRows([]) } else setRows((data ?? []) as never[])
      })
    return () => { alive = false }
  }, [driverId])
  if (rows === null) return <div className="text-[11px] text-gozy-ghost py-1">Loading…</div>
  if (err) return <div className="text-[11px] text-red-600 py-1">Could not load — {err}</div>
  if (!rows.length) return <div className="text-[11px] text-gozy-muted py-1">No rides today</div>
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-2 border border-gozy-border rounded-md px-2 py-1.5">
          <span className="font-mono text-[11px] font-bold text-gozy-text">{hhmm(Date.parse(r.scheduled_for))}</span>
          <span className="text-[11px] text-gozy-muted truncate flex-1">{r.subscribers?.name ?? '—'}</span>
          <span className="text-[9px] text-gozy-faint font-mono">{r.booking_ref ?? ''}</span>
        </div>))}
    </div>
  )
}
