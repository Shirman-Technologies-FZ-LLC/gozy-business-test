// ============================================================
// GOZY — Performance page: only the numbers that matter
// File: gozy-ops/src/pages/Performance.tsx   (rewritten 21 Nov 2026 — task 10.3, approved by AK)
//
//   Period chips · 6 numbers, each vs the period before · Drivers · Customers to call · Download
// Read only: this page changes nothing.
// Text sizes are in rem (1rem = 16px) so they are exactly as designed.
// ============================================================

import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Download, RefreshCw } from 'lucide-react'
import { usePerformanceData, CallRow } from '../hooks/usePerformanceData'
import { PERF_PRESETS, PerfPreset, PerfStats, Period, addDays, change, showDay, toCsv } from '../lib/ridesView'

const TEAL = '#217a81', GREEN = '#15803d', AMBER = '#b45309', RED = '#b91c1c', MUTED = '#64748b'
const LABEL = 'text-[0.8125rem] font-extrabold tracking-[0.07em]'
const fmt = (n: number) => n.toLocaleString('en-US')
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const shortDay = (d: string) => `${d.slice(8, 10)} ${MON[+d.slice(5, 7) - 1]}`
const onTimeColor = (p: number | null) => (p == null ? MUTED : p >= 90 ? GREEN : p >= 80 ? AMBER : RED)

/** ▲ 12% (green when it is good news, red when bad). */
function Delta({ v, unit, upIsGood = true }: { v: number | null; unit: string; upIsGood?: boolean }) {
  if (v == null) return null
  if (v === 0) return <span className="font-bold" style={{ color: MUTED }}>same</span>
  const good = v > 0 === upIsGood
  return <span className="font-extrabold" style={{ color: good ? GREEN : RED }}>{v > 0 ? '▲' : '▼'} {Math.abs(v)}{unit}</span>
}

function Tile({ label, value, color, children, k }: { label: string; value: string; color?: string; children?: React.ReactNode; k: string }) {
  return (
    <div className="bg-white rounded-xl px-4 py-3" style={{ border: '1px solid #e2e8f0' }} data-tile={k}>
      <div className={LABEL} style={{ color: MUTED }}>{label}</div>
      <div className="text-[2.125rem] font-extrabold leading-tight" style={{ color: color ?? '#0f172a', fontVariantNumeric: 'tabular-nums' }} data-value>{value}</div>
      <div className="text-[0.875rem]" style={{ color: MUTED }}>{children}</div>
    </div>
  )
}

function Section({ title, note, children, k }: { title: string; note: string; children: React.ReactNode; k: string }) {
  return (
    <div className="bg-white rounded-xl overflow-hidden" style={{ border: '1px solid #e2e8f0' }} data-section={k}>
      <div className="px-4 pt-3 pb-2 text-[1rem] font-extrabold text-gozy-text">{title} <span className="text-[0.875rem] font-medium" style={{ color: MUTED }}>— {note}</span></div>
      <div className="overflow-x-auto">{children}</div>
    </div>
  )
}
const TH = 'text-left px-4 py-2 text-[0.8125rem] font-extrabold tracking-[0.07em] whitespace-nowrap'
const TD = 'px-4 py-2.5 text-[0.9375rem] whitespace-nowrap'

function status(c: CallRow): { text: string; color: string; bg: string } {
  if (c.days > 0) return { text: `ends in ${c.days} day${c.days === 1 ? '' : 's'}`, color: AMBER, bg: '#fffbeb' }
  if (c.days === 0) return { text: 'ends today', color: AMBER, bg: '#fffbeb' }
  return { text: `ended ${shortDay(addDays(new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' }), c.days))}`, color: RED, bg: '#fef2f2' }
}

function downloadCsv(cur: Period, prev: Period, s: PerfStats, p: PerfStats, active: number, drivers: { name: string; done: number; onTimePct: number | null; noShows: number; rating: number | null }[], call: CallRow[]) {
  const pct = (v: number | null) => (v == null ? '' : `${v}%`)
  const rows: unknown[][] = [
    ['Number', `${cur.from} to ${cur.to}`, `${prev.from} to ${prev.to}`],
    ['Rides done', s.done, p.done],
    ['On time', pct(s.onTimePct), pct(p.onTimePct)],
    ['Cancelled', s.cancelled, p.cancelled],
    ['No-show', s.noShow, p.noShow],
    ['Tokens used', s.tokens, p.tokens],
    ['Customer rating', s.rating ?? '', p.rating ?? ''],
    ['Active customers (today)', active, ''],
    [],
    ['Driver', 'Rides', 'On time', 'No-shows', 'Rating'],
    ...drivers.map(d => [d.name, d.done, pct(d.onTimePct), d.noShows, d.rating ?? '']),
    [],
    ['Customer to call', 'Phone', 'Gozy ID', 'Package', 'Tokens left', 'Status'],
    ...call.map(c => [c.name, c.phone, c.gozyId, c.pkg, c.total ? `${c.left} of ${c.total}` : c.left, status(c).text]),
  ]
  const blob = new Blob([toCsv(rows[0] as string[], rows.slice(1))], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a'); a.href = url; a.download = `Gozy_performance_${cur.from}_to_${cur.to}.csv`; a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export default function Performance() {
  const [preset, setPreset] = useState<PerfPreset>('month')
  const d = usePerformanceData(preset)
  const nav = useNavigate()
  const s = d.stats, p = d.prevStats
  const vsShort = d.vs.replace('the same days ', '')          // "vs last month"
  const ridesOf = (q: string, from: string, to: string) => nav(`/rides?${q}&from=${from}&to=${to}`)
  const driverRows = d.drivers.map(x => ({ ...x, name: d.driverName(x.id) }))
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })

  return (
    <div className="flex-1 flex flex-col overflow-hidden" style={{ background: '#f8fafc' }} data-page="performance">
      {/* header */}
      <div className="bg-white flex-shrink-0 flex flex-wrap items-center gap-3 px-5 py-3" style={{ borderBottom: '1px solid #e2e8f0' }}>
        <span className="text-[1.125rem] font-bold text-gozy-text mr-1">Performance</span>
        <div className="flex flex-wrap gap-1.5">
          {PERF_PRESETS.map(x => (
            <button key={x.key} onClick={() => setPreset(x.key)} data-chip={x.key} data-on={preset === x.key ? '1' : undefined}
              className="text-[0.875rem] font-bold rounded-full px-3.5 py-1 whitespace-nowrap"
              style={preset === x.key ? { background: TEAL, color: '#fff', border: `1px solid ${TEAL}` } : { background: '#fff', color: MUTED, border: '1px solid #e2e8f0' }}>{x.label}</button>
          ))}
        </div>
        <div className="flex-1"/>
        <button onClick={d.reload} className="flex items-center gap-1.5 text-[0.875rem] font-semibold rounded-lg px-3 py-1.5 bg-white" style={{ border: '1px solid #e2e8f0', color: MUTED }}><RefreshCw size={14}/> Refresh</button>
        <button disabled={d.loading || !!d.error} onClick={() => downloadCsv(d.cur, d.prev, s, p, d.active, driverRows, d.call)} data-download
          className="flex items-center gap-1.5 text-[0.875rem] font-bold rounded-lg px-3 py-1.5 text-white disabled:opacity-40" style={{ background: TEAL }}><Download size={14}/> Download</button>
      </div>

      <div className="flex-1 overflow-y-auto p-5">
        <div className="text-[0.9375rem] mb-3" style={{ color: MUTED }} data-dates><b className="text-gozy-text">{showDay(d.cur.from)} – {showDay(d.cur.to)}</b> · {d.vs} ({shortDay(d.prev.from)} – {shortDay(d.prev.to)})</div>
        {d.error ? (
          <div className="flex flex-col items-center justify-center gap-3 py-16" data-error>
            <span className="text-[1rem] font-bold" style={{ color: RED }}>Couldn't load the numbers</span>
            <span className="text-[0.875rem]" style={{ color: MUTED }}>{d.error}</span>
            <button onClick={d.reload} className="flex items-center gap-1.5 text-[0.875rem] font-bold rounded-lg px-3.5 py-1.5 bg-white" style={{ border: '1px solid #e2e8f0' }}><RefreshCw size={14}/> Try again</button>
          </div>
        ) : d.loading ? (
          <div className="py-16 text-center text-[1rem]" style={{ color: MUTED }} data-loading>Loading the numbers…</div>
        ) : (
          <div className="flex flex-col gap-4" style={{ maxWidth: 1100 }}>
            {/* the 6 numbers */}
            <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">
              <Tile k="done" label="RIDES DONE" value={fmt(s.done)}>
                <Delta v={change(s.done, p.done, 'pct')} unit="%"/> {vsShort} <span className="opacity-70">({fmt(p.done)})</span>
              </Tile>
              <Tile k="ontime" label="ON TIME" value={s.onTimePct == null ? '—' : `${s.onTimePct}%`} color={onTimeColor(s.onTimePct)}>
                {s.onTimePct == null ? 'no "I have arrived" pressed yet' : <><Delta v={change(s.onTimePct, p.onTimePct, 'points')} unit=" pts"/> {fmt(s.onTime)} of {fmt(s.judged)} at the door by pickup time</>}
              </Tile>
              <Tile k="lost" label="CANCELLED + NO-SHOW" value={fmt(s.lost)} color={s.lost ? RED : GREEN}>
                <Delta v={change(s.lost, p.lost, 'pct')} unit="%" upIsGood={false}/> {s.cancelled} cancelled · {s.noShow} no-show{s.lostPct != null ? ` · ${s.lostPct}% of rides` : ''}
              </Tile>
              <Tile k="tokens" label="TOKENS USED" value={fmt(s.tokens)}>
                <Delta v={change(s.tokens, p.tokens, 'pct')} unit="%"/> what customers were charged
              </Tile>
              <Tile k="active" label="ACTIVE CUSTOMERS" value={fmt(d.active)} color={TEAL}>
                package running today · {fmt(s.riders)} rode in this period
              </Tile>
              <Tile k="rating" label="CUSTOMER RATING" value={s.rating == null ? '—' : `★ ${s.rating.toFixed(1)}`}>
                {s.rating == null ? 'no ratings in this period' : <><Delta v={change(s.rating, p.rating, 'plain')} unit=""/> from {fmt(s.ratings)} rating{s.ratings === 1 ? '' : 's'}</>}
              </Tile>
            </div>

            {/* drivers */}
            <Section k="drivers" title="Drivers" note="who works well, who is late · press a name to see his rides">
              {driverRows.length === 0 ? <div className="px-4 py-6 text-[0.9375rem]" style={{ color: MUTED }}>No rides in this period</div> : (
                <table className="w-full border-collapse">
                  <thead><tr style={{ color: MUTED, borderBottom: '1px solid #e2e8f0' }}><th className={TH}>DRIVER</th><th className={TH}>RIDES</th><th className={TH}>ON TIME</th><th className={TH}>NO-SHOWS</th><th className={TH}>RATING</th></tr></thead>
                  <tbody>{driverRows.map(x => (
                    <tr key={x.id} style={{ borderBottom: '1px solid #f1f5f9' }} data-driver={x.id}>
                      <td className={TD}><button className="font-bold hover:underline" style={{ color: TEAL }} onClick={() => ridesOf(`driver=${x.id}`, d.cur.from, d.cur.to)}>{x.name}</button></td>
                      <td className={TD + ' font-bold'}>{fmt(x.done)}</td>
                      <td className={TD + ' font-extrabold'} style={{ color: onTimeColor(x.onTimePct) }}>{x.onTimePct == null ? '—' : `${x.onTimePct}%`}</td>
                      <td className={TD} style={{ color: x.noShows ? RED : MUTED }}>{x.noShows}</td>
                      <td className={TD}>{x.rating == null ? <span style={{ color: MUTED }}>—</span> : `★ ${x.rating.toFixed(1)}`}</td>
                    </tr>))}
                  </tbody>
                </table>)}
            </Section>

            {/* customers to call */}
            <Section k="call" title="Customers to call" note="package ends in 7 days, or ended in the last 30 days and not renewed">
              {d.call.length === 0 ? <div className="px-4 py-6 text-[0.9375rem]" style={{ color: MUTED }}>Nobody to call</div> : (
                <table className="w-full border-collapse">
                  <thead><tr style={{ color: MUTED, borderBottom: '1px solid #e2e8f0' }}><th className={TH}>CUSTOMER</th><th className={TH}>GOZY ID</th><th className={TH}>PACKAGE</th><th className={TH}>TOKENS LEFT</th><th className={TH}>STATUS</th></tr></thead>
                  <tbody>{d.call.map(c => { const st = status(c); return (
                    <tr key={c.id} style={{ borderBottom: '1px solid #f1f5f9' }} data-call={c.id}>
                      <td className={TD}><button className="font-bold hover:underline text-left" style={{ color: TEAL }} onClick={() => ridesOf(`customer=${c.id}`, addDays(today, -90), today)}>{c.name || '—'}</button>
                        {c.phone && <div className="text-[0.8125rem] font-mono" style={{ color: MUTED }}>{c.phone}</div>}</td>
                      <td className={TD + ' font-mono'}>{c.gozyId || '—'}</td>
                      <td className={TD}>{c.pkg || '—'}</td>
                      <td className={TD}><b>{fmt(c.left)}</b>{c.total ? <span style={{ color: MUTED }}> of {c.total}</span> : null}</td>
                      <td className={TD}><span className="text-[0.8125rem] font-extrabold rounded-full px-2.5 py-0.5" style={{ color: st.color, background: st.bg }}>{st.text}</span></td>
                    </tr>) })}
                  </tbody>
                </table>)}
            </Section>
          </div>
        )}
      </div>
    </div>
  )
}
