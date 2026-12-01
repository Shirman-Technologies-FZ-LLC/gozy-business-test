import { Bell, Settings } from 'lucide-react'
import { NavLink } from 'react-router-dom'
import { useDubaiTime } from '../../hooks/useDubaiTime'
import { useStats } from '../../hooks/useStats'
import { CommandStats, SystemHealth } from '../../types'
import { DOT_META, DOT_ORDER } from '../../lib/tripState'
import gozyMark from '../../assets/gozy-mark.png'

interface HeaderProps { stats: CommandStats; health: SystemHealth }

const HEALTH_COLOR: Record<string, string> = {
  healthy: '#16a34a', degraded: '#d97706', down: '#dc2626',
}

export default function Header({ stats, health }: HeaderProps) {
  const { time, date } = useDubaiTime()
  const { gps } = useStats()
  const allHealthy = ['api','whatsapp','bullmq','supabase'].every(k => (health as any)[k] === 'healthy')

  // GPS: green when every active driver was heard inside 2 minutes, amber when
  // someone has gone quiet, red when we have lost one.
  const gpsColor = !gps ? '#94a3b8' : gps.lost > 0 ? '#dc2626' : gps.stale > 0 ? '#d97706' : '#16a34a'
  const gpsTitle = !gps ? 'No driver positions yet'
    : `${gps.live} live · ${gps.stale} stale · ${gps.lost} no signal`

  return (
    <header className="h-[76px] bg-white border-b border-gozy-border flex items-center px-4 gap-0 flex-shrink-0 shadow-sm">
      {/* Brand */}
      <div className="flex items-center gap-2.5 pr-4 border-r border-gozy-border mr-4 flex-shrink-0">
        <img src={gozyMark} alt="Gozy" className="w-9 h-9 rounded-full flex-shrink-0" />
        <div className="leading-none">
          <div className="text-[15px] font-extrabold tracking-[0.06em] text-gozy-teal">GOZMANDER</div>
          <div className="text-[10px] font-bold tracking-[0.14em] text-gozy-muted mt-1">CENTER</div>
        </div>
      </div>

      {/* Stats — trip status (matches the calendar dots) + alerts */}
      <div className="flex items-center gap-3 flex-1 flex-shrink-0">
        {/* TODAY total */}
        <div className="text-center">
          <div className="font-mono text-[26px] font-bold leading-none text-gozy-text">{stats.scheduledToday}</div>
          <div className="text-[10px] font-bold text-gozy-muted tracking-[0.04em] mt-1.5">TODAY</div>
        </div>

        <div className="w-px h-10 bg-gozy-border" />

        {/* Six trip statuses — same colors + words as the calendar legend */}
        {DOT_ORDER.map(s => {
          const n = stats.statusCounts[s]
          return (
            <div key={s} className="text-center">
              <div className="font-mono text-[26px] font-bold leading-none flex items-center justify-center gap-1.5"
                   style={{ color: n > 0 ? DOT_META[s].c : '#cbd5e1' }}>
                <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: DOT_META[s].c }} />
                {n}
              </div>
              <div className="text-[10px] font-bold text-gozy-muted tracking-[0.04em] mt-1.5 uppercase whitespace-nowrap">{DOT_META[s].label}</div>
            </div>
          )
        })}

        <div className="w-px h-10 bg-gozy-border" />

        {/* Alerts + conflicts — kept, but visually separate from trip status */}
        {[
          { value: stats.l1Alerts,         label:'L1',        color: stats.l1Alerts > 0         ? '#dc2626' : '#94a3b8' },
          { value: stats.l2Alerts,         label:'L2',        color: stats.l2Alerts > 0         ? '#d97706' : '#94a3b8' },
          { value: stats.pendingConflicts, label:'CONFLICTS', color: stats.pendingConflicts > 0 ? '#d97706' : '#94a3b8' },
        ].map(s => (
          <div key={s.label} className="text-center">
            <div className="font-mono text-[26px] font-bold leading-none" style={{ color: s.color }}>{s.value}</div>
            <div className="text-[10px] font-bold text-gozy-muted tracking-[0.04em] mt-1.5">{s.label}</div>
          </div>
        ))}
      </div>

      {/* Health pills */}
      <div className="flex items-center gap-2 px-3 border-x border-gozy-border mx-2 flex-shrink-0 whitespace-nowrap">
        {([['API', health.api], ['WA', health.whatsapp], ['Queue', health.bullmq], ['DB', health.supabase]] as [string,string][]).map(([label, status]) => (
          <div key={label} className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full" style={{ background: HEALTH_COLOR[status] ?? '#94a3b8' }} />
            <span className={`text-[11px] font-medium ${status === 'healthy' ? 'text-gozy-faint' : 'text-gozy-red font-bold'}`}>{label}</span>
          </div>
        ))}
        {/* Can we hear the drivers' phones? */}
        <div className="flex items-center gap-1" title={gpsTitle}>
          <span className="w-1.5 h-1.5 rounded-full" style={{ background: gpsColor }} />
          <span className={`text-[11px] font-medium ${gpsColor === '#16a34a' ? 'text-gozy-faint' : 'text-gozy-red font-bold'}`}>GPS</span>
        </div>
      </div>

      {/* Live badge */}
      <div className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-mono font-bold mr-3 whitespace-nowrap flex-shrink-0 max-[1300px]:hidden ${
        allHealthy ? 'bg-green-50 border-green-200 text-green-700' : 'bg-red-50 border-red-200 text-red-600'
      }`}>
        <span className={`w-1.5 h-1.5 rounded-full ${allHealthy ? 'bg-green-500 animate-pulse2' : 'bg-red-500 animate-pulse2'}`} />
        {allHealthy ? 'LIVE' : 'DEGRADED'}
      </div>

      {/* Clock */}
      <div className="text-right mr-2 whitespace-nowrap flex-shrink-0">
        <div className="font-mono text-[18px] font-bold text-gozy-text">{time}</div>
        <div className="text-[10px] text-gozy-ghost max-[1400px]:hidden">{date} · UTC+4</div>
      </div>

      {/* Icons */}
      <div className="flex items-center gap-1 flex-shrink-0">
        <button className="w-8 h-8 rounded-lg flex items-center justify-center text-gozy-faint hover:text-gozy-text hover:bg-gozy-surface2 transition-colors relative">
          <Bell size={15} />
          {(stats.l1Alerts + stats.l2Alerts) > 0 && (
            <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 bg-gozy-red rounded-full" />
          )}
        </button>
        <NavLink to="/settings" className="w-8 h-8 rounded-lg flex items-center justify-center text-gozy-faint hover:text-gozy-text hover:bg-gozy-surface2 transition-colors">
          <Settings size={15} />
        </NavLink>
      </div>
    </header>
  )
}
