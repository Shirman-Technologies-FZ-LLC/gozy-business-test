// ============================================================
// GOZY — DCM BOARD: every ride of a day on a driver × slot grid; ops fix by dragging
// File: gozy-ops/src/components/dcm/Board.tsx   (12 Nov 2026 — big layout)
// 23 Nov 2026: ride not movable = class "locked" (was "fixed", which is also Tailwind's position:fixed → the card floated)
//
// Colours come from lib/dcmRules.ts (the planner's own rules). Every change goes
// through the ops API (lib/opsApi.ts): the backend tells the drivers and writes the log.
//   strip → cell            other driver and / or other slot of the same block (pinned)
//   strip → Unassigned      driver taken off, ride waits for ops
//   driver → driver         the two swap all their rides of the day
//   tap strip, tap cell     the same as dragging (phones, tablets)
// ============================================================

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  SLOT_TIMES, SHIFT_NAME, SHIFT_WINDOW, dubaiParts, dubaiTime, hhmm, hoursOfShifts, shiftOf, inRange, rangeLabel,
  type Level, type Shift,
} from '../../lib/dcmRules'
import { columnOf, shiftOfColumn, served, LEVEL_COLOR, type DayView } from '../../lib/dcmView'
import { rateCard, WEEKS_PER_MONTH, aed } from '../../lib/dcmMoney'
import { opsPost } from '../../lib/opsApi'
import { DAY_NAME, DAY_SHORT, dayLabel, facesOf, shiftsOn, todayYmd, weekendRangeOn, type DcmData, type DcmRide } from '../../hooks/useDcmData'

type View = 'board' | 'timeline' | 'cx'
interface Confirm { title: string; lines: string[]; warn: string[]; go: string; run: () => Promise<void> }
interface Snap { armed: boolean; title: string; lines: string[]; undoNote?: string; day: string; version: number; totals: DayView['verdict']['totals']; level: Map<string, Level>; pay: Map<string, number>; count: Map<string, number>; undo: (() => Promise<string | null>) | null }
interface LastChange { title: string; lines: string[]; undoNote?: string; drivers: string[]; knock: Array<{ level: string; text: string }>; summary: string; undo: (() => Promise<string | null>) | null }

const shiftsLabel = (s: Shift[]): string => (['M', 'A', 'E', 'W'] as Shift[]).filter(x => s.includes(x)).map(x => SHIFT_NAME[x]).join(' + ')

export default function Board({ data, views, focus }: { data: DcmData; views: DayView[]; focus?: { day: string; ride: string } | null }) {
  const [day, setDay] = useState<string>(() => (focus && data.days.includes(focus.day) ? focus.day : data.days.includes(todayYmd()) ? todayYmd() : data.days[0]))
  const [view, setView] = useState<View>('board')
  const [selId, setSelId] = useState<string | null>(focus?.ride ?? null)
  const [over, setOver] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [busy, setBusy] = useState(false)
  const [pick, setPick] = useState<number[]>([])                  // slots chosen for the day numbers; none = All
  const [toast, setToast] = useState<{ text: string; bad: boolean } | null>(null)
  const [last, setLast] = useState<LastChange | null>(null)
  const drag = useRef<{ kind: 'ride' | 'driver'; id: string } | null>(null)
  const pending = useRef<Snap | null>(null)

  useEffect(() => { if (!data.days.includes(day)) { setDay(data.days.includes(todayYmd()) ? todayYmd() : data.days[0]); setSelId(null); setLast(null) } }, [data.days, day])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 5000); return () => clearTimeout(t) }, [toast])
  const say = (text: string, bad = false) => setToast({ text, bad })

  const v = views.find(x => x.ymd === day) ?? views[0]
  const faces = useMemo(() => facesOf(data.rides), [data.rides])
  const card = useMemo(() => rateCard(data.money), [data.money])
  const payOf = (s: Shift) => (card.find(c => c.shift === s)?.pilotTotal ?? 0) * WEEKS_PER_MONTH
  const name = (id: string | null | undefined) => (id ? data.drivers.find(d => d.id === id)?.name ?? 'driver' : 'nobody')
  const first = (n: string) => n.split(' ')[0]
  const entered = data.rostered                                       // drivers whose shifts are defined for this week (the others work in every block)
  const roster = (id: string): Shift[] => shiftsOn(data.shifts, id, v.dow)

  // rows: drivers working that day first, then the rest
  const rows = useMemo(() => {
    const has = new Set(v.rides.map(r => r.driverId).filter(Boolean) as string[])
    const key = (id: string) => (has.has(id) || roster(id).length > 0 || !entered.has(id) ? 0 : 1)
    return [...v.drivers].sort((a, b) => key(a.id) - key(b.id) || a.name.localeCompare(b.name))
  }, [v, data.shifts])   // eslint-disable-line react-hooks/exhaustive-deps
  const sel = selId ? v.rides.find(r => r.id === selId) ?? null : null
  const lvl = (r: DcmRide): Level => v.verdict.rides.get(r.id)?.level ?? 'green'

  // ── what changed (shown after every action) ──
  const snap = (title: string, lines: string[], undo: Snap['undo'], undoNote?: string): void => {
    const level = new Map<string, Level>(), pay = new Map<string, number>(), count = new Map<string, number>()
    for (const r of v.rides) {
      level.set(r.id, lvl(r))
      if (r.driverId) { count.set(r.driverId, (count.get(r.driverId) ?? 0) + 1); if (served(v, r)) pay.set(r.driverId, (pay.get(r.driverId) ?? 0) + payOf(r.shift)) }
    }
    pending.current = { armed: false, title, lines, undoNote, day, version: data.version, totals: v.verdict.totals, level, pay, count, undo }
  }
  useEffect(() => {
    const p = pending.current
    if (!p || !p.armed || p.version === data.version || p.day !== v.ymd) return      // armed = the action itself is done (a background refresh in between is not "the change")
    pending.current = null
    const count = new Map<string, number>(), pay = new Map<string, number>()
    for (const r of v.rides) if (r.driverId) { count.set(r.driverId, (count.get(r.driverId) ?? 0) + 1); if (served(v, r)) pay.set(r.driverId, (pay.get(r.driverId) ?? 0) + payOf(r.shift)) }
    const drivers: string[] = []
    for (const id of new Set([...p.count.keys(), ...count.keys()])) {
      const a = p.count.get(id) ?? 0, b = count.get(id) ?? 0
      if (a === b) continue
      const d = Math.round((pay.get(id) ?? 0) - (p.pay.get(id) ?? 0))
      drivers.push(`${name(id)}: ${a} → ${b} rides on ${DAY_NAME[v.dow]}s${d ? `, about ${d > 0 ? '+' : '−'}AED ${aed(Math.abs(d))} a month` : ''}`)
    }
    const knock: LastChange['knock'] = []
    for (const r of v.rides) {
      const was = p.level.get(r.id), now = lvl(r)
      if (!was || was === now) continue
      const why = v.verdict.rides.get(r.id)?.issues.filter(i => i.level !== 'info').map(i => i.text).join(' · ')
      knock.push({ level: now, text: now === 'green' ? `${r.customer} ${hhmm(r.at)} is fine again` : `${r.customer} ${hhmm(r.at)} turned ${now}${why ? `: ${why}` : ''}` })
    }
    const t = v.verdict.totals, o = p.totals
    setLast({ title: p.title, lines: p.lines, undoNote: p.undoNote, drivers, knock, undo: p.undo,
      summary: `green ${o.green} → ${t.green} · amber ${o.amber} → ${t.amber} · red ${o.red} → ${t.red} · empty driving ${o.emptyMin} → ${t.emptyMin} min` })
  }, [data.version])   // eslint-disable-line react-hooks/exhaustive-deps

  /** Run one or more ops calls, reload, report. */
  const act = async (calls: Array<() => Promise<{ ok: boolean; error?: string; message?: string }>>, done: string): Promise<string | null> => {
    setBusy(true)
    let err: string | null = null
    for (const c of calls) { const a = await c(); if (!a.ok) { err = a.error ?? 'not done'; break } }
    if (pending.current) pending.current.armed = true
    await data.reload()
    setBusy(false)
    if (err) { pending.current = null; say(err, true) } else say(done)
    return err
  }

  // ── move one ride ──
  const askMove = (r: DcmRide, driverId: string | null, col: number): void => {
    const curCol = columnOf(r)
    const sameDriver = (r.driverId ?? null) === driverId, sameCol = col === curCol || col < 0
    if (sameDriver && sameCol) return
    if (!r.movable) { say('This ride is under way, done or in the past — it cannot be moved.', true); return }
    if (!sameCol && shiftOfColumn(col) !== r.shift) { say(`${SHIFT_NAME[r.shift]} rides can only move to a ${SHIFT_NAME[r.shift].toLowerCase()} slot.`, true); return }
    const slot = sameCol ? hhmm(r.at) : SLOT_TIMES[col]
    const newAt = sameCol ? r.at : dubaiTime(day, slot)
    if (newAt <= Date.now()) { say('That slot is already in the past.', true); return }
    const lines: string[] = [], warn: string[] = []
    if (!sameCol) lines.push(`Pickup ${hhmm(r.at)} → ${slot}. ${first(r.customer)} gets a WhatsApp with the new time (this ride only).`)
    if (!sameDriver) lines.push(driverId
      ? `Driver ${name(r.driverId)} → ${name(driverId)}. ${r.driverId ? 'Both are' : 'He is'} told by push; ${first(name(driverId))} confirms it in the app.`
      : `${name(r.driverId)} is taken off and told. The ride waits in Unassigned — no offers go out until you place it.`)
    if (driverId) {
      if (!sameDriver) lines.push('The ride is pinned: the planner will not move it.')
      if (v.rides.some(x => x.id !== r.id && x.driverId === driverId && Math.abs(x.at - newAt) < data.rules.minGapMin * 60000)) warn.push(`${first(name(driverId))} already has a ride in this slot — both will turn red.`)
      if (v.drivers.find(d => d.id === driverId)?.off) warn.push(`${first(name(driverId))} is off that day.`)
      else if (entered.has(driverId) && !roster(driverId).includes(shiftOf(newAt))) warn.push(`${first(name(driverId))} is not on ${SHIFT_NAME[shiftOf(newAt)].toLowerCase()} that day.`)
      else if (entered.has(driverId) && !inRange(weekendRangeOn(data.shifts, driverId, v.dow), newAt)) warn.push(`${first(name(driverId))} works ${rangeLabel(weekendRangeOn(data.shifts, driverId, v.dow)!)} that day.`)
    }
    const prevDriver = r.driverId, prevAt = r.at, wasPinned = r.pinned, id = r.id
    const undo = async (): Promise<string | null> => {
      const calls: Array<() => Promise<{ ok: boolean; error?: string }>> = []
      if (prevAt !== newAt) calls.push(() => opsPost('/rides/time', { ride: id, pickup_at: new Date(prevAt).toISOString() }))
      if (!sameDriver) calls.push(() => (prevDriver ? opsPost('/rides/driver', { ride: id, driver_id: prevDriver }) : opsPost('/rides/hold', { ride: id })))
      if (!sameDriver && prevDriver && !wasPinned) calls.push(() => opsPost('/rides/unpin', { ride: id }))
      return act(calls, 'Undone.')
    }
    const impact: string[] = []
    if (!sameCol) impact.push(r.bookedAt != null && Math.abs(r.bookedAt - newAt) < 60000 ? 'back on the booked slot' : `pickup ${hhmm(r.at)} → ${slot}${r.bookedAt != null ? ` (booked ${hhmm(r.bookedAt)})` : ''} — the customer was told`)
    if (!sameDriver) impact.push(`driver ${name(r.driverId)} → ${driverId ? name(driverId) : 'Unassigned'}${r.mainDriverId && r.mainDriverId !== driverId ? ` (main driver: ${name(r.mainDriverId)})` : ''}`)
    setConfirm({
      title: `Move ${r.customer} · ${hhmm(r.at)}?`, lines, warn, go: 'Move',
      run: async () => {
        snap(`${r.customer} · ${hhmm(newAt)}`, impact, undo, [!sameCol ? 'the customer gets a second WhatsApp with the old time' : '', !sameDriver ? 'the drivers are told again' : ''].filter(Boolean).join(' · '))
        const calls: Array<() => Promise<{ ok: boolean; error?: string }>> = []
        if (!sameCol) calls.push(() => opsPost('/rides/time', { ride: id, pickup_at: `${day}T${slot}:00+04:00` }))
        if (!sameDriver) calls.push(() => (driverId ? opsPost('/rides/driver', { ride: id, driver_id: driverId }) : opsPost('/rides/hold', { ride: id })))
        await act(calls, 'Moved.')
      },
    })
  }

  // ── two drivers swap their day ──
  const askSwap = (a: string, b: string): void => {
    if (a === b) return
    const na = v.rides.filter(r => r.driverId === a && r.movable).length, nb = v.rides.filter(r => r.driverId === b && r.movable).length
    if (!na && !nb) { say('Neither driver has a ride that can still be moved that day.', true); return }
    const swap = () => opsPost('/rides/swap-day', { day, driver_a: a, driver_b: b })
    setConfirm({
      title: `Swap ${name(a)} and ${name(b)} on ${dayLabel(day)}?`, go: 'Swap', warn: [],
      lines: [`${name(a)}'s ${na} ride(s) go to ${first(name(b))}, and ${first(name(b))}'s ${nb} ride(s) go to ${first(name(a))}.`, 'Both are told by push and confirm in the app. All of these rides are pinned.'],
      run: async () => { snap(`Swap ${name(a)} ↔ ${name(b)}`, [`${na + nb} ride(s) swapped`], () => act([swap], 'Swapped back.'), 'both drivers are told again'); await act([swap], 'Swapped.') },
    })
  }

  const autoAssign = (): void => setConfirm({
    title: `Auto-assign ${dayLabel(day)}?`, go: 'Auto-assign', warn: [],
    lines: ['The planner places every ride that is not pinned and not confirmed by its driver.', 'Rides in Unassigned get a driver again if one fits. Drivers are told about the rides that move.'],
    run: async () => {
      snap(`Auto-assign ${dayLabel(day)}`, [], null)
      setBusy(true)
      const a = await opsPost('/plan/run', { day })
      if (pending.current) pending.current.armed = true
      await data.reload()
      setBusy(false)
      if (!a.ok) { pending.current = null; say(a.error ?? 'not done', true); return }
      const d = (a.days as Array<{ rides: number; changed: number; none: number; would?: number }> | undefined)?.[0]
      say(a.dry_run ? `Dry run is on: the planner would move ${d?.would ?? 0} ride(s); ${d?.none ?? 0} nobody can take. Nothing was changed.` : `${d?.changed ?? 0} ride(s) moved · ${d?.none ?? 0} nobody can take.`, !!a.dry_run)
    },
  })
  // the whole week on screen, Monday–Friday: one day after the other (today, and tomorrow after 17:00, are left to the live engine)
  const autoAssignWeek = (): void => {
    const now = Date.now(), dubai = new Date(now + 4 * 3600_000)
    const today = dubai.toISOString().slice(0, 10)
    const tomorrow = new Date(now + 4 * 3600_000 + 86400_000).toISOString().slice(0, 10)
    const ownedByEngine = (ymd: string) => ymd <= today || (ymd === tomorrow && dubai.getUTCHours() >= 17)
    const days = views.filter(x => !x.weekend).map(x => x.ymd)
    const todo = days.filter(d => !ownedByEngine(d)), left = days.filter(ownedByEngine)
    if (!todo.length) { say('Every weekday of this week is today or already past — move rides by hand.', true); return }
    setConfirm({
      title: `Auto-assign the week (${dayLabel(todo[0])}${todo.length > 1 ? ` – ${dayLabel(todo[todo.length - 1])}` : ''})?`, go: 'Auto-assign week', warn: [],
      lines: [`The planner places every ride that is not pinned and not confirmed by its driver, on ${todo.length} day${todo.length === 1 ? '' : 's'}: ${todo.map(d => DAY_SHORT[new Date(`${d}T12:00:00Z`).getUTCDay()]).join(', ')}.`,
        'Rides in Unassigned get a driver again if one fits. Drivers are told about the rides that move.',
        ...(left.length ? [`${left.map(d => DAY_SHORT[new Date(`${d}T12:00:00Z`).getUTCDay()]).join(', ')}: not re-planned (today, or tomorrow after 17:00) — move those rides by hand.`] : [])],
      run: async () => {
        snap('Auto-assign week', [], null)
        setBusy(true)
        let changed = 0, none = 0, would = 0, dry = false
        const failed: string[] = []
        for (const d of todo) {
          const a = await opsPost('/plan/run', { day: d })
          if (!a.ok) { failed.push(`${DAY_SHORT[new Date(`${d}T12:00:00Z`).getUTCDay()]}: ${a.error ?? 'not done'}`); continue }
          const r = (a.days as Array<{ changed: number; none: number; would?: number }> | undefined)?.[0]
          changed += r?.changed ?? 0; none += r?.none ?? 0; would += r?.would ?? 0; dry = dry || !!a.dry_run
        }
        if (pending.current) pending.current.armed = true
        await data.reload()
        setBusy(false)
        if (failed.length === todo.length) { pending.current = null; say(failed.join(' · '), true); return }
        say((dry ? `Dry run is on: the planner would move ${would} ride(s); ${none} nobody can take. Nothing was changed.` : `Week: ${changed} ride(s) moved · ${none} nobody can take.`) + (failed.length ? ` Not done: ${failed.join(' · ')}` : ''), dry || failed.length > 0)
      },
    })
  }
  const autopilot = String(data.settings['autopilot'] ?? 'on').trim().toLowerCase() !== 'off'
  const flipAutopilot = async (): Promise<void> => {
    setBusy(true)
    const a = await opsPost('/autopilot', { on: !autopilot })
    await data.reload()
    setBusy(false)
    say(a.ok ? (!autopilot ? 'Autopilot on — the planner places rides by itself.' : 'Autopilot off — only the buttons place rides.') : a.error ?? 'not done', !a.ok)
  }
  const unpinAll = (): void => setConfirm({
    title: `Unpin all rides on ${dayLabel(day)}?`, go: 'Unpin all', warn: [],
    lines: [`${v.rides.filter(r => r.pinned).length} pinned ride(s). After this the planner may move them again. Nobody is messaged.`],
    run: async () => { snap('Unpin all', [], null); await act([() => opsPost('/rides/unpin', { day })], 'Unpinned.') },
  })

  // ── drag and drop ──
  const dropOn = (driverId: string | null, col: number): void => {
    const d = drag.current; drag.current = null; setOver(null)
    if (!d || d.kind !== 'ride') return
    const r = v.rides.find(x => x.id === d.id); if (r) askMove(r, driverId, col)
  }
  const cellProps = (driverId: string | null, col: number) => {
    const key = `${driverId ?? 'un'}-${col}`
    return {
      onDragOver: (e: React.DragEvent) => { if (drag.current?.kind === 'ride') { e.preventDefault(); if (over !== key) setOver(key) } },
      onDragLeave: () => { if (over === key) setOver(null) },
      onDrop: (e: React.DragEvent) => { e.preventDefault(); dropOn(driverId, col) },
      onClick: () => { if (sel && sel.movable) askMove(sel, driverId, col) },
    }
  }
  const strip = (r: DcmRide) => {
    const verdict = v.verdict.rides.get(r.id)
    const end = verdict?.step ? hhmm(verdict.step.end) : ''
    const tip = [r.ref, ...(verdict?.issues.map(i => i.text) ?? [])].filter(Boolean).join('\n')
    return (
      <div key={r.id} className={`dcm-strip ${lvl(r)}${r.movable ? '' : ' locked'}${selId === r.id ? ' sel' : ''}`} title={tip}
        draggable={r.movable && !busy}
        onDragStart={e => { drag.current = { kind: 'ride', id: r.id }; e.dataTransfer.setData('text/plain', r.id); e.dataTransfer.effectAllowed = 'move' }}
        onDragEnd={() => { drag.current = null; setOver(null) }}
        onClick={e => { e.stopPropagation(); setSelId(selId === r.id ? null : r.id) }}>
        <div className="c">{r.customer}</div>
        <div className="h">{hhmm(r.at)}{end ? ` → ${end}` : ''}</div>
        <div className="t">{r.fromName} → {r.toName}</div>
        {(r.pinned || r.stops > 0 || !r.commute || r.done) && (
          <div className="g">
            {r.pinned && <span className="dcm-tag pin">PINNED</span>}
            {r.stops > 0 && <span className="dcm-tag">+ stop</span>}
            {!r.commute && <span className="dcm-tag">on-demand</span>}
            {r.done && <span className="dcm-tag">done</span>}
          </div>
        )}
      </div>
    )
  }

  const colLevel = (col: number): string => {
    let w: Level | 'none' = 'none'
    for (const r of v.rides) if (columnOf(r) === col) { const l = lvl(r); if (l === 'red') w = 'red'; else if (l === 'amber' && w !== 'red') w = 'amber'; else if (w === 'none') w = 'green' }
    return LEVEL_COLOR[w]
  }
  const t = v.verdict.totals
  // ── day numbers for the chosen slots (All = the whole day, as before) ──
  const picked = v.weekend ? [] : pick
  const inPick = picked.length ? v.rides.filter(r => picked.includes(columnOf(r))) : v.rides
  const pickLevel = (lv: Level): number => inPick.filter(r => v.verdict.rides.get(r.id)?.level === lv).length
  // RISK: has a driver, but red (he can't be there on time / can't do it) — the rest of red is Unassigned
  const risk = inPick.filter(r => r.driverId && v.verdict.rides.get(r.id)?.level === 'red').length
  const pt = picked.length ? {
    rides: inPick.length, green: pickLevel('green'), amber: pickLevel('amber'),
    unassigned: inPick.filter(r => !r.driverId).length,
    moved: inPick.filter(r => r.bookedAt != null && Math.abs(r.bookedAt - r.at) >= 60000).length,
    onDuty: new Set(inPick.map(r => r.driverId).filter(Boolean)).size,
  } : t
  const pickText = picked.length > 3 ? `${picked.length} slots` : [...picked].sort((x, y) => x - y).map(i => SLOT_TIMES[i]).join(', ')
  const togglePick = (i: number): void => setPick(p => p.includes(i) ? p.filter(x => x !== i) : [...p, i])
  const mm = (n: number): string => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`
  const band = (s: Shift): string => `${mm(SHIFT_WINDOW[s].start)}–${mm(SHIFT_WINDOW[s].end)}`
  /** Drivers who can work this slot today: not off, and on that shift (or shifts not entered). */
  const driversOn = (col: number): number => v.drivers.filter(d => !d.off && (!entered.has(d.id) || roster(d.id).includes(shiftOfColumn(col)))).length
  const ridesIn = (col: number): number => v.rides.filter(r => columnOf(r) === col).length
  const unassigned = v.rides.filter(r => !r.driverId)
  const pinned = v.rides.filter(r => r.pinned).length

  const driverMeta = (id: string): { text: string; red: boolean; off: boolean } => {
    const dv = v.verdict.drivers.get(id), d = v.drivers.find(x => x.id === id)
    const ros = roster(id)
    const shifts = entered.has(id) ? ros : (dv?.shifts ?? [])
    const wr = entered.has(id) ? weekendRangeOn(data.shifts, id, v.dow) : null
    const hours = hoursOfShifts(shifts, wr)
    if (d?.off) return { text: `day off${dv?.rides ? ` · ${dv.rides} rides` : ''}`, red: !!dv?.rides, off: true }
    const parts = [shifts.length ? shiftsLabel(shifts) : (entered.has(id) ? 'not on shift today' : 'shifts not entered'), `${dv?.rides ?? 0} ride${dv?.rides === 1 ? '' : 's'}`]
    const over = hours > data.rules.maxDayHours                 // colour only
    if (hours) parts.push(over ? `${hours} h, over ${data.rules.maxDayHours}` : `${hours} h`)
    return { text: parts.join(' · '), red: over, off: false }
  }

  return (
    <div>
      <div className="dcm-tool">
        <div className="dcm-days">
          {views.map(x => (
            <button key={x.ymd} className={x.ymd === day ? 'on' : ''} onClick={() => { setDay(x.ymd); setSelId(null); setLast(null) }} title={dayLabel(x.ymd)}>
              <i style={{ background: LEVEL_COLOR[x.worst] }} />{DAY_SHORT[x.dow]} {Number(x.ymd.slice(8))}
            </button>
          ))}
        </div>
        {!v.weekend && (
          <div className="dcm-seg">
            {(['board', 'timeline', 'cx'] as View[]).map(x => <button key={x} className={view === x ? 'on' : ''} onClick={() => setView(x)}>{x === 'board' ? 'Board' : x === 'timeline' ? 'Timeline' : 'Customers × drivers'}</button>)}
          </div>
        )}
        <span style={{ flex: 1 }} />
        {busy && <span className="dcm-help">Working…</span>}
        <button className={`dcm-ap${autopilot ? ' on' : ''}`} disabled={busy} onClick={flipAutopilot}
          title={autopilot ? 'On: the planner places rides by itself every minute and right after each change here' : 'Off: only the Auto-assign buttons place rides'}>
          <span className="sw"><i /></span>Autopilot {autopilot ? 'ON' : 'OFF'}
        </button>
        {!v.weekend && <button className="dcm-btn" disabled={busy || !pinned} onClick={unpinAll}>Unpin all{pinned ? ` (${pinned})` : ''}</button>}
        {!v.weekend && <button className="dcm-btn p" disabled={busy} onClick={autoAssign}>Auto-assign {DAY_NAME[v.dow]}</button>}
        <button className="dcm-btn p" disabled={busy} onClick={autoAssignWeek}>Auto-assign week</button>
      </div>

      {!v.weekend && (
        <div className="dcm-slotpick">
          <span className="l">SLOTS</span>
          <button className={picked.length ? '' : 'on'} onClick={() => setPick([])}>All</button>
          {(['M', 'A', 'E'] as Shift[]).map((s, si) => (
            <span key={s} className="grp"><i>{s}</i>{SLOT_TIMES.slice(si * 3, si * 3 + 3).map((time, k) => { const i = si * 3 + k; return <button key={time} className={picked.includes(i) ? 'on' : ''} onClick={() => togglePick(i)}>{time}</button> })}</span>
          ))}
        </div>
      )}
      <div className="dcm-cards six" style={{ paddingTop: 0 }}>
        <div className="dcm-card"><div className="k">RIDES · {DAY_SHORT[v.dow].toUpperCase()} {Number(v.ymd.slice(8))}</div><div className="v">{pt.rides}</div><div className="s">{picked.length ? pickText : `${pt.moved} moved slot`}</div></div>
        <div className="dcm-card green"><div className="k">GREEN</div><div className="v">{pt.green}</div><div className="s">all good</div></div>
        <div className={`dcm-card${pt.amber ? ' amber' : ''}`}><div className="k">AMBER</div><div className="v">{pt.amber}</div><div className="s">works, not ideal</div></div>
        <div className={`dcm-card${risk ? ' red' : ''}`}><div className="k" title="Has a driver, but he can't be there on time (or can't do it) — open the red ride to see why">RISK</div><div className="v">{risk}</div><div className="s">not on time</div></div>
        <div className={`dcm-card${pt.unassigned ? ' red' : ''}`}><div className="k">UNASSIGNED</div><div className="v">{pt.unassigned}</div><div className="s">no driver yet</div></div>
        <div className="dcm-card"><div className="k">ON DUTY</div><div className="v">{pt.onDuty}</div><div className="s">{picked.length ? 'in these slots' : t.overHours ? <span className="dcm-red">{t.overHours} over {data.rules.maxDayHours} h</span> : `none over ${data.rules.maxDayHours} h`}</div></div>
      </div>

      <div className="dcm-work">
        <div className="dcm-board">
          {v.weekend ? <Weekend data={data} v={v} rows={rows.map(r => r.id)} name={name} selId={selId} setSelId={setSelId} busy={busy}
            onMove={(r, driverId) => askMove(r, driverId, -1)} meta={driverMeta} /> : view === 'board' ? (
            <div className="dcm-g">
              <div className="dcm-bandh" style={{ position: 'sticky', left: 0, zIndex: 2 }}>DRIVER</div>
              {(['M', 'A', 'E'] as Shift[]).map(s => <div key={s} className="dcm-bandh" style={{ gridColumn: 'span 3' }}>{SHIFT_NAME[s].toUpperCase()}<small>{band(s)}</small></div>)}
              <div className="dcm-sh" style={{ position: 'sticky', left: 0, zIndex: 2 }} />
              {SLOT_TIMES.map((s, i) => { const n = ridesIn(i), on = driversOn(i); return (
                <div key={s} className={`dcm-sh${i % 3 === 0 && i ? ' edge' : ''}`}>
                  <b>{s}</b>
                  <span style={n > on ? { color: LEVEL_COLOR.red, fontWeight: 700 } : undefined}>{n} ride{n === 1 ? '' : 's'} · {on} driver{on === 1 ? '' : 's'} on</span>
                  <i style={{ background: colLevel(i) }} />
                </div>
              ) })}

              <div className={`dcm-dr${unassigned.length ? ' dcm-un' : ''}`}>
                <div className="n" style={{ cursor: 'default' }}>Unassigned</div>
                <div className={`m${unassigned.length ? ' red' : ''}`}>{unassigned.length} ride{unassigned.length === 1 ? '' : 's'}</div>
              </div>
              {SLOT_TIMES.map((_, col) => (
                <div key={col} className={`dcm-cell${col % 3 === 0 && col ? ' edge' : ''}${unassigned.length ? ' dcm-un' : ''}${over === `un-${col}` ? ' over' : ''}${sel?.movable ? ' target' : ''}`} {...cellProps(null, col)}>
                  {unassigned.filter(r => columnOf(r) === col).map(strip)}
                </div>
              ))}

              {rows.map(d => {
                const meta = driverMeta(d.id), dv = v.verdict.drivers.get(d.id)
                const ros = roster(d.id)
                return [
                  <div key={d.id} className={`dcm-dr ${meta.off && !dv?.rides ? 'off' : meta.red ? 'red' : (dv?.level ?? 'green')}${over === `drv-${d.id}` ? ' drop' : ''}`}
                    onDragOver={e => { if (drag.current?.kind === 'driver' && drag.current.id !== d.id) { e.preventDefault(); if (over !== `drv-${d.id}`) setOver(`drv-${d.id}`) } }}
                    onDragLeave={() => { if (over === `drv-${d.id}`) setOver(null) }}
                    onDrop={e => { e.preventDefault(); const g = drag.current; drag.current = null; setOver(null); if (g?.kind === 'driver') askSwap(g.id, d.id) }}>
                    <div className="n" draggable={!busy} title={`Drag onto another driver to swap the day\n${weekPattern(data, d.id)}`}
                      onDragStart={e => { drag.current = { kind: 'driver', id: d.id }; e.dataTransfer.setData('text/plain', d.id); e.dataTransfer.effectAllowed = 'move' }}
                      onDragEnd={() => { drag.current = null; setOver(null) }}>
                      {d.name}
                    </div>
                    <div className={`m${meta.red ? ' red' : ''}`}>{meta.text}</div>
                  </div>,
                  ...SLOT_TIMES.map((_, col) => {
                    const hatched = d.off || (entered.has(d.id) && !ros.includes(shiftOfColumn(col)))
                    return (
                      <div key={`${d.id}-${col}`} className={`dcm-cell${col % 3 === 0 && col ? ' edge' : ''}${hatched ? ' off' : ''}${over === `${d.id}-${col}` ? ' over' : ''}${sel?.movable ? ' target' : ''}`} {...cellProps(d.id, col)}>
                        {v.rides.filter(r => r.driverId === d.id && columnOf(r) === col).map(strip)}
                      </div>
                    )
                  }),
                ]
              })}
            </div>
          ) : view === 'timeline' ? (
            <Timeline data={data} v={v} rows={rows.map(r => r.id)} name={name} selId={selId} setSelId={setSelId} />
          ) : (
            <CustomersByDrivers v={v} rows={rows.map(r => r.id)} name={name} setSelId={setSelId} />
          )}
        </div>

        <div className="dcm-side">
          <div className="dcm-ph">SELECTED RIDE</div>
          <div className="dcm-pb">
            {!sel ? <div className="dcm-empty">Tap a ride to see it here. Then tap a cell to move it — or drag it.</div> : (() => {
              const verdict = v.verdict.rides.get(sel.id), st = verdict?.step
              const her = [...(faces.get(sel.subscriberId) ?? [])].map(id => first(name(id)))
              return (
                <>
                  <div className="who">{sel.customer}</div>
                  <div className="dcm-row"><span>Ride</span><span>{sel.ref || '—'}{sel.commute ? ' · commute' : ' · on-demand'}</span></div>
                  {sel.phone && <div className="dcm-row"><span>Phone</span><span>{sel.phone}</span></div>}
                  <div className="dcm-row"><span>Route</span><span>{sel.points.length ? sel.points.join(' → ') : `${sel.fromName} → ${sel.toName}`}</span></div>
                  <div className="dcm-row"><span>Booked</span><span>{sel.bookedAt != null ? hhmm(sel.bookedAt) : hhmm(sel.at)} · main driver {name(sel.mainDriverId)}</span></div>
                  <div className="dcm-row"><span>Now</span><span>{hhmm(sel.at)} · {sel.driverId ? name(sel.driverId) : 'Unassigned'}{sel.pinned ? ' · pinned' : ''}</span></div>
                  {st && <div className="dcm-row"><span>Pickup → drop</span><span>{hhmm(st.pickup)} → {hhmm(st.end)}</span></div>}
                  {st && st.arrive != null && <div className="dcm-row"><span>Empty drive before</span><span>{Math.round(st.emptyMin)} min · at the door {hhmm(st.arrive)}</span></div>}
                  <div className="dcm-row"><span>Km · tokens</span><span>{sel.km != null ? `${sel.km} km` : '—'} · {sel.tokens != null ? sel.tokens : '—'}</span></div>
                  <div className="dcm-row"><span>Status</span><span>{sel.status}</span></div>
                  <div className="dcm-row"><span>Drivers this week</span><span>{her.length ? `${her.join(', ')} (${her.length})` : '—'}</span></div>
                  <ul className="dcm-iss">
                    {verdict?.issues.length ? verdict.issues.map((i, k) => <li key={k} className={i.level}>{i.text}</li>) : <li className="green">all good</li>}
                  </ul>
                  <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
                    {sel.pinned && sel.open && <button className="dcm-btn sm" disabled={busy} onClick={() => { snap(`${sel.customer} · unpinned`, ['the planner may move this ride again'], null); void act([() => opsPost('/rides/unpin', { ride: sel.id })], 'Unpinned.') }}>Unpin</button>}
                    {sel.hold && sel.open && <button className="dcm-btn sm" disabled={busy} onClick={() => { snap(`${sel.customer} · back to the planner`, [], null); void act([() => opsPost('/rides/unpin', { ride: sel.id })], 'The planner will place it on its next run.') }}>Give back to planner</button>}
                    {sel.movable && sel.driverId && <button className="dcm-btn sm d" disabled={busy} onClick={() => askMove(sel, null, columnOf(sel))}>Take driver off</button>}
                  </div>
                  {sel.movable && <div className="dcm-empty" style={{ marginTop: 6 }}>Tap any cell to move this ride there.</div>}
                </>
              )
            })()}
          </div>
          <div className="dcm-ph">LAST CHANGE</div>
          <div className="dcm-pb">
            {!last ? <div className="dcm-empty">Nothing changed yet.</div> : (
              <>
                <div style={{ fontWeight: 800, fontSize: 16 }}>{last.title}</div>
                {last.lines.map((l, i) => <div key={i}>{l}</div>)}
                {last.drivers.map((l, i) => <div key={`d${i}`} style={{ color: '#475569' }}>{l}</div>)}
                {last.knock.length > 0 && <ul className="dcm-iss">{last.knock.map((k, i) => <li key={i} className={k.level}>{k.text}</li>)}</ul>}
                <div style={{ marginTop: 6, color: '#475569' }}>{last.summary}</div>
                {last.undo && <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}><button className="dcm-btn sm" disabled={busy} onClick={() => { const u = last.undo!; setLast(null); void u() }}>Undo</button>{last.undoNote && <span style={{ color: '#94a3b8', fontSize: 12.5 }}>Undo: {last.undoNote}</span>}</div>}
              </>
            )}
          </div>
        </div>
      </div>

      {confirm && (
        <div className="dcm-modal" onClick={() => !busy && setConfirm(null)}>
          <div className="box" onClick={e => e.stopPropagation()}>
            <h3>{confirm.title}</h3>
            <ul>{confirm.lines.map((l, i) => <li key={i}>{l}</li>)}{confirm.warn.map((l, i) => <li key={`w${i}`} style={{ color: '#dc2626', fontWeight: 600 }}>{l}</li>)}</ul>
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

/** "Mon M+E · Tue M+E · …" for the tooltip. */
function weekPattern(data: DcmData, driverId: string): string {
  const order = [1, 2, 3, 4, 5, 6, 0]
  const parts = order.map(wd => { const s = shiftsOn(data.shifts, driverId, wd); return s.length ? `${DAY_SHORT[wd]} ${(['M', 'A', 'E', 'W'] as Shift[]).filter(x => s.includes(x)).join('+')}` : '' }).filter(Boolean)
  return parts.length ? parts.join(' · ') : 'shifts not entered'
}

// ── Saturday / Sunday: no slots — each driver's time range, his rides inside it ──
const W0 = 0, W1 = 24 * 60
const wpos = (m: number): number => Math.max(0, Math.min(100, ((m - W0) / (W1 - W0)) * 100))
function Weekend({ data, v, rows, name, selId, setSelId, busy, onMove, meta }: {
  data: DcmData; v: DayView; rows: string[]; name: (id: string | null | undefined) => string; selId: string | null; setSelId: (id: string | null) => void
  busy: boolean; onMove: (r: DcmRide, driverId: string | null) => void; meta: (id: string) => { text: string; red: boolean; off: boolean }
}) {
  const drag = useRef<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const hours = Array.from({ length: 13 }, (_, i) => i * 2)
  const sel = selId ? v.rides.find(r => r.id === selId) ?? null : null
  const unassigned = v.rides.filter(r => !r.driverId)
  const lanes: Array<string | null> = [null, ...rows]
  const drop = (id: string | null) => {
    const rid = drag.current; drag.current = null; setOver(null)
    const r = rid ? v.rides.find(x => x.id === rid) : null
    if (r) onMove(r, id)
  }
  return (
    <div className="dcm-tl we">
      <div className="lane" style={{ borderBottom: 0, minHeight: 0 }}><div /><div className="axis">{hours.map(hh => <span key={hh} style={{ left: `${wpos(hh * 60)}%` }}>{String(hh).padStart(2, '0')}</span>)}</div></div>
      {lanes.map(id => {
        const list = v.rides.filter(r => (r.driverId ?? null) === id)
        const key = id ?? 'un'
        const d = id ? v.drivers.find(x => x.id === id) : null
        const wr = id && data.rostered.has(id) ? weekendRangeOn(data.shifts, id, v.dow) : null
        const onW = id ? (!data.rostered.has(id) || shiftsOn(data.shifts, id, v.dow).includes('W')) && !d?.off : false
        const band: [number, number] | null = onW ? (wr ?? [W0, W1]) : null
        const sub = id === null ? `${unassigned.length} ride${unassigned.length === 1 ? '' : 's'}`
          : d?.off ? 'day off' : !data.rostered.has(id) ? 'shifts not entered · any time'
          : !onW ? `off ${DAY_NAME[v.dow]}` : `${wr ? rangeLabel(wr) : 'all day'} · ${list.length} ride${list.length === 1 ? '' : 's'}`
        return (
          <div className={`lane${over === key ? ' over' : ''}`} key={key}
            onDragOver={e => { if (drag.current) { e.preventDefault(); if (over !== key) setOver(key) } }}
            onDragLeave={() => { if (over === key) setOver(null) }}
            onDrop={e => { e.preventDefault(); drop(id) }}
            onClick={() => { if (sel && sel.movable && (sel.driverId ?? null) !== id) onMove(sel, id) }}>
            <div className="nm" style={id === null ? { color: '#dc2626' } : undefined}>{id === null ? 'Unassigned' : name(id)}
              <small className={id && meta(id).red ? 'dcm-red' : undefined}>{sub}</small></div>
            <div className="trk">
              {hours.map(hh => <div key={hh} className="tick" style={{ left: `${wpos(hh * 60)}%` }} />)}
              {band && <div className="win we" style={{ left: `${wpos(band[0])}%`, width: `${Math.max(0, wpos(band[1]) - wpos(band[0]))}%` }} />}
              {list.map(r => {
                const verdict = v.verdict.rides.get(r.id), st = verdict?.step
                const a = dubaiParts(st ? st.pickup : r.at).minutes, b = st ? dubaiParts(st.end).minutes : a + 30
                return (
                  <div key={r.id} className={`bar ${verdict?.level ?? 'green'}${selId === r.id ? ' sel' : ''}${r.movable ? '' : ' locked'}`}
                    title={[`${r.ref} · ${r.customer} · ${hhmm(r.at)} · ${r.fromName} → ${r.toName}`, ...(verdict?.issues.map(i => i.text) ?? [])].join('\n')}
                    style={{ left: `${Math.min(wpos(a), 89)}%`, width: `${Math.max(11, wpos(Math.max(b, a + 1)) - wpos(a))}%` }}
                    draggable={r.movable && !busy}
                    onDragStart={e => { drag.current = r.id; e.dataTransfer.setData('text/plain', r.id); e.dataTransfer.effectAllowed = 'move' }}
                    onDragEnd={() => { drag.current = null; setOver(null) }}
                    onClick={e => { e.stopPropagation(); setSelId(selId === r.id ? null : r.id) }}>
                    {r.ref || r.customer} · {hhmm(r.at)}
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
      <div className="dcm-sub" style={{ padding: '10px 0 0' }}>{DAY_NAME[v.dow]}: no slots — on-demand and schedule rides. Green band = the driver's time range · bar = a ride · drag a bar onto another driver (or tap it, then tap a driver) to change.</div>
    </div>
  )
}

// ── Timeline: one lane per driver, 06:00–21:00 ───────────────
const T0 = 6 * 60, T1 = 21 * 60
const pos = (ms: number): number => Math.max(0, Math.min(100, ((dubaiParts(ms).minutes - T0) / (T1 - T0)) * 100))
function Timeline({ data, v, rows, name, selId, setSelId }: { data: DcmData; v: DayView; rows: string[]; name: (id: string | null | undefined) => string; selId: string | null; setSelId: (id: string | null) => void }) {
  const hours = Array.from({ length: 16 }, (_, i) => 6 + i)
  const lanes: Array<string | null> = [null, ...rows.filter(id => v.rides.some(r => r.driverId === id) || shiftsOn(data.shifts, id, v.dow).length > 0)]
  return (
    <div className="dcm-tl">
      <div className="lane" style={{ borderBottom: 0, minHeight: 0 }}><div /><div className="axis">{hours.map(h => <span key={h} style={{ left: `${((h * 60 - T0) / (T1 - T0)) * 100}%` }}>{String(h).padStart(2, '0')}</span>)}</div></div>
      {lanes.map(id => {
        const list = v.rides.filter(r => (r.driverId ?? null) === id)
        if (id === null && !list.length) return null
        const ros = id ? shiftsOn(data.shifts, id, v.dow) : []
        return (
          <div className="lane" key={id ?? 'un'}>
            <div className="nm" style={id === null ? { color: '#dc2626' } : undefined}>{id === null ? 'Unassigned' : name(id)}</div>
            <div className="trk">
              {ros.filter(s => s !== 'W').map(s => <div key={s} className="win" style={{ left: `${((SHIFT_WINDOW[s].start - T0) / (T1 - T0)) * 100}%`, width: `${((SHIFT_WINDOW[s].end - SHIFT_WINDOW[s].start) / (T1 - T0)) * 100}%` }} />)}
              {hours.map(h => <div key={h} className="tick" style={{ left: `${((h * 60 - T0) / (T1 - T0)) * 100}%` }} />)}
              {list.map(r => {
                const verdict = v.verdict.rides.get(r.id), st = verdict?.step
                const a = st ? st.pickup : r.at, b = st ? st.end : r.at + 30 * 60000
                return [
                  st && st.arrive != null && st.emptyMin > 0 ? <div key={`${r.id}e`} className="emp" style={{ left: `${pos(st.arrive - st.emptyMin * 60000)}%`, width: `${Math.max(0, pos(st.arrive) - pos(st.arrive - st.emptyMin * 60000))}%` }} /> : null,
                  <div key={r.id} className={`bar ${verdict?.level ?? 'green'}${selId === r.id ? ' sel' : ''}`} title={`${r.customer} · ${hhmm(a)}→${hhmm(b)} · ${r.fromName}→${r.toName}`}
                    style={{ left: `${pos(a)}%`, width: `${Math.max(0.6, pos(b) - pos(a))}%` }} onClick={() => setSelId(selId === r.id ? null : r.id)} />,
                ]
              })}
            </div>
          </div>
        )
      })}
      <div className="dcm-sub" style={{ padding: '10px 0 0' }}>Grey = his shifts · bar = the ride · dashed = empty driving to the pickup. Tap a bar to select the ride.</div>
    </div>
  )
}

// ── Customers × drivers ──────────────────────────────────────
function CustomersByDrivers({ v, rows, name, setSelId }: { v: DayView; rows: string[]; name: (id: string | null | undefined) => string; setSelId: (id: string | null) => void }) {
  const subs = [...new Map(v.rides.map(r => [r.subscriberId, r])).values()].sort((a, b) => a.customer.localeCompare(b.customer))
  const lanes: Array<string | null> = [null, ...rows.filter(id => v.rides.some(r => r.driverId === id))]
  if (!subs.length) return <div className="dcm-empty" style={{ padding: 20 }}>No rides that day.</div>
  const worst = (sub: string): string => { let w = 'green'; for (const r of v.rides) if (r.subscriberId === sub) { const l = v.verdict.rides.get(r.id)?.level; if (l === 'red') w = 'red'; else if (l === 'amber' && w !== 'red') w = 'amber' } return LEVEL_COLOR[w] }
  return (
    <div style={{ overflowX: 'auto', padding: '14px 18px' }}>
      <div className="dcm-cx" style={{ gridTemplateColumns: `200px repeat(${subs.length}, 46px)`, borderTop: '1px solid var(--line)', borderLeft: '1px solid var(--line)' }}>
        <div className="rw" />
        {subs.map(s => <div key={s.subscriberId} className="hd" style={{ color: worst(s.subscriberId) }}>{s.customer}</div>)}
        {lanes.map(id => [
          <div key={`${id}`} className="rw" style={id === null ? { color: '#dc2626' } : undefined}>{id === null ? 'Unassigned' : name(id)}</div>,
          ...subs.map(s => {
            const list = v.rides.filter(r => r.subscriberId === s.subscriberId && (r.driverId ?? null) === id)
            return (
              <div key={`${id}-${s.subscriberId}`} className={id && s.mainDriverId === id ? 'main' : ''}>
                {list.map(r => <b key={r.id} className={v.verdict.rides.get(r.id)?.level ?? 'green'} style={{ cursor: 'pointer' }} title={`${hhmm(r.at)} ${r.fromName}→${r.toName}`} onClick={() => setSelId(r.id)}>{r.shift}</b>)}
              </div>
            )
          }),
        ])}
      </div>
      <div className="dcm-sub" style={{ padding: '10px 0 0' }}>One mark per ride (M / A / E), coloured by status. Outlined cell = the main driver.</div>
    </div>
  )
}
