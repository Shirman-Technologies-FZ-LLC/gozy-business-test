// ============================================================
// GOZY — DCM DRIVER EARNINGS: a statement per driver, all drivers, the rate card
// File: gozy-ops/src/components/dcm/Earnings.tsx   (NEW, 12 Nov 2026)
//
// Projected  = this week's rides (with a driver, not red) × 4.33, + weekend blocks.
// This month = rides really completed this month.
// Missed rides are typed in per driver (table pilot_month): one missed ride and the
// completion reward of that month is not paid — what he earned after the fee stays.
// ============================================================

import { useMemo, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { SHIFT_NAME, type Shift } from '../../lib/dcmRules'
import { aed, fullRides, monthHours, rateCard, statement } from '../../lib/dcmMoney'
import { pilotRows, type DayView } from '../../lib/dcmView'
import type { DcmData } from '../../hooks/useDcmData'

type Mode = 'projected' | 'actual'
const n1 = (x: number): string => (Math.round(x * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 })

export default function Earnings({ data, views }: { data: DcmData; views: DayView[] }) {
  const [mode, setMode] = useState<Mode>('projected')
  const [sel, setSel] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const m = data.money
  const rows = useMemo(() => pilotRows(data, views, mode), [data, views, mode])
  const card = useMemo(() => rateCard(m), [m])
  const cur = rows.find(r => r.driver.id === sel) ?? rows[0]
  const total = rows.reduce((a, r) => ({ rides: a.rides + r.st.rides, gross: a.gross + r.st.gross, fee: a.fee + r.st.fee, after: a.after + r.st.afterFee, reward: a.reward + (r.st.rewardEarned ? r.st.reward : 0), paid: a.paid + r.st.paid }),
    { rides: 0, gross: 0, fee: 0, after: 0, reward: 0, paid: 0 })

  const saveMissed = async (driverId: string, value: string): Promise<void> => {
    const missed = Math.max(0, Math.round(Number(value) || 0))
    if (missed === (data.missed[driverId] ?? 0)) return
    const { data: who } = await supabase.auth.getSession()
    const { error } = await supabase.from('pilot_month').upsert({ driver_id: driverId, month: data.month, missed, updated_by: who.session?.user?.email ?? 'ops', updated_at: new Date().toISOString() })
    setErr(error ? (error.message.includes('pilot_month') ? 'Run the database file 15_dcm.sql first.' : error.message) : null)
    await data.reload()
  }

  // reference: every accepted slot booked, one weekend block a week
  const half: Shift[] = ['M', 'M', 'M', 'M', 'M', 'W'], seven: Shift[] = ['M', 'M', 'M', 'M', 'M', 'E', 'E', 'E', 'E', 'E', 'W']
  const patterns = [
    { label: '3.5 h a day, M↔E weekly', hours: monthHours(half), st: statement(m, fullRides(m, half), { swapsWeekly: true }) },
    { label: '7 h a day, Morning + Evening', hours: monthHours(seven), st: statement(m, fullRides(m, seven)) },
  ]
  const monthName = new Date(`${data.month}T12:00:00+04:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'Asia/Dubai' })

  return (
    <div>
      <div className="dcm-tool">
        <div className="dcm-seg">
          <button className={mode === 'projected' ? 'on' : ''} onClick={() => setMode('projected')}>Projected month (this week × 4.33)</button>
          <button className={mode === 'actual' ? 'on' : ''} onClick={() => setMode('actual')}>{monthName} so far (rides done)</button>
        </div>
        <span style={{ fontSize: 13.5, color: '#64748b' }}>Service fee {Math.round(m.feePct * 100)}% · completion reward {Math.round(m.rewardPct * 100)}% with {m.missedAllowed === 0 ? 'no missed ride' : `at most ${m.missedAllowed} missed`} · all amounts in AED</span>
      </div>
      {err && <div className="dcm-note red">{err}</div>}

      <div className="dcm-two">
        <div>
          <div className="dcm-sec">ALL DRIVERS</div>
          <div className="dcm-wrap">
            <table className="dcm-tbl">
              <thead><tr>
                <th>DRIVER</th><th>BLOCKS / WK</th><th>HOURS / MO</th><th>RIDES</th><th>GROSS</th><th>SERVICE FEE</th><th>AFTER FEE</th><th>REWARD</th>
                <th className="c">MISSED ({monthName.split(' ')[0].slice(0, 3).toUpperCase()})</th><th>PAID</th><th>SLOTS FILLED</th>
              </tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.driver.id} className={`click${cur?.driver.id === r.driver.id ? ' sel' : ''}`} onClick={() => setSel(r.driver.id)}>
                    <td style={{ fontWeight: 600 }}>{r.driver.name}{r.driver.swapsWeekly ? <span className="dcm-tag" style={{ marginLeft: 5 }}>M↔E</span> : null}</td>
                    <td>{r.blocks || '—'}</td><td>{r.hours ? Math.round(r.hours) : '—'}</td><td>{n1(r.st.rides)}</td>
                    <td>{aed(r.st.gross)}</td><td>{aed(r.st.fee)}</td><td>{aed(r.st.afterFee)}</td>
                    <td className={r.st.rewardEarned ? '' : 'red'}>{r.st.rewardEarned ? aed(r.st.reward) : 'not earned'}</td>
                    <td className="c" onClick={e => e.stopPropagation()}>
                      <input type="number" min={0} defaultValue={r.missed} key={`${r.driver.id}-${r.missed}`} onBlur={e => void saveMissed(r.driver.id, e.target.value)} onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
                    </td>
                    <td style={{ fontWeight: 700 }}>{aed(r.st.paid)}</td>
                    <td>{mode === 'projected' && r.filled != null ? `${Math.round(r.filled)}%` : '—'}</td>
                  </tr>
                ))}
                {rows.length > 0 && <tr className="total"><td>All drivers</td><td /><td /><td>{n1(total.rides)}</td><td>{aed(total.gross)}</td><td>{aed(total.fee)}</td><td>{aed(total.after)}</td><td>{aed(total.reward)}</td><td /><td>{aed(total.paid)}</td><td /></tr>}
                {!rows.length && <tr><td colSpan={11} className="c" style={{ color: '#94a3b8' }}>No drivers yet.</td></tr>}
              </tbody>
            </table>
          </div>

          <div className="dcm-sec">RATE CARD — ONE RIDE</div>
          <div className="dcm-wrap">
            <table className="dcm-tbl">
              <thead><tr><th>BLOCK</th><th>DRIVER RIDE RATE</th><th>SERVICE FEE {Math.round(m.feePct * 100)}%</th><th>AFTER FEE</th><th>+ REWARD {Math.round(m.rewardPct * 100)}%</th><th>DRIVER TOTAL</th><th>GOZY MARGIN</th></tr></thead>
              <tbody>{card.map(c => <tr key={c.shift}><td>{SHIFT_NAME[c.shift]}</td><td>{aed(c.rate, 2)}</td><td>{aed(c.fee, 2)}</td><td>{aed(c.afterFee, 2)}</td><td>{aed(c.reward, 2)}</td><td style={{ fontWeight: 700 }}>{aed(c.pilotTotal)}</td><td>{aed(c.margin)}</td></tr>)}</tbody>
            </table>
          </div>

          <div className="dcm-sec">EARNINGS BY PATTERN</div>
          <div className="dcm-sub">Every accepted slot booked, one weekend block a week.</div>
          <div className="dcm-wrap">
            <table className="dcm-tbl">
              <thead><tr><th>PATTERN</th><th>HOURS</th><th>RIDES</th><th>GROSS</th><th>SERVICE FEE</th><th>AFTER FEE</th><th>+ REWARD</th><th>ESTIMATED EARNINGS</th><th>GOZY MARGIN</th></tr></thead>
              <tbody>{patterns.map(p => <tr key={p.label}><td>{p.label}</td><td>{Math.round(p.hours)}</td><td>{Math.round(p.st.rides)}</td><td>{aed(p.st.gross)}</td><td>{aed(p.st.fee)}</td><td>{aed(p.st.afterFee)}</td><td>{aed(p.st.reward)}</td><td style={{ fontWeight: 700 }}>{aed(p.st.estimated)}</td><td>{aed(p.st.margin)}</td></tr>)}</tbody>
            </table>
          </div>
        </div>

        <div>
          <div className="dcm-ph">STATEMENT · {mode === 'projected' ? 'PROJECTED MONTH' : monthName.toUpperCase()}</div>
          {!cur ? <div className="dcm-pb dcm-empty">No driver.</div> : (
            <div className="dcm-pb">
              <div style={{ fontWeight: 800, fontSize: 19, marginBottom: 6 }}>{cur.driver.name}</div>
              <table className="dcm-tbl" style={{ marginBottom: 8 }}>
                <thead><tr><th>BLOCK</th><th>RIDES</th><th>RATE</th><th>GROSS</th></tr></thead>
                <tbody>
                  {cur.st.lines.filter(l => l.rides > 0).map(l => <tr key={l.shift}><td>{SHIFT_NAME[l.shift]}</td><td>{n1(l.rides)}</td><td>{aed(l.rate, 2)}</td><td>{aed(l.gross)}</td></tr>)}
                  {!cur.st.lines.some(l => l.rides > 0) && <tr><td colSpan={4} className="c" style={{ color: '#94a3b8' }}>no rides</td></tr>}
                </tbody>
              </table>
              <div className="dcm-row"><span>Gross ride earnings</span><span>{aed(cur.st.gross)}</span></div>
              <div className="dcm-row"><span>Service fee {Math.round(m.feePct * 100)}%</span><span>− {aed(cur.st.fee)}</span></div>
              <div className="dcm-row"><span>After fee (always his)</span><span style={{ fontWeight: 700 }}>{aed(cur.st.afterFee)}</span></div>
              <div className="dcm-row"><span>Completion reward {Math.round(m.rewardPct * 100)}%</span><span className={cur.st.rewardEarned ? '' : 'dcm-red'}>{cur.st.rewardEarned ? `+ ${aed(cur.st.reward)}` : `not earned (${cur.missed} missed) — ${aed(cur.st.reward)} lost`}</span></div>
              {cur.st.kmExcessPay > 0 && <div className="dcm-row"><span>Km above the pool</span><span>+ {aed(cur.st.kmExcessPay)}</span></div>}
              <div className="dcm-row" style={{ borderTop: '1px solid var(--line)', marginTop: 4, paddingTop: 4 }}><span style={{ fontWeight: 700, color: 'var(--fg)' }}>Paid</span><span style={{ fontWeight: 800, fontSize: 18 }}>AED {aed(cur.st.paid)}</span></div>
              <div style={{ marginTop: 8, color: '#475569' }}>
                Reward: {aed(cur.st.gross)} × {Math.round(m.rewardPct * 100)}% = {aed(cur.st.reward)}, paid at month end with {m.missedAllowed === 0 ? 'no missed ride' : `at most ${m.missedAllowed} missed ride(s)`}.
              </div>
              <div style={{ marginTop: 8 }}>
                <div className="dcm-row"><span>Km pool ({m.kmPoolPerRide} km × rides)</span><span>{aed(cur.st.kmPool)} km</span></div>
                <div className="dcm-row"><span>Km above the pool</span><span className={cur.st.kmExcess > 0 ? 'dcm-red' : ''}>{mode === 'actual' ? `${aed(cur.st.kmExcess)} km` : 'checked on rides done'}</span></div>
                <div className="dcm-row"><span>Hours a month (shifts)</span><span>{cur.hours ? Math.round(cur.hours) : '—'}</span></div>
                <div className="dcm-row"><span>Gozy margin on his rides</span><span>{aed(cur.st.margin)}</span></div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
