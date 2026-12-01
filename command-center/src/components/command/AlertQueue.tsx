import { useNavigate } from 'react-router-dom'
import { Alert, IncidentLevel, AlertType } from '../../types'
import { RingingBox } from './Ringing'
import { dubaiTimeShort } from '../../lib/utils'

const LEVEL_STYLE: Record<IncidentLevel, { badge:string; border:string; btn:string }> = {
  1: { badge:'bg-red-50 text-red-600 border border-red-200',          border:'#dc2626', btn:'bg-red-600 text-white' },
  2: { badge:'bg-amber-50 text-amber-600 border border-amber-200',    border:'#d97706', btn:'bg-amber-50 text-amber-700 border border-amber-200' },
  3: { badge:'bg-yellow-50 text-yellow-700 border border-yellow-200', border:'#ca8a04', btn:'bg-gozy-surface2 text-gozy-muted border border-gozy-border' },
  4: { badge:'bg-teal-50 text-teal-700 border border-teal-200',       border:'#e2e8f0', btn:'bg-gozy-surface2 text-gozy-faint border border-gozy-border' },
}

// Short type label shown in the header badge, e.g. "L1 · UNASSIGNED"
const TYPE_SHORT: Record<AlertType, string> = {
  unassigned_ride:      'UNASSIGNED',
  driver_no_show:       'NO-SHOW',
  driver_late_critical: 'DRIVER LATE',
  driver_late_urgent:   'DRIVER LATE',
  same_day_cancel:      'SAME-DAY CANCEL',
  tomorrow_cancel:      'TOMORROW CANCEL',
  future_cancel:        'FUTURE CANCEL',
  not_activated:        'NOT ACTIVATED',
  system_failure:       'SYSTEM',
  cluster_capacity:     'CAPACITY',
  not_confirmed:        'NOT CONFIRMED',
  driver_not_left:      "HASN'T LEFT",
  driver_running_late:  'RUNNING LATE',
}

// Alerts handled inside the Command page (a modal, a map focus, the ride drawer) — no navigation.
const INLINE: AlertType[] = ['unassigned_ride', 'not_confirmed', 'driver_not_left', 'driver_running_late']

// Live countdown to (or overdue past) the pickup time.
function countdown(pickupAt?: string): { label: string; over: boolean } | null {
  if (!pickupAt) return null
  const mins = Math.round((new Date(pickupAt).getTime() - Date.now()) / 60000)
  const fmt = (m: number) =>
    m >= 1440 ? `${Math.round(m / 1440)}d` :
    m >= 60   ? `${Math.floor(m / 60)}h ${m % 60}m` :
                `${m}m`
  if (mins >= 0) return { label: `in ${fmt(mins)}`, over: false }
  return { label: `OVERDUE ${fmt(Math.abs(mins))}`, over: true }
}

interface Props {
  alerts:   Alert[]
  onAction?: (alert: Alert) => void   // called instead of navigate for the INLINE alert types
  onSecondary?: (alert: Alert) => void   // the optional second button (alert.secondaryLabel)
}

export default function AlertQueue({ alerts, onAction, onSecondary }: Props) {
  const navigate = useNavigate()
  const l1 = alerts.filter(a => a.level === 1).length
  const l2 = alerts.filter(a => a.level === 2).length

  return (
    <div className="flex flex-col h-full bg-white">
      <div className="px-3 pt-3 pb-2 border-b border-gozy-border flex-shrink-0">
        <div className="flex items-center justify-between mb-1">
          <span className="text-[10px] text-gozy-faint font-bold tracking-[0.12em]">ALERTS · TRIPS</span>
          <span className={`font-mono text-sm font-bold ${l1>0?'text-red-600':'text-gozy-ghost'}`}>{alerts.length}</span>
        </div>
        <div className="flex gap-1.5">
          {l1>0 && <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-red-50 text-red-600 border border-red-200">{l1} L1</span>}
          {l2>0 && <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-600 border border-amber-200">{l2} L2</span>}
          {alerts.length===0 && <span className="text-[10px] text-gozy-ghost">All clear ✓</span>}
        </div>
      </div>

      <div className="overflow-y-auto flex-1">
        {alerts.length===0 ? (
          <div className="p-6 text-center text-gozy-ghost text-sm">No active alerts</div>
        ) : alerts.map(alert => {
          const s  = LEVEL_STYLE[alert.level]
          const cd = countdown(alert.pickupAt)
          return (
            <div key={alert.id} className="px-3 py-3 border-b border-gozy-border/60"
              style={{ borderLeft:`3px solid ${s.border}` }}>

              {/* Level + type badge · live countdown */}
              <div className="flex items-center justify-between gap-1.5 mb-1.5">
                <span className={`text-[8px] font-bold tracking-[0.06em] px-1.5 py-0.5 rounded ${s.badge}`}>
                  L{alert.level} · {TYPE_SHORT[alert.type]}
                </span>
                {cd && (
                  <span className={`text-[9px] font-bold px-2 py-0.5 rounded-full flex-shrink-0 ${
                    cd.over
                      ? 'bg-red-50 text-red-600 border border-red-200'
                      : 'bg-blue-50 text-blue-600 border border-blue-200'
                  }`}>
                    {cd.label}
                  </span>
                )}
              </div>

              {/* Pickup time — the anchor of the card */}
              {alert.pickupAt ? (
                <div className="flex items-baseline gap-1.5 mb-1">
                  <span className={`font-mono text-[15px] font-extrabold leading-none ${cd?.over ? 'text-red-600' : 'text-gozy-text'}`}>
                    {dubaiTimeShort(alert.pickupAt)}
                  </span>
                  <span className="text-[8px] font-bold tracking-[0.08em] text-gozy-ghost">PICKUP</span>
                </div>
              ) : (
                <div className="text-[12px] text-gozy-text font-semibold mb-1">{alert.title}</div>
              )}

              {/* Subscriber + route so trips are distinct */}
              <div className="text-[11px] text-gozy-text font-semibold mb-0.5">{alert.personName ?? alert.subtitle}</div>
              {alert.route && <div className="text-[10px] text-gozy-faint mb-2 truncate">{alert.route}</div>}
              {!alert.route && <div className="mb-2" />}
              {/* 3.3 — which driver the system is ringing for this ride (read only) */}
              {alert.type === 'unassigned_ride' && <RingingBox bookingId={alert.bookingId} className="mb-2"/>}

              <div className="flex gap-1.5">
                <button
                  onClick={() => {
                    // Handled on this page — open inline, don't navigate away
                    if (INLINE.includes(alert.type) && onAction) {
                      onAction(alert)
                    } else if (alert.actionRoute) {
                      navigate(alert.actionRoute)
                    }
                  }}
                  className={`flex-1 text-[10px] font-semibold py-1.5 rounded-md transition-opacity hover:opacity-80 ${s.btn}`}>
                  {alert.actionLabel}
                </button>
                {alert.secondaryLabel && onSecondary && (
                  <button onClick={() => onSecondary(alert)}
                    className="flex-1 text-[10px] font-semibold py-1.5 rounded-md bg-white text-gozy-muted border border-gozy-border hover:opacity-80 transition-opacity">
                    {alert.secondaryLabel}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
