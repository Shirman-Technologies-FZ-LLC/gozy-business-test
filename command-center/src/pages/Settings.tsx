// ============================================================
// GOZY — Settings: public holidays, the alert WhatsApp number, sign out
// File: gozy-ops/src/pages/Settings.tsx   (REWRITTEN 21 Nov 2026 — task 8.1 + 8.3, option B approved by AK)
//
// Everything on this page is real: it reads and saves. The old boxes that
// showed made-up numbers and saved nothing are gone.
//   • Public holidays: the public_holidays table (SQL 18 lets ops edit it).
//     The system creates no commute rides on these days.
//   • Alert number: saved through the backend (/api/ops/settings/alert-number),
//     which puts it in force at once.
// ============================================================

import { useCallback, useEffect, useState } from 'react'
import { LogOut } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../hooks/useAuth'
import { opsGet, opsPost } from '../lib/opsApi'
import { dubaiTime } from '../lib/dcmRules'

const TEAL = '#217a81'
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const showDay = (d: string) => `${d.slice(8, 10)} ${MON[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`
const dowOf = (d: string) => DOW[new Date(`${d}T12:00:00Z`).getUTCDay()]
const validDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(`${d}T00:00:00Z`).getTime())
const todayDubai = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })
const pretty = (digits: string) => (digits ? `+${digits}` : '')
interface Holiday { day: string; name: string }

function Card({ title, children, k }: { title: string; children: React.ReactNode; k: string }) {
  return (
    <div className="bg-white rounded-xl overflow-hidden" style={{ border: '1px solid #e2e8f0' }} data-card={k}>
      <div className="px-4 py-2.5 text-[11px] font-extrabold tracking-[0.1em] text-gozy-muted" style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>{title}</div>
      <div className="px-4 py-3">{children}</div>
    </div>
  )
}
const inp = 'text-[12.5px] text-gozy-text border border-gozy-border rounded-lg px-2.5 py-1.5 bg-white outline-none focus:border-gozy-teal'
const btn = 'text-[12px] font-bold rounded-lg px-4 py-1.5 text-white disabled:opacity-40'

function Holidays() {
  const [rows, setRows] = useState<Holiday[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [day, setDay] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [ask, setAsk] = useState<string | null>(null)        // the day ops pressed "remove" on
  const today = todayDubai()

  const load = useCallback(async () => {
    const r = await supabase.from('public_holidays').select('day,name').order('day', { ascending: true })
    if (r.error) { setError(`Holidays could not be read: ${r.error.message}`); setRows([]); return }
    setError(null); setRows(((r.data ?? []) as Holiday[]).map(h => ({ day: String(h.day).slice(0, 10), name: String(h.name ?? '') })))
  }, [])
  useEffect(() => { void load() }, [load])

  const problem = !day ? null : !validDay(day) ? 'Pick a date.' : day < today ? 'That day is in the past.' : (rows ?? []).some(h => h.day === day) ? 'That day is already in the list.' : null
  async function add() {
    if (!validDay(day) || !name.trim() || problem) return
    setBusy(true); setNote(null); setError(null)
    const r = await supabase.from('public_holidays').insert({ day, name: name.trim().slice(0, 80) })
    if (r.error) { setBusy(false); setError(/row-level security|permission/i.test(r.error.message) ? 'Not allowed yet — run SQL 18 (18_cc_final.sql) first.' : `Not added: ${r.error.message}`); return }
    // rides that already exist on that day are NOT cancelled by a holiday — say how many, so ops can decide
    const c = await supabase.from('bookings').select('id', { count: 'exact', head: true }).gte('scheduled_for', new Date(dubaiTime(day, '00:00')).toISOString())
      .lt('scheduled_for', new Date(dubaiTime(day, '00:00') + 86400000).toISOString()).in('status', ['pending', 'scheduled', 'assigned', 'confirmed'])
    const n = c.error ? null : c.count ?? 0
    setBusy(false); setDay(''); setName('')
    setNote(`${showDay(day)} is added. ${n ? `${n} ride${n === 1 ? '' : 's'} already exist${n === 1 ? 's' : ''} on that day and ${n === 1 ? 'is' : 'are'} NOT cancelled — cancel ${n === 1 ? 'it' : 'them'} on the DCM Board if needed.` : 'No rides exist on that day yet.'}`)
    void load()
  }
  async function remove(d: string) {
    setBusy(true); setNote(null); setError(null)
    const r = await supabase.from('public_holidays').delete().eq('day', d)
    setBusy(false); setAsk(null)
    if (r.error) { setError(/row-level security|permission/i.test(r.error.message) ? 'Not allowed yet — run SQL 18 (18_cc_final.sql) first.' : `Not removed: ${r.error.message}`); return }
    setNote(`${showDay(d)} is removed. It is a normal working day again.`)
    void load()
  }
  const coming = (rows ?? []).filter(h => h.day >= today), past = (rows ?? []).filter(h => h.day < today)
  return (
    <Card title="PUBLIC HOLIDAYS" k="holidays">
      <div className="text-[11.5px] text-gozy-muted mb-2">The system creates no commute rides on these days.</div>
      {rows === null ? <div className="text-[12px] text-gozy-ghost py-2">Loading…</div> : (<>
        {coming.length === 0 && <div className="text-[12px] text-gozy-ghost py-1.5" data-none>No holiday in the list.</div>}
        {coming.map(h => (
          <div key={h.day} className="flex items-center justify-between gap-3 py-1.5 text-[12.5px]" style={{ borderBottom: '1px solid #f1f5f9' }} data-holiday={h.day}>
            <span className="text-gozy-text"><b className="font-semibold">{showDay(h.day)}</b> <span className="text-gozy-ghost">{dowOf(h.day)}</span> · {h.name}</span>
            {ask === h.day
              ? <span className="flex items-center gap-2 text-[11.5px]"><span className="text-gozy-muted">Remove it</span>
                  <button onClick={() => remove(h.day)} disabled={busy} className="font-bold text-red-700" data-yes>Yes</button><button onClick={() => setAsk(null)} className="text-gozy-muted">No</button></span>
              : <button onClick={() => { setAsk(h.day); setNote(null) }} className="text-[11.5px] text-gozy-ghost hover:text-red-600" data-remove>remove</button>}
          </div>
        ))}
        {past.length > 0 && <div className="text-[10.5px] text-gozy-ghost mt-1.5">{past.length} past holiday{past.length === 1 ? '' : 's'} kept in the system.</div>}
      </>)}
      <div className="flex items-center gap-2 mt-3 flex-wrap">
        <input type="date" value={day} min={today} onChange={e => setDay(e.target.value)} className={inp} data-day/>
        <input type="text" value={name} onChange={e => setName(e.target.value)} placeholder="Name, e.g. Eid Al Fitr" className={`${inp} flex-1`} style={{ minWidth: 160 }} maxLength={80} data-name/>
        <button onClick={add} disabled={busy || !validDay(day) || !name.trim() || !!problem} className={btn} style={{ background: TEAL }} data-add>Add holiday</button>
      </div>
      {problem && <div className="text-[11.5px] text-red-600 mt-1.5" data-problem>{problem}</div>}
      {error && <div className="text-[11.5px] text-red-600 mt-1.5" data-error>{error}</div>}
      {note && <div className="text-[11.5px] mt-1.5 rounded-lg px-2.5 py-1.5" style={{ background: '#eef7f6', color: '#0f172a' }} data-note>{note}</div>}
    </Card>
  )
}

function AlertNumber() {
  const [now, setNow] = useState<{ phone: string; source: string } | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    opsGet('/settings/alert-number').then(a => {
      if (!alive) return
      if (a.ok) { setNow({ phone: String(a.phone ?? ''), source: String(a.source ?? '') }); setTyped(pretty(String(a.phone ?? ''))) }
      else setError(a.error ?? 'The number could not be read.')
    })
    return () => { alive = false }
  }, [])
  const digits = typed.replace(/\D/g, '')
  const looksOk = digits.length >= 9 && digits.length <= 15
  const same = !!now && (digits === now.phone || (digits.startsWith('0') && `971${digits.slice(1)}` === now.phone))
  async function save() {
    if (!looksOk || same) return
    setBusy(true); setError(null); setNote(null)
    const a = await opsPost('/settings/alert-number', { phone: typed })
    setBusy(false)
    if (!a.ok) { setError(a.error ?? 'Not saved'); return }
    setNow({ phone: String(a.phone ?? ''), source: String(a.source ?? 'settings') }); setTyped(pretty(String(a.phone ?? '')))
    setNote(String(a.message ?? 'Saved'))
  }
  return (
    <Card title="ALERT WHATSAPP NUMBER" k="alert">
      <div className="text-[11.5px] text-gozy-muted mb-2">The system sends its ops alerts to this WhatsApp number.</div>
      <div className="flex items-center gap-2 flex-wrap">
        <input type="tel" value={typed} onChange={e => { setTyped(e.target.value); setNote(null) }} placeholder="+971 50 123 4567" className={`${inp} font-mono`} style={{ width: 210 }} disabled={!now} data-phone/>
        <button onClick={save} disabled={busy || !now || !looksOk || same} className={btn} style={{ background: TEAL }} data-save>{busy ? 'Saving…' : 'Save'}</button>
      </div>
      {now && <div className="text-[10.5px] text-gozy-ghost mt-1.5" data-source>{now.source === 'settings' ? 'Set here in the Command Center.' : now.source === 'server' ? 'This is the number set on the server. Saving a number here replaces it.' : 'No number is set. Alerts are not sent until you save one.'}</div>}
      {typed && !looksOk && <div className="text-[11.5px] text-red-600 mt-1.5" data-problem>That is not a phone number.</div>}
      {error && <div className="text-[11.5px] text-red-600 mt-1.5" data-error>{error}</div>}
      {note && <div className="text-[11.5px] mt-1.5 rounded-lg px-2.5 py-1.5" style={{ background: '#eef7f6', color: '#0f172a' }} data-note>{note}</div>}
    </Card>
  )
}

export default function Settings() {
  const { session, signOut } = useAuth()
  return (
    <div className="flex-1 overflow-auto bg-gozy-bg">
      <div className="px-4 py-3 bg-white border-b border-gozy-border shadow-sm"><span className="text-[15px] font-semibold text-gozy-text">Settings</span></div>
      <div className="grid gap-4 p-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))', maxWidth: 1100 }}>
        <Holidays/>
        <div className="flex flex-col gap-4">
          <AlertNumber/>
          <div className="bg-white rounded-xl px-4 py-3 flex items-center justify-between gap-3" style={{ border: '1px solid #e2e8f0' }} data-card="account">
            <span className="text-[12.5px] text-gozy-text">Signed in as <b>{session?.user?.email ?? '—'}</b></span>
            <button onClick={() => signOut()} className="flex items-center gap-1.5 text-[12px] font-semibold text-gozy-muted rounded-lg px-3.5 py-1.5" style={{ border: '1px solid #cbd5e1', background: '#fff' }} data-signout><LogOut size={13}/> Sign out</button>
          </div>
        </div>
      </div>
    </div>
  )
}
