// ============================================================
// GOZY — DCM FINANCIALS: margin per ride and per month, by block
// File: gozy-ops/src/components/dcm/Financials.tsx   (NEW, 12 Nov 2026)
//
// margin per ride = revenue − driver total (after fee + reward) − RTA fee.
// A missed ride raises Gozy's margin that month: the driver's reward is not paid.
// ============================================================

import { useMemo, useState } from 'react'
import { SHIFT_NAME, type Shift } from '../../lib/dcmRules'
import { SHIFTS, WEEKS_PER_MONTH, aed, rateCard } from '../../lib/dcmMoney'
import { pilotRows, served, type DayView } from '../../lib/dcmView'
import type { DcmData } from '../../hooks/useDcmData'

type Mode = 'projected' | 'actual'
const n1 = (x: number): string => (Math.round(x * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 })
const pct = (x: number): string => `${Math.round(x * 100)}%`

export default function Financials({ data, views }: { data: DcmData; views: DayView[] }) {
  const [mode, setMode] = useState<Mode>('projected')
  const m = data.money
  const budget = (() => { const v = Number(data.settings['cost_budget_aed']); return isFinite(v) && v > 0 ? v : 52 })()
  const card = useMemo(() => rateCard(m), [m])
  const rows = useMemo(() => pilotRows(data, views, mode), [data, views, mode])

  const byShift = SHIFTS.map((shift: Shift) => {
    let rides = 0, after = 0, reward = 0
    for (const r of rows) { const l = r.st.lines.find(x => x.shift === shift)!; rides += l.rides; after += l.afterFee; if (r.st.rewardEarned) reward += l.reward }
    const revenue = rides * m.revenue, rta = rides * m.rta, margin = revenue - after - reward - rta
    return { shift, rides, revenue, after, reward, rta, margin, pct: revenue ? margin / revenue : 0 }
  })
  const sum = byShift.reduce((a, s) => ({ rides: a.rides + s.rides, revenue: a.revenue + s.revenue, after: a.after + s.after, reward: a.reward + s.reward, rta: a.rta + s.rta, margin: a.margin + s.margin }),
    { rides: 0, revenue: 0, after: 0, reward: 0, rta: 0, margin: 0 })
  const kmPay = rows.reduce((a, r) => a + r.st.kmExcessPay, 0)
  const rewardAll = rows.reduce((a, r) => a + r.st.reward, 0)
  const margin = sum.margin - kmPay
  let unserved = 0
  if (mode === 'projected') { for (const v of views) for (const r of v.rides) if (!served(v, r)) unserved += WEEKS_PER_MONTH }
  else unserved = data.monthRides.filter(r => !r.driverId && r.at < Date.now() && !['cancelled', 'reset', 'no_show', 'completed'].includes(r.status)).length
  const monthName = new Date(`${data.month}T12:00:00+04:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'Asia/Dubai' })

  return (
    <div>
      <div className="dcm-tool">
        <div className="dcm-seg">
          <button className={mode === 'projected' ? 'on' : ''} onClick={() => setMode('projected')}>Projected month (this week × 4.33)</button>
          <button className={mode === 'actual' ? 'on' : ''} onClick={() => setMode('actual')}>{monthName} so far (rides done)</button>
        </div>
        <span style={{ fontSize: 13.5, color: '#64748b' }}>All amounts in AED</span>
      </div>

      <div className="dcm-kpis">
        <div><div className="k">REVENUE</div><div className="v">{aed(sum.revenue)}</div></div>
        <div><div className="k">DRIVER PAYOUT</div><div className="v">{aed(sum.after + sum.reward + kmPay)}</div><div style={{ fontSize: 12.5, color: '#64748b' }}>{aed(sum.after + rewardAll)} if every reward is earned</div></div>
        <div><div className="k">RTA FEES</div><div className="v">{aed(sum.rta)}</div></div>
        <div><div className="k">KM ABOVE THE POOL</div><div className={`v${kmPay > 0 ? ' dcm-red' : ''}`}>{aed(kmPay)}</div></div>
        <div><div className="k">GOZY MARGIN</div><div className="v" style={{ color: margin >= 0 ? '#16a34a' : '#dc2626' }}>{aed(margin)}</div><div style={{ fontSize: 12.5, color: '#64748b' }}>{sum.revenue ? pct(margin / sum.revenue) : '—'} of revenue</div></div>
        <div><div className="k">UNSERVED RIDES</div><div className={`v${unserved > 0 ? ' dcm-red' : ''}`}>{Math.round(unserved)}</div><div style={{ fontSize: 12.5, color: '#64748b' }}>{mode === 'projected' ? 'no driver or red, a month' : 'passed with no driver'}</div></div>
      </div>

      <div className="dcm-sec">MONTH BY BLOCK</div>
      <div className="dcm-wrap">
        <table className="dcm-tbl">
          <thead><tr><th>BLOCK</th><th>RIDES</th><th>REVENUE</th><th>DRIVER AFTER FEE</th><th>COMPLETION REWARD</th><th>RTA</th><th>MARGIN</th><th>MARGIN %</th></tr></thead>
          <tbody>
            {byShift.map(s => <tr key={s.shift}><td>{SHIFT_NAME[s.shift]}</td><td>{n1(s.rides)}</td><td>{aed(s.revenue)}</td><td>{aed(s.after)}</td><td>{aed(s.reward)}</td><td>{aed(s.rta)}</td><td>{aed(s.margin)}</td><td>{s.revenue ? pct(s.pct) : '—'}</td></tr>)}
            <tr className="total"><td>Total</td><td>{n1(sum.rides)}</td><td>{aed(sum.revenue)}</td><td>{aed(sum.after)}</td><td>{aed(sum.reward)}</td><td>{aed(sum.rta)}</td><td>{aed(sum.margin)}</td><td>{sum.revenue ? pct(sum.margin / sum.revenue) : '—'}</td></tr>
          </tbody>
        </table>
      </div>
      <div className="dcm-sub">Rewards are counted only for drivers with no missed ride this month — a missed ride raises Gozy's margin, because that reward is not paid.</div>

      <div className="dcm-sec">ONE RIDE, BY BLOCK</div>
      <div className="dcm-wrap">
        <table className="dcm-tbl">
          <thead><tr><th>BLOCK</th><th>REVENUE</th><th>DRIVER RIDE RATE</th><th>DRIVER TOTAL</th><th>RTA</th><th>MARGIN</th><th>MARGIN %</th><th>UNDER BUDGET ({aed(budget)}) BY</th></tr></thead>
          <tbody>
            {card.map(c => { const under = budget - (c.pilotTotal + m.rta); return (
              <tr key={c.shift}><td>{SHIFT_NAME[c.shift]}</td><td>{aed(m.revenue)}</td><td>{aed(c.rate, 2)}</td><td>{aed(c.pilotTotal)}</td><td>{aed(m.rta)}</td><td style={{ fontWeight: 700 }}>{aed(c.margin)}</td><td>{pct(c.marginPct)}</td><td className={under < 0 ? 'red' : ''}>{aed(under)}</td></tr>
            ) })}
          </tbody>
        </table>
      </div>
      <div className="dcm-sub">Rates, fee, reward, RTA fee and revenue per trip are settings (gozy_settings: pilot_rate_m / a / e / w, pilot_fee_pct, pilot_reward_pct, rta_fee_aed, trip_revenue_aed).</div>
    </div>
  )
}
