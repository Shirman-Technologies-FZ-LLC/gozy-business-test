// ============================================================
// GOZY — DCM CUSTOMER SLOTS: give a customer a slot, or change it, without waiting for WhatsApp
// File: gozy-ops/src/components/dcm/CustomerSlots.tsx   (NEW, 13 Nov 2026)
//
// The Board turned round: rows = customers, columns = the 9 slots, a box shows the DRIVER.
//   tap an empty box        the customer gets that slot — at once, no question
//                           (morning = Home → Office · afternoon / evening = Office → Home)
//   tap / drag in a block   where he already has a ride → the ride moves to that slot
//   Remove slot (right)     the ride is taken out
// "Mon–Fri this week" or "only this day" is chosen once on the right and stays.
// New rides have no driver: the planner, or ops on the Board, gives them one.
// Everything goes through the ops API (/slots/…). The WhatsApp flow is not touched: a ride made
// here sends the customer nothing. Only a ride that comes from a WhatsApp plan is moved / removed
// the way the Board does it (the customer is told) — and only that case asks first.
// ============================================================

import { useEffect, useMemo, useRef, useState } from 'react'
import { SLOT_TIMES, SHIFT_NAME, dubaiTime, hhmm, type Shift } from '../../lib/dcmRules'
import { columnOf, shiftOfColumn, LEVEL_COLOR, type DayView } from '../../lib/dcmView'
import { opsPost } from '../../lib/opsApi'
import { DAY_NAME, DAY_SHORT, dayLabel, todayYmd, type DcmData, type DcmRide } from '../../hooks/useDcmData'

interface Customer { id: string; name: string; home: string | null; office: string | null; hasPlan: boolean; listed: boolean }
interface SlotDay { day: string; did: 'created' | 'moved' | 'same' | 'removed' | 'skipped'; ride?: string; from?: string; told?: boolean; why?: string }
interface Confirm { title: string; lines: string[]; go: string; run: () => Promise<void> }
interface LastChange { title: string; lines: string[]; undo: (() => Promise<void>) | null; undoNote?: string }
type Scope = 'week' | 'day'
type Filter = 'all' | 'none' | 'nodriver'

let keptScope: Scope = 'week'                      // stays while the Command Center is open, also across the DCM pages

export default function CustomerSlots({ data, views, onOpenBoard }: { data: DcmData; views: DayView[]; onOpenBoard: (day: string, rideId: string) => void }) {
  const weekdays = useMemo(() => views.filter(v => !v.weekend), [views])
  const [day, setDay] = useState<string>(() => (weekdays.some(v => v.ymd === todayYmd()) ? todayYmd() : weekdays[0]?.ymd ?? data.days[0]))
  const [scope, setScopeState] = useState<Scope>(keptScope)
  const [list, setList] = useState<Customer[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [find, setFind] = useState('')
  const [sel, setSel] = useState<{ customer: string; ride: string | null } | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState<{ text: string; bad: boolean } | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [last, setLast] = useState<LastChange | null>(null)
  const drag = useRef<string | null>(null)

  const setScope = (s: Scope) => { keptScope = s; setScopeState(s) }
  const say = (text: string, bad = false) => setToast({ text, bad })
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 5000); return () => clearTimeout(t) }, [toast])
  useEffect(() => { if (!weekdays.some(v => v.ymd === day)) { setDay(weekdays.some(v => v.ymd === todayYmd()) ? todayYmd() : weekdays[0]?.ymd ?? data.days[0]); setSel(null); setLast(null) } }, [weekdays, day])   // eslint-disable-line react-hooks/exhaustive-deps

  const loadList = async (): Promise<void> => {
    const a = await opsPost('/slots/customers')
    if (!a.ok) { setListError(/404/.test(a.error ?? '') ? 'This page needs the new backend. Push it first (VS Code), then reload.' : a.error ?? 'customers not loaded'); return }
    setListError(null)
    setList(((a.customers as any[]) ?? []).map((c): Customer => ({ id: String(c.id), name: String(c.name ?? ''), home: c.home ?? null, office: c.office ?? null, hasPlan: !!c.has_plan, listed: true })))
  }
  useEffect(() => { void loadList() }, [])

  const v = weekdays.find(x => x.ymd === day) ?? weekdays[0]
  const driverName = (id: string | null) => (id ? data.drivers.find(d => d.id === id)?.name ?? 'driver' : 'No driver')
  /** For the small box: the whole name when it is short, else first name + initial ("Shafiq U."). The full name is in the tooltip. */
  const shortName = (id: string | null): string => {
    const n = driverName(id); if (!id || n.length <= 9) return n
    const w = n.split(/\s+/).filter(Boolean); return w.length > 1 ? `${w[0]} ${w[1][0]}.` : n
  }
  const lvl = (r: DcmRide): string => (!r.driverId ? 'red' : v?.verdict.rides.get(r.id)?.level ?? 'green')
  const dayRides = useMemo(() => (v ? v.rides.filter(r => r.commute && columnOf(r) >= 0) : []), [v])

  // rows: the customers the server lists (active) + anyone else who has a commute ride this week
  const customers = useMemo(() => {
    const out = new Map<string, Customer>((list ?? []).map(c => [c.id, c]))
    for (const r of data.rides) if (r.commute && !out.has(r.subscriberId)) out.set(r.subscriberId, { id: r.subscriberId, name: r.customer, home: null, office: null, hasPlan: true, listed: false })
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [list, data.rides])
  const ridesOf = (id: string) => dayRides.filter(r => r.subscriberId === id)
  const noSlot = customers.filter(c => !ridesOf(c.id).length).length
  const noDriver = customers.filter(c => ridesOf(c.id).some(r => !r.driverId)).length
  const shown = customers.filter(c => {
    if (find.trim() && !c.name.toLowerCase().includes(find.trim().toLowerCase())) return false
    if (filter === 'none') return !ridesOf(c.id).length
    if (filter === 'nodriver') return ridesOf(c.id).some(r => !r.driverId)
    return true
  })

  /** The days a tap counts for: Mon–Fri of the week on screen, or only the day on screen. */
  const daysFor = (): string[] => (scope === 'week' ? weekdays.map(x => x.ymd) : [day])
  const scopeWords = (days: string[]): string => (days.length > 1 ? 'Mon–Fri' : dayLabel(days[0]))
  const planRidesIn = (c: Customer, block: Shift, days: string[]): DcmRide[] =>
    data.rides.filter(r => r.commute && r.subscriberId === c.id && r.shift === block && days.includes(r.ymd) && r.open && !String(r.groupRef ?? '').toUpperCase().startsWith('RSX'))

  // ── the three actions ──
  const run = async (fn: () => Promise<void>): Promise<void> => { setBusy(true); try { await fn() } finally { await data.reload(); setBusy(false) } }
  const assign = (c: Customer, slot: string, days: string[]): Promise<void> => run(async () => {
    const a = await opsPost('/slots/assign', { customer: c.id, days, slot })
    const d = (a.days as SlotDay[] | undefined) ?? []
    if (!a.ok) { say(a.error ?? 'not done', true); return }
    const created = d.filter(x => x.did === 'created'), moved = d.filter(x => x.did === 'moved'), skipped = d.filter(x => x.did === 'skipped')
    const lines: string[] = []
    if (created.length) lines.push(`${created.length} new ride${created.length === 1 ? '' : 's'}, ${scopeWords(created.map(x => x.day))} · no driver yet`)
    if (moved.length) lines.push(`${moved.length} ride${moved.length === 1 ? '' : 's'} moved from ${[...new Set(moved.map(x => x.from))].join(', ')}${moved.some(x => x.told) ? ' · the customer was told' : ''}`)
    if (skipped.length) lines.push(`${skipped.length} day${skipped.length === 1 ? '' : 's'} not done: ${[...new Set(skipped.map(x => x.why))].join(' · ')}`)
    if (!created.length && !moved.length) lines.push('already there — nothing changed')
    const block = shiftOfColumn(SLOT_TIMES.indexOf(slot))
    const undoIt = (): Promise<void> => run(async () => {
      if (created.length) await opsPost('/slots/remove', { customer: c.id, days: created.map(x => x.day), block })
      for (const from of new Set(moved.map(x => x.from!))) await opsPost('/slots/assign', { customer: c.id, days: moved.filter(x => x.from === from).map(x => x.day), slot: from })
      setLast(null); say('Undone.')
    })
    setLast({ title: `${c.name} · ${slot}`, lines, undo: created.length || moved.length ? undoIt : null, undoNote: moved.some(x => x.told) ? 'the customer gets another WhatsApp' : undefined })
    say(`${c.name} · ${slot} ${created.length && !moved.length ? 'set' : moved.length ? 'changed' : 'unchanged'}${created.length + moved.length ? ` for ${scopeWords([...created, ...moved].map(x => x.day))}` : ''}`)
  })
  const remove = (c: Customer, block: Shift, days: string[]): Promise<void> => run(async () => {
    const a = await opsPost('/slots/remove', { customer: c.id, days, block })
    const d = ((a.days as SlotDay[] | undefined) ?? []).filter(x => x.did === 'removed')
    if (!a.ok) { say(a.error ?? 'not done', true); return }
    if (!d.length) { say('No ride there to remove.'); return }
    const back = d.filter(x => !x.told)                                  // rides made here can be put back
    const putBack = (): Promise<void> => run(async () => {
      for (const from of new Set(back.map(x => x.from!))) await opsPost('/slots/assign', { customer: c.id, days: back.filter(x => x.from === from).map(x => x.day), slot: from })
      setLast(null); say('Put back — the rides have no driver yet.')
    })
    setLast({ title: `${c.name} · ${SHIFT_NAME[block].toLowerCase()} slot removed`, lines: [`${d.length} ride${d.length === 1 ? '' : 's'} removed, ${scopeWords(d.map(x => x.day))}${d.some(x => x.told) ? ' · the customer was told' : ''}`], undo: back.length ? putBack : null, undoNote: back.length ? 'the rides come back without a driver' : undefined })
    setSel(s => (s ? { customer: s.customer, ride: null } : s))
    say(`${d.length} ride${d.length === 1 ? '' : 's'} removed.`)
  })

  /** A tap (or a drop) on a box of this customer. */
  const tapCell = (c: Customer, col: number): void => {
    if (busy) return
    const slot = SLOT_TIMES[col], block = shiftOfColumn(col), days = daysFor()
    if (dubaiTime(days[days.length - 1], slot) <= Date.now()) { say('That slot is already in the past.', true); return }
    const fromPlan = planRidesIn(c, block, days).filter(r => hhmm(r.at) !== slot)
    if (fromPlan.length) {                                               // the only case that asks: a WhatsApp-plan ride moves → the customer is told
      setConfirm({
        title: `Move ${c.name} to ${slot}?`, go: 'Move',
        lines: [`${fromPlan.length} ride${fromPlan.length === 1 ? '' : 's'} from his WhatsApp plan move${fromPlan.length === 1 ? 's' : ''} to ${slot} (${scopeWords(fromPlan.map(r => r.ymd))}).`,
          `${c.name.split(' ')[0]} gets a WhatsApp with the new time for each ride — the same as moving it on the Board.`],
        run: () => assign(c, slot, days),
      })
      return
    }
    const has = data.rides.some(r => r.commute && r.subscriberId === c.id && r.shift === block && days.includes(r.ymd) && r.open)
    if (!has && c.hasPlan) { say(`${c.name} has a WhatsApp plan — his new rides come from his plan.`, true); return }
    if (!has && c.listed && (!c.home || !c.office)) { say(`${c.name} has no ${!c.home ? 'Home' : 'Office'} saved — a slot needs both.`, true); return }
    void assign(c, slot, days)
  }
  const askRemove = (c: Customer, r: DcmRide): void => {
    const days = daysFor(), fromPlan = planRidesIn(c, r.shift, days)
    if (!fromPlan.length) { void remove(c, r.shift, days); return }
    setConfirm({
      title: `Remove ${c.name}'s ${SHIFT_NAME[r.shift].toLowerCase()} ride?`, go: 'Remove',
      lines: [`${fromPlan.length} ride${fromPlan.length === 1 ? '' : 's'} from his WhatsApp plan ${fromPlan.length === 1 ? 'is' : 'are'} cancelled (${scopeWords(fromPlan.map(x => x.ymd))}), free of charge.`,
        `${c.name.split(' ')[0]} gets a WhatsApp for each one. This cannot be undone here.`],
      run: () => remove(c, r.shift, days),
    })
  }
  const dropOn = (c: Customer, col: number): void => {
    const id = drag.current; drag.current = null; setOver(null)
    const r = id ? dayRides.find(x => x.id === id) : null
    if (!r) return
    if (r.subscriberId !== c.id) { say("Drag inside the customer's own row.", true); return }
    if (shiftOfColumn(col) !== r.shift) { say(`${SHIFT_NAME[r.shift]} rides can only move to a ${SHIFT_NAME[r.shift].toLowerCase()} slot.`, true); return }
    if (col === columnOf(r)) return
    tapCell(c, col)
  }

  const selCustomer = sel ? customers.find(c => c.id === sel.customer) ?? null : null
  const selRide = sel?.ride ? dayRides.find(r => r.id === sel.ride) ?? null : null
  const ridesIn = (col: number): number => dayRides.filter(r => columnOf(r) === col).length

  return (
    <div>
      <div className="dcm-tool">
        <div className="dcm-days">
          {weekdays.map(x => (
            <button key={x.ymd} className={x.ymd === day ? 'on' : ''} onClick={() => { setDay(x.ymd); setSel(null) }} title={dayLabel(x.ymd)}>
              <i style={{ background: LEVEL_COLOR[x.worst] }} />{DAY_SHORT[x.dow]} {Number(x.ymd.slice(8))}
            </button>
          ))}
        </div>
        <input type="text" placeholder="Find a customer…" value={find} onChange={e => setFind(e.target.value)} style={{ width: 200 }} />
        <div className="dcm-seg">
          <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>All {customers.length}</button>
          <button className={filter === 'none' ? 'on' : ''} onClick={() => setFilter('none')}>No slot yet {noSlot}</button>
          <button className={filter === 'nodriver' ? 'on' : ''} onClick={() => setFilter('nodriver')}>No driver {noDriver}</button>
        </div>
        <span style={{ flex: 1 }} />
        {busy && <span className="dcm-help" style={{ margin: 0 }}>Working…</span>}
      </div>
      <div className="dcm-sub" style={{ paddingBottom: 8 }}>Tap an empty box → the customer gets that slot at once. The box shows his driver; tap or drag inside the same block to change the slot. Red "No driver" = waiting for the planner or the Board.</div>
      {listError && <div className="dcm-note red" style={{ marginTop: 0 }}>{listError}</div>}

      <div className="dcm-work cs-work">
        <div className="dcm-board cs-board">
          <div className="cs-g">
            <div className="cs-band corner" style={{ textAlign: 'left', paddingLeft: 12 }}>CUSTOMER</div>
            <div className="cs-band" style={{ gridColumn: 'span 3' }}>MORNING<small>home → office</small></div>
            <div className="cs-band" style={{ gridColumn: 'span 3' }}>AFTERNOON<small>office → home</small></div>
            <div className="cs-band" style={{ gridColumn: 'span 3' }}>EVENING<small>office → home</small></div>
            <div className="cs-sh corner" />
            {SLOT_TIMES.map((s, i) => { const n = ridesIn(i); return <div key={s} className={`cs-sh${i % 3 === 0 && i ? ' edge' : ''}`}><b>{s}</b><span>{n} ride{n === 1 ? '' : 's'}</span></div> })}

            {shown.map(c => {
              const mine = ridesOf(c.id)
              return [
                <div key={c.id} className={`cs-name${sel?.customer === c.id ? ' sel' : ''}`} onClick={() => setSel({ customer: c.id, ride: null })} title={c.name}>
                  <b>{c.name}</b>
                  {c.hasPlan && <span className="dcm-tag" style={{ marginLeft: 6 }} title="He has a WhatsApp plan: his rides come from it">WhatsApp</span>}
                  {!mine.length && <span className="cs-none">no slot yet</span>}
                  <small>{c.home || c.office ? `${c.home ?? 'no Home saved'} → ${c.office ?? 'no Office saved'}` : c.listed ? 'no Home / Office saved' : ' '}</small>
                </div>,
                ...SLOT_TIMES.map((slot, col) => {
                  const here = mine.filter(r => columnOf(r) === col)
                  const key = `${c.id}-${col}`
                  const past = dubaiTime(day, slot) <= Date.now()
                  return (
                    <div key={key} className={`cs-cell${col % 3 === 0 && col ? ' edge' : ''}${over === key ? ' over' : ''}${past ? ' past' : ''}`}
                      title={here.length ? undefined : `${c.name} · ${slot}`}
                      onDragOver={e => { if (drag.current) { e.preventDefault(); if (over !== key) setOver(key) } }}
                      onDragLeave={() => { if (over === key) setOver(null) }}
                      onDrop={e => { e.preventDefault(); dropOn(c, col) }}
                      onClick={() => { if (!here.length) tapCell(c, col) }}>
                      {here.map(r => (
                        <span key={r.id} className={`cs-chip ${lvl(r)}${r.movable ? '' : ' locked'}${sel?.ride === r.id ? ' sel' : ''}`}
                          title={[`${hhmm(r.at)} · ${r.fromName} → ${r.toName}`, driverName(r.driverId), ...(v?.verdict.rides.get(r.id)?.issues.map(i => i.text) ?? [])].join('\n')}
                          draggable={r.movable && !busy}
                          onDragStart={e => { drag.current = r.id; e.dataTransfer.setData('text/plain', r.id); e.dataTransfer.effectAllowed = 'move' }}
                          onDragEnd={() => { drag.current = null; setOver(null) }}
                          onClick={e => { e.stopPropagation(); setSel(sel?.ride === r.id ? { customer: c.id, ride: null } : { customer: c.id, ride: r.id }) }}>
                          {shortName(r.driverId)}
                        </span>
                      ))}
                    </div>
                  )
                }),
              ]
            })}
          </div>
          {!shown.length && <div className="dcm-empty" style={{ padding: 18 }}>{list == null && !listError ? 'Loading customers…' : 'No customer here.'}</div>}
        </div>

        <div className="dcm-side">
          <div className="dcm-ph">WHEN I TAP A BOX, SET THE SLOT FOR</div>
          <div className="dcm-pb">
            <div className="dcm-seg" style={{ width: 'fit-content' }}>
              <button className={scope === 'week' ? 'on' : ''} onClick={() => setScope('week')}>Mon–Fri this week</button>
              <button className={scope === 'day' ? 'on' : ''} onClick={() => setScope('day')}>Only {DAY_SHORT[v?.dow ?? 1]} {Number(day.slice(8))}</button>
            </div>
            <div className="dcm-empty" style={{ marginTop: 8, fontSize: 12.5 }}>Stays as you set it. Also used when you change or remove a slot.</div>
          </div>

          <div className="dcm-ph">SELECTED</div>
          <div className="dcm-pb">
            {!selCustomer ? <div className="dcm-empty">Tap a customer or a driver box to see it here.</div> : (
              <>
                <div className="who" style={{ fontSize: 17 }}>{selCustomer.name}</div>
                <div className="dcm-row"><span>Home</span><span>{selCustomer.home ?? '—'}</span></div>
                <div className="dcm-row"><span>Office</span><span>{selCustomer.office ?? '—'}</span></div>
                {(['M', 'A', 'E'] as Shift[]).map(b => {
                  const rs = ridesOf(selCustomer.id).filter(r => r.shift === b)
                  if (!rs.length && b === 'A') return null
                  return (
                    <div className="dcm-row" key={b}><span>{b === 'M' ? 'Morning' : b === 'A' ? 'Afternoon' : 'Evening'}</span>
                      <span>{rs.length ? rs.map(r => <span key={r.id}>{hhmm(r.at)} · <span className={r.driverId ? '' : 'dcm-red'}>{driverName(r.driverId)}</span> </span>) : <span style={{ color: '#94a3b8', fontWeight: 400 }}>no slot yet</span>}</span>
                    </div>
                  )
                })}
                {selRide && <div className="dcm-row"><span>Ride</span><span>{selRide.ref || '—'} · {DAY_NAME[v?.dow ?? 1]} {hhmm(selRide.at)} · {selRide.status}</span></div>}
                {selRide && (v?.verdict.rides.get(selRide.id)?.issues.length ?? 0) > 0 && (
                  <ul className="dcm-iss">{v!.verdict.rides.get(selRide.id)!.issues.map((i, k) => <li key={k} className={i.level}>{i.text}</li>)}</ul>
                )}
                {selRide && (
                  <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
                    <button className="dcm-btn sm" onClick={() => onOpenBoard(day, selRide.id)}>Open on Board</button>
                    {selRide.movable && <button className="dcm-btn sm d" disabled={busy} onClick={() => askRemove(selCustomer, selRide)}>Remove slot{scope === 'week' ? ' (Mon–Fri)' : ''}</button>}
                  </div>
                )}
                {!selRide && <div className="dcm-empty" style={{ marginTop: 6 }}>Tap his driver box to open the ride or remove the slot.</div>}
              </>
            )}
          </div>

          <div className="dcm-ph">LAST CHANGE</div>
          <div className="dcm-pb">
            {!last ? <div className="dcm-empty">Nothing changed yet.</div> : (
              <>
                <div style={{ fontWeight: 800 }}>{last.title}</div>
                {last.lines.map((l, i) => <div key={i}>{l}</div>)}
                {last.undo && (
                  <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <button className="dcm-btn sm" disabled={busy} onClick={() => { void last.undo!() }}>Undo</button>
                    {last.undoNote && <span style={{ color: '#94a3b8', fontSize: 12.5 }}>Undo: {last.undoNote}</span>}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {confirm && (
        <div className="dcm-modal" onClick={() => !busy && setConfirm(null)}>
          <div className="box" onClick={e => e.stopPropagation()}>
            <h3>{confirm.title}</h3>
            <ul>{confirm.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
            <div className="act">
              <button className="dcm-btn" onClick={() => setConfirm(null)}>Cancel</button>
              <button className="dcm-btn p" onClick={() => { const c = confirm; setConfirm(null); void c.run() }}>{confirm.go}</button>
            </div>
          </div>
        </div>
      )}
      {toast && <div className={`dcm-toast${toast.bad ? ' bad' : ''}`} onClick={() => setToast(null)}>{toast.text}</div>}
    </div>
  )
}
