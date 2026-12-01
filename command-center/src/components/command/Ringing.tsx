// ============================================================
// GOZY — Command page: "which driver is the system ringing" (task 3.3)
// File: gozy-ops/src/components/command/Ringing.tsx   (NEW, 21 Nov 2026)
//
// RingingProvider reads the engine's rings for the rides that have no driver
// (every 10 seconds); RingingBox shows them on the alert card and in the ride
// detail. Read only. If the rings cannot be read, the box simply is not shown.
// ============================================================

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { supabase } from '../../lib/supabase'
import { Offer, Ring, RingRide, clock, ringOf } from '../../lib/ringing'

const TEAL = '#217a81'
const AHEAD_MS = 36 * 3600_000        // rides of today and tomorrow
const MAX_RIDES = 150

interface RideLite extends RingRide { id: string; scheduled_for: string }
interface Ctx { rides: Map<string, RideLite>; offers: Map<string, Offer[]>; name: (id: string) => string; ready: boolean }
const RingingCtx = createContext<Ctx | null>(null)

export function RingingProvider({ bookings, drivers, children }: { bookings: RideLite[]; drivers: { id: string; name: string }[]; children: ReactNode }) {
  const [offers, setOffers] = useState<Map<string, Offer[]>>(new Map())
  const [ready, setReady] = useState(false)
  // rides with no driver, not over, from now back 12 h to 36 h ahead
  const open = useMemo(() => {
    const now = Date.now()
    return bookings.filter(b => !b.driver_id && !['completed', 'cancelled', 'reset'].includes(String(b.status)) &&
      new Date(b.scheduled_for).getTime() > now - 12 * 3600_000 && new Date(b.scheduled_for).getTime() < now + AHEAD_MS).slice(0, MAX_RIDES)
  }, [bookings])
  const ids = open.map(b => b.id).sort().join(',')
  const run = useRef(0)
  useEffect(() => {
    if (!ids) { setOffers(new Map()); setReady(true); return }
    const list = ids.split(',')
    let alive = true
    const read = async () => {
      const me = ++run.current
      const rows: Offer[] = []
      for (let i = 0; i < list.length; i += 75) {
        const r = await supabase.from('assignment_offers').select('booking_id,driver_id,stage,status,offered_at,expires_at').in('booking_id', list.slice(i, i + 75))
        if (r.error) { if (alive && me === run.current) { setReady(false) } return }      // not readable → no box at all
        rows.push(...((r.data ?? []) as Offer[]))
      }
      if (!alive || me !== run.current) return
      const m = new Map<string, Offer[]>()
      for (const o of rows) { const a = m.get(o.booking_id); if (a) a.push(o); else m.set(o.booking_id, [o]) }
      setOffers(m); setReady(true)
    }
    void read()
    const t = setInterval(() => { void read() }, 10_000)
    return () => { alive = false; clearInterval(t) }
  }, [ids])
  const value = useMemo<Ctx>(() => {
    const names = new Map(drivers.map(d => [d.id, d.name]))
    return { rides: new Map(bookings.map(b => [b.id, b])), offers, name: id => names.get(id) ?? 'a driver', ready }
  }, [bookings, drivers, offers, ready])
  return <RingingCtx.Provider value={value}>{children}</RingingCtx.Provider>
}

/** The box. Shows nothing when the ride has a driver, is over, or the rings cannot be read. */
export function RingingBox({ bookingId, className = '' }: { bookingId?: string | null; className?: string }) {
  const ctx = useContext(RingingCtx)
  const [now, setNow] = useState(Date.now())
  const ride = bookingId && ctx ? ctx.rides.get(bookingId) : undefined
  const ring: Ring | null = ride && ctx?.ready ? ringOf(ride, ctx.offers.get(ride.id) ?? [], now) : null
  const ticking = ring?.kind === 'ringing' || ring?.kind === 'next'
  useEffect(() => {
    if (!ticking) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [ticking])
  if (!ring || !ctx) return null
  const before = 'before' in ring && ring.before.length
    ? <div className="text-[10px] text-gozy-ghost mt-0.5">{ring.before.map(b => `${ctx.name(b.driverId)}: ${b.answer === 'said_no' ? 'said no' : 'no answer'}`).join(' · ')}</div> : null
  const shell = (bg: string, color: string, head: ReactNode, body: ReactNode) => (
    <div className={`rounded-lg px-2.5 py-2 text-[11px] leading-snug ${className}`} style={{ background: bg }} data-ring={ring.kind}>
      <div className="flex items-center justify-between gap-2 text-[9px] font-extrabold tracking-[0.06em] mb-0.5" style={{ color }}>{head}</div>
      {body}{before}
    </div>
  )
  const dot = <span className="inline-block w-[7px] h-[7px] rounded-full mr-1.5 animate-pulse2" style={{ background: TEAL }}/>
  if (ring.kind === 'ringing') return shell('#eef7f6', TEAL,
    <><span className="whitespace-nowrap">{dot}RINGING</span><span className="font-mono text-[13px]" data-ring-clock>{clock(ring.until - now)}</span></>,
    <div className="text-gozy-text"><span className="text-gozy-muted">{ring.stage === 'main' ? 'Main driver' : ring.drivers.length > 1 ? 'Backups' : 'Backup'}: </span><b>{ring.drivers.map(ctx.name).join(' · ')}</b></div>)
  if (ring.kind === 'next') return shell('#eef7f6', TEAL, <span className="whitespace-nowrap">{dot}RINGING</span>, <div className="text-gozy-text">Moving to the next drivers.</div>)
  if (ring.kind === 'nobody') return shell('#fef2f2', '#b91c1c', <span>NOBODY ACCEPTED</span>, <div className="text-gozy-text">Give it a driver by hand.</div>)
  if (ring.kind === 'held') return shell('#f8fafc', '#64748b', <span>NOT RINGING</span>, <div className="text-gozy-text">Ops took the driver off. It waits for you.</div>)
  return shell('#f8fafc', '#64748b', <span>NOT RINGING</span>, <div className="text-gozy-text">No driver is being asked for this ride.</div>)
}
