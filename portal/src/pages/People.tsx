import { useEffect, useRef, useState } from 'react'
import { Card, Table, Pill, Spinner, Notice, useData, Button, Input, Select, Modal, Field, Check } from '@shared/ui'
import { P } from '../lib'

const ROLE: Record<string, string> = { admin: 'Admin', executive: 'Executive', user: 'User', guest: 'Guest' }
const VEH: Array<[string, string]> = [['any', 'Any car (team first)'], ['team_only', 'Team car only'], ['executive_first', 'Executive first'], ['executive_only', 'Executive only']]
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const STATUS_TONE: Record<string, any> = { active: 'green', invited: 'amber', blocked: 'red' }

export function People() {
  const { data, error, reload } = useData(() => P.get('/api/portal/people'))
  const offices = useData(() => P.get('/api/portal/offices'))
  const [edit, setEdit] = useState<any | 'new' | null>(location.hash.includes('add=1') ? 'new' : null)
  const [invite, setInvite] = useState(false)
  const [search, setSearch] = useState('')
  const [upload, setUpload] = useState<any>(null)
  const file = useRef<HTMLInputElement>(null)
  const rows = ((data ?? []) as any[]).filter(p => !search || `${p.full_name} ${p.work_email} ${p.gozy_id} ${p.whatsapp}`.toLowerCase().includes(search.toLowerCase()))
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">People</h1>
        <div className="flex flex-wrap gap-2">
          <Button kind="secondary" onClick={() => setInvite(true)}>Company QR + email</Button>
          <Button kind="secondary" onClick={() => P.download('/api/portal/people/template.xlsx', 'Gozy_people.xlsx')}>Excel template</Button>
          <Button kind="secondary" onClick={() => file.current?.click()}>Upload Excel</Button>
          <input ref={file} type="file" accept=".xlsx" hidden onChange={async e => {
            const f = e.target.files?.[0]; if (!f) return; const fd = new FormData(); fd.append('file', f)
            try { setUpload(await P.post('/api/portal/people/upload', fd)) } catch (x: any) { setUpload({ error: x.message }) } finally { e.target.value = ''; reload() } }} />
          <Button onClick={() => setEdit('new')}>Add person</Button>
        </div>
      </div>
      {upload && <Notice tone={upload.error || upload.failed ? 'amber' : 'green'}>{upload.error ?? <>Added {upload.added} · not added {upload.failed}
        {upload.rows?.filter((r: any) => r.errors).map((r: any) => <div key={r.row} className="text-xs">Row {r.row} {r.name}: {r.errors.join(', ')}</div>)}</>}</Notice>}
      <Notice>{error}</Notice>
      <Card right={<Input placeholder="Search name, email, ID" value={search} onChange={e => setSearch(e.target.value)} className="max-w-xs" />} title={`${rows.length} people`}>
        {!data ? <Spinner /> :
          <Table head={['Name', 'Gozy ID', 'Role', 'Contact', 'Base office', 'Access', 'Status', '']}
            rows={rows.map(p => [<div className="font-medium">{p.full_name || '—'}</div>, <span className="font-mono text-xs">{p.gozy_id}</span>, ROLE[p.role],
              <div className="text-xs">{p.work_email}<div className="text-gozy-faint">{p.whatsapp}</div></div>, p.base_office ?? '—',
              <div className="text-xs text-gozy-muted">{VEH.find(v => v[0] === p.vehicle_type)?.[1]}{p.hours_from ? ` · ${p.hours_from.slice(0, 5)}–${p.hours_to.slice(0, 5)}` : ' · 24/7'}{p.places_scope === 'company_places' ? ' · company places only' : ''}</div>,
              <Pill tone={STATUS_TONE[p.status] ?? 'grey'}>{p.status}</Pill>, <Button kind="ghost" small onClick={() => setEdit(p)}>Edit</Button>])} />}
      </Card>
      {edit && <PersonForm person={edit === 'new' ? null : edit} offices={(offices.data ?? []) as any[]} onClose={() => setEdit(null)} onDone={() => { setEdit(null); reload() }} />}
      {invite && <Invite onClose={() => setInvite(false)} />}
    </div>
  )
}

function PersonForm({ person, offices, onClose, onDone }: { person: any | null; offices: any[]; onClose: () => void; onDone: () => void }) {
  const p = person ?? {}
  const [f, setF] = useState({
    givenName: p.given_name ?? '', familyName: p.family_name ?? '', gender: p.gender ?? '', workEmail: p.work_email ?? '', whatsapp: p.whatsapp ?? '',
    role: p.role ?? 'user', baseOffice: p.base_office_code ?? offices[0]?.code ?? '', jobTitle: p.job_title ?? '', employeeNo: p.employee_no ?? '',
  })
  const [a, setA] = useState({
    vehicleType: p.vehicle_type ?? 'any', hoursFrom: p.hours_from?.slice(0, 5) ?? '', hoursTo: p.hours_to?.slice(0, 5) ?? '', days: (p.days ?? [1, 2, 3, 4, 5, 6, 7]) as number[],
    placesScope: p.places_scope ?? 'any', personalTrips: !!p.personal_trips, bookForOthers: !!p.book_for_others, manyCars: !!p.many_cars,
    routines: p.routines ?? true, dedicatedCar: !!p.dedicated_car,
  })
  const [g, setG] = useState({ tokens: p.guest_tokens ?? '', from: p.guest_from?.slice(0, 10) ?? '', to: p.guest_to?.slice(0, 10) ?? '' })
  const [errs, setErrs] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (!f.baseOffice && offices[0]) setF(x => ({ ...x, baseOffice: offices[0].code })) }, [offices])
  const set = (k: string) => (e: any) => setF({ ...f, [k]: typeof e === 'string' ? e : e.target.value })
  async function save(extra?: any) {
    setBusy(true); setErrs([])
    const body: any = { ...f, gender: f.gender || undefined, access: { ...a, hoursFrom: a.hoursFrom || null, hoursTo: a.hoursTo || null }, ...extra }
    if (f.role === 'guest') body.guest = { tokens: g.tokens === '' ? null : Number(g.tokens), from: g.from || undefined, to: g.to || null }
    try { person ? await P.patch(`/api/portal/people/${person.gozy_id}`, body) : await P.post('/api/portal/people', body); onDone() }
    catch (e: any) { setErrs(e.errors ?? [e.message]) } finally { setBusy(false) }
  }
  return (
    <Modal title={person ? `Edit ${person.full_name}` : 'Add a person'} onClose={onClose} wide>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Given name"><Input value={f.givenName} onChange={set('givenName')} /></Field>
        <Field label="Family name"><Input value={f.familyName} onChange={set('familyName')} /></Field>
        <Field label="Work email"><Input value={f.workEmail} onChange={set('workEmail')} /></Field>
        <Field label="WhatsApp" hint="Optional. With country code, e.g. +971 50 123 4567"><Input value={f.whatsapp} onChange={set('whatsapp')} /></Field>
        <Field label="Gender"><Select value={f.gender} onChange={set('gender')} options={[['', '—'], ['male', 'Male'], ['female', 'Female']]} /></Field>
        <Field label="Role"><Select value={f.role} onChange={set('role')} options={Object.entries(ROLE) as any} /></Field>
        <Field label="Base office"><Select value={f.baseOffice} onChange={set('baseOffice')} options={offices.map(o => [o.code, `${o.label} (${o.code})`])} /></Field>
        <Field label="Job title"><Input value={f.jobTitle} onChange={set('jobTitle')} /></Field>
      </div>
      <h4 className="mb-2 mt-6 text-sm font-semibold">Access</h4>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Car type"><Select value={a.vehicleType} onChange={v => setA({ ...a, vehicleType: v })} options={VEH} /></Field>
        <Field label="Places"><Select value={a.placesScope} onChange={v => setA({ ...a, placesScope: v })} options={[['any', 'Any place'], ['company_places', 'Company places only']]} /></Field>
        <Field label="Hours" hint="Both empty = 24/7"><div className="flex gap-2"><Input type="time" value={a.hoursFrom} onChange={e => setA({ ...a, hoursFrom: e.target.value })} /><Input type="time" value={a.hoursTo} onChange={e => setA({ ...a, hoursTo: e.target.value })} /></div></Field>
        <Field label="Days"><div className="flex flex-wrap gap-1">{DAYS.map((d, i) => { const on = a.days.includes(i + 1)
          return <button key={d} type="button" onClick={() => setA({ ...a, days: on ? a.days.filter(x => x !== i + 1) : [...a.days, i + 1].sort() })}
            className={`rounded-md border px-2 py-1 text-xs ${on ? 'border-gozy-teal bg-teal-50 text-gozy-teal' : 'border-gozy-border text-gozy-faint'}`}>{d}</button> })}</div></Field>
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-3">
        <Check label="Personal trips" checked={a.personalTrips} onChange={v => setA({ ...a, personalTrips: v })} />
        <Check label="Book for others" checked={a.bookForOthers} onChange={v => setA({ ...a, bookForOthers: v })} />
        <Check label="Many cars at once" checked={a.manyCars} onChange={v => setA({ ...a, manyCars: v })} />
        <Check label="Routines" checked={a.routines} onChange={v => setA({ ...a, routines: v })} />
        <Check label="Dedicated car" checked={a.dedicatedCar} onChange={v => setA({ ...a, dedicatedCar: v })} />
      </div>
      {f.role === 'guest' && <div className="mt-4 grid gap-4 sm:grid-cols-3">
        <Field label="Guest tokens" hint="Empty = no limit"><Input type="number" min={0} value={g.tokens} onChange={e => setG({ ...g, tokens: e.target.value })} /></Field>
        <Field label="From"><Input type="date" value={g.from} onChange={e => setG({ ...g, from: e.target.value })} /></Field>
        <Field label="To"><Input type="date" value={g.to} onChange={e => setG({ ...g, to: e.target.value })} /></Field></div>}
      {errs.length > 0 && <div className="mt-4"><Notice>{errs.map(e => <div key={e}>{e}</div>)}</Notice></div>}
      <div className="mt-6 flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => save()}>{person ? 'Save' : 'Add'}</Button>
        <Button kind="secondary" onClick={onClose}>Close</Button>
        {person && person.status !== 'blocked' && <Button kind="danger" disabled={busy} onClick={() => save({ status: 'blocked' })}>Block</Button>}
        {person && person.status === 'blocked' && <Button kind="secondary" disabled={busy} onClick={() => save({ status: 'active' })}>Unblock</Button>}
        {person && <Button kind="ghost" disabled={busy} onClick={() => confirm(`Remove ${person.full_name}? Their trips stay in the records.`) && save({ status: 'archived' })}>Remove</Button>}
      </div>
      {!person && <p className="mt-3 text-xs text-gozy-faint">New people start as invited. They become active when they scan the company QR on WhatsApp and confirm their work email.</p>}
    </Modal>
  )
}

function Invite({ onClose }: { onClose: () => void }) {
  const { data } = useData(() => P.get('/api/portal/company/activation-email'))
  const [qr, setQr] = useState<string | null>(null)
  useEffect(() => { P.blobUrl('/api/portal/company/qr.png').then(setQr) }, [])
  return (
    <Modal title="Invite your team" onClose={onClose} wide>
      <div className="grid gap-6 sm:grid-cols-[220px_1fr]">
        <div className="text-center">{qr ? <img src={qr} alt="Company QR" className="mx-auto w-52 rounded-lg border border-gozy-border" /> : <Spinner />}
          <Button kind="secondary" small onClick={() => P.download('/api/portal/company/qr.png', 'Gozy_company_QR.png')}>Download QR</Button></div>
        <div>
          <p className="text-sm text-gozy-muted">Send this email to everyone (with the QR). Each person scans it, sends the WhatsApp message, and confirms their work email.</p>
          {data && <><div className="mt-3 text-sm font-medium">{data.subject}</div>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-gozy-surface2 p-3 text-xs">{data.text}</pre>
            <div className="mt-2 flex gap-2"><Button small onClick={() => navigator.clipboard.writeText(`${data.subject}\n\n${data.text}`)}>Copy email</Button>
              <Button small kind="secondary" onClick={() => navigator.clipboard.writeText(data.whatsappLink)}>Copy WhatsApp link</Button></div></>}
        </div>
      </div>
    </Modal>
  )
}
