import { useState, useRef, useEffect, useMemo, Fragment } from 'react'
import { RefreshCw, Car, Phone, CheckCircle, X, RotateCcw, UserX, AlertTriangle, Trash2 } from 'lucide-react'
import { useCommandData } from '../hooks/useCommandData'
import { useDriverLive, gpsState, ageLabel } from '../hooks/useDriverLive'
import { useJourney, JourneyChange, TripMessage } from '../hooks/useJourney'
import { Journey, buildJourney, liveLine, legKms, sumTrailKm, hhmm, parseTs, pointLabel } from '../lib/journey'
import { etaView, costLine, ETA_COLOUR } from '../lib/eta'
import SchedulePanel, { LiveRow } from '../components/command/SchedulePanel'
import DubaiMap      from '../components/command/DubaiMap'
import AlertQueue    from '../components/command/AlertQueue'
import { RingingProvider, RingingBox } from '../components/command/Ringing'   // 3.3 — which driver the system is ringing
import DriverPanel   from '../components/command/DriverPanel'
import { TripChip }  from '../components/TripChip'
import { Booking, Driver, Alert }   from '../types'
import { dubaiTimeShort, getRoute, shortAddress } from '../lib/utils'
import { supabase } from '../lib/supabase'
import { useStats } from '../hooks/useStats'

// ─── STATUS STYLE MAPS ───────────────────────────────────────

const STATUS_LABEL: Record<string,string> = {
  completed:'DONE', journey_started:'IN PROGRESS', back_in_car:'IN CAR',
  on_the_way:'ON THE WAY', arrived:'ARRIVED', waiting:'WAITING',
  activated:'ACTIVATED', assigned:'ASSIGNED', scheduled:'SCHEDULED', confirmed:'CONFIRMED', reset:'RESET', cancelled:'CANCELLED',
}
const STATUS_COLOR: Record<string,string> = {
  completed:'#94a3b8', journey_started:'#16a34a', back_in_car:'#16a34a',
  on_the_way:'#00a589', arrived:'#d97706', waiting:'#ea580c',
  activated:'#7c3aed', assigned:'#2563eb', scheduled:'#2563eb', confirmed:'#2563eb', reset:'#94a3b8', cancelled:'#94a3b8',
}
const STATUS_BG: Record<string,string> = {
  completed:'#f8fafc', journey_started:'#f0fdf4', back_in_car:'#f0fdf4',
  on_the_way:'#f0fdfa', arrived:'#fffbeb', waiting:'#fff7ed',
  activated:'#f5f3ff', assigned:'#eff6ff', scheduled:'#eff6ff', confirmed:'#eff6ff', reset:'#f8fafc', cancelled:'#f1f5f9',
}
const STATUS_BORDER: Record<string,string> = {
  completed:'#e2e8f0', journey_started:'#bbf7d0', back_in_car:'#bbf7d0',
  on_the_way:'#99f6e4', arrived:'#fde68a', waiting:'#fed7aa',
  activated:'#ddd6fe', assigned:'#bfdbfe', scheduled:'#bfdbfe', confirmed:'#bfdbfe', reset:'#e2e8f0', cancelled:'#e2e8f0',
}

// ─── JOURNEY BLOCKS (Ride detail) ────────────────────────────

export interface JourneyView {
  j:        Journey
  legs:     (number | null)[]   // km per leg from the GPS trail, null while not driven yet
  trailKm:  number
  changes:  JourneyChange[]
  messages: TripMessage[]
}

const SEC = 'text-[9px] font-bold tracking-[0.1em] mb-1.5'

/** Google ETA to the pickup, only while it is fresh (checked in the last 5 min). */
function freshEta(b: Booking, now: number): number | null {
  const ev = etaView(b, now)
  if (!ev || ev.checkedAt == null || now - ev.checkedAt > 5 * 60_000) return null
  return ev.at
}

/** Booked km: the WhatsApp flow writes estimated_km (decimal, may arrive as a string); routines carry km_estimated. */
function estKmOf(b: Booking): number | null {
  const v = Number(b.estimated_km ?? b.km_estimated)
  return isFinite(v) && v > 0 ? v : null
}

/** Every point with what really happened there, km per leg between them. */
function JourneyBlock({ j, legs, trailKm, estKm, actualKm }: { j: Journey; legs: (number|null)[]; trailKm: number; estKm: number|null; actualKm: number|null }) {
  const now = Date.now()
  const km = actualKm != null ? `${Number(actualKm).toFixed(1)} km billed`
    : estKm != null && estKm > 0 ? `${trailKm.toFixed(1)} of ${Number(estKm).toFixed(1)} km`
    : `${trailKm.toFixed(1)} km`
  const started = j.current >= 0
  return (
    <div>
      <div className={SEC} style={{ color:'#0f6e56' }}>JOURNEY · {j.reached} of {j.total} points · {km}</div>
      <div className="grid gap-x-2" style={{ gridTemplateColumns:'38px 14px 1fr auto' }}>
        {j.points.map((p, i) => {
          const here = p.state === 'here'
          const waitMin = here && p.arrivedAt != null ? Math.round((now - p.arrivedAt) / 60000) : 0
          const late = here && waitMin > p.freeMins
          const timeCol = p.arrivedAt != null ? hhmm(p.arrivedAt) : p.plannedAt != null ? hhmm(p.plannedAt) : '—'
          const sq = p.kind === 'dropoff'
            ? <span className="inline-block w-2.5 h-2.5 rounded-[2px] mt-[3px]" style={{ background:'#fff', border:'2px solid #0f6e56', boxSizing:'border-box', opacity: p.state==='done'?0.45:1 }} />
            : <span className="inline-block w-2.5 h-2.5 rounded-[2px] mt-[3px] text-white text-[7px] font-bold text-center leading-[10px]" style={{ background: here ? '#d97706' : '#0f6e56', opacity: p.state==='done'?0.45:1 }}>{p.kind==='stop'?p.n:''}</span>
          const name = p.kind === 'pickup' ? 'Pickup' : p.kind === 'dropoff' ? 'Drop-off' : `Stop ${p.n}`
          const detail: string[] = []
          if (p.kind === 'dropoff') {
            if (p.arrivedAt != null) detail.push(`arrived ${hhmm(p.arrivedAt)}`)
          } else {
            if (p.arrivedAt != null) detail.push(`arrived ${hhmm(p.arrivedAt)}`)
            if (p.leftAt != null) detail.push(`left ${hhmm(p.leftAt)}`)
            if (p.kind === 'pickup' && p.plannedAt != null) detail.push(`planned ${hhmm(p.plannedAt)}`)
          }
          const mark = p.state === 'done' ? <span className="text-[10px] font-bold" style={{ color:'#0f6e56' }}>✓</span>
            : here ? <span className="text-[10px] font-bold" style={{ color:'#d97706' }}>●</span>
            : p.state === 'next' && started ? <span className="text-[9px] text-gozy-ghost">next</span> : <span />
          const leg = i < legs.length ? legs[i] : null
          return (
            <Fragment key={i}>
              <span className="font-mono text-[10px] text-gozy-muted leading-[15px]">{timeCol}</span>
              <span>{sq}</span>
              <span className="text-[11px] text-gozy-text leading-[15px] min-w-0">
                {name} · {p.label}
                <div className="text-[10px] text-gozy-muted">
                  {detail.join(' · ')}
                  {here && <span className="font-semibold" style={{ color: late ? '#d97706' : '#64748b' }}>{detail.length ? ' · ' : ''}not left yet · {waitMin} min</span>}
                  {!detail.length && !here && '—'}
                </div>
              </span>
              <span className="leading-[15px]">{mark}</span>
              {i < j.points.length - 1 && (
                <span className="col-start-3 col-span-2 text-[9px] text-gozy-ghost pb-1.5 pt-0.5 border-l border-dashed border-gozy-border -ml-[13px] pl-[16px]">
                  {leg != null ? `${leg.toFixed(1)} km` : j.points[i].state === 'done' || j.points[i].state === 'here' ? (i + 1 === j.current && j.points[i].state === 'done' ? 'driving…' : '') : ''}
                </span>
              )}
            </Fragment>
          )
        })}
      </div>
    </div>
  )
}

const CHANGE_WORD: Record<string, string> = { stop: 'added a stop', remove: 'removed a stop', address: 'changed an address' }

/** What the customer changed during the ride, and whether the driver was told. */
function ChangesBlock({ changes }: { changes: JourneyChange[] }) {
  const shown = changes.filter(c => ['applied', 'failed', 'applying'].includes(c.state))
  return (
    <div className="mb-3">
      <div className={SEC} style={{ color:'#0f6e56' }}>ROUTE CHANGES · {shown.length}</div>
      {shown.length === 0 ? <div className="text-[10px] text-gozy-ghost">none</div> : shown.map(c => {
        const at = parseTs(c.applied_at) ?? parseTs(c.created_at)
        const place = c.place ? pointLabel(c.place) : ''
        const told = parseTs(c.driver_notified_at)
        return (
          <div key={c.id} className="text-[10px] text-gozy-text leading-snug mb-1">
            <span className="font-mono text-gozy-muted">{hhmm(at)}</span> Customer {CHANGE_WORD[c.kind ?? ''] ?? (c.kind || 'changed the route')}{place ? ` · ${shortAddress(place)}` : ''}
            {c.state === 'failed' ? <span className="text-red-600 font-semibold"> · failed</span>
              : told != null ? <span className="font-semibold" style={{ color:'#0f6e56' }}> · driver told ✓ {hhmm(told)}</span>
              : <span className="text-amber-600 font-semibold"> · driver not told yet</span>}
          </div>
        )
      })}
    </div>
  )
}

/** The chat between customer and driver, as written. */
function ChatBlock({ messages, customer, driver }: { messages: TripMessage[]; customer: string; driver: string }) {
  const endRef = useRef<HTMLDivElement>(null)
  useEffect(() => { const box = endRef.current?.parentElement; if (box) box.scrollTop = box.scrollHeight }, [messages.length])
  return (
    <div>
      <div className={SEC} style={{ color:'#0f6e56' }}>CHAT · CUSTOMER ↔ DRIVER · {messages.length}</div>
      {messages.length === 0 ? <div className="text-[10px] text-gozy-ghost">no messages</div> : (
        <div className="flex flex-col gap-1 max-h-[120px] overflow-y-auto pr-1">
          {messages.map(m => {
            const mine = m.sender === 'driver'
            return (
              <div key={m.id} className={`text-[10px] leading-snug px-2 py-1 rounded-lg max-w-[92%] ${mine ? 'self-end' : 'self-start'}`}
                style={{ background: mine ? '#f0fdf4' : '#f1f5f9', border: `1px solid ${mine ? '#bbf7d0' : '#e2e8f0'}` }}>
                <span className="font-mono text-gozy-muted">{hhmm(parseTs(m.created_at))}</span> <span className="font-semibold">{mine ? driver : customer}:</span> {m.body || (m.photo_path ? '📷 photo' : '')}
              </div>
            )
          })}
          <div ref={endRef} />
        </div>
      )}
    </div>
  )
}

// ─── RIDE DRAWER ─────────────────────────────────────────────

function RideDrawer({ booking, onClose, onAssign, onReassign, onCancelDriver, onDrop, phone, journey }: {
  booking:Booking; onClose:()=>void; onAssign?:()=>void; onReassign?:()=>void; onCancelDriver?:()=>void; onDrop?:()=>void
  phone?: { text:string; colour:string }
  journey?: JourneyView
}) {
  const route = getRoute(booking.waypoints)
  const color = STATUS_COLOR[booking.status]??'#64748b'
  const bg    = STATUS_BG[booking.status]??'#f8fafc'
  const bdr   = STATUS_BORDER[booking.status]??'#e2e8f0'
  const isCancelled  = booking.status==='cancelled'
  const isUnassigned = !booking.driver_id && booking.status!=='completed' && booking.status!=='reset' && !isCancelled
  // Reassign / cancel only make sense for a booked trip that hasn't started yet —
  // never for completed, reset, cancelled, or in-progress rides.
  // 'scheduled' + a driver = a routine trip the system auto-assigned; it hasn't
  // started, so ops must be able to change/cancel that driver too.
  const canManageDriver = !!booking.driver_id &&
    ['scheduled','confirmed','assigned','activated'].includes(booking.status)
  // A trip can be dropped while it hasn't started (scheduled / assigned / activated).
  const canDrop = ['scheduled','assigned','activated'].includes(booking.status)
  const cost = costLine(booking)     // 1.7
  const eta  = etaView(booking)      // 1.8

  return (
    <div className="border-t border-gozy-border bg-white flex-shrink-0 shadow-sm max-h-[46vh] overflow-y-auto">
      <div className="flex items-center justify-between px-4 py-2 border-b border-gozy-border sticky top-0 bg-white z-10">
        <span className="text-[10px] text-gozy-faint font-bold tracking-[0.1em]">RIDE DETAIL</span>
        <button onClick={onClose} className="text-gozy-ghost hover:text-gozy-muted text-lg leading-none">×</button>
      </div>
      <div className="px-4 py-3 grid gap-4" style={{ gridTemplateColumns: journey && journey.j.points.length >= 2 ? '1fr 1fr 1.5fr 1.2fr' : '1fr 1fr' }}>
        <div>
          <div className="flex items-center gap-2 mb-2 flex-wrap">
            <span className="text-[9px] font-bold px-2 py-0.5 rounded-md" style={{color,background:bg,border:`1px solid ${bdr}`}}>
              {isUnassigned?'UNASSIGNED':STATUS_LABEL[booking.status]??booking.status.toUpperCase()}
            </span>
            <span className="font-mono text-[12px] text-gozy-text font-bold">{dubaiTimeShort(booking.scheduled_for)}</span>
            <TripChip booking={booking} size="md" />
          </div>
          <div className="text-[13px] text-gozy-text font-semibold mb-0.5">{booking.subscribers?.name??'—'}</div>
          <div className="text-[11px] text-gozy-muted mb-2">{booking.subscribers?.phone??''}</div>
          {/* Every point of the trip, in order — the stops too, not only first and last. */}
          <div className="text-[10px] text-gozy-muted bg-gozy-surface2 rounded-lg px-3 py-2 space-y-0.5">
            {journey && journey.j.points.length >= 2 ? journey.j.points.map((p, i) => (
              <div key={i}>
                {i > 0 && <div className="text-gozy-ghost pl-2">↓</div>}
                <div className="flex items-start gap-1.5">
                  {p.kind === 'pickup' ? <span>📍</span> : p.kind === 'dropoff' ? <span>🏁</span>
                    : <span className="inline-block w-3.5 h-3.5 rounded-[3px] text-white text-[8px] font-bold text-center leading-[14px] flex-shrink-0 mt-px" style={{ background:'#0f6e56' }}>{p.n}</span>}
                  <span>{p.label}</span>
                </div>
              </div>
            )) : (
              <>
                <div>📍 {shortAddress(route.origin)}</div>
                <div className="text-gozy-ghost pl-2">↓</div>
                <div>🏁 {shortAddress(route.dest)}</div>
              </>
            )}
          </div>
          {/* 1.7 — what this ride costs: charged after the ride, booked before it */}
          {cost && (
            <div className="mt-2 inline-flex items-center gap-1.5 text-[11px] font-bold text-gozy-text bg-gozy-surface2 border border-gozy-border rounded-md px-2 py-0.5">
              {cost.text} <span className="font-normal text-gozy-muted">{cost.note}</span>
            </div>
          )}
        </div>
        <div>
          <div className="text-[9px] text-gozy-faint font-bold tracking-[0.1em] mb-1.5">DRIVER</div>
          {isUnassigned ? (
            <>
              <div className="text-[11px] text-red-600 font-semibold mb-2">No driver assigned</div>
              <RingingBox bookingId={booking.id} className="mb-2"/>
              {onAssign && (
                <button onClick={onAssign}
                  className="w-full flex items-center justify-center gap-1.5 text-[11px] font-bold py-2 rounded-lg bg-gozy-teal text-white hover:opacity-90 transition-opacity">
                  <Car size={12}/> Schedule driver
                </button>
              )}
            </>
          ) : (
            <>
              <div className="text-[13px] text-gozy-text font-semibold mb-0.5">{booking.drivers?.name??'—'}</div>
              <div className="text-[10px] font-mono text-gozy-muted mb-1">{booking.drivers?.vehicle_plate??''}</div>
              <div className="text-[10px] text-gozy-ghost mb-1">{booking.drivers?.vehicle_model??''}</div>
              {/* Is his phone alive right now — from drivers.last_seen_at, not the ride trail. */}
              <div className="text-[10px] font-semibold mb-2.5" style={{color: phone?.colour ?? '#94a3b8'}}>
                {phone?.text ?? 'phone — no signal data'}
              </div>
              {/* 1.8 — ETA at the pickup from the backend's on-time check */}
              {eta && (
                <div className="text-[11px] leading-snug mb-2.5 -mt-1">
                  ETA at pickup <span className="font-bold" style={{ color: ETA_COLOUR[eta.tone] }}>{hhmm(eta.at)}</span>
                  {' · '}<span className="font-semibold" style={{ color: ETA_COLOUR[eta.tone] }}>{eta.label}</span>
                  <div className="text-[10px] text-gozy-muted">target {hhmm(eta.target)}{eta.checkedAt ? ` · checked ${hhmm(eta.checkedAt)}` : ''}</div>
                </div>
              )}
              {canManageDriver && (onReassign || onCancelDriver) && (
                <div className="flex flex-col gap-1.5">
                  {onReassign && (
                    <button onClick={onReassign}
                      className="w-full flex items-center justify-center gap-1.5 text-[11px] font-bold py-2 rounded-lg bg-teal-50 text-gozy-teal border border-teal-200 hover:opacity-80 transition-opacity">
                      <RotateCcw size={12}/> Reassign
                    </button>
                  )}
                  {onCancelDriver && (
                    <button onClick={onCancelDriver}
                      className="w-full flex items-center justify-center gap-1.5 text-[11px] font-bold py-2 rounded-lg bg-red-50 text-red-600 border border-red-200 hover:opacity-80 transition-opacity">
                      <UserX size={12}/> Cancel driver
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* ── The journey: what really happened at every point ── */}
        {journey && journey.j.points.length >= 2 && (
          <div className="min-w-0">
            <JourneyBlock j={journey.j} legs={journey.legs} trailKm={journey.trailKm} estKm={estKmOf(booking)} actualKm={booking.km_actual == null ? null : Number(booking.km_actual)} />
          </div>
        )}
        {journey && journey.j.points.length >= 2 && (
          <div className="min-w-0">
            <ChangesBlock changes={journey.changes} />
            <ChatBlock messages={journey.messages} customer={booking.subscribers?.name ?? 'Customer'} driver={booking.drivers?.name ?? 'Driver'} />
          </div>
        )}
      </div>

      {/* Trip-level action: cancel the whole ride */}
      {canDrop && onDrop && (
        <div className="border-t border-gozy-border px-4 py-2.5 bg-slate-50/50">
          <button onClick={onDrop}
            className="w-full flex items-center justify-center gap-1.5 text-[11px] font-bold py-2 rounded-lg bg-red-50 text-red-600 border border-red-200 hover:opacity-80 transition-opacity">
            <Trash2 size={12}/> Drop trip
          </button>
        </div>
      )}
    </div>
  )
}

// ─── ASSIGN DRIVER MODAL ─────────────────────────────────────

function AssignDriverModal({
  booking,
  drivers,
  bookings,
  onAssigned,
  onClose,
}: {
  booking:   Booking
  drivers:   Driver[]
  bookings:  Booking[]
  onAssigned: (driverName: string) => void
  onClose:   () => void
}) {
  const [saving,    setSaving]    = useState(false)
  const [confirming, setConfirming] = useState<Driver|null>(null)
  const [error,     setError]     = useState<string|null>(null)

  const rideMs   = new Date(booking.scheduled_for).getTime()
  // A real clash = the driver already has a live trip LESS THAN 60 min from this
  // pickup. Exactly 60 min apart is fine (a driver finishes one ride and drives to
  // the next — e.g. a customer's back-to-back rides an hour apart). A clash is a
  // WARNING only; ops can still schedule.
  const clashMs  = 60 * 60 * 1000

  // The customer's own team first: main driver, then backup 1, backup 2.
  const sub = booking.subscribers
  const roleOf = (id: string): 'main' | 'backup 1' | 'backup 2' | null =>
    id === sub?.main_driver_id ? 'main' : id === sub?.backup_driver_2_id ? 'backup 1' : id === sub?.backup_driver_3_id ? 'backup 2' : null
  const rank = (r: string | null) => r === 'backup 1' ? 0 : r === 'backup 2' ? 1 : r === 'main' ? 2 : 3

  const classified = drivers
    .filter(d => d.status === 'active')
    .filter(d => d.id !== booking.driver_id)   // never offer the driver who already has it
    .map(d => {
      const conflict = bookings
        .filter(b =>
          b.driver_id === d.id &&
          b.status !== 'completed' &&
          b.status !== 'reset' &&
          b.status !== 'cancelled' &&
          Math.abs(new Date(b.scheduled_for).getTime() - rideMs) < clashMs
        )
        .sort((a, b) =>
          Math.abs(new Date(a.scheduled_for).getTime() - rideMs) -
          Math.abs(new Date(b.scheduled_for).getTime() - rideMs))[0]
      const clashMins = conflict
        ? Math.round(Math.abs(new Date(conflict.scheduled_for).getTime() - rideMs) / 60000)
        : 0
      return { ...d, clash: !!conflict, clashMins, riderName: conflict?.subscribers?.name, role: roleOf(d.id) }
    })
    .sort((a, b) => Number(a.clash) - Number(b.clash) || rank(a.role) - rank(b.role))

  const free  = classified.filter(d => !d.clash)
  const clash = classified.filter(d => d.clash)

  async function handleConfirm() {
    if (!confirming) return
    setSaving(true)
    setError(null)
    try {
      // supabase-js returns { error } instead of throwing — must check it,
      // or a rejected write (e.g. RLS) would falsely report success.
      const { error: dbError } = await supabase
        .from('bookings')
        // Ops "schedules" a driver — the trip is booked but not yet confirmed by
        // the driver. It becomes 'assigned' when the driver confirms in the app.
        .update({ driver_id: confirming.id, status: 'scheduled' })
        .eq('id', booking.id)
      if (dbError) throw dbError
      // Clear any pending cancellation conflict for this booking so it doesn't
      // linger in the Dispatch queue. Truly best-effort — the assignment is done,
      // so a failure here must not surface as an assign error.
      try {
        await supabase.from('driver_conflicts')
          .update({ status: 'resolved', resolved_at: new Date().toISOString() })
          .eq('booking_id', booking.id)
          .eq('status', 'pending')
      } catch (e) {
        console.error('conflict cleanup failed (non-blocking):', e)
      }
      onAssigned(confirming.name)
    } catch (err) {
      console.error('Assign driver error:', err)
      setError('Could not assign the driver. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  const subscriberName = booking.subscribers?.name ?? '?'
  const pickupTime     = dubaiTimeShort(booking.scheduled_for)
  const route          = getRoute(booking.waypoints)

  return (
    <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center z-50">
      <div className="bg-white border border-gozy-border rounded-2xl w-[460px] shadow-xl overflow-hidden">

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gozy-border">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 bg-teal-50 rounded-xl flex items-center justify-center">
              <Car size={16} className="text-gozy-teal"/>
            </div>
            <div>
              <div className="text-[13px] font-semibold text-gozy-text">Schedule Driver</div>
              <div className="text-[10px] text-gozy-muted">{subscriberName} · {pickupTime}</div>
            </div>
          </div>
          <button onClick={onClose} className="text-gozy-ghost hover:text-gozy-muted">
            <X size={16}/>
          </button>
        </div>

        {/* Booking summary */}
        <div className="px-5 py-3 bg-gozy-surface2 border-b border-gozy-border text-[11px] text-gozy-muted">
          📍 {shortAddress(route.origin)} → 🏁 {shortAddress(route.dest)}
        </div>

        {/* Confirm step */}
        {confirming ? (
          <div className="px-5 py-5">
            <div className="bg-gozy-surface2 rounded-xl p-4 mb-4 space-y-2 text-[12px]">
              <div className="flex justify-between"><span className="text-gozy-muted">Subscriber</span><span className="font-semibold text-gozy-text">{subscriberName}</span></div>
              <div className="flex justify-between"><span className="text-gozy-muted">Pickup</span><span className="font-mono font-semibold text-gozy-text">{pickupTime}</span></div>
              <div className="border-t border-gozy-border pt-2 flex justify-between"><span className="text-gozy-muted">Driver</span><span className="font-bold text-gozy-teal">{confirming.name}</span></div>
              <div className="flex justify-between"><span className="text-gozy-muted">Plate</span><span className="font-mono text-gozy-text">{confirming.vehicle_plate}</span></div>
            </div>
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 mb-4 text-[11px] text-amber-700">
              Remember to WhatsApp {subscriberName} with the driver details after scheduling.
            </div>
            {error && (
              <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 mb-4 text-[11px] text-red-700 font-medium">
                {error}
              </div>
            )}
            <div className="flex gap-2">
              <button onClick={handleConfirm} disabled={saving}
                className="flex-1 bg-gozy-teal text-white text-[12px] font-bold py-2.5 rounded-xl hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2">
                {saving ? 'Scheduling...' : <><CheckCircle size={13}/> Confirm</>}
              </button>
              <button onClick={() => setConfirming(null)} disabled={saving}
                className="px-4 bg-gozy-surface2 text-gozy-muted text-[12px] rounded-xl border border-gozy-border hover:bg-gozy-border">
                Back
              </button>
            </div>
          </div>
        ) : (
          /* Driver list */
          <div className="overflow-y-auto max-h-[340px] px-4 py-3 space-y-2">
            {classified.length === 0 && (
              <div className="py-8 text-center text-gozy-muted text-sm">No active drivers found</div>
            )}
            {free.length > 0 && (
              <div className="text-[9px] text-gozy-teal font-bold tracking-[0.12em] mb-1">FREE NOW</div>
            )}
            {free.map(d => (
              <div key={d.id} className="flex items-center justify-between bg-white border border-gozy-border rounded-xl px-3 py-2.5 hover:border-gozy-teal transition-colors">
                <div>
                  <div className="text-[12px] font-semibold text-gozy-text">{d.name}{d.role && <span className={`ml-1.5 text-[9px] font-bold px-1.5 py-0.5 rounded ${d.role === 'main' ? 'bg-slate-100 text-slate-600' : 'bg-teal-50 text-gozy-teal border border-teal-200'}`}>{d.role.toUpperCase()}</span>}</div>
                  <div className="text-[10px] font-mono text-gozy-muted">{d.vehicle_plate} · {d.vehicle_model}</div>
                  {d.phone && (
                    <a href={`tel:${d.phone}`} onClick={e => e.stopPropagation()}
                      className="text-[10px] text-gozy-teal flex items-center gap-1 mt-0.5">
                      <Phone size={8}/> {d.phone}
                    </a>
                  )}
                </div>
                <button onClick={() => setConfirming(d)}
                  className="text-[11px] font-bold px-3 py-1.5 bg-gozy-teal text-white rounded-lg hover:opacity-90 flex-shrink-0 ml-3">
                  Schedule
                </button>
              </div>
            ))}
            {clash.length > 0 && (
              <div className="text-[9px] text-amber-600 font-bold tracking-[0.12em] mt-3 mb-1">CLASH — WITHIN 60 MIN (can still schedule)</div>
            )}
            {clash.map(d => (
              <div key={d.id} className="flex items-center justify-between bg-amber-50/40 border border-amber-200 rounded-xl px-3 py-2.5">
                <div>
                  <div className="text-[12px] font-semibold text-gozy-text">{d.name}{d.role && <span className={`ml-1.5 text-[9px] font-bold px-1.5 py-0.5 rounded ${d.role === 'main' ? 'bg-slate-100 text-slate-600' : 'bg-teal-50 text-gozy-teal border border-teal-200'}`}>{d.role.toUpperCase()}</span>}</div>
                  <div className="text-[10px] font-mono text-gozy-muted">{d.vehicle_plate} · {d.vehicle_model}</div>
                  <div className="text-[10px] text-amber-700 mt-0.5">
                    ⚠ already has a trip {d.clashMins}m away{d.riderName ? ` · ${d.riderName}` : ''}
                  </div>
                </div>
                <button onClick={() => setConfirming(d)}
                  className="text-[11px] font-bold px-3 py-1.5 bg-white text-amber-700 border border-amber-300 rounded-lg hover:bg-amber-50 flex-shrink-0 ml-3">
                  Schedule anyway
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// ─── CANCEL DRIVER DIALOG ────────────────────────────────────

function CancelDriverDialog({ booking, onDone, onClose }: {
  booking: Booking
  onDone: (driverName: string) => void
  onClose: () => void
}) {
  const [saving, setSaving] = useState(false)
  const [reason, setReason] = useState('')
  const [error,  setError]  = useState<string|null>(null)
  const inFlight = useRef(false)

  const rideDate = new Date(booking.scheduled_for).toLocaleDateString('en-CA', { timeZone:'Asia/Dubai' })
  const today    = new Date().toLocaleDateString('en-CA', { timeZone:'Asia/Dubai' })
  const tomorrow = new Date(Date.now()+86400000).toLocaleDateString('en-CA', { timeZone:'Asia/Dubai' })
  const urgency  = rideDate === today ? 'urgent_same_day' : rideDate === tomorrow ? 'urgent_tomorrow' : 'normal'
  const urgencyLabel =
    urgency === 'urgent_same_day' ? 'same-day (L1)' :
    urgency === 'urgent_tomorrow' ? 'tomorrow (L2)'  : 'upcoming (L3)'

  const driverName = booking.drivers?.name ?? 'this driver'

  async function handleConfirm() {
    if (!booking.driver_id || inFlight.current) return
    inFlight.current = true
    setSaving(true); setError(null)
    try {
      // 1. Take the driver off the booking first (idempotent — safe to retry).
      //    No driver => back to 'scheduled' (needs a driver), never 'assigned'.
      const { error: e1 } = await supabase.from('bookings')
        .update({ driver_id: null, status: 'scheduled' })
        .eq('id', booking.id)
      if (e1) throw e1
      // 2. Log the conflict so it appears in the Dispatch queue.
      const { error: e2 } = await supabase.from('driver_conflicts').insert({
        booking_id: booking.id,
        driver_id:  booking.driver_id,
        reason:     reason.trim() || 'Removed by ops',
        urgency,
        status:     'pending',
        flagged_at: new Date().toISOString(),
      })
      if (e2) throw e2
      onDone(driverName)
    } catch (err) {
      console.error('Cancel driver error:', err)
      setError('Could not remove the driver. Please try again.')
    } finally {
      setSaving(false)
      inFlight.current = false
    }
  }

  return (
    <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center z-50" onClick={() => { if (!saving) onClose() }}>
      <div className="bg-white border border-gozy-border rounded-2xl w-[400px] max-w-[92%] shadow-xl overflow-hidden" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-3 px-5 py-4 border-b border-gozy-border">
          <div className="w-9 h-9 bg-red-50 rounded-xl flex items-center justify-center">
            <AlertTriangle size={17} className="text-red-600"/>
          </div>
          <div>
            <div className="text-[14px] font-semibold text-gozy-text">Remove driver from trip?</div>
            <div className="text-[11px] text-gozy-muted">Sends it to the Dispatch queue</div>
          </div>
        </div>

        <div className="px-5 py-4">
          <div className="bg-gozy-surface2 rounded-xl p-4 mb-4 space-y-2 text-[12px]">
            <div className="flex justify-between"><span className="text-gozy-muted">Subscriber</span><span className="font-semibold text-gozy-text">{booking.subscribers?.name ?? '—'}</span></div>
            <div className="flex justify-between"><span className="text-gozy-muted">Pickup</span><span className="font-mono font-semibold text-gozy-text">{dubaiTimeShort(booking.scheduled_for)}</span></div>
            <div className="border-t border-gozy-border pt-2 flex justify-between"><span className="text-gozy-muted">Removing</span><span className="font-bold text-red-600">{driverName}</span></div>
          </div>

          <input value={reason} onChange={e => setReason(e.target.value)}
            placeholder="Reason (optional) — e.g. driver unwell"
            className="w-full text-[12px] border border-gozy-border rounded-lg px-3 py-2.5 mb-1.5 outline-none focus:border-gozy-teal transition-colors text-gozy-text placeholder-gozy-ghost"/>
          <div className="text-[10px] text-gozy-ghost mb-4">Saved to the conflict log for the ops record.</div>

          <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 mb-4 text-[11px] text-amber-700">
            This trip will appear in the <b>Dispatch queue</b> as a <b>{urgencyLabel}</b> conflict, ready to reassign.
          </div>

          {error && (
            <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 mb-4 text-[11px] text-red-700 font-medium">{error}</div>
          )}

          <div className="flex gap-2">
            <button onClick={handleConfirm} disabled={saving}
              className="flex-1 bg-red-600 text-white text-[12px] font-bold py-2.5 rounded-xl hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2">
              {saving ? 'Removing...' : <><UserX size={13}/> Remove driver</>}
            </button>
            <button onClick={onClose} disabled={saving}
              className="px-4 bg-gozy-surface2 text-gozy-muted text-[12px] rounded-xl border border-gozy-border hover:bg-gozy-border">
              Back
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── DROP TRIP DIALOG ────────────────────────────────────────

function DropTripDialog({ booking, onDone, onClose }: {
  booking: Booking
  onDone: () => void
  onClose: () => void
}) {
  const [saving, setSaving] = useState(false)
  const [reason, setReason] = useState('')
  const [error,  setError]  = useState<string|null>(null)
  const inFlight = useRef(false)

  const route = getRoute(booking.waypoints)

  // Is this trip part of a Routine (RS####) or one-day Schedule (S####)?
  // Group trips carry an occurrence_id back to the schedule_occurrences ledger.
  const groupRef  = booking.group_ref ?? ''
  const isGroup   = !!groupRef || !!booking.occurrence_id
  const isRoutine = groupRef.startsWith('RS')
  const groupKind = isRoutine ? 'routine' : 'schedule'

  async function handleConfirm() {
    if (inFlight.current) return
    inFlight.current = true
    setSaving(true); setError(null)
    try {
      // 1. Cancel the booking. Backend handles subscriber + balance.
      //    Guarded with .neq so a retry (after a ledger-sync failure below) matches
      //    zero rows and does NOT re-fire the backend cancel side-effects — a true
      //    no-op on the second click, only the ledger step runs again.
      const { error: e1 } = await supabase.from('bookings')
        .update({ status: 'cancelled' })
        .eq('id', booking.id)
        .neq('status', 'cancelled')
      if (e1) throw e1

      // 2. Schedule-aware ledger sync (the correctness fix).
      //    If this trip came from a Routine/Schedule, close its ledger occurrence
      //    so the backend miss-detector never flags a "missed trip" for a ride we
      //    deliberately dropped. On-demand rides have no occurrence_id — skipped.
      //    'skipped' = a single dropped occurrence; the routine itself keeps running.
      //    Idempotent, so a retry after a partial failure is safe.
      if (booking.occurrence_id) {
        const { error: e2 } = await supabase.from('schedule_occurrences')
          .update({ status: 'skipped', updated_at: new Date().toISOString() })
          .eq('id', booking.occurrence_id)
        if (e2) {
          // Booking is already cancelled; only the ledger needs another try.
          console.error('Ledger sync on drop failed:', e2)
          setError('Trip cancelled, but the schedule didn’t sync yet. Please click again to finish.')
          return
        }
      }

      // 3. Clear any pending Dispatch conflict for this booking (best-effort).
      try {
        await supabase.from('driver_conflicts')
          .update({ status: 'dismissed' })
          .eq('booking_id', booking.id)
          .eq('status', 'pending')
      } catch (e) {
        console.error('conflict cleanup on drop failed (non-blocking):', e)
      }
      onDone()
    } catch (err) {
      console.error('Drop trip error:', err)
      setError('Could not cancel the trip. Please try again.')
    } finally {
      setSaving(false)
      inFlight.current = false
    }
  }

  return (
    <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center z-50" onClick={() => { if (!saving) onClose() }}>
      <div className="bg-white border border-gozy-border rounded-2xl w-[400px] max-w-[92%] shadow-xl overflow-hidden" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-3 px-5 py-4 border-b border-gozy-border">
          <div className="w-9 h-9 bg-red-50 rounded-xl flex items-center justify-center">
            <Trash2 size={17} className="text-red-600"/>
          </div>
          <div>
            <div className="text-[14px] font-semibold text-gozy-text">{isGroup ? 'Skip this trip?' : 'Cancel this trip?'}</div>
            <div className="text-[11px] text-gozy-muted">
              {isGroup ? `Part of ${groupKind} ${groupRef} · skips only this one` : 'The ride will not happen'}
            </div>
          </div>
        </div>

        <div className="px-5 py-4">
          <div className="bg-gozy-surface2 rounded-xl p-4 mb-4 space-y-2 text-[12px]">
            <div className="flex justify-between"><span className="text-gozy-muted">Subscriber</span><span className="font-semibold text-gozy-text">{booking.subscribers?.name ?? '—'}</span></div>
            {booking.booking_ref && (
              <div className="flex justify-between"><span className="text-gozy-muted">Trip</span><span className="font-mono font-semibold text-gozy-text">{booking.booking_ref}</span></div>
            )}
            <div className="flex justify-between"><span className="text-gozy-muted">Pickup</span><span className="font-mono font-semibold text-gozy-text">{dubaiTimeShort(booking.scheduled_for)}</span></div>
            <div className="flex justify-between"><span className="text-gozy-muted">Route</span><span className="font-semibold text-gozy-text text-[11px]">{shortAddress(route.origin)} → {shortAddress(route.dest)}</span></div>
          </div>

          <input value={reason} onChange={e => setReason(e.target.value)}
            placeholder="Reason (optional) — e.g. subscriber cancelled"
            className="w-full text-[12px] border border-gozy-border rounded-lg px-3 py-2.5 mb-4 outline-none focus:border-gozy-teal transition-colors text-gozy-text placeholder-gozy-ghost"/>

          {isGroup ? (
            <div className="bg-gozy-surface2 border border-gozy-border rounded-xl px-4 py-3 mb-4 text-[11px] text-gozy-muted">
              This skips <b className="text-gozy-text">only this trip</b> — the {groupKind} <span className="font-mono text-gozy-teal">{groupRef}</span> keeps running as normal. The subscriber is notified and their balance adjusted. To stop the whole {groupKind}, use the group controls.
            </div>
          ) : (
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 mb-4 text-[11px] text-amber-700">
              This cancels the ride for the subscriber. Your system handles notifying them and the ride balance.
            </div>
          )}

          {error && (
            <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 mb-4 text-[11px] text-red-700 font-medium">{error}</div>
          )}

          <div className="flex gap-2">
            <button onClick={handleConfirm} disabled={saving}
              className="flex-1 bg-red-600 text-white text-[12px] font-bold py-2.5 rounded-xl hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2">
              {saving ? 'Cancelling...' : <><Trash2 size={13}/> {isGroup ? 'Skip this trip' : 'Drop trip'}</>}
            </button>
            <button onClick={onClose} disabled={saving}
              className="px-4 bg-gozy-surface2 text-gozy-muted text-[12px] rounded-xl border border-gozy-border hover:bg-gozy-border">
              Back
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── COMMAND PAGE ─────────────────────────────────────────────

export default function Command() {
  const { bookings, scheduleBookings, drivers, alerts, loading, error, reload } = useCommandData()
  const { driverLive, error: gpsError } = useDriverLive()
  const { setGps } = useStats()
  const [focusDriverId, setFocusDriverId] = useState<string|null>(null)

  // One row per active driver for the panel under the alerts.
  const driverRows = useMemo(() => Object.values(driverLive).map(d => {
    const onRide = bookings.some(b => b.driver_id === d.id &&
      ['on_the_way','journey_started','back_in_car','activated'].includes(b.status))
    return { d, onRide, gps: gpsState(d.age_ms, onRide) }
  }), [driverLive, bookings])

  // Feed the GPS dot in the top bar: how many drivers we can hear right now.
  const gpsSummary = useMemo(() => {
    let live = 0, stale = 0, lost = 0
    Object.values(driverLive).forEach(d => {
      const onRide = bookings.some(b => b.driver_id === d.id &&
        ['on_the_way','journey_started','back_in_car','activated'].includes(b.status))
      const s = gpsState(d.age_ms, onRide)
      if (s === 'live') live++; else if (s === 'stale') stale++; else lost++
    })
    return { live, stale, lost }
  }, [driverLive, bookings])

  const gpsKey = Object.keys(driverLive).length ? `${gpsSummary.live}/${gpsSummary.stale}/${gpsSummary.lost}` : ''
  useEffect(() => {
    setGps(gpsKey ? gpsSummary : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpsKey, setGps])

  // The one GPS line in Ride detail: "phone live 4s · on this ride 12 min".
  const phoneLineFor = (b: Booking): { text:string; colour:string } | undefined => {
    if (!b.driver_id) return undefined
    const d = driverLive[b.driver_id]
    if (!d) return { text: 'phone — driver not active', colour: '#94a3b8' }
    const onRide = ['on_the_way','journey_started','back_in_car','activated'].includes(b.status)
    const state  = gpsState(d.age_ms, onRide)
    const colour = state === 'live' ? '#16a34a' : state === 'stale' ? '#d97706' : '#dc2626'
    let text = `phone ${ageLabel(d.age_ms, state)}`
    if (b.journey_started_at) {
      const mins = Math.round((Date.now() - new Date(b.journey_started_at).getTime()) / 60000)
      if (isFinite(mins) && mins >= 0) text += ` · on this ride ${mins} min`
    }
    return { text, colour }
  }
  const [selected,       setSelected]       = useState<Booking|null>(null)
  // The drawer follows the live row, not the snapshot clicked a minute ago.
  const selectedLive = useMemo(
    () => selected ? (bookings.find(b => b.id === selected.id) ?? selected) : null,
    [selected, bookings])

  // ── Journey data: live rides + the open one ──
  const journeyData = useJourney(bookings, selectedLive?.id ?? null)

  const liveRows: LiveRow[] = useMemo(() => {
    const now = Date.now()
    return bookings
      .filter(b => ['on_the_way','arrived','waiting','journey_started','back_in_car','activated'].includes(b.status))
      .map(b => {
        const j  = buildJourney(b, journeyData.stops[b.id])
        const d  = b.driver_id ? driverLive[b.driver_id] : undefined
        const onRide = ['on_the_way','journey_started','back_in_car','activated'].includes(b.status)
        const lost = !d || gpsState(d.age_ms, onRide) === 'lost'
        const line = liveLine(j, {
          driverPos: d?.hasPosition ? { lat: d.lat, lng: d.lng } : null,
          speedKmh:  d?.speed_kmh ?? null,
          gpsLost:   lost,
          trailKm:   sumTrailKm(journeyData.trail[b.id] ?? []),
          estKm:     estKmOf(b),
          googleEta: freshEta(b, now),
        }, now)
        return { b, driver: b.drivers?.name ?? '—', line }
      })
      .sort((a, b) => (new Date(a.b.scheduled_for ?? 0).getTime() || 0) - (new Date(b.b.scheduled_for ?? 0).getTime() || 0))
  }, [bookings, journeyData.stops, journeyData.trail, driverLive])

  const journeyView: JourneyView | undefined = useMemo(() => {
    if (!selectedLive) return undefined
    const j = buildJourney(selectedLive, journeyData.stops[selectedLive.id])
    const trail = journeyData.trail[selectedLive.id] ?? []
    return { j, legs: legKms(j, trail), trailKm: sumTrailKm(trail), changes: journeyData.changes, messages: journeyData.messages }
  }, [selectedLive, journeyData.stops, journeyData.trail, journeyData.changes, journeyData.messages])

  // ── Alerts the Command page raises itself (all L2) ──
  const extraAlerts: Alert[] = useMemo(() => {
    const out: Alert[] = []
    const now = Date.now()
    // Tomorrow's trip still not confirmed by the driver. The driver app rings him at
    //    09:00, 15:30 and 16:45; at 17:00 the gate takes the trip away from him. We warn
    //    from the second ring (15:30) until the gate (17:00), Dubai time.
    const dubai = new Date(new Date(now).toLocaleString('en-US', { timeZone: 'Asia/Dubai' }))
    const minsOfDay = dubai.getHours() * 60 + dubai.getMinutes()
    if (minsOfDay >= 15 * 60 + 30 && minsOfDay < 17 * 60) {
      const tomorrow = new Date(now + 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })
      scheduleBookings
        .filter(b => b.driver_id && b.status === 'scheduled' &&
          new Date(b.scheduled_for).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' }) === tomorrow)
        .forEach(b => {
          const name = b.drivers?.name ?? 'Driver'
          out.push({
            id: `notconfirmed-${b.id}`, type: 'not_confirmed', level: 2 as const,
            title: `Not confirmed · ${name}`, subtitle: `${name} · ${b.subscribers?.name ?? '?'}`,
            time: new Date(now).toISOString(), actionLabel: 'Open trip',
            bookingId: b.id, driverId: b.driver_id as string, pickupAt: b.scheduled_for,
            personName: `${b.subscribers?.name ?? '?'} · tomorrow`,
            route: `${name} hasn't confirmed · gate 17:00`,
          })
        })
    }
    // 1.9 — the backend's on-time check (P2.6) already sent these to ops WhatsApp;
    // here they stay on screen until the driver moves or arrives.
    bookings
      .filter(b => b.driver_id && !['completed','cancelled','reset','no_show'].includes(b.status) && !b.arrived_at)
      // an old ride stuck in a state for hours is not a live alert any more
      .filter(b => new Date(b.scheduled_for).getTime() > now - 2 * 3600_000)
      .forEach(b => {
        const name = b.drivers?.name ?? 'Driver'
        const cust = b.subscribers?.name ?? '?'
        const ev = etaView(b, now)
        if (b.late_alerted_at && ev?.tone !== 'green') {   // caught up since → no card
          out.push({
            id: `late-${b.id}`, type: 'driver_running_late', level: 2 as const,
            title: `Running late · ${name}`, subtitle: `${cust} · ${name}`,
            time: b.late_alerted_at, actionLabel: 'Give to backup', secondaryLabel: 'Open trip',
            bookingId: b.id, driverId: b.driver_id as string, pickupAt: b.scheduled_for,
            personName: `${cust} · ${name}${ev ? ` ETA ${hhmm(ev.at)}` : ''}`,
            route: ev ? `${ev.label} · target ${hhmm(ev.target)}` : `alerted ${hhmm(parseTs(b.late_alerted_at))}`,
          })
        } else if (!b.late_alerted_at && b.not_left_alerted_at && !b.en_route_at) {
          out.push({
            id: `notleft-${b.id}`, type: 'driver_not_left', level: 2 as const,
            title: `Hasn't left · ${name}`, subtitle: `${cust} · ${name}`,
            time: b.not_left_alerted_at, actionLabel: 'Give to backup', secondaryLabel: 'Open trip',
            bookingId: b.id, driverId: b.driver_id as string, pickupAt: b.scheduled_for,
            personName: `${cust} · ${name} hasn't tapped On the way`,
            route: `alerted ${hhmm(parseTs(b.not_left_alerted_at))} · no "On the way" tap yet`,
          })
        }
      })
    return out
  }, [bookings, scheduleBookings])

  const allAlerts = useMemo(
    () => [...alerts, ...extraAlerts].sort((a, b) => a.level - b.level),
    [alerts, extraAlerts])

  const [assignBooking,  setAssignBooking]   = useState<Booking|null>(null)
  const [cancelBooking,  setCancelBooking]   = useState<Booking|null>(null)
  const [dropBooking,    setDropBooking]     = useState<Booking|null>(null)
  const [successMsg,     setSuccessMsg]      = useState<string|null>(null)

  // Called when "Assign driver" alert button is clicked
  function handleAlertAction(alert: Alert) {
    if (alert.type === 'unassigned_ride' && alert.bookingId) {
      const booking = bookings.find(b => b.id === alert.bookingId)
      if (booking) setAssignBooking(booking)
    } else if (alert.type === 'not_confirmed') {
      const booking = scheduleBookings.find(b => b.id === alert.bookingId)
      if (booking) setSelected(booking)
    } else if (alert.type === 'driver_not_left' || alert.type === 'driver_running_late') {
      // Give to backup: the Schedule Driver window, main + backups listed first.
      const booking = bookings.find(b => b.id === alert.bookingId)
      if (booking) setAssignBooking(booking)
    }
  }

  // Second button on a card: open the trip.
  function handleAlertSecondary(alert: Alert) {
    const booking = bookings.find(b => b.id === alert.bookingId) ?? scheduleBookings.find(b => b.id === alert.bookingId)
    if (booking) setSelected(booking)
  }

  function handleAssigned(driverName: string) {
    setAssignBooking(null)
    setSelected(null)            // close the ride drawer — its data is now stale
    setSuccessMsg(`${driverName} scheduled — waiting for driver to confirm`)
    setTimeout(() => setSuccessMsg(null), 4000)
    reload()
  }

  function handleDriverCancelled(driverName: string) {
    setCancelBooking(null)
    setSelected(null)
    setSuccessMsg(`${driverName} removed — trip sent to Dispatch`)
    setTimeout(() => setSuccessMsg(null), 4000)
    reload()
  }

  function handleTripDropped() {
    setDropBooking(null)
    setSelected(null)
    setSuccessMsg('Trip cancelled')
    setTimeout(() => setSuccessMsg(null), 4000)
    reload()
  }

  if (loading) return (
    <div className="flex-1 flex items-center justify-center bg-gozy-bg">
      <div className="flex items-center gap-3">
        <div className="w-2 h-2 bg-gozy-teal rounded-full animate-pulse2"/>
        <span className="text-gozy-muted text-sm">Loading command data...</span>
      </div>
    </div>
  )

  return (
    <RingingProvider bookings={scheduleBookings} drivers={drivers}>
    <div className="flex-1 flex flex-col overflow-hidden bg-gozy-bg">

      {/* Assign driver modal */}
      {assignBooking && (
        <AssignDriverModal
          booking={assignBooking}
          drivers={drivers}
          bookings={scheduleBookings}
          onAssigned={handleAssigned}
          onClose={() => setAssignBooking(null)}
        />
      )}

      {/* Cancel driver dialog */}
      {cancelBooking && (
        <CancelDriverDialog
          booking={cancelBooking}
          onDone={handleDriverCancelled}
          onClose={() => setCancelBooking(null)}
        />
      )}

      {/* Drop trip dialog */}
      {dropBooking && (
        <DropTripDialog
          booking={dropBooking}
          onDone={handleTripDropped}
          onClose={() => setDropBooking(null)}
        />
      )}

      {/* Success toast */}
      {successMsg && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50">
          <div className="bg-gozy-teal text-white text-[12px] font-semibold px-6 py-3 rounded-full flex items-center gap-2 shadow-lg">
            <CheckCircle size={14}/> {successMsg}
            <button onClick={() => setSuccessMsg(null)} className="ml-2 hover:opacity-70"><X size={12}/></button>
          </div>
        </div>
      )}

      {/* A read that failed says so. It never turns into invented rides. */}
      {(error || gpsError || journeyData.error) && (
        <div className="bg-red-50 border-b border-red-200 px-4 py-1.5 flex items-center justify-between flex-shrink-0 gap-3">
          <span className="text-[11px] text-red-700 font-semibold truncate">
            {error ? `Could not load the board — ${error}`
              : gpsError ? `Could not read driver positions — ${gpsError}`
              : `Could not read the journey — ${journeyData.error}`}
          </span>
          <button onClick={reload} className="flex items-center gap-1.5 text-[10px] text-red-700 hover:text-red-800 font-semibold transition-colors flex-shrink-0">
            <RefreshCw size={10}/> Try again
          </button>
        </div>
      )}

      <div className="flex-1 grid overflow-hidden" style={{gridTemplateColumns:'260px 1fr 240px',gap:'1px',background:'#e2e8f0'}}>
        <div className="overflow-hidden flex flex-col shadow-sm">
          <SchedulePanel bookings={scheduleBookings} selected={selected?.id} live={liveRows} onSelect={b=>setSelected(prev=>prev?.id===b.id?null:b)}/>
        </div>
        <div className="overflow-hidden flex flex-col shadow-sm">
          <DubaiMap bookings={bookings} drivers={drivers} driverLive={driverLive} selected={selected?.id}
            stopsByBooking={journeyData.stops}
            onSelect={b=>setSelected(prev=>prev?.id===b.id?null:b)}
            focusDriverId={focusDriverId} onFocused={()=>setFocusDriverId(null)}/>
          {selectedLive && <RideDrawer booking={selectedLive} onClose={()=>setSelected(null)}
            onAssign={()=>setAssignBooking(selectedLive)}
            onReassign={()=>setAssignBooking(selectedLive)}
            onCancelDriver={()=>setCancelBooking(selectedLive)}
            onDrop={()=>setDropBooking(selectedLive)}
            phone={phoneLineFor(selectedLive)}
            journey={journeyView}/>}
        </div>
        <div className="overflow-hidden flex flex-col shadow-sm">
          <div className="flex-1 min-h-0 overflow-hidden">
            <AlertQueue alerts={allAlerts} onAction={handleAlertAction} onSecondary={handleAlertSecondary}/>
          </div>
          <DriverPanel rows={driverRows} onFocus={setFocusDriverId}/>
        </div>
      </div>
    </div>
    </RingingProvider>
  )
}
