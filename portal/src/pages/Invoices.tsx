import { Card, Table, Spinner, Notice, useData, Pill } from '@shared/ui'
import { num, aed, monthLabel } from '@shared/format'
import { P } from '../lib'

export function Invoices() {
  const { data, error } = useData(() => P.get('/api/portal/invoices'))
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Invoices</h1>
      <p className="text-sm text-gozy-faint">One invoice per month, by the 5th. Up to 10% of unused base tokens carry over one month. Above the base: up to 20% at the normal price.</p>
      <Notice>{error}</Notice>
      <Card>{!data ? <Spinner /> : <Table head={['Invoice', 'Month', 'Base', 'Carried in', 'Used', 'Above base', 'Extra km', 'Amount', 'VAT', 'Total', 'Status']} empty="No invoices yet."
        rows={(data as any[]).map(i => [<span className="font-mono text-xs">{i.invoice_no}</span>, monthLabel(i.month), num(i.base_tokens, 0), num(i.carry_over_in), num(i.used_tokens),
          num(i.above_normal_tokens + i.above_high_tokens), `${num(i.extra_km, 0)} km`, aed(i.amount_aed), aed(i.vat_aed), <b>{aed(i.total_aed)}</b>,
          <Pill tone={i.status === 'paid' ? 'green' : i.status === 'sent' ? 'blue' : 'grey'}>{i.status}</Pill>])} />}</Card>
    </div>
  )
}
