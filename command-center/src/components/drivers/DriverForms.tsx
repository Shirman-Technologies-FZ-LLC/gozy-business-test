// ============================================================
// GOZY — Drivers page: add one driver, upload the register (Excel), edit, confirm
// File: gozy-ops/src/components/drivers/DriverForms.tsx   (NEW, 21 Nov 2026 — tasks 6.1 / 6.2 / 6.3)
//
// Everything goes through the backend (/api/ops/drivers/*): only the server
// can make, move or delete a driver's app login. The password of a new driver
// is shown here once and kept nowhere.
// ============================================================

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { opsPost } from '../../lib/opsApi'
import { readFirstSheet } from '../../lib/xlsxRead'
import { FIELDS, FieldKey, RegisterRow, FileRow, checkRow, emptyRow, readRegister, loginsCsv, phoneForDriver, plateOf, isLiveRide, rideStage, releaseCount, confirmWord, type DRide } from '../../lib/driverRegister'
import { loadComingRides } from '../../hooks/useDriversData'
import templateUrl from '../../assets/Gozy_Driver_Register_TEMPLATE.xlsx?url'

const TEAL = '#217a81'
export interface Added { line: number; id: string; driver_id: string; name: string; phone: string; password: string }
interface Refused { line: number; driver_id: string; name: string; error: string }

const btn = 'text-[12px] font-bold rounded-lg px-3.5 py-2 whitespace-nowrap disabled:opacity-40'
export const BTN = {
  pri: { className: btn, style: { color: '#fff', background: TEAL } },
  sec: { className: btn, style: { color: TEAL, background: '#fff', border: `1px solid ${TEAL}66` } },
  gr:  { className: btn, style: { color: '#64748b', background: '#fff', border: '1px solid #cbd5e1' } },
  am:  { className: btn, style: { color: '#b45309', background: '#fffbeb', border: '1px solid #f3c98b' } },
  rd:  { className: btn, style: { color: '#b91c1c', background: '#fef2f2', border: '1px solid #fecaca' } },
} as const

export function Modal({ title, width = 560, onClose, children }: { title: string; width?: number; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto py-10" style={{ background: 'rgba(15,23,42,0.45)' }} data-modal>
      <div className="bg-white rounded-xl shadow-xl" style={{ width, maxWidth: 'calc(100vw - 32px)' }}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-gozy-border">
          <span className="text-[14px] font-semibold text-gozy-text">{title}</span>
          <button onClick={onClose} className="text-gozy-ghost hover:text-gozy-muted" aria-label="Close"><X size={16}/></button>
        </div>
        <div className="px-5 py-4">{children}</div>
      </div>
    </div>
  )
}

/** "Are you sure" — in the page, never a browser dialog. */
export function ConfirmModal({ title, text, yes, tone, busy, error, onYes, onNo }: {
  title: string; text: ReactNode; yes: string; tone: 'am' | 'rd' | 'pri'; busy: boolean; error: string | null; onYes: () => void; onNo: () => void }) {
  return (
    <Modal title={title} width={440} onClose={onNo}>
      <div className="text-[12.5px] text-gozy-text leading-relaxed">{text}</div>
      {error && <div className="text-[11.5px] text-red-600 mt-2" data-error>{error}</div>}
      <div className="flex gap-2 mt-4">
        <button onClick={onNo} disabled={busy} {...BTN.gr} className={`${btn} flex-1`}>Cancel</button>
        <button onClick={onYes} disabled={busy} data-yes {...BTN[tone]} className={`${btn} flex-1`}>{busy ? 'Working…' : yes}</button>
      </div>
    </Modal>
  )
}

// ─── the 20 fields ───────────────────────────────────────────
const GROUPS: { key: 'driver' | 'docs' | 'car'; label: string }[] = [
  { key: 'driver', label: 'DRIVER' }, { key: 'docs', label: 'DOCUMENTS' }, { key: 'car', label: 'CAR' },
]
function DriverForm({ value, onChange }: { value: RegisterRow; onChange: (k: FieldKey, v: string) => void }) {
  const inp = 'text-[12px] text-gozy-text border border-gozy-border rounded-md px-2 py-1.5 bg-white outline-none focus:border-gozy-teal'
  return (
    <div>
      {GROUPS.map(g => (
        <div key={g.key} className="mb-3">
          <div className="text-[9px] text-gozy-ghost font-bold tracking-[0.1em] mb-1">{g.label}</div>
          <div className="grid gap-x-4" style={{ gridTemplateColumns: '1fr 1fr' }}>
            {FIELDS.filter(f => f.group === g.key).map(f => (
              <label key={f.key} className="flex items-center justify-between gap-2 py-1 text-[11.5px] text-gozy-muted">
                <span className="min-w-0">{f.label}</span>
                {f.kind === 'yesno' ? (
                  <select data-f={f.key} value={value[f.key]} onChange={e => onChange(f.key, e.target.value)} className={inp} style={{ width: 150 }}>
                    <option value=""></option><option value="Yes">Yes</option><option value="No">No</option>
                  </select>
                ) : (
                  <input data-f={f.key} value={value[f.key]} onChange={e => onChange(f.key, e.target.value)} className={inp} style={{ width: 150 }}
                    type={f.kind === 'date' ? 'date' : f.kind === 'year' || f.kind === 'rating' ? 'number' : 'text'}
                    step={f.kind === 'rating' ? 0.01 : undefined} min={f.kind === 'rating' ? 0 : f.kind === 'year' ? 1990 : undefined} max={f.kind === 'rating' ? 5 : f.kind === 'year' ? 2100 : undefined}/>
                )}
              </label>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

/** The logins of the drivers that were just added — shown once. */
function Logins({ added }: { added: Added[] }) {
  function download() {
    const url = URL.createObjectURL(new Blob([loginsCsv(added)], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = 'Gozy_new_driver_logins.csv'; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }
  return (
    <div className="rounded-lg px-3 py-2.5" style={{ background: '#f0fdf4', border: '1px solid #bbf7d0' }} data-logins>
      <div className="text-[12.5px] font-bold text-gozy-text mb-1">{added.length === 1 ? `${added[0].name} is added.` : `${added.length} drivers are added.`}</div>
      <div className="text-[11.5px] text-gozy-muted mb-1.5">App login{added.length > 1 ? 's' : ''} — the password is shown only once. Give it to the driver.</div>
      <div className="overflow-y-auto" style={{ maxHeight: 220 }}>
        {added.map(a => (
          <div key={a.id} className="flex items-center justify-between gap-3 py-1 text-[12px] border-t border-green-100" data-login>
            <span className="truncate text-gozy-text">{a.name}</span>
            <span className="font-mono font-bold whitespace-nowrap">{phoneForDriver(a.phone)} · {a.password}</span>
          </div>
        ))}
      </div>
      {added.length > 1 && <button onClick={download} data-download {...BTN.sec} className={`${btn} mt-2`}>Download logins file</button>}
    </div>
  )
}

// ─── add one ─────────────────────────────────────────────────
export function AddDriverModal({ onClose, onChanged, start, title = 'Add driver' }: { onClose: () => void; onChanged: () => void; start?: RegisterRow; title?: string }) {
  const [row, setRow] = useState<RegisterRow>(start ?? emptyRow())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [added, setAdded] = useState<Added[] | null>(null)
  async function save() {
    const c = checkRow(row)
    if (!c.ok) { setError(c.error); return }
    setBusy(true); setError(null)
    const a = await opsPost('/drivers/add', { drivers: [{ ...c.row, line: 1 }] })
    setBusy(false)
    const list = (a.added as Added[] | undefined) ?? []
    if (list.length) { setAdded(list); onChanged() }
    else setError(((a.refused as Refused[] | undefined)?.[0]?.error) ?? a.error ?? 'Not added')
  }
  return (
    <Modal title={title} width={640} onClose={onClose}>
      {added ? (<>
        <Logins added={added}/>
        <div className="flex justify-end mt-3"><button onClick={onClose} {...BTN.pri}>Done</button></div>
      </>) : (<>
        <DriverForm value={row} onChange={(k, v) => setRow(p => ({ ...p, [k]: v }))}/>
        <div className="text-[11px] text-gozy-ghost">Every field must be filled.</div>
        {error && <div className="text-[11.5px] text-red-600 mt-1" data-error>{error}</div>}
        <div className="flex gap-2 mt-3">
          <button onClick={onClose} disabled={busy} {...BTN.gr} className={`${btn} flex-1`}>Cancel</button>
          <button onClick={save} disabled={busy} data-save {...BTN.pri} className={`${btn} flex-1`}>{busy ? 'Adding…' : 'Add driver'}</button>
        </div>
      </>)}
    </Modal>
  )
}

// ─── edit ────────────────────────────────────────────────────
export function EditDriverModal({ driverId, start, onClose, onChanged }: { driverId: string; start: RegisterRow; onClose: () => void; onChanged: (message: string) => void }) {
  const [row, setRow] = useState<RegisterRow>(start)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function save() {
    const c = checkRow(row)
    if (!c.ok) { setError(c.error); return }
    setBusy(true); setError(null)
    const a = await opsPost('/drivers/update', { driver_id: driverId, driver: c.row })
    setBusy(false)
    if (a.ok) onChanged(String(a.message ?? 'saved'))
    else setError(a.error ?? 'Not saved')
  }
  return (
    <Modal title="Edit driver" width={640} onClose={onClose}>
      <DriverForm value={row} onChange={(k, v) => setRow(p => ({ ...p, [k]: v }))}/>
      <div className="text-[11px] text-gozy-ghost">Every field must be filled. A new phone number becomes his app login.</div>
      {error && <div className="text-[11.5px] text-red-600 mt-1" data-error>{error}</div>}
      <div className="flex gap-2 mt-3">
        <button onClick={onClose} disabled={busy} {...BTN.gr} className={`${btn} flex-1`}>Cancel</button>
        <button onClick={save} disabled={busy} data-save {...BTN.pri} className={`${btn} flex-1`}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </Modal>
  )
}

// ─── upload the register ─────────────────────────────────────
export function UploadDriversModal({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const file = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [rows, setRows] = useState<FileRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ added: Added[]; refused: Refused[] } | null>(null)
  const good = (rows ?? []).filter(r => r.check.ok)

  async function pick(f: File | undefined) {
    if (!f) return
    setName(f.name); setRows(null); setError(null); setDone(null)
    if (!/\.xlsx$/i.test(f.name)) { setError('Choose the Excel file (.xlsx).'); return }
    if (f.size > 5_000_000) { setError('The file is too big.'); return }
    try {
      const read = readRegister(await readFirstSheet(await f.arrayBuffer()))
      if (read.ok) setRows(read.rows); else setError(read.error)
    } catch (e) { setError(e instanceof Error ? e.message : 'This Excel file cannot be read.') }
  }
  async function add() {
    if (!good.length) return
    setBusy(true); setError(null)
    const a = await opsPost('/drivers/add', { drivers: good.map(r => ({ ...(r.check as { row: RegisterRow }).row, line: r.line })) })
    setBusy(false)
    const added = (a.added as Added[] | undefined) ?? [], refused = (a.refused as Refused[] | undefined) ?? []
    if (!added.length && !refused.length) { setError(a.error ?? 'Nobody was added'); return }
    setDone({ added, refused })
    if (added.length) onChanged()
  }
  const th = 'text-left text-[9px] text-gozy-faint font-bold tracking-[0.08em] px-1.5 py-1.5 border-b border-gozy-border'
  const tdc = 'px-1.5 py-1.5 border-b border-gozy-border/60 text-[11.5px] text-gozy-text'
  const step = (n: number, text: ReactNode, right?: ReactNode) => (
    <div className="flex items-center gap-2 text-[12px] text-gozy-text my-1.5">
      <span className="w-[18px] h-[18px] rounded-full text-white text-[10.5px] font-extrabold flex items-center justify-center flex-shrink-0" style={{ background: TEAL }}>{n}</span>
      <span className="flex-1">{text}</span>{right}
    </div>
  )
  return (
    <Modal title="Upload drivers (Excel)" width={760} onClose={onClose}>
      {done ? (<>
        {done.added.length > 0 && <Logins added={done.added}/>}
        {done.refused.length > 0 && (
          <div className="rounded-lg px-3 py-2.5 mt-2" style={{ background: '#fef2f2', border: '1px solid #fecaca' }} data-refused>
            <div className="text-[12.5px] font-bold text-red-700 mb-1">{done.refused.length} not added</div>
            {done.refused.map(r => <div key={r.line} className="text-[11.5px] text-gozy-text py-0.5">Line {r.line} · {r.name || r.driver_id || '—'} — <span className="text-red-700">{r.error}</span></div>)}
          </div>
        )}
        <div className="flex justify-end mt-3"><button onClick={onClose} {...BTN.pri}>Done</button></div>
      </>) : (<>
        {step(1, 'Download the standard file', <a href={templateUrl} download="Gozy_Driver_Register_TEMPLATE.xlsx" data-template {...BTN.gr} className={`${btn} !py-1`}>Download template</a>)}
        {step(2, 'Fill one line per driver. Every cell must be filled.')}
        {step(3, <>Upload it {name && <span className="text-gozy-ghost">· {name}</span>}</>, <button onClick={() => file.current?.click()} {...BTN.sec} className={`${btn} !py-1`}>Choose file</button>)}
        <input ref={file} type="file" accept=".xlsx" className="hidden" data-file onChange={e => { void pick(e.target.files?.[0]); e.target.value = '' }}/>
        {error && <div className="text-[11.5px] text-red-600 mt-2" data-error>{error}</div>}
        {rows && (<>
          <div className="overflow-auto mt-2" style={{ maxHeight: 320 }}>
            <table className="w-full" style={{ borderCollapse: 'collapse' }}>
              <thead><tr>{['LINE', 'DRIVER ID', 'NAME', 'PHONE', 'CAR', 'PLATE', 'CHECK'].map(h => <th key={h} className={th}>{h}</th>)}</tr></thead>
              <tbody>
                {rows.map(r => {
                  const v = r.check.ok ? r.check.row : r.raw
                  return (
                    <tr key={r.line} data-line={r.check.ok ? 'ok' : 'bad'}>
                      <td className={`${tdc} text-gozy-ghost`}>{r.line}</td><td className={tdc}>{v.driver_id}</td><td className={tdc}>{v.name}</td>
                      <td className={`${tdc} whitespace-nowrap`}>{v.phone}</td><td className={tdc}>{v.vehicle_make}</td><td className={`${tdc} whitespace-nowrap`}>{plateOf(v)}</td>
                      <td className={`${tdc} font-bold`} style={{ color: r.check.ok ? '#15803d' : '#b91c1c' }}>{r.check.ok ? 'ok' : r.check.error}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="text-[11px] text-gozy-ghost mt-2">Lines with a problem are not added. Fix them in the file and upload it again.</div>
        </>)}
        <div className="flex gap-2 mt-3">
          <button onClick={onClose} disabled={busy} {...BTN.gr} className={`${btn} flex-1`}>Cancel</button>
          <button onClick={add} disabled={busy || !good.length} data-add {...BTN.pri} className={`${btn} flex-1`}>
            {busy ? 'Adding…' : good.length ? `Add ${good.length} driver${good.length === 1 ? '' : 's'}` : 'Add drivers'}</button>
        </div>
      </>)}
    </Modal>
  )
}

// ─── Pause / Left Gozy: always 2 boxes, with his real numbers (22 Nov 2026, AK) ─
// Same server button as before (/api/ops/drivers/status: suspended / removed).
// The page itself checks first that he is not on a ride right now (the server's own check
// does not know every in-ride word of the driver app).
export function StatusChangeModal({ driver, to, onClose, onDone }: {
  driver: { id: string; name: string }; to: 'suspended' | 'removed'; onClose: () => void; onDone: (message: string) => void }) {
  const [step, setStep] = useState<1 | 2>(1)
  const [rides, setRides] = useState<DRide[] | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    loadComingRides(driver.id).then(r => { if (alive) setRides(r) }).catch(e => { if (alive) setLoadErr(e instanceof Error ? e.message : 'could not read his rides') })
    return () => { alive = false }
  }, [driver.id])
  const now = Date.now()
  const live = rides?.find(r => isLiveRide(r, now)) ?? null
  const count = rides ? releaseCount(rides, now) : null
  const pause = to === 'suspended'
  const word = confirmWord(driver.name)
  const tone = pause ? { bg: '#fffbeb', bd: '#fde68a', c: '#b45309' } : { bg: '#fef2f2', bd: '#fecaca', c: '#b91c1c' }
  const box = 'rounded-lg px-3.5 py-2.5 text-[12.5px] leading-relaxed'
  const ready = !!count && !live && !busy && (pause || typed.trim().toUpperCase() === word)
  async function go() {
    setBusy(true); setError(null)
    const a = await opsPost('/drivers/status', { driver_id: driver.id, status: to })
    setBusy(false)
    if (!a.ok) { setError(a.error ?? 'Not changed'); return }
    const byHand = Number(a.today) || 0
    onDone(`${driver.name}: ${pause ? 'paused' : 'left Gozy'} — ${Number(a.released) || 0} coming ride${Number(a.released) === 1 ? '' : 's'} lost him.${byHand ? ` Give ${byHand === 1 ? 'that 1' : `those ${byHand}`} (today / tomorrow) a driver on DCM now.` : ''}`)
  }
  return (
    <Modal title={`${pause ? 'Pause' : 'Left Gozy'} · step ${step} of 2`} width={460} onClose={onClose}>
      <div data-status-step={step}>
      {step === 1 ? (<>
        <div className="text-[15px] font-bold mb-2" style={{ color: pause ? '#0f172a' : tone.c }}>{pause ? `Pause ${driver.name}?` : `${driver.name} left Gozy?`}</div>
        <div className={box} style={{ background: tone.bg, border: `1px solid ${tone.bd}` }}>
          {pause ? <>For a problem to fix first: a document expired, the car in the garage, a complaint to check.
            <ul className="list-disc pl-5 mt-1"><li>His driver app stops working.</li><li>He gets no new rides.</li><li>Everything is kept. <b>Resume</b> brings him back.</li></ul></>
            : <>Only when he <b>stopped working for Gozy</b>.
            <ul className="list-disc pl-5 mt-1"><li>His app login is deleted.</li><li>He moves to "Left Gozy". His ride history stays.</li><li>Coming back later = <b>Add driver</b> again (a new login).</li></ul></>}
        </div>
        <div className="text-[12px] text-gozy-muted mt-2">{pause ? <>Only away a few days? Use <b>Day off</b> on DCM → Driver shifts instead.</> : <>Not sure? Use <b>Pause</b>.</>}</div>
        <div className="flex gap-2 mt-4">
          <button onClick={onClose} {...BTN.gr} className={`${btn} flex-1`}>Cancel</button>
          <button onClick={() => setStep(2)} data-next {...BTN[pause ? 'am' : 'rd']} className={`${btn} flex-1`}>Next</button>
        </div>
      </>) : (<>
        <div className="text-[15px] font-bold mb-2" style={{ color: pause ? '#0f172a' : tone.c }}>{pause ? 'Check before you pause' : 'This is final'}</div>
        <div className={box} style={{ background: tone.bg, border: `1px solid ${tone.bd}` }} data-numbers>
          {loadErr ? <span className="text-red-600">His rides could not be read ({loadErr}). Try again.</span>
            : !count ? 'Reading his rides…'
            : <ul className="list-disc pl-5">
                {live && <li className="font-bold" style={{ color: '#b91c1c' }} data-live>He is on a ride now ({rideStage(live)}{live.customer ? ` · ${live.customer}` : ''}). Wait until it ends.</li>}
                <li><b>{count.total} coming ride{count.total === 1 ? '' : 's'}</b> will lose him.</li>
                {count.byHand > 0 && <li><b>{count.byHand} {count.byHand === 1 ? 'is' : 'are'} today / tomorrow (or on demand)</b> → give {count.byHand === 1 ? 'it' : 'them'} a driver on DCM right after.</li>}
                {count.total - count.byHand > 0 && <li>The other {count.total - count.byHand} get a new driver from the planner.</li>}
                {!pause && <li><b>His app login is deleted now.</b></li>}
              </ul>}
        </div>
        {pause ? <div className="text-[12px] text-gozy-muted mt-2">To undo: <b>Resume</b> — his app and rides come back.</div>
          : <div className="mt-3 text-[12.5px]">Type <b>{word}</b> to confirm:
              <input autoFocus value={typed} onChange={e => setTyped(e.target.value)} data-confirm-word className="block w-full mt-1 font-mono text-[13px] rounded-md px-2.5 py-1.5 outline-none" style={{ border: `1.5px solid ${tone.c}` }}/></div>}
        {error && <div className="text-[11.5px] text-red-600 mt-2" data-error>{error}</div>}
        <div className="flex gap-2 mt-4">
          <button onClick={() => setStep(1)} disabled={busy} {...BTN.gr} className={`${btn} flex-1`}>Back</button>
          <button onClick={() => { void go() }} disabled={!ready} data-yes {...BTN[pause ? 'am' : 'rd']} className={`${btn} flex-1 truncate`}
            style={{ ...BTN[pause ? 'am' : 'rd'].style, background: tone.c, color: '#fff', border: `1px solid ${tone.c}` }}>{busy ? 'Working…' : pause ? `Pause ${driver.name}` : 'Yes, he left Gozy'}</button>
        </div>
      </>)}
      </div>
    </Modal>
  )
}
