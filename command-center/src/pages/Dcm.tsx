// ============================================================
// GOZY — DCM (Driver Customer Mapping): Board · Customer slots · Driver shifts · Driver earnings · Financials
// File: gozy-ops/src/pages/Dcm.tsx   (NEW, 12 Nov 2026)
// ============================================================

import { useMemo, useState } from 'react'
import './dcm.css'
import { useDcmData, addDays, mondayOf, todayYmd, dayLabel } from '../hooks/useDcmData'
import { headline, weekViews, LEVEL_COLOR } from '../lib/dcmView'
import { aedK } from '../lib/dcmMoney'
import Board from '../components/dcm/Board'
import Availability from '../components/dcm/Availability'
import CustomerSlots from '../components/dcm/CustomerSlots'
import Earnings from '../components/dcm/Earnings'
import Financials from '../components/dcm/Financials'

type Tab = 'board' | 'slots' | 'availability' | 'earnings' | 'financials'
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'board', label: 'Board' }, { id: 'slots', label: 'Customer slots' }, { id: 'availability', label: 'Driver shifts' },
  { id: 'earnings', label: 'Driver earnings' }, { id: 'financials', label: 'Financials' },
]

export default function Dcm() {
  const data = useDcmData()
  const [tab, setTab] = useState<Tab>('board')
  const [focus, setFocus] = useState<{ day: string; ride: string } | null>(null)      // Customer slots → "Open on Board"
  const views = useMemo(() => weekViews(data), [data.version, data.weekStart])   // eslint-disable-line react-hooks/exhaustive-deps
  const h = useMemo(() => headline(data, views), [data, views])
  const thisWeek = mondayOf(todayYmd())
  const v2 = String(data.settings['planner_version'] ?? '1').trim() === '2'
  const dry = String(data.settings['plan_enabled'] ?? 'on').trim() === 'off'
  const lo = data.money.targetLo, hi = data.money.targetHi

  return (
    <div className="dcm">
      <div className="dcm-tabs">
        {TABS.map(t => <button key={t.id} className={`tab${tab === t.id ? ' on' : ''}`} onClick={() => { setFocus(null); setTab(t.id) }}>{t.label}</button>)}
        <span className="sp" />
        {!v2 && <span className="dcm-chip warn" title="gozy_settings.planner_version = 1 (emergency setting)">Old planner running</span>}
        {dry && <span className="dcm-chip warn" title="gozy_settings.plan_enabled = off: the planner only says what it would do">Dry run</span>}
        <div className="dcm-week">
          <button className="dcm-btn nav" onClick={() => data.setWeekStart(addDays(data.weekStart, -7))} title="The week before">‹</button>
          <div className="lbl"><small>{data.weekStart === thisWeek ? 'THIS WEEK' : data.weekStart > thisWeek ? 'COMING WEEK' : 'PAST WEEK'}</small>{dayLabel(data.weekStart)} – {dayLabel(addDays(data.weekStart, 6))}</div>
          <button className="dcm-btn nav" onClick={() => data.setWeekStart(addDays(data.weekStart, 7))} title="The week after">›</button>
          <input type="date" value={data.weekStart} title="Pick any day — the page jumps to that week" onChange={e => { if (e.target.value) data.setWeekStart(mondayOf(e.target.value)) }} />
          {data.weekStart !== thisWeek && <button className="dcm-btn sm" onClick={() => data.setWeekStart(thisWeek)}>This week</button>}
        </div>
      </div>

      <div className="dcm-body">
      <div className="dcm-head">
        <div className="dcm-tile"><div className="k">DRIVERS</div><div className="v">{h.drivers}</div><div className="s">{h.driversSub}</div></div>
        <div className="dcm-tile"><div className="k">CUSTOMERS</div><div className="v">{h.customers}</div><div className="s">{h.perDriver}</div></div>
        <div className="dcm-tile"><div className="k">TRIPS</div><div className="v">{Math.round(h.trips).toLocaleString('en-US')}</div><div className="s">a month, from this week</div></div>
        <div className="dcm-tile"><div className="k">REVENUE</div><div className="v">{aedK(h.revenue)}</div><div className="s">a month · AED {data.money.revenue} a trip</div></div>
        <div className="dcm-tile">
          <div className="k" title="Mon–Fri customer rides this week that have a driver who can do them (not red)">CUSTOMER SLOTS FILLED</div>
          <div className="v" style={{ color: h.customerFilled == null ? '#94a3b8' : h.customerFilled >= 100 ? LEVEL_COLOR.green : LEVEL_COLOR.red }}>{h.customerFilled == null ? '—' : `${Math.floor(h.customerFilled)}%`}</div>
          <div className="s">{h.customerRides ? `${h.customerWithDriver} of ${h.customerRides} rides covered` : 'no customer rides this week'}</div>
        </div>
        <div className="dcm-tile">
          <div className="k" title="Of all slots your drivers are on shift (3 per shift), how many have a ride">DRIVER SLOTS FILLED</div>
          <div className="v" style={{ color: h.filled == null ? '#94a3b8' : LEVEL_COLOR[h.filledLevel] }}>{h.filled == null ? '—' : `${Math.round(h.filled)}%`}</div>
          {h.filled == null ? <div className="s">fill Driver shifts first</div> : (
            <>
            <div className="dcm-band" title={`target ${lo}–${hi}%`}>
              <div className="f" style={{ width: `${Math.min(100, h.filled)}%`, background: LEVEL_COLOR[h.filledLevel] }} />
              <div className="z" style={{ left: `${lo}%`, width: `${Math.max(0, hi - lo)}%` }} />
            </div>
            </>
          )}
        </div>
      </div>

        {data.sqlMissing && <div className="dcm-note red"><b>One step is missing:</b> the database file <b>15_dcm.sql</b> has not been run yet. Driver shifts and Driver earnings need it. The Board still shows the rides.</div>}
        {data.error && <div className="dcm-note red">{data.error}</div>}
        {data.loading ? <div style={{ padding: 30, color: '#64748b' }}>Loading…</div> : (
          <>
            {tab === 'board' && <Board data={data} views={views} focus={focus} />}
            {tab === 'slots' && <CustomerSlots data={data} views={views} onOpenBoard={(day, ride) => { setFocus({ day, ride }); setTab('board') }} />}
            {tab === 'availability' && <Availability data={data} views={views} />}
            {tab === 'earnings' && <Earnings data={data} views={views} />}
            {tab === 'financials' && <Financials data={data} views={views} />}
          </>
        )}
      </div>
    </div>
  )
}
