import { useEffect, useState } from 'react'
import { Card, Spinner, Notice, useData, Button, Input, Field } from '@shared/ui'
import { num } from '@shared/format'
import { P } from '../lib'

const FIELDS: Array<[string, string, string]> = [['legalName', 'legal_name', 'Legal name'], ['trn', 'trn', 'Tax number (TRN)'], ['address', 'address', 'Registered address'],
  ['phone', 'phone', 'Company phone'], ['billingEmail', 'billing_email', 'Billing email (invoices)'], ['contactName', 'contact_name', 'Main contact'],
  ['contactRole', 'contact_role', 'Contact role'], ['contactEmail', 'contact_email', 'Contact email'], ['contactPhone', 'contact_phone', 'Contact phone']]

export function Settings() {
  const { data, error, reload } = useData(() => P.get('/api/portal/settings'))
  const [f, setF] = useState<Record<string, string>>({})
  const [msg, setMsg] = useState<{ tone: 'green' | 'red'; text: string } | null>(null)
  useEffect(() => { if (data) setF(Object.fromEntries(FIELDS.map(([k, col]) => [k, data.company[col] ?? '']))) }, [data])
  if (error) return <Notice>{error}</Notice>
  if (!data) return <Spinner />
  const c = data.company, p = data.package
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Settings</h1>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Company details" className="lg:col-span-2">
          <div className="grid gap-4 sm:grid-cols-2">{FIELDS.map(([k, , l]) => <Field key={k} label={l}><Input value={f[k] ?? ''} onChange={e => setF({ ...f, [k]: e.target.value })} /></Field>)}</div>
          {msg && <div className="mt-4"><Notice tone={msg.tone}>{msg.text}</Notice></div>}
          <div className="mt-4"><Button onClick={async () => { try { await P.patch('/api/portal/settings', f); setMsg({ tone: 'green', text: 'Saved ✓' }); reload() } catch (e: any) { setMsg({ tone: 'red', text: e.message }) } }}>Save</Button></div>
        </Card>
        <Card title="Your Gozy account">
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between"><dt className="text-gozy-faint">Account</dt><dd className="font-mono">{c.account_id}</dd></div>
            <div className="flex justify-between"><dt className="text-gozy-faint">Name</dt><dd>{c.name}</dd></div>
            <div className="flex justify-between"><dt className="text-gozy-faint">Emirate</dt><dd>{c.emirate}</dd></div>
            <div className="flex justify-between"><dt className="text-gozy-faint">Work email domains</dt><dd>{(c.email_domains ?? []).join(', ') || '—'}</dd></div>
            {p && <><div className="flex justify-between"><dt className="text-gozy-faint">Monthly tokens</dt><dd>{num(p.base_tokens, 0)}</dd></div>
              <div className="flex justify-between"><dt className="text-gozy-faint">Km included</dt><dd>{num(p.base_tokens * 20, 0)}</dd></div>
              <div className="flex justify-between"><dt className="text-gozy-faint">Dedicated cars</dt><dd>{p.team_vehicles} team · {p.executive_vehicles} executive</dd></div>
              <div className="flex justify-between"><dt className="text-gozy-faint">Price per token</dt><dd>AED {p.token_price_aed}</dd></div></>}
          </dl>
          <p className="mt-4 text-xs text-gozy-faint">To change the package or offices, write to the Gozy team.</p>
        </Card>
      </div>
    </div>
  )
}
