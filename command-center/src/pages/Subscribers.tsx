import { useState, useEffect } from 'react'
import { Search, MessageSquare, Phone, StickyNote, X, Star, Car } from 'lucide-react'
import { useSubscribersData } from '../hooks/useSubscribersData'
import { GROUPS, Group, groupOf, packageDate, packageOf, tokensLeft, kmLeft, withGozy, notActivated, commuteWeek, slotRows, SlotRow, checkBalanceEdit } from '../lib/subscriberView'
import { dubaiTime, SHIFT_NAME } from '../lib/dcmRules'
import { opsPost } from '../lib/opsApi'
import { supabase } from '../lib/supabase'
import { getRoute, shortAddress } from '../lib/utils'
import { Subscriber } from '../types'

// ─── helpers ──────────────────────────────────────────────────
type DriverLite = { id: string; name: string }
type RecentRide = { scheduled_for: string; status: string; waypoints: unknown; drivers?: { name?: string } | null }

function fmtDate(d?: string | null): string {
  if (!d) return '—'
  const dt = new Date(d.length === 10 ? d + 'T00:00:00' : d)
  if (isNaN(dt.getTime())) return '—'
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}
function daysUntil(d?: string | null): number | null {
  if (!d) return null
  const dt = new Date(d.length === 10 ? d + 'T00:00:00' : d)
  if (isNaN(dt.getTime())) return null
  return Math.ceil((dt.getTime() - Date.now()) / 86400000)
}
function rideDateLabel(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '—'
  const key   = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })
  const yest  = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })
  const t     = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dubai' })
  if (key === today) return `Today ${t}`
  if (key === yest)  return `Yesterday ${t}`
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'Asia/Dubai' }) + ` ${t}`
}
const RIDE_ST: Record<string, { label: string; c: string; bg: string; bd: string }> = {
  completed: { label: 'DONE',      c: '#16a34a', bg: '#f0fdf4', bd: '#bbf7d0' },
  cancelled: { label: 'CANCELLED', c: '#dc2626', bg: '#fef2f2', bd: '#fecaca' },
  no_show:   { label: 'NO-SHOW',   c: '#dc2626', bg: '#fef2f2', bd: '#fecaca' },
}
function rideStyle(st: string) {
  return RIDE_ST[st] ?? { label: st.replace(/_/g, ' ').toUpperCase(), c: '#2563eb', bg: '#eff6ff', bd: '#bfdbfe' }
}

const TEAL = '#217a81'

function initials(name: string) { return name.split(' ').map(n=>n[0]).join('').slice(0,2).toUpperCase() }

function BalanceBar({ label, value, total, unit, color }: { label:string; value:number; total:number; unit:string; color:string }) {
  const pct = total>0 ? Math.min(100,Math.round((value/total)*100)) : 0
  const barColor = pct>50 ? color : pct>20 ? '#d97706' : '#dc2626'
  return (
    <div className="bg-gozy-surface2 rounded-lg px-3 py-2.5">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[9px] text-gozy-faint font-semibold tracking-wide">{label}</span>
        <span className="font-mono text-[12px] font-bold" style={{color:barColor}}>
          {value} <span className="text-[10px] font-normal text-gozy-ghost">{total>0 ? `/ ${total} ${unit}` : unit}</span>
        </span>
      </div>
      <div className="w-full h-2 bg-gozy-border rounded-full overflow-hidden">
        <div className="h-full rounded-full transition-all" style={{width:`${pct}%`,background:barColor}}/>
      </div>
      {total>0 && <div className="text-[9px] text-gozy-ghost mt-1">{pct}% remaining</div>}
    </div>
  )
}

type DriverSlot = 'main_driver_id' | 'backup_driver_2_id' | 'backup_driver_3_id'
export type Places = { home: string | null; office: string | null }
type BalancePatch = { tokens_remaining?: number; km_remaining?: number; package_expiry?: string }

const BOX = 'bg-gozy-surface2 rounded-lg px-3 py-2.5 mb-3'
const KEY = 'text-[9px] text-gozy-ghost font-semibold tracking-wide'

/** This week's commute rides (Mon–Fri; on Saturday and Sunday: the coming week), by block. */
function CommuteSlots({ subscriberId }: { subscriberId: string }) {
  const [rows, setRows] = useState<SlotRow[] | null>(null)
  const [err, setErr] = useState(false)
  const week = commuteWeek()
  useEffect(() => {
    let alive = true
    setRows(null); setErr(false)
    supabase.from('bookings').select('scheduled_for,status')
      .eq('subscriber_id', subscriberId)
      .gte('scheduled_for', new Date(dubaiTime(week.days[0], '00:00')).toISOString())
      .lt('scheduled_for', new Date(dubaiTime(week.days[4], '00:00') + 86400000).toISOString())
      .then(({ data, error }) => {
        if (!alive) return
        if (error) { setErr(true); setRows([]) }
        else setRows(slotRows((data ?? []) as { scheduled_for: string; status: string }[], week.days))
      })
    return () => { alive = false }
  }, [subscriberId, week.days[0]])   // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className={BOX} data-box="slots">
      <div className={`${KEY} mb-1.5`}>COMMUTE SLOTS · {week.next ? 'NEXT WEEK' : 'THIS WEEK'}</div>
      {rows === null ? <div className="text-[11px] text-gozy-ghost">Loading…</div>
        : err ? <div className="text-[11px] text-red-600">Couldn't load</div>
        : rows.length === 0 ? <div className="text-[11px] text-gozy-ghost">No commute rides {week.next ? 'next' : 'this'} week</div>
        : rows.map(r => (
          <div key={r.shift} className="flex items-center flex-wrap gap-1.5 py-1" data-slot={r.shift}>
            <span className="text-[11px] text-gozy-muted" style={{ width: 56 }}>{SHIFT_NAME[r.shift]}</span>
            <span className="font-mono text-[12px] font-extrabold text-gozy-text" style={{ width: 40 }}>{r.time}</span>
            {r.days.map(d => (
              <span key={d.label} title={d.time ?? 'no ride'} className="text-[9px] font-bold rounded px-1 py-0.5 whitespace-nowrap"
                style={d.time ? { background: `${TEAL}18`, color: TEAL } : { background: '#eef1f4', color: '#b6c0cc' }}>
                {d.label}{d.time && d.time !== r.time ? ` ${d.time}` : ''}
              </span>
            ))}
          </div>
        ))}
    </div>
  )
}

/** 5.2 — ops changes tokens left, km left and the day the package ends. */
function EditBalance({ subscriber, onCancel, onSaved }: { subscriber: Subscriber; onCancel: () => void; onSaved: (p: BalancePatch) => void }) {
  const was = { tokens: tokensLeft(subscriber), km: kmLeft(subscriber), ends: String(subscriber.package_expiry ?? '').slice(0, 10) }
  const [tokens, setTokens] = useState(String(was.tokens))
  const [km, setKm] = useState(String(was.km))
  const [ends, setEnds] = useState(was.ends)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const chk = checkBalanceEdit(was, { tokens, km, ends })
  async function save() {
    if (!chk.ok || !chk.changed) return
    setSaving(true); setErr(null)
    // Only if nothing changed meanwhile (a ride charged while ops typed): otherwise that charge would be overwritten.
    let q = supabase.from('subscribers').update(chk.patch).eq('id', subscriber.id)
    if (chk.patch.tokens_remaining !== undefined && subscriber.tokens_remaining != null) q = q.eq('tokens_remaining', subscriber.tokens_remaining)
    if (chk.patch.km_remaining !== undefined && subscriber.km_remaining != null) q = q.eq('km_remaining', subscriber.km_remaining)
    if (chk.patch.package_expiry !== undefined && subscriber.package_expiry) q = q.eq('package_expiry', String(subscriber.package_expiry).slice(0, 10))
    const { data, error } = await q.select('id')
    setSaving(false)
    if (error) setErr("Couldn't save — try again")
    else if (!data || !(data as unknown[]).length) setErr('Not saved: the balance changed meanwhile (a ride was just charged?). Close the profile and open it again.')
    else onSaved(chk.patch)
  }
  const inp = 'font-mono text-[12px] font-bold text-right bg-white rounded-md px-2 py-1.5 outline-none'
  const row = (label: string, el: React.ReactNode) => <div className="flex items-center justify-between py-1.5 text-[12px] text-gozy-text"><span>{label}</span>{el}</div>
  return (
    <div className="rounded-lg px-3 py-2.5 mb-3" style={{ background: '#eef7f6', border: `1px solid ${TEAL}44` }} data-box="edit">
      <div className="text-[9px] font-bold tracking-wide mb-1" style={{ color: TEAL }}>EDIT BALANCE AND DATE</div>
      {row('Tokens left',  <input data-f="tokens" type="number" min={0} step={0.5} value={tokens} onChange={e => setTokens(e.target.value)} className={inp} style={{ width: 120, border: `1.5px solid ${TEAL}` }}/>)}
      {row('Km left',      <input data-f="km" type="number" min={0} step={1} value={km} onChange={e => setKm(e.target.value)} className={inp} style={{ width: 120, border: `1.5px solid ${TEAL}` }}/>)}
      {row('Package ends', <input data-f="ends" type="date" value={ends} onChange={e => setEnds(e.target.value)} className={inp} style={{ width: 140, border: `1.5px solid ${TEAL}` }}/>)}
      {chk.ok && chk.changed && <div className="text-[10.5px] text-gozy-muted mt-1" data-change>{chk.summary}</div>}
      {!chk.ok && <div className="text-[10.5px] text-red-600 mt-1" data-invalid>{chk.error}</div>}
      {err && <div className="text-[10.5px] text-red-600 mt-1">{err}</div>}
      <div className="flex gap-2 mt-2.5">
        <button onClick={onCancel} disabled={saving} className="flex-1 text-[12px] font-semibold py-2 rounded-lg bg-white border border-gozy-border text-gozy-muted">Cancel</button>
        <button onClick={save} disabled={saving || !chk.ok || !chk.changed} data-save
          className="flex-1 text-[12px] font-bold py-2 rounded-lg text-white disabled:opacity-40" style={{ background: TEAL }}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </div>
  )
}

function ProfileDrawer({ subscriber, drivers, pkg, group, today, places, months, onClose, onDriverChange, onBalanceSaved }: {
  subscriber: Subscriber
  drivers: DriverLite[]
  pkg: { name: string | null; tokens: number | null; km: number | null }
  group: Group
  today: string
  places: Places | undefined
  months: { months: number; since: string } | null
  onClose: () => void
  onDriverChange: (subscriberId: string, field: DriverSlot, driverId: string | null) => void
  onBalanceSaved: (subscriberId: string, patch: BalancePatch) => void
}) {
  const [note, setNote] = useState('')
  const [rides, setRides] = useState<RecentRide[] | null>(null)
  const [ridesErr, setRidesErr] = useState(false)
  const [savingSlot, setSavingSlot] = useState<DriverSlot | null>(null)
  const [errSlot, setErrSlot] = useState<DriverSlot | null>(null)
  const [editing, setEditing] = useState(false)
  const g       = GROUPS.find(x => x.key === group)!
  const pc      = TEAL
  const ini     = initials(subscriber.name)
  const quiet   = (subscriber.consecutive_quiet_weeks??0)>=3
  const pending = notActivated(subscriber)
  const started = group !== 'not_started'

  useEffect(() => { setEditing(false) }, [subscriber.id])

  // Real recent rides for this subscriber (newest first).
  useEffect(() => {
    let alive = true
    setRides(null); setRidesErr(false)
    supabase.from('bookings')
      .select('scheduled_for,status,waypoints')
      .eq('subscriber_id', subscriber.id)
      .lte('scheduled_for', new Date().toISOString())   // past rides only — this is ride history
      .order('scheduled_for', { ascending: false })
      .limit(6)
      .then(({ data, error }) => {
        if (!alive) return
        if (error) { setRidesErr(true); setRides([]) }
        else setRides((data as RecentRide[]) ?? [])
      })
    return () => { alive = false }
  }, [subscriber.id])

  const date     = packageDate(subscriber, today)
  const lastDone = rides?.find(r => r.status === 'completed')
  const lastRideVal = rides === null ? '…' : ridesErr ? '—' : lastDone ? rideDateLabel(lastDone.scheduled_for) : 'None yet'

  // Driver team (real) — main + 2 backups, each saved to its own column.
  async function saveDriver(field: DriverSlot, id: string | null) {
    setSavingSlot(field); setErrSlot(null)
    const { error } = await supabase.from('subscribers').update({ [field]: id }).eq('id', subscriber.id)
    setSavingSlot(null)
    if (error) setErrSlot(field)
    else onDriverChange(subscriber.id, field, id)
  }
  const DRIVER_SLOTS: { field: DriverSlot; label: string }[] = [
    { field: 'main_driver_id',     label: 'MAIN DRIVER' },
    { field: 'backup_driver_2_id', label: 'BACKUP 2' },
    { field: 'backup_driver_3_id', label: 'BACKUP 3' },
  ]
  const CARDS: { label: string; value: string; color: string; sub?: string }[] = [
    { label: 'Package',         value: started ? pkg.name ?? '—' : '—', color: started && pkg.name ? pc : '#94a3b8' },
    { label: 'Group',           value: g.label, color: g.color === '#94a3b8' ? '#64748b' : g.color },
    { label: 'Package started', value: started ? fmtDate(subscriber.package_start) : '—', color: '#0f172a' },
    { label: group === 'expired' ? 'Package ended' : 'Package ends', value: started ? fmtDate(subscriber.package_expiry) : '—',
      color: date.tone === 'expired' || date.tone === 'soon' ? '#b45309' : '#0f172a', sub: date.tone === 'ok' || date.tone === 'soon' ? date.text.split(' · ')[1] ?? date.text.replace('ends ', '') : undefined },
    { label: 'With Gozy',       value: months ? `${months.months} ${months.months === 1 ? 'month' : 'months'}` : '—', color: '#0f172a', sub: months ? `since ${months.since}` : undefined },
    { label: 'Last ride',       value: lastRideVal, color: lastDone ? '#16a34a' : '#94a3b8' },
  ]

  return (
    <div className="h-full flex flex-col bg-white border-l border-gozy-border" data-profile>
      <div className="px-4 py-4 border-b border-gozy-border flex-shrink-0">
        <div className="flex items-start justify-between mb-4">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-full flex items-center justify-center text-sm font-bold"
              style={{background:'#f1f5f9',border:'1.5px solid #cbd5e1',color:'#64748b'}}>{ini}</div>
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-[14px] font-semibold text-gozy-text">{subscriber.name}</span>
                {subscriber.high_ltv_flag && <Star size={12} className="text-amber-500 fill-amber-500"/>}
              </div>
              <div className="text-[11px] text-gozy-muted">{pending ? 'not activated' : subscriber.phone}</div>
            </div>
          </div>
          <button onClick={onClose} className="text-gozy-ghost hover:text-gozy-muted mt-1"><X size={15}/></button>
        </div>
        <div className="grid grid-cols-2 gap-2 mb-3">
          {CARDS.map(s=>(
            <div key={s.label} className="bg-gozy-surface2 rounded-lg px-3 py-2">
              <div className="text-[9px] text-gozy-ghost font-semibold tracking-wide mb-0.5">{s.label.toUpperCase()}</div>
              <div className="text-[12px] font-semibold" style={{color:s.color}}>
                {s.value}{s.sub && <span className="text-[10px] font-normal text-gozy-ghost ml-1">· {s.sub}</span>}
              </div>
            </div>
          ))}
        </div>

        {/* Balance — tokens and km, with Edit (5.2) */}
        {editing ? (
          <EditBalance subscriber={subscriber} onCancel={() => setEditing(false)}
            onSaved={p => { setEditing(false); onBalanceSaved(subscriber.id, p) }}/>
        ) : (
          <div className={BOX} data-box="balance">
            <div className="flex items-center justify-between mb-2">
              <span className={KEY}>BALANCE</span>
              {started && <button onClick={() => setEditing(true)} data-edit className="text-[11px] font-bold rounded-md px-2.5 py-0.5 bg-white"
                style={{ color: TEAL, border: `1px solid ${TEAL}66` }}>Edit</button>}
            </div>
            {started ? (
              <div className="space-y-2">
                <BalanceBar label="TOKENS LEFT" value={tokensLeft(subscriber)} total={pkg.tokens??0} unit="tokens" color="#16a34a"/>
                <BalanceBar label="KM LEFT"     value={kmLeft(subscriber)}     total={pkg.km??0}     unit="km"     color="#16a34a"/>
              </div>
            ) : <div className="text-[11px] text-gozy-ghost">No package yet</div>}
          </div>
        )}

        {/* Home and office (5.6) */}
        <div className={BOX} data-box="places">
          <div className={`${KEY} mb-1`}>HOME AND OFFICE</div>
          {(['home', 'office'] as const).map(k => (
            <div key={k} className="flex items-center justify-between gap-3 py-1 text-[12px]">
              <span className="text-gozy-muted">{k === 'home' ? 'Home' : 'Office'}</span>
              <b className="font-semibold text-gozy-text truncate" title={places?.[k] ?? ''}>{places?.[k] ?? <span style={{ color: '#cbd5e1' }}>—</span>}</b>
            </div>
          ))}
        </div>

        {/* Commute slots (5.6) */}
        {started && <CommuteSlots subscriberId={subscriber.id}/>}

        {/* Driver team — main + 2 backups, each set here (saved to the database).
            The backup cascade offers a trip to backup 2 & 3 if the main can't take it. */}
        <div className="bg-gozy-surface2 rounded-lg px-3 py-2.5 space-y-2">
          <div className="text-[9px] text-gozy-ghost font-semibold tracking-wide flex items-center gap-1"><Car size={10}/> DRIVER TEAM</div>
          {DRIVER_SLOTS.map(({ field, label }) => {
            const curName = drivers.find(d => d.id === subscriber[field])?.name ?? null
            return (
              <div key={field} className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[8px] text-gozy-ghost font-semibold tracking-wide mb-0.5">{label}</div>
                  <div className="text-[12px] font-semibold truncate" style={{color: curName ? '#0f172a' : '#94a3b8'}}>{curName ?? 'Not set'}</div>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <select
                    value={subscriber[field] ?? ''}
                    disabled={savingSlot === field}
                    onChange={e => saveDriver(field, e.target.value || null)}
                    className="text-[11px] font-medium border border-gozy-border rounded-lg px-2 py-1.5 bg-white text-gozy-text outline-none focus:border-gozy-teal disabled:opacity-50 max-w-[140px]">
                    <option value="">— none —</option>
                    {drivers.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                  {errSlot === field && <span className="text-[9px] text-red-600 font-medium">Couldn't save — try again</span>}
                </div>
              </div>
            )
          })}
        </div>
        {quiet && <div className="mt-2.5 text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">⚠ Quiet {subscriber.consecutive_quiet_weeks} weeks — consider reaching out</div>}
      </div>
      {!pending && <div className="px-4 py-3 border-b border-gozy-border flex gap-2 flex-shrink-0">
        <a href={`https://wa.me/${subscriber.phone.replace(/\D/g,'')}`} target="_blank" rel="noopener noreferrer"
          className="flex-1 flex items-center justify-center gap-1.5 text-[11px] font-semibold py-2 rounded-lg bg-teal-50 text-teal-700 border border-teal-200 hover:opacity-80 transition-opacity">
          <MessageSquare size={12}/> WhatsApp
        </a>
        <a href={`tel:${subscriber.phone}`}
          className="flex-1 flex items-center justify-center gap-1.5 text-[11px] font-medium py-2 rounded-lg border border-gozy-border text-gozy-muted hover:text-gozy-text hover:bg-gozy-surface2 transition-colors">
          <Phone size={12}/> Call
        </a>
      </div>}
      <div className="px-4 py-3 border-b border-gozy-border flex-shrink-0">
        <div className="text-[9px] text-gozy-faint font-bold tracking-wide mb-2">RECENT RIDES</div>
        {rides === null ? (
          <div className="text-[11px] text-gozy-ghost py-1.5">Loading…</div>
        ) : ridesErr ? (
          <div className="text-[11px] text-red-600 py-1.5">Couldn't load rides</div>
        ) : rides.length === 0 ? (
          <div className="text-[11px] text-gozy-ghost py-1.5">No rides yet</div>
        ) : rides.map((r, i) => {
          const st = rideStyle(r.status)
          const rt = getRoute(r.waypoints as never)
          return (
            <div key={i} className="flex items-center justify-between py-1.5 border-b border-gozy-border/60 last:border-0">
              <div className="min-w-0 pr-2">
                <div className="text-[11px] text-gozy-muted">{rideDateLabel(r.scheduled_for)}</div>
                <div className="text-[10px] text-gozy-ghost truncate">{shortAddress(rt.origin)} → {shortAddress(rt.dest)}</div>
              </div>
              <span className="text-[9px] font-bold px-2 py-0.5 rounded-full flex-shrink-0" style={{color:st.c,background:st.bg,border:`1px solid ${st.bd}`}}>{st.label}</span>
            </div>
          )
        })}
      </div>
      <div className="px-4 py-3 flex-1">
        <div className="flex items-center gap-1.5 mb-1.5"><StickyNote size={11} className="text-gozy-ghost"/><span className="text-[9px] text-gozy-faint font-bold tracking-wide">OPS NOTES</span></div>
        <textarea value={note} onChange={e=>setNote(e.target.value)} placeholder="Internal notes — not visible to subscriber..." rows={3}
          className="w-full bg-gozy-surface2 border border-gozy-border rounded-lg px-3 py-2 text-[11px] text-gozy-text placeholder-gozy-ghost resize-none focus:outline-none focus:border-gozy-teal transition-colors"/>
      </div>
    </div>
  )
}

const COLS = '1fr 122px 112px 132px 158px 108px 116px 30px'
const TONE: Record<string, string> = { ok: '#475569', soon: '#b45309', expired: '#b45309', none: '#cbd5e1' }
const Dash = () => <span style={{ color: '#cbd5e1' }}>—</span>

/** A number with "of <total>" and a bar. No total known → the number only. */
function LeftBar({ value, total, unit }: { value: number; total: number | null; unit: string }) {
  const pct = total && total > 0 ? Math.min(100, Math.round((value / total) * 100)) : null
  const c = pct == null ? '#475569' : pct > 50 ? '#16a34a' : pct > 20 ? '#d97706' : '#dc2626'
  return (
    <div className="pr-3">
      <div className="flex justify-between items-baseline mb-1">
        <span className="font-mono text-[12px] font-bold" style={{ color: c }}>{value}</span>
        {total ? <span className="text-[9px] text-gozy-ghost">of {total.toLocaleString('en-US')}{unit && ` ${unit}`}</span> : unit ? <span className="text-[9px] text-gozy-ghost">{unit}</span> : null}
      </div>
      {pct != null && <div className="w-full h-1.5 bg-gozy-surface2 rounded-full overflow-hidden"><div className="h-full rounded-full" style={{ width: `${pct}%`, background: c }}/></div>}
    </div>
  )
}

export default function Subscribers() {
  const { subscribers, allSubscribers, packages, payments, counts, today, loading, error, search, setSearch, groupFilter, setGroupFilter, reload } = useSubscribersData()
  const [selected, setSelected] = useState<Subscriber|null>(null)
  const [drivers, setDrivers] = useState<DriverLite[]>([])

  // Load the driver list once, for the "Main driver" picker.
  useEffect(() => {
    let alive = true
    supabase.from('drivers').select('id,name,status').order('name', { ascending: true })
      .then(({ data }) => { if (alive) setDrivers((((data ?? []) as (DriverLite & { status?: string })[])).filter(d => d.status !== 'removed')
        .map(d => (d.status && d.status !== 'active' ? { ...d, name: `${d.name} (${d.status})` } : d))) })
    return () => { alive = false }
  }, [])

  // Home and office of each customer (the same list the DCM Customer slots page uses).
  const [places, setPlaces] = useState<Record<string, Places>>({})
  useEffect(() => {
    let alive = true
    opsPost('/slots/customers').then(a => {
      if (!alive || !a.ok || !Array.isArray(a.customers)) return
      const map: Record<string, Places> = {}
      for (const c of a.customers as { id: string; home: string | null; office: string | null }[]) map[c.id] = { home: c.home ?? null, office: c.office ?? null }
      setPlaces(map)
    })
    return () => { alive = false }
  }, [])

  // After Edit → Save in the profile: show the new numbers at once, then refresh the list.
  function handleBalanceSaved(subscriberId: string, patch: { tokens_remaining?: number; km_remaining?: number; package_expiry?: string }) {
    setSelected(prev => prev && prev.id === subscriberId ? { ...prev, ...patch, ...(patch.tokens_remaining != null ? { rides_remaining: patch.tokens_remaining } : {}) } : prev)
    reload()
  }

  // After any driver-slot change: reflect it immediately, then refresh the list.
  function handleDriverChange(subscriberId: string, field: 'main_driver_id' | 'backup_driver_2_id' | 'backup_driver_3_id', driverId: string | null) {
    setSelected(prev => prev && prev.id === subscriberId ? { ...prev, [field]: driverId } : prev)
    reload()
  }

  if (loading) return <div className="flex-1 flex items-center justify-center"><div className="flex items-center gap-3"><div className="w-2 h-2 bg-gozy-teal rounded-full animate-pulse2"/><span className="text-gozy-muted text-sm">Loading subscribers...</span></div></div>

  const TILES: { key: 'all' | Group; label: string; color?: string; n: number }[] = [
    { key: 'all', label: 'ALL', n: counts.all },
    ...GROUPS.map(g => ({ key: g.key, label: g.label, color: g.color, n: counts[g.key] })),
  ]
  const shownGroups = GROUPS.filter(g => groupFilter === 'all' || groupFilter === g.key)

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-gozy-bg">
      <div className="bg-white border-b border-gozy-border px-4 py-3 flex-shrink-0 shadow-sm">
        <div className="flex items-center gap-3 mb-3">
          <span className="text-[15px] font-semibold text-gozy-text">Subscribers</span>
          {error && <span className="text-[9px] text-red-700 bg-red-50 border border-red-200 px-2 py-0.5 rounded-full font-semibold" title={error}>COULDN'T LOAD</span>}
        </div>
        <div className="flex items-stretch gap-2 flex-wrap">
          {TILES.map(t => {
            const on = groupFilter === t.key
            return (
              <button key={t.key} onClick={() => setGroupFilter(t.key)} data-tile={t.key}
                className="text-left rounded-xl px-4 py-2 transition-colors"
                style={{ minWidth: 132, background: on ? '#eef7f6' : '#fff', border: on ? '2px solid #217a81' : '1px solid #e2e8f0', padding: on ? '7px 15px' : '8px 16px' }}>
                <div className="flex items-center gap-1.5 text-[9px] font-extrabold tracking-[0.1em] text-gozy-faint">
                  {t.color && <i style={{ width: 8, height: 8, borderRadius: '50%', background: t.color, display: 'inline-block' }}/>}{t.label}
                </div>
                <div className="text-[22px] font-extrabold text-gozy-text leading-tight">{t.n}</div>
              </button>
            )
          })}
          <div className="flex-1 flex items-center gap-2 bg-gozy-surface2 border border-gozy-border rounded-lg px-3 self-center" style={{ minWidth: 220, height: 38 }}>
            <Search size={13} className="text-gozy-ghost flex-shrink-0"/>
            <input type="text" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search by name or phone..."
              className="flex-1 bg-transparent text-[12px] text-gozy-text placeholder-gozy-ghost outline-none"/>
            {search && <button onClick={()=>setSearch('')} className="text-gozy-ghost hover:text-gozy-muted"><X size={11}/></button>}
          </div>
        </div>
      </div>
      <div className="flex-1 grid overflow-hidden" style={{gridTemplateColumns:selected?'1fr 340px':'1fr',gap:'1px',background:'#e2e8f0'}}>
        <div className="bg-white flex flex-col overflow-hidden">
          <div className="overflow-auto flex-1">
            <div style={{ minWidth: 980 }}>
              <div className="grid px-4 py-2 border-b border-gozy-border bg-gozy-surface2 sticky top-0 z-10" style={{gridTemplateColumns:COLS}}>
                {['SUBSCRIBER','PACKAGE','WITH GOZY','MAIN DRIVER','PACKAGE DATE','TOKENS LEFT','KM LEFT',''].map(h=>(
                  <span key={h} className="text-[9px] text-gozy-faint font-bold tracking-[0.1em]">{h}</span>
                ))}
              </div>
              {allSubscribers.length===0 ? (
                <div className="p-8 text-center text-gozy-muted text-sm">No subscribers found</div>
              ) : shownGroups.map(g => {
                const rows = subscribers.filter(s => groupOf(s, today) === g.key)
                return (
                  <div key={g.key} data-group={g.key}>
                    <div className="flex items-center gap-2 px-4 py-2 border-b border-gozy-border" style={{ background: '#f8fafc' }}>
                      <i style={{ width: 9, height: 9, borderRadius: '50%', background: g.color, display: 'inline-block' }}/>
                      <b className="text-[11px] tracking-[0.08em] text-gozy-text">{g.label}</b>
                      <span className="text-[11px] font-extrabold px-2 rounded-full" style={{ background: '#e2e8f0' }}>{rows.length}</span>
                      <span className="text-[11px] text-gozy-ghost">{g.note}</span>
                    </div>
                    {rows.length === 0 ? (
                      <div className="px-4 py-3 border-b border-gozy-border text-[11px] text-gozy-ghost">{search ? 'No match' : 'Nobody here'}</div>
                    ) : rows.map(s => {
                      const pkg     = packageOf(s, packages)
                      const started = g.key !== 'not_started'
                      const pending = notActivated(s)
                      const date    = packageDate(s, today)
                      const wg      = withGozy(s, today, payments[s.id])
                      const quiet   = (s.consecutive_quiet_weeks??0)>=3
                      const isSel   = selected?.id===s.id
                      const mDriver = drivers.find(d=>d.id===s.main_driver_id)?.name ?? '—'
                      return (
                        <div key={s.id} data-row={g.key} onClick={()=>setSelected(prev=>prev?.id===s.id?null:s)}
                          className={`grid px-4 py-3 border-b border-gozy-border cursor-pointer transition-colors items-center ${isSel?'bg-slate-50':'hover:bg-slate-50'}`}
                          style={{gridTemplateColumns:COLS}}>
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-8 h-8 rounded-full flex items-center justify-center text-[10px] font-bold flex-shrink-0"
                              style={{background:'#f1f5f9',border:'1.5px solid #cbd5e1',color:'#64748b'}}>{initials(s.name)}</div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1">
                                <span className="text-[12px] font-medium truncate text-gozy-text">{s.name}</span>
                                {s.high_ltv_flag && <Star size={10} className="text-amber-500 fill-amber-500 flex-shrink-0"/>}
                                {quiet && <span className="text-[8px] text-amber-600 bg-amber-50 border border-amber-200 px-1.5 rounded-full flex-shrink-0">quiet</span>}
                              </div>
                              <div className="text-[10px] text-gozy-ghost truncate">{pending ? 'not activated' : s.phone}</div>
                            </div>
                          </div>
                          <div className="pr-2 min-w-0">
                            {started && pkg.name
                              ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap" style={{color:TEAL,background:`${TEAL}18`,border:`1px solid ${TEAL}44`}}>{pkg.name}</span>
                              : <Dash/>}
                          </div>
                          <div className="pr-2">
                            {wg ? (<>
                              <div><b className="text-[15px] font-extrabold text-gozy-text mr-1">{wg.months}</b><span className="text-[11px] text-gozy-muted">{wg.months===1?'month':'months'}</span></div>
                              <div className="text-[9.5px] text-gozy-ghost">since {wg.since}</div>
                            </>) : <Dash/>}
                          </div>
                          <div className="pr-2 min-w-0"><span className="text-[11px] text-gozy-text truncate block" title={mDriver}>{mDriver}</span></div>
                          <div className="pr-2"><span className="text-[11px] font-semibold" style={{color:TONE[date.tone]}}>{date.text}</span></div>
                          {started ? <LeftBar value={tokensLeft(s)} total={pkg.tokens} unit=""/> : <div><Dash/></div>}
                          {started ? <LeftBar value={kmLeft(s)} total={pkg.km} unit="km"/> : <div><Dash/></div>}
                          <div className="flex justify-end">
                            {!pending && <a href={`https://wa.me/${s.phone.replace(/\D/g,'')}`} target="_blank" rel="noopener noreferrer" onClick={e=>e.stopPropagation()}
                              className="text-gozy-ghost hover:text-gozy-teal transition-colors p-1"><MessageSquare size={13}/></a>}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
        {selected && <div className="overflow-y-auto bg-white">
          <ProfileDrawer subscriber={selected} drivers={drivers} pkg={packageOf(selected, packages)} group={groupOf(selected, today)}
            today={today} places={places[selected.id]} months={withGozy(selected, today, payments[selected.id])}
            onDriverChange={handleDriverChange} onBalanceSaved={handleBalanceSaved} onClose={()=>setSelected(null)}/>
        </div>}
      </div>
    </div>
  )
}
