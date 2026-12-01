// ============================================================
// GOZY — DCM DRIVER SHIFTS (the page was called Availability): the shifts each driver works, week by week
// File: gozy-ops/src/components/dcm/Availability.tsx   (12 Nov 2026 — weeks + bigger layout)
//
// The week on screen is chosen in the bar at the top (arrows or the calendar).
// Each driver × week:
//   • "set for this week"      → driver_week has a row for that Monday; driver_shifts holds the shifts
//   • "same as week of …"      → nothing set for this week: the latest earlier week carries on
//   • "not entered"            → no week set at all: he works in any shift, as before
// The first change in a week copies what he had into that week, then changes it — so a
// change counts for that week and the weeks after it, until a later week has its own shifts.
// Nothing here messages a driver. With the Autopilot on (Board), every saved change makes the planner re-plan at once.
// ============================================================

import { useMemo, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { opsPost } from '../../lib/opsApi'
import { SHIFT_NAME, SHIFT_WINDOW, hoursOfShifts, rangeLabel, type Range, type Shift } from '../../lib/dcmRules'
import { columnOf, served, shiftOfColumn, type DayView } from '../../lib/dcmView'
import { DAY_NAME, DAY_SHORT, addDays, dayLabel, shiftsOn, todayYmd, weekendRangeOn, type DcmData } from '../../hooks/useDcmData'

const WEEK = [1, 2, 3, 4, 5, 6, 0]                    // Mon … Sun, as weekday numbers (0 = Sunday)
const WD = [1, 2, 3, 4, 5]
type Quick = { label: string; shifts?: Shift[]; act?: 'clear' | 'follow' }
const QUICK: Quick[] = [
  { label: 'Morning', shifts: ['M'] }, { label: 'Afternoon', shifts: ['A'] }, { label: 'Evening', shifts: ['E'] },
  { label: 'Morning + Evening', shifts: ['M', 'E'] }, { label: 'Morning + Afternoon', shifts: ['M', 'A'] }, { label: 'Afternoon + Evening', shifts: ['A', 'E'] },
  { label: 'All three', shifts: ['M', 'A', 'E'] },
  { label: 'No shifts this week', act: 'clear' }, { label: 'Same as the week before', act: 'follow' },
]
const h = (n: number): string => (n % 1 ? n.toFixed(2).replace(/0$/, '') : String(n))
// Sat / Sun: a time range instead of a block (AK 14 Nov). Every half hour over 24 hours; set on a timeline.
const hm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
const QUICK_RANGES: Range[] = [[6 * 60, 14 * 60], [14 * 60, 22 * 60], [16 * 60, 24 * 60]]   // one tap in the Sat / Sun cell
const short = (r: Range): string => `${r[0] / 60}–${r[1] / 60}`
interface RangeEdit { driverId: string; name: string; weekday: number; from: number; to: number; both: boolean }
type Res = { error: { message: string } | null }

export default function Availability({ data, views }: { data: DcmData; views: DayView[] }) {
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null)
  const [off, setOff] = useState<{ driver: string; from: string; to: string; note: string }>({ driver: '', from: todayYmd(), to: todayYmd(), note: '' })
  const [edit, setEdit] = useState<RangeEdit | null>(null)
  const [dragEnd, setDragEnd] = useState<'from' | 'to' | null>(null)
  /** Timeline in the box: the pointer's time, to the half hour. */
  const at = (e: React.PointerEvent<HTMLDivElement>): number => {
    const b = (e.currentTarget.firstElementChild ?? e.currentTarget).getBoundingClientRect()   // the bar inside the wider touch area
    return Math.round(Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)) * 48) * 30
  }
  const place = (end: 'from' | 'to', m: number): void => {
    if (!edit) return
    setEdit(end === 'from' ? { ...edit, from: Math.min(m, edit.to - 30) } : { ...edit, to: Math.max(m, edit.from + 30) })
  }
  const startDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!edit) return
    const m = at(e)
    const end = Math.abs(m - edit.from) <= Math.abs(m - edit.to) && !(m === edit.from && m === edit.to) ? 'from' : 'to'
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragEnd(end); place(end, m)
  }
  const moveDrag = (e: React.PointerEvent<HTMLDivElement>): void => { if (dragEnd) place(dragEnd, at(e)) }
  const endDrag = (): void => setDragEnd(null)
  const drivers = useMemo(() => data.drivers.filter(d => d.active), [data.drivers])
  const money = data.money
  const W = data.weekStart

  const run = async (fn: () => PromiseLike<Res>, okText?: string): Promise<void> => {
    setBusy(true)
    let error: Res['error'] = null
    try { error = (await fn()).error } catch (e: any) { error = { message: String(e?.message ?? 'not saved') } }
    if (!error) void opsPost('/plan/kick')                                     // autopilot: re-plan now (does nothing when it is off)
    await data.reload()
    setBusy(false)
    const m = error?.message ?? ''
    const gone = /does not exist|schema cache|Could not find/i.test(m)
    setMsg(error ? { text: /duplicate key/i.test(m) ? 'Someone else changed this just now — the page is refreshed, please do it again.'
        : /from_min|to_min|weekend_range/.test(m) ? 'Run the database file 17_dcm_weekend.sql first.'
        : gone && /driver_week|week_start/.test(m) ? 'Run the database file 16_dcm_weeks.sql first.'
        : gone && /driver_shifts|driver_dcm/.test(m) ? 'Run the database file 15_dcm.sql first.' : m, bad: true } : okText ? { text: okText, bad: false } : null)
  }
  /** Make this week the driver's own: mark it, and (unless told not to) copy in what he had. */
  const own = async (driverId: string, copy = true): Promise<Res> => {
    if (data.shiftWeek.get(driverId) === W) return { error: null }
    const a = await supabase.from('driver_week').insert({ driver_id: driverId, week_start: W })
    if (a.error) return a
    const had = copy ? data.shifts.filter(s => s.driver_id === driverId) : []
    return had.length ? supabase.from('driver_shifts').insert(had.map(s => ({ driver_id: driverId, week_start: W, weekday: s.weekday, shift: s.shift,
      ...(s.from_min != null && s.to_min != null ? { from_min: s.from_min, to_min: s.to_min } : {}) }))) : { error: null }
  }
  const toggle = (driverId: string, weekday: number, shift: Shift, on: boolean) => run(async () => {
    const o = await own(driverId); if (o.error) return o
    return on
      ? supabase.from('driver_shifts').delete().eq('driver_id', driverId).eq('week_start', W).eq('weekday', weekday).eq('shift', shift)
      : supabase.from('driver_shifts').insert({ driver_id: driverId, week_start: W, weekday, shift })
  })
  /** Sat / Sun: set his time range (or Off) on one day, or on both. */
  const saveRange = (driverId: string, weekdays: number[], range: Range | null) => run(async () => {
    const o = await own(driverId); if (o.error) return o
    const del = await supabase.from('driver_shifts').delete().eq('driver_id', driverId).eq('week_start', W).eq('shift', 'W').in('weekday', weekdays); if (del.error) return del
    return range ? supabase.from('driver_shifts').insert(weekdays.map(weekday => ({ driver_id: driverId, week_start: W, weekday, shift: 'W', from_min: range[0], to_min: range[1] }))) : { error: null }
  })
  const quick = (driverId: string, q: Quick) => run(async () => {
    if (q.act === 'follow') {
      const d = await supabase.from('driver_shifts').delete().eq('driver_id', driverId).eq('week_start', W); if (d.error) return d
      return supabase.from('driver_week').delete().eq('driver_id', driverId).eq('week_start', W)
    }
    const o = await own(driverId, q.act !== 'clear'); if (o.error) return o
    if (q.act === 'clear') return supabase.from('driver_shifts').delete().eq('driver_id', driverId).eq('week_start', W)
    const del = await supabase.from('driver_shifts').delete().eq('driver_id', driverId).eq('week_start', W).in('weekday', WD); if (del.error) return del
    return supabase.from('driver_shifts').insert(WD.flatMap(weekday => (q.shifts ?? []).map(shift => ({ driver_id: driverId, week_start: W, weekday, shift }))))
  })
  const swaps = (driverId: string, on: boolean) => run(() => supabase.from('driver_dcm').upsert({ driver_id: driverId, swaps_weekly: on, updated_at: new Date().toISOString() }))
  const setting = (key: string, value: string, text: string) => {
    if (!window.confirm(text)) return
    void run(async () => {
      const r = await supabase.from('gozy_settings').update({ value }).eq('key', key).select('key')
      if (!r.error && !(r.data ?? []).length) return { error: { message: 'Not saved — run the database file 15_dcm.sql first.' } }
      return r
    }, 'Saved.')
  }
  const replan = async () => {
    setBusy(true)
    const a = await opsPost('/plan/run', {})
    await data.reload()
    setBusy(false)
    const days = (a.days as Array<{ changed: number; none: number; would?: number }> | undefined) ?? []
    const sum = (f: (d: { changed: number; none: number; would?: number }) => number) => days.reduce((n, d) => n + f(d), 0)
    setMsg(a.ok
      ? { text: a.dry_run ? `Dry run: the planner WOULD change ${sum(d => d.would ?? 0)} ride(s); ${sum(d => d.none)} ride(s) nobody can take. Nothing was changed.` : `Re-planned: ${sum(d => d.changed)} ride(s) changed, ${sum(d => d.none)} nobody can take.`, bad: false }
      : { text: a.error ?? 'not done', bad: true })
  }

  // ── numbers ──
  const per = drivers.map(d => {
    const byDay = WEEK.map(wd => shiftsOn(data.shifts, d.id, wd))
    const ranges = WEEK.map(wd => weekendRangeOn(data.shifts, d.id, wd))
    const hours = byDay.map((s, i) => hoursOfShifts(s, ranges[i]))
    const from = data.shiftWeek.get(d.id)
    return { d, byDay, ranges, hours, week: hours.reduce((a, b) => a + b, 0), noDayOff: byDay.every(s => s.length > 0), blocks: byDay.reduce((n, s) => n + s.length, 0), from }
  })
  const withShift = per.filter(p => p.blocks > 0)
  const weekdayBlocks = data.shifts.filter(s => s.shift !== 'W').length
  let weekdayServed = 0
  for (const v of views) if (!v.weekend) for (const r of v.rides) if (r.commute && served(v, r)) weekdayServed++
  const ridesPerBlock = weekdayBlocks ? weekdayServed / weekdayBlocks : 0
  const daysOver = per.reduce((n, p) => n + p.hours.filter(x => x > money.maxDayHours).length, 0)   // colour only
  const noDayOff = per.filter(p => p.noDayOff).length
  const cover = WD.map(wd => {
    const v = views.find(x => x.dow === wd)
    return (['M', 'A', 'E'] as Shift[]).map(s => {
      const on = drivers.filter(d => (data.rostered.has(d.id) ? shiftsOn(data.shifts, d.id, wd).includes(s) : true) && !(v?.drivers.find(x => x.id === d.id)?.off)).length
      const perSlot = [0, 0, 0, 0, 0, 0, 0, 0, 0]
      for (const r of v?.rides ?? []) { const c = columnOf(r); if (c >= 0 && shiftOfColumn(c) === s) perSlot[c]++ }
      const busiest = Math.max(0, ...perSlot)
      return { on, busiest, short: on < busiest }
    })
  })
  const dry = String(data.settings['plan_enabled'] ?? 'on').trim() === 'off'
  const v2 = String(data.settings['planner_version'] ?? '1').trim() === '2'
  const dateOf = (i: number): number => Number(addDays(W, i).slice(8))

  return (
    <div>
      <div className="dcm-cards">
        <div className="dcm-card"><div className="k">DRIVERS WITH SHIFTS</div><div className="v">{withShift.length}<small> of {drivers.length}</small></div></div>
        <div className="dcm-card"><div className="k">CUSTOMERS PER DRIVER</div><div className="v">{withShift.length ? (data.customers / withShift.length).toFixed(2) : '—'}</div></div>
        <div className="dcm-card"><div className="k">RIDES PER SHIFT</div><div className="v">{weekdayBlocks ? ridesPerBlock.toFixed(1) : '—'}<small> of 3</small></div></div>
        <div className="dcm-card"><div className="k">SHIFTS THIS WEEK</div><div className="v">{data.shifts.length}</div></div>
        <div className="dcm-card"><div className="k">DAYS OVER {money.maxDayHours} H</div><div className={`v${daysOver ? ' dcm-red' : ''}`}>{daysOver}</div></div>
        <div className="dcm-card"><div className="k">NO DAY OFF</div><div className={`v${noDayOff ? ' dcm-red' : ''}`}>{noDayOff}</div></div>
      </div>

      <div className="dcm-tool">
        <div>
          <div className="dcm-h2">Shifts for the week of {dayLabel(W)} – {dayLabel(addDays(W, 6))}</div>
          <div className="dcm-help">Mon–Fri: tap <b>M</b> morning · <b>A</b> afternoon · <b>E</b> evening. Sat–Sun: tap 6–14 · 14–22 · 16–24 · Off, or tap the time to set your own on the timeline; inside it the driver gets on-demand and schedule rides. A change counts for this week and the weeks after it, until a later week has its own shifts. Use the arrows or the calendar at the top to pick another week. A driver with no shifts entered works at any time.</div>
        </div>
        <span style={{ flex: 1 }} />
        {busy && <span className="dcm-help">Saving…</span>}
        <button className="dcm-btn" disabled={busy} onClick={replan} title="Run the planner for the next days now">Re-plan now</button>
      </div>
      {data.weeksMissing && <div className="dcm-note red"><b>One step is missing:</b> run the database file <b>16_dcm_weeks.sql</b> in Supabase. Shifts per week need it.</div>}
      {msg && <div className={`dcm-note${msg.bad ? ' red' : ''}`} onClick={() => setMsg(null)}>{msg.text}</div>}
      {!data.weekendRanges && !data.sqlMissing && <div className="dcm-note red"><b>One step is missing:</b> run the database file <b>17_dcm_weekend.sql</b> in Supabase. Saturday and Sunday time ranges need it.</div>}
      {!v2 && <div className="dcm-note red">The old planner is running (emergency setting <b>planner_version = 1</b>). Shifts are not used until it is set back to 2.</div>}

      <div className="dcm-wrap">
        <table className="dcm-tbl big">
          <thead><tr>
            <th>DRIVER</th>
            {WEEK.map((wd, i) => <th key={wd} className={`c${wd === 0 || wd === 6 ? ' dcm-we' : ''}`}>{DAY_SHORT[wd].toUpperCase()} {dateOf(i)}</th>)}
            <th>WEEK</th><th className="c">SWAPS M↔E</th><th style={{ textAlign: 'left' }} title="Sets Monday to Friday in one go">QUICK SET</th>
          </tr></thead>
          <tbody>
            {per.map(p => (
              <tr key={p.d.id}>
                <td className="name">{p.d.name}
                  {p.from === W ? <span className="dcm-pill ok">set for this week</span>
                    : p.from ? <span className="dcm-pill">same as week of {dayLabel(p.from)}</span>
                    : <span className="dcm-pill warn">not entered · any shift</span>}
                </td>
                {WEEK.map((wd, i) => (wd === 0 || wd === 6) ? (
                  <td key={wd} className="c dcm-we">
                    <button className={`dcm-rng${p.byDay[i].includes('W') ? '' : ' off'}`} disabled={busy}
                      onClick={() => { const r = p.ranges[i] ?? [0, 24 * 60]; setEdit({ driverId: p.d.id, name: p.d.name, weekday: wd, from: r[0], to: r[1], both: false }) }}>
                      {!p.byDay[i].includes('W') ? 'Off' : p.ranges[i] ? rangeLabel(p.ranges[i]!) : 'All day'}
                    </button>
                    <div className="dcm-hrs">{p.hours[i] ? `${h(p.hours[i])} h` : '—'}</div>
                    <div className="dcm-wq">
                      {QUICK_RANGES.map(r => {
                        const on = p.byDay[i].includes('W') && p.ranges[i]?.[0] === r[0] && p.ranges[i]?.[1] === r[1]
                        return <button key={r.join()} className={on ? 'on' : ''} disabled={busy || on} onClick={() => saveRange(p.d.id, [wd], r)}>{short(r)}</button>
                      })}
                      <button className="x" disabled={busy || !p.byDay[i].includes('W')} onClick={() => saveRange(p.d.id, [wd], null)}>Off</button>
                    </div>
                  </td>
                ) : (
                  <td key={wd} className="c">
                    {(['M', 'A', 'E'] as Shift[]).map(s => {
                      const on = p.byDay[i].includes(s)
                      return <button key={s} className={`dcm-tog${on ? ' on' : ''}`} disabled={busy} title={`${SHIFT_NAME[s]} · ${h(SHIFT_WINDOW[s].hours)} h`} onClick={() => toggle(p.d.id, wd, s, on)}>{s}</button>
                    })}
                    <div className={`dcm-hrs${p.hours[i] > money.maxDayHours ? ' dcm-red' : ''}`}>{p.hours[i] ? `${h(p.hours[i])} h${p.hours[i] > money.maxDayHours ? ` · over ${money.maxDayHours}` : ''}` : '—'}</div>
                  </td>
                ))}
                <td style={{ fontWeight: 700 }}>{h(p.week)} h{p.noDayOff && <div className="dcm-red" style={{ fontSize: 11 }}>no day off</div>}</td>
                <td className="c"><input type="checkbox" checked={p.d.swapsWeekly} disabled={busy} onChange={e => swaps(p.d.id, e.target.checked)} /></td>
                <td style={{ textAlign: 'left' }}>
                  <select value="" disabled={busy} onChange={e => { const x = QUICK[Number(e.target.value)]; if (x) void quick(p.d.id, x) }}>
                    <option value="">Set…</option>
                    {QUICK.map((x, i) => <option key={x.label} value={i}>{x.label}</option>)}
                  </select>
                </td>
              </tr>
            ))}
            {!per.length && <tr><td colSpan={11} className="c" style={{ color: '#94a3b8' }}>No active drivers.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="dcm-sec">COVER BY DAY</div>
      <div className="dcm-sub">Drivers on each shift ÷ the busiest slot of that shift this week. Red = more rides in one slot than drivers on the shift.</div>
      <div className="dcm-wrap">
        <table className="dcm-tbl big">
          <thead><tr><th>SHIFT</th>{WD.map((wd, i) => <th key={wd} className="c">{DAY_SHORT[wd].toUpperCase()} {dateOf(i)}</th>)}</tr></thead>
          <tbody>
            {(['M', 'A', 'E'] as Shift[]).map((s, si) => (
              <tr key={s}><td className="name">{SHIFT_NAME[s]}</td>{WD.map((wd, di) => { const c = cover[di][si]; return <td key={wd} className={`c${c.short ? ' red' : ''}`}>{c.on} / {c.busiest}</td> })}</tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="dcm-sec">DAYS OFF</div>
      <div className="dcm-sub">A driver on a day off gets no rides and no offers that day (holiday, sick). His shifts stay as they are.</div>
      <div className="dcm-tool" style={{ borderBottom: 0, paddingTop: 0 }}>
        <select value={off.driver} onChange={e => setOff({ ...off, driver: e.target.value })}>
          <option value="">Driver…</option>
          {drivers.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <input type="date" value={off.from} onChange={e => setOff({ ...off, from: e.target.value, to: e.target.value > off.to ? e.target.value : off.to })} />
        <span className="dcm-help">to</span>
        <input type="date" value={off.to} min={off.from} onChange={e => setOff({ ...off, to: e.target.value })} />
        <input type="text" placeholder="note (holiday, sick…)" value={off.note} onChange={e => setOff({ ...off, note: e.target.value })} style={{ width: 220 }} />
        <button className="dcm-btn" disabled={busy || !off.driver || !off.from || !off.to || off.to < off.from}
          onClick={() => run(() => supabase.from('driver_days_off').insert({ driver_id: off.driver, date_from: off.from, date_to: off.to, note: off.note.trim() || null }), 'Day off saved.')}>Add day off</button>
      </div>
      <div className="dcm-wrap">
        <table className="dcm-tbl big">
          <thead><tr><th>DRIVER</th><th style={{ textAlign: 'left' }}>WHEN</th><th style={{ textAlign: 'left' }}>NOTE</th><th /></tr></thead>
          <tbody>
            {data.daysOff.filter(o => o.weekday != null || (o.date_to ?? '') >= todayYmd()).map(o => (
              <tr key={o.id}>
                <td className="name">{data.drivers.find(d => d.id === o.driver_id)?.name ?? 'driver'}</td>
                <td style={{ textAlign: 'left' }}>{o.weekday != null ? `every ${DAY_SHORT[o.weekday]}` : o.date_from === o.date_to ? dayLabel(o.date_from!) : `${dayLabel(o.date_from!)} – ${dayLabel(o.date_to!)}`}</td>
                <td style={{ textAlign: 'left' }}>{o.note ?? ''}</td>
                <td><button className="dcm-btn sm" disabled={busy} onClick={() => run(() => supabase.from('driver_days_off').delete().eq('id', o.id))}>Remove</button></td>
              </tr>
            ))}
            {!data.daysOff.some(o => o.weekday != null || (o.date_to ?? '') >= todayYmd()) && <tr><td colSpan={4} className="c" style={{ color: '#94a3b8' }}>No days off coming up.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="dcm-sec">DRY RUN</div>
      <div className="dcm-sub">To see what the planner would do before it does it: start the dry run · press <b>Re-plan now</b> and read the numbers · end the dry run · press Re-plan now again. Do it in one sitting: during a dry run the planner assigns nobody.</div>
      <div className="dcm-wrap">
        <table className="dcm-tbl big">
          <tbody>
            <tr>
              <td style={{ textAlign: 'left' }}><b>Dry run</b> — {dry ? 'on: the planner only says what it would do, it changes nothing' : 'off: the planner assigns drivers'}</td>
              <td><button className="dcm-btn" disabled={busy} onClick={() => setting('plan_enabled', dry ? 'on' : 'off', dry ? 'End the dry run? The planner will assign drivers again.' : 'Start a dry run? The planner stops assigning drivers until you end it.')}>{dry ? 'End dry run' : 'Start dry run'}</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      {edit && (() => {
        const other = edit.weekday === 6 ? 0 : 6
        const ok = edit.to > edit.from
        return (
          <div className="dcm-modal" onClick={() => setEdit(null)}>
            <div className="box" style={{ width: 520 }} onClick={e => e.stopPropagation()}>
              <h3>{edit.name} · {DAY_NAME[edit.weekday]}</h3>
              <div className="dcm-tlv">{hm(edit.from)} – {hm(edit.to)}</div>
              <div className="dcm-help" style={{ marginBottom: 14 }}>{h((edit.to - edit.from) / 60)} h</div>
              <div className="dcm-tlhit" onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
                <div className="dcm-tlbar">
                  <div className="band" style={{ left: `${(edit.from / 1440) * 100}%`, width: `${((edit.to - edit.from) / 1440) * 100}%` }} />
                  <div className="hd" style={{ left: `${(edit.from / 1440) * 100}%` }} />
                  <div className="hd" style={{ left: `${(edit.to / 1440) * 100}%` }} />
                </div>
              </div>
              <div className="dcm-tlax">{Array.from({ length: 13 }, (_, k) => <span key={k}>{String(k * 2).padStart(2, '0')}</span>)}</div>
              <div className="dcm-help" style={{ margin: '8px 0 14px' }}>Drag an end, or tap any hour on the bar → the nearer end jumps there. Every 30 min.</div>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontWeight: 600, marginBottom: 14 }}>
                <input type="checkbox" checked={edit.both} onChange={e => setEdit({ ...edit, both: e.target.checked })} /> Same on {DAY_NAME[other]}
              </label>
              {!ok && <div className="dcm-red" style={{ marginBottom: 10 }}>"To" must be after "From".</div>}
              <div className="act" style={{ justifyContent: 'space-between' }}>
                <button className="dcm-btn d" disabled={busy} onClick={() => { const e2 = edit; setEdit(null); void saveRange(e2.driverId, e2.both ? [e2.weekday, other] : [e2.weekday], null) }}>Off</button>
                <span style={{ display: 'flex', gap: 8 }}>
                  <button className="dcm-btn" onClick={() => setEdit(null)}>Cancel</button>
                  <button className="dcm-btn p" disabled={busy || !ok} onClick={() => { const e2 = edit; setEdit(null); void saveRange(e2.driverId, e2.both ? [e2.weekday, other] : [e2.weekday], [e2.from, e2.to]) }}>Save</button>
                </span>
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
