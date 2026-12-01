import { DriverLive, GpsState, gpsState, ageLabel } from '../../hooks/useDriverLive'

/**
 * The drivers, kept apart from the trip alerts.
 *
 * A dead phone is not a customer problem, so it does not belong in the same list
 * as an unassigned ride. This block is always on: at 06:00 it answers "is everyone
 * online?", not only when something breaks.
 *
 * Every value here is read from a real table — drivers, driver_devices,
 * driver_app_events, gozy_push_log. Nothing is invented.
 */

const DOT: Record<GpsState, string> = { live: '#16a34a', stale: '#d97706', lost: '#dc2626' }

type Row = { d: DriverLive; onRide: boolean; gps: GpsState }

function Warn({ tone, children, title }: { tone: 'red' | 'amber'; children: React.ReactNode; title?: string }) {
  const c = tone === 'red'
    ? { fg:'#dc2626', bg:'#fef2f2', bd:'#fecaca' }
    : { fg:'#b45309', bg:'#fffbeb', bd:'#fde68a' }
  return (
    <span title={title}
      style={{ fontSize:9, fontWeight:700, padding:'1px 5px', borderRadius:4,
        color:c.fg, background:c.bg, border:`1px solid ${c.bd}`, whiteSpace:'nowrap' }}>
      {children}
    </span>
  )
}

export default function DriverPanel({ rows, onFocus }: {
  rows: Row[]
  onFocus: (driverId: string) => void
}) {
  // Worst first: lost, then stale, then live. Same name order inside a group.
  const rank: Record<GpsState, number> = { lost: 0, stale: 1, live: 2 }
  const sorted = [...rows].sort((a, b) =>
    rank[a.gps] - rank[b.gps] || a.d.name.localeCompare(b.d.name))

  const liveCount = rows.filter(r => r.gps === 'live').length

  return (
    <div style={{ borderTop:'1px solid #e2e8f0', flexShrink:0, background:'white' }}>
      <div style={{ display:'flex', alignItems:'center', gap:6, padding:'9px 11px', borderBottom:'1px solid #e2e8f0', background:'#f8fafc' }}>
        <span style={{ fontSize:10, letterSpacing:'0.1em', textTransform:'uppercase', color:'#64748b', fontWeight:700 }}>Drivers</span>
        <span style={{ marginLeft:'auto', fontSize:10, color: liveCount === rows.length ? '#64748b' : '#dc2626', fontWeight:600 }}>
          {rows.length ? `${liveCount} of ${rows.length} live` : 'none active'}
        </span>
      </div>

      {sorted.length === 0 && (
        <div style={{ padding:'14px 10px', textAlign:'center', color:'#94a3b8', fontSize:11 }}>No active drivers</div>
      )}

      {sorted.map(({ d, onRide, gps }) => {
        const noPush  = d.phones === 0
        const oldApp  = d.appBuild === 'old'
        const wakes   = d.wakes24h ?? 0
        const stuck   = d.queued ?? 0
        return (
          <button key={d.id} onClick={() => onFocus(d.id)}
            title={d.hasPosition ? 'Show on map' : 'No position yet'}
            style={{ width:'100%', textAlign:'left', display:'flex', flexDirection:'column', gap:3,
              padding:'7px 11px', borderBottom:'1px solid #e2e8f0', background:'white', border:'none',
              borderLeft: gps === 'lost' ? '3px solid #dc2626' : '3px solid transparent',
              cursor: d.hasPosition ? 'pointer' : 'default' }}>
            <span style={{ display:'flex', alignItems:'center', gap:7 }}>
              <span style={{ width:9, height:9, borderRadius:'50%', background:DOT[gps], flexShrink:0 }} />
              <span style={{ fontSize:11, fontWeight:600, color:'#0f172a', flex:1, minWidth:0,
                overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{d.name}</span>
              <span style={{ fontFamily:'ui-monospace,monospace', fontSize:9.5, whiteSpace:'nowrap',
                color: gps === 'lost' ? '#dc2626' : gps === 'stale' ? '#d97706' : '#16a34a',
                fontWeight: gps === 'lost' ? 700 : 500 }}>
                {ageLabel(d.age_ms, gps)}
              </span>
            </span>

            {(onRide || noPush || oldApp || wakes > 0 || stuck > 0) && (
              <span style={{ display:'flex', gap:4, flexWrap:'wrap', paddingLeft:16 }}>
                {onRide && (
                  <span style={{ fontSize:9, fontWeight:700, padding:'1px 5px', borderRadius:4,
                    color:'#0f6e56', background:'#ecfdf5', border:'1px solid #a7f3d0' }}>on a ride</span>
                )}
                {noPush && <Warn tone="red"   title="No phone registered for push — he cannot be offered a trip">no push</Warn>}
                {oldApp && <Warn tone="amber" title="His app diary has no 'alive' heartbeat — older than Build 37">old app</Warn>}
                {wakes > 0 && <Warn tone="amber" title="Times the server had to wake his GPS in the last 24 hours">woke {wakes}×</Warn>}
                {stuck > 0 && <Warn tone="amber" title="GPS points still waiting on his phone">{stuck} stuck</Warn>}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
