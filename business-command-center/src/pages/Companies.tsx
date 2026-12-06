import { useEffect, useState } from 'react'
import { Card, Table, Spinner, Notice, useData, Button, Input, Select, Field, Pill, Modal, Stat } from '@shared/ui'
import { num, aed, monthLabel } from '@shared/format'
import { O } from '../lib'

const EMIRATES = ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Umm Al Quwain', 'Ras Al Khaimah', 'Fujairah'].map(e => [e, e] as [string, string])
const STATUS_TONE: Record<string, any> = { active: 'green', paused: 'amber', closed: 'grey', invited: 'amber', blocked: 'red' }

export function Companies({ go }: { go: (to: string) => void }) {
  const { data, error, reload } = useData(() => O.get('/api/ops/b/companies'))
  const [add, setAdd] = useState(false)
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between"><h1 className="text-xl font-semibold">Companies</h1><Button onClick={() => setAdd(true)}>Add company</Button></div>
      <Notice>{error}</Notice>
      <Card>{!data ? <Spinner /> : <Table head={['Account', 'Company', 'Emirate', 'Package', 'Used this month', 'People', 'Contact', 'Status']}
        rows={(data as any[]).map(c => [<a className="font-mono text-gozy-teal" href={`#/companies/${c.id}`}>{c.account_id}</a>, <a className="font-medium" href={`#/companies/${c.id}`}>{c.name}</a>, c.emirate,
          c.base_tokens ? `${c.base_tokens} tokens · ${c.team_vehicles}T + ${c.executive_vehicles}E` : '—', c.base_tokens ? `${num(c.used_tokens)} (${Math.round(c.used_tokens / c.base_tokens * 100)}%)` : '—',
          `${c.active_users} active · ${c.invited_users} invited`, <div className="text-xs">{c.contact_name}<div className="text-gozy-faint">{c.contact_email}</div></div>, <Pill tone={STATUS_TONE[c.status]}>{c.status}</Pill>])} />}</Card>
      {add && <AddCompany onClose={() => setAdd(false)} onDone={id => { setAdd(false); reload(); go(`companies/${id}`) }} />}
    </div>
  )
}

function AddCompany({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const hubs = useData(() => O.get('/api/ops/b/hubs'))
  const [f, setF] = useState<any>({ name: '', legalName: '', emirate: 'Dubai', address: '', billingEmail: '', contactName: '', contactRole: '', contactEmail: '', contactPhone: '', emailDomains: '',
    baseTokens: '1000', teamVehicles: '0', executiveVehicles: '0', tokenPrice: '60', officeLabel: '', officeAddress: '', officeSite: '', adminGiven: '', adminFamily: '', adminEmail: '', adminWhatsapp: '' })
  const [errs, setErrs] = useState<string[]>([])
  const set = (k: string) => (e: any) => setF({ ...f, [k]: typeof e === 'string' ? e : e.target.value })
  async function save() {
    const body = { name: f.name, legalName: f.legalName, emirate: f.emirate, address: f.address, billingEmail: f.billingEmail, contactName: f.contactName, contactRole: f.contactRole,
      contactEmail: f.contactEmail, contactPhone: f.contactPhone, emailDomains: f.emailDomains.split(/[,\s]+/).filter(Boolean), baseTokens: Number(f.baseTokens),
      teamVehicles: Number(f.teamVehicles), executiveVehicles: Number(f.executiveVehicles), tokenPrice: Number(f.tokenPrice),
      office: f.officeLabel ? { label: f.officeLabel, address: f.officeAddress, siteCode: f.officeSite || undefined } : undefined,
      admin: f.adminEmail ? { givenName: f.adminGiven, familyName: f.adminFamily, email: f.adminEmail, whatsapp: f.adminWhatsapp || undefined } : undefined }
    try { const r = await O.post('/api/ops/b/companies', body); onDone(r.id) } catch (e: any) { setErrs(e.errors ?? [e.message]) }
  }
  return (
    <Modal title="Add company" onClose={onClose} wide>
      <h4 className="mb-2 text-sm font-semibold">Company</h4>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Name"><Input value={f.name} onChange={set('name')} /></Field><Field label="Legal name"><Input value={f.legalName} onChange={set('legalName')} /></Field>
        <Field label="Emirate"><Select value={f.emirate} onChange={set('emirate')} options={EMIRATES} /></Field>
        <Field label="Address"><Input value={f.address} onChange={set('address')} /></Field><Field label="Billing email"><Input value={f.billingEmail} onChange={set('billingEmail')} /></Field>
        <Field label="Work email domains" hint="e.g. acme.com"><Input value={f.emailDomains} onChange={set('emailDomains')} /></Field>
        <Field label="Contact name"><Input value={f.contactName} onChange={set('contactName')} /></Field><Field label="Contact email"><Input value={f.contactEmail} onChange={set('contactEmail')} /></Field>
        <Field label="Contact phone"><Input value={f.contactPhone} onChange={set('contactPhone')} /></Field>
      </div>
      <h4 className="mb-2 mt-5 text-sm font-semibold">Package</h4>
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Tokens / month"><Input type="number" value={f.baseTokens} onChange={set('baseTokens')} /></Field>
        <Field label="Dedicated team cars" hint="200 tokens each"><Input type="number" value={f.teamVehicles} onChange={set('teamVehicles')} /></Field>
        <Field label="Dedicated executive cars" hint="400 tokens each"><Input type="number" value={f.executiveVehicles} onChange={set('executiveVehicles')} /></Field>
        <Field label="AED per token"><Input type="number" value={f.tokenPrice} onChange={set('tokenPrice')} /></Field>
      </div>
      <h4 className="mb-2 mt-5 text-sm font-semibold">First office</h4>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Office name"><Input value={f.officeLabel} onChange={set('officeLabel')} placeholder="HQ" /></Field>
        <Field label="Address"><Input value={f.officeAddress} onChange={set('officeAddress')} /></Field>
        <Field label="Site"><Select value={f.officeSite} onChange={set('officeSite')} options={[['', '—'], ...(((hubs.data as any)?.sites ?? []) as any[]).map(s => [s.code, `${s.code} ${s.name}`] as [string, string])]} /></Field>
      </div>
      <h4 className="mb-2 mt-5 text-sm font-semibold">First Admin (portal login)</h4>
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Given name"><Input value={f.adminGiven} onChange={set('adminGiven')} /></Field><Field label="Family name"><Input value={f.adminFamily} onChange={set('adminFamily')} /></Field>
        <Field label="Work email"><Input value={f.adminEmail} onChange={set('adminEmail')} /></Field><Field label="WhatsApp"><Input value={f.adminWhatsapp} onChange={set('adminWhatsapp')} /></Field>
      </div>
      {errs.length > 0 && <div className="mt-4"><Notice>{errs.map(e => <div key={e}>{e}</div>)}</Notice></div>}
      <div className="mt-5"><Button disabled={!f.name} onClick={save}>Create company</Button></div>
    </Modal>
  )
}

export function CompanyPage({ id }: { id: string }) {
  const { data: d, error, reload } = useData(() => O.get(`/api/ops/b/companies/${id}`), [id])
  const hubs = useData(() => O.get('/api/ops/b/hubs'))
  const [pkg, setPkg] = useState<any>(null)
  const [place, setPlace] = useState({ kind: 'office', label: '', address: '', site: '' })
  const [plate, setPlate] = useState('')
  const [msg, setMsg] = useState<{ tone: 'green' | 'red'; text: string } | null>(null)
  useEffect(() => { if (d) setPkg({ baseTokens: d.company.base_tokens, teamVehicles: d.company.team_vehicles, executiveVehicles: d.company.executive_vehicles, tokenPrice: d.company.token_price_aed }) }, [d])
  if (error) return <Notice>{error}</Notice>
  if (!d || !pkg) return <Spinner />
  const c = d.company
  const act = async (f: () => Promise<any>, ok: string) => { try { await f(); setMsg({ tone: 'green', text: ok }); reload() } catch (e: any) { setMsg({ tone: 'red', text: e.message }) } }
  const sites = (((hubs.data as any)?.sites ?? []) as any[]).map(s => [s.code, `${s.code} ${s.name}`] as [string, string])
  return (
    <div className="space-y-4">
      <a href="#/companies" className="text-sm text-gozy-teal">← Companies</a>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-xl font-semibold">{c.name} <span className="font-mono text-base text-gozy-faint">{c.account_id}</span></h1>
          <p className="text-sm text-gozy-faint">{c.emirate} · {c.contact_name} · {c.contact_email} · activation: WhatsApp "Hi Gozy, activate · {c.account_id}"</p></div>
        <div className="flex items-center gap-2"><Pill tone={STATUS_TONE[c.status]}>{c.status}</Pill>
          {c.status !== 'active' && <Button small onClick={() => act(() => O.patch(`/api/ops/b/companies/${id}`, { status: 'active' }), 'Company active')}>Activate</Button>}
          {c.status === 'active' && <Button small kind="secondary" onClick={() => act(() => O.patch(`/api/ops/b/companies/${id}`, { status: 'paused' }), 'Company paused — its users get the "paused" reply on WhatsApp')}>Pause</Button>}</div>
      </div>
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Tokens this month" value={`${num(d.month.used)} / ${num(d.month.base, 0)}`} tone="teal" />
        <Stat label="Km this month" value={num(d.month.km, 0)} sub={`of ${num(d.month.kmPool, 0)}`} />
        <Stat label="People" value={d.people.filter((p: any) => p.status === 'active').length} sub={`${d.people.filter((p: any) => p.status === 'invited').length} invited`} />
        <Stat label="Dedicated cars" value={d.dedicated.filter((x: any) => !x.to_date || x.to_date >= new Date().toISOString().slice(0, 10)).length} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Package">
          <div className="grid gap-3 sm:grid-cols-4">
            {[['baseTokens', 'Tokens / month'], ['teamVehicles', 'Team cars'], ['executiveVehicles', 'Executive cars'], ['tokenPrice', 'AED / token']].map(([k, l]) =>
              <Field key={k} label={l}><Input type="number" value={pkg[k] ?? ''} onChange={e => setPkg({ ...pkg, [k]: e.target.value })} /></Field>)}
          </div>
          <div className="mt-3"><Button small onClick={() => act(() => O.patch(`/api/ops/b/companies/${id}`, { baseTokens: Number(pkg.baseTokens), teamVehicles: Number(pkg.teamVehicles), executiveVehicles: Number(pkg.executiveVehicles), tokenPrice: Number(pkg.tokenPrice) }), 'Package saved')}>Save package</Button></div>
        </Card>
        <Card title="Dedicated cars">
          <Table head={['Car', 'Type', 'From', 'To', '']} rows={d.dedicated.map((x: any) => [x.plate, x.vehicle_type, x.from_date?.slice(0, 10), x.to_date?.slice(0, 10) ?? 'running',
            !x.to_date ? <Button small kind="ghost" onClick={() => act(() => O.post(`/api/ops/b/dedicated/${x.id}/end`), 'Dedication ended')}>End</Button> : null])} empty="No dedicated car." />
          <div className="mt-3 flex gap-2"><Input placeholder="Plate, e.g. TEST A 11111" value={plate} onChange={e => setPlate(e.target.value)} />
            <Button small disabled={!plate} onClick={() => act(() => O.post(`/api/ops/b/companies/${id}/dedicated`, { plate }), 'Car dedicated')}>Dedicate</Button></div>
        </Card>
        <Card title="Offices and shared places" className="lg:col-span-2">
          <Table head={['Code', 'Kind', 'Name', 'Address', 'Site', 'Status']} rows={d.places.map((p: any) => [<span className="font-mono text-xs">{p.code ?? '—'}</span>, p.kind, p.label, p.address_text,
            p.kind === 'office' ? <Select value={p.site ?? ''} className="max-w-[200px] py-1 text-xs" onChange={v => act(() => O.patch(`/api/ops/b/places/${p.id}`, { site: v }), 'Office mapped to site')} options={[['', '—'], ...sites]} /> : '—', p.status])} />
          <div className="mt-4 grid gap-2 border-t border-gozy-border pt-4 sm:grid-cols-5">
            <Select value={place.kind} onChange={v => setPlace({ ...place, kind: v })} options={[['office', 'Office'], ['shared', 'Shared place']]} />
            <Input placeholder="Name" value={place.label} onChange={e => setPlace({ ...place, label: e.target.value })} />
            <Input placeholder="Address" value={place.address} onChange={e => setPlace({ ...place, address: e.target.value })} />
            <Select value={place.site} onChange={v => setPlace({ ...place, site: v })} options={[['', 'Site —'], ...sites]} />
            <Button small disabled={!place.label || !place.address} onClick={() => act(() => O.post(`/api/ops/b/companies/${id}/places`, place), 'Place added')}>Add place</Button>
          </div>
        </Card>
        <Card title={`People (${d.people.length})`}><Table head={['Name', 'Gozy ID', 'Role', 'Contact', 'Status']}
          rows={d.people.map((p: any) => [p.full_name, <span className="font-mono text-xs">{p.gozy_id}</span>, p.role, <div className="text-xs">{p.work_email}<div className="text-gozy-faint">{p.whatsapp}</div></div>, <Pill tone={STATUS_TONE[p.status]}>{p.status}</Pill>])} /></Card>
        <Card title="Invoices"><Table head={['Invoice', 'Month', 'Used', 'Total', 'Status']} empty="No invoices yet."
          rows={d.invoices.map((i: any) => [<span className="font-mono text-xs">{i.invoice_no}</span>, monthLabel(i.month), num(Number(i.used_tokens)), aed(Number(i.total_aed)), i.status])} /></Card>
      </div>
    </div>
  )
}
