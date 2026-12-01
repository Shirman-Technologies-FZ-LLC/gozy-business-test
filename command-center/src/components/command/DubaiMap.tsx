/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useCallback, useMemo, useState } from 'react'
import { Booking, Driver } from '../../types'
import { dubaiTimeShort, getRoute, shortAddress } from '../../lib/utils'
import { DriverLiveMap, GpsState, gpsState, ageLabel } from '../../hooks/useDriverLive'
import { StopRow, PointState, buildJourney, hhmm } from '../../lib/journey'

declare const google: any

const DUBAI_CENTER = { lat: 25.1972, lng: 55.2744 }

// Driver ride states.
const ON_RIDE   = ['on_the_way','journey_started','back_in_car','activated']
const FINISHING = ['arrived','waiting']

// A trip stops showing a pickup pin once the subscriber is in the car / it's over.
const NO_PICKUP = ['journey_started','back_in_car','completed','cancelled','reset']

// ── One rule, two colours ──────────────────────────────────────
// The CAR is the ride. The RING is the GPS. Nothing else.
type RideState = 'onride' | 'finishing' | 'free'
const CAR_COLOR:  Record<RideState,string> = { onride:'#0f6e56', finishing:'#d97706', free:'#2563eb' }
const CAR_LABEL:  Record<RideState,string> = { onride:'On a ride', finishing:'At the pickup', free:'Free' }
const RING_COLOR: Record<GpsState,string>  = { live:'#16a34a', stale:'#d97706', lost:'#dc2626' }
const CHIP_INK:   Record<GpsState,string>  = { live:'#16a34a', stale:'#d97706', lost:'#dc2626' }
const CHIP_BG:    Record<GpsState,string>  = { live:'#f0fdf4', stale:'#fffbeb', lost:'#fef2f2' }
const CHIP_EDGE:  Record<GpsState,string>  = { live:'#bbf7d0', stale:'#fde68a', lost:'#fecaca' }

// Gozy green — the same green the customer sees on the tracking link.
const TRACK_GREEN = '#0f6e56'

// How far ahead the default map looks.
const WINDOW_MS = 3 * 60 * 60 * 1000

// ── Icon builders (SVG data-URIs) ─────────────────────────────

/** The car, plus the age chip beside it. One marker, so they never drift apart. */
function carIconUrl(carColor: string, ringColor: string, ringWidth: number, chip: string, state: GpsState): string {
  const chipW = Math.max(34, Math.round(chip.length * 6.4) + 14)
  const w = 46 + chipW
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="40" viewBox="0 0 ${w} 40">` +
    `<circle cx="20" cy="20" r="${18 - ringWidth / 2}" fill="#ffffff" stroke="${ringColor}" stroke-width="${ringWidth}"/>` +
    `<rect x="14" y="9" width="12" height="22" rx="5" fill="${carColor}"/>` +
    `<rect x="16" y="12" width="8" height="5" rx="2" fill="#ffffff" opacity="0.9"/>` +
    `<rect x="16" y="23" width="8" height="5" rx="2" fill="#ffffff" opacity="0.9"/>` +
    `<rect x="44" y="12" width="${chipW}" height="16" rx="8" fill="${CHIP_BG[state]}" stroke="${CHIP_EDGE[state]}"/>` +
    `<text x="${44 + chipW / 2}" y="23.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="10" font-weight="${state === 'lost' ? 700 : 500}" fill="${CHIP_INK[state]}">${chip}</text>` +
    `</svg>`
  return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg)
}

// Pickup pin = a pill showing the time; red with "!" when unassigned, teal otherwise.
function pickupIcon(timeStr: string, unassigned: boolean) {
  const color = unassigned ? '#dc2626' : '#00a589'
  const dot = unassigned
    ? `<circle cx="14" cy="13" r="7" fill="${color}"/><text x="14" y="17" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="800" fill="#ffffff">!</text>`
    : `<circle cx="14" cy="13" r="5.5" fill="${color}"/>`
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="70" height="38" viewBox="0 0 70 38">` +
    `<rect x="1" y="1" width="66" height="24" rx="12" fill="#ffffff" stroke="${color}" stroke-width="2"/>` +
    dot +
    `<text x="26" y="17" font-family="ui-monospace,monospace" font-size="12" font-weight="700" fill="#0f172a">${timeStr}</text>` +
    `<path d="M30 25 L35 32 L40 25 Z" fill="${color}"/>` +
    `</svg>`
  return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg), w:70, h:38, ax:35, ay:32 }
}

/** The tracking-link pin: rounded square + tail. Same shape the customer sees. */
function squarePin(fill: string, inner: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="46" viewBox="0 0 40 46">` +
    `<rect x="3" y="3" width="34" height="34" rx="8" fill="${fill}"/>` +
    `<path d="M20 37 L16 37 L20 43 L24 37 Z" fill="${fill}"/>` + inner + `</svg>`
}
// Pin colour by what happened there: done = the tracking link's grey, here = amber, else green.
const PIN_DONE = '#C9D3D0'
const PIN_HERE = '#d97706'
function pinFill(state: PointState | undefined) {
  return state === 'done' ? PIN_DONE : state === 'here' ? PIN_HERE : TRACK_GREEN
}
function dropoffIcon(state?: PointState) {
  const svg = squarePin(pinFill(state),
    `<g fill="#ffffff"><rect x="13" y="10" width="2.4" height="20" rx="1"/>` +
    `<path d="M15.4 10 L28 10 L25.2 15.2 L28 20.4 L15.4 20.4 Z"/></g>`)
  return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg), w:34, h:39, ax:17, ay:38 }
}
function stopIcon(n: number, state?: PointState) {
  const svg = squarePin(pinFill(state),
    `<text x="20" y="26.5" text-anchor="middle" font-family="system-ui,sans-serif" font-size="17" font-weight="700" fill="#ffffff">${n}</text>`)
  return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg), w:34, h:39, ax:17, ay:38 }
}
/** Small pill beside a point of the open ride: "left 07:37 ✓" · "here · 4 min" · "~07:50". */
function noteIcon(text: string, ink: string) {
  const w = Math.max(40, Math.round(text.length * 6) + 14)
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="18" viewBox="0 0 ${w} 18">` +
    `<rect x="0.5" y="0.5" width="${w - 1}" height="17" rx="4" fill="#ffffff" stroke="#e2e8f0"/>` +
    `<text x="${w / 2}" y="12.5" text-anchor="middle" font-family="system-ui,sans-serif" font-size="10" font-weight="600" fill="${ink}">${text}</text></svg>`
  return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg), w, h:18, ax:-20, ay:30 }
}
/** The ride number, sitting on its own line. */
function refIcon(text: string) {
  const w = Math.max(44, Math.round(text.length * 7) + 16)
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="22" viewBox="0 0 ${w} 22">` +
    `<rect x="1" y="1" width="${w - 2}" height="20" rx="10" fill="#ecfdf5" stroke="#a7f3d0"/>` +
    `<text x="${w / 2}" y="15" text-anchor="middle" font-family="ui-monospace,monospace" font-size="11" font-weight="700" fill="#047857">${text}</text></svg>`
  return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg), w, h:22, ax:w/2, ay:11 }
}

type Pt = { lat: number; lng: number; address: string }

/** Pickup, the stops in between, and the drop-off — from the booking's waypoints. */
function pointsOf(b: Booking): { pickup: Pt | null; stops: Pt[]; dropoff: Pt | null; all: Pt[] } {
  let wp: any[] = []
  try {
    const parsed = typeof b.waypoints === 'string' ? JSON.parse(b.waypoints || '[]') : (b.waypoints ?? [])
    wp = Array.isArray(parsed) ? parsed : []
  } catch { wp = [] }
  const num = (w: any): Pt | null => {
    const lat = Number(w?.lat), lng = Number(w?.lng)
    return isFinite(lat) && isFinite(lng) ? { lat, lng, address: String(w?.address ?? '') } : null
  }
  const pts = wp.map(num).filter((p): p is Pt => p !== null)
  return {
    pickup:  pts[0] ?? null,
    stops:   pts.length > 2 ? pts.slice(1, -1) : [],
    dropoff: pts.length > 1 ? pts[pts.length - 1] : null,
    all:     pts,
  }
}

// Escape user-supplied text before it goes into InfoWindow HTML.
function esc(s: unknown): string {
  return String(s ?? '').replace(/[<>&]/g, c => ({ '<':'&lt;', '>':'&gt;', '&':'&amp;' }[c] as string))
}

// Hoisted so it doesn't remount on every parent re-render (the 5s GPS poll).
function LayerToggle({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <button onClick={onClick}
      style={{ fontSize:10, fontWeight:700, padding:'3px 9px', borderRadius:20, cursor:'pointer',
        border:`1px solid ${active ? '#00a589' : '#e2e8f0'}`, background: active ? '#00a589' : '#ffffff', color: active ? '#ffffff' : '#64748b' }}>
      {label}
    </button>
  )
}

function Count({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <span style={{ fontSize:10, color, display:'flex', alignItems:'center', gap:4, whiteSpace:'nowrap' }}>
      <span style={{ width:8, height:8, borderRadius:'50%', background:color }} />{children}
    </span>
  )
}

interface Props {
  bookings:       Booking[]
  drivers:        Driver[]
  driverLive:     DriverLiveMap
  selected?:      string
  onSelect:       (b: Booking) => void
  /** Set by the driver panel: fly the map to this driver, then clear it. */
  focusDriverId?: string | null
  onFocused?:     () => void
  /** Per ride: arrived / left at each stop, so the chain can show done / here / planned. */
  stopsByBooking?: Record<string, StopRow[]>
}

/**
 * How the car moves.
 *
 * The car is only ever drawn ON THE STRAIGHT LINE between the previous server
 * point and the newest one — nowhere else. It slides from one to the next over
 * the real gap between fixes (1–4 s, ease-out). No prediction, no guessing:
 * when the server stops sending, the car stops where the last point was.
 * A jump bigger than ~5 km is placed, not flown.
 */
const ANIM_MS      = 1000
const GLIDE_MAX_MS = 4000

type Motion = {
  from:    { lat: number; lng: number }
  to:      { lat: number; lng: number }
  start:   number
  glideMs: number
  fixKey:  string
  fixAt:   number
  drawn:   { lat: number; lng: number } | null   // last position handed to the marker
}

function positionAt(m: Motion, now: number): { lat: number; lng: number } {
  const t = Math.max(0, Math.min(1, (now - m.start) / m.glideMs))
  const e = 1 - Math.pow(1 - t, 2)
  return { lat: m.from.lat + (m.to.lat - m.from.lat) * e,
           lng: m.from.lng + (m.to.lng - m.from.lng) * e }
}

let mapsLoadPromise: Promise<void> | null = null
function loadGoogleMaps(apiKey: string): Promise<void> {
  if (mapsLoadPromise) return mapsLoadPromise
  mapsLoadPromise = new Promise((resolve, reject) => {
    if (typeof google !== 'undefined' && google?.maps) { resolve(); return }
    const s = document.createElement('script')
    s.src = `https://maps.googleapis.com/maps/api/js?key=${apiKey}`
    s.async = true; s.defer = true
    s.onload = () => resolve()
    s.onerror = () => { mapsLoadPromise = null; reject(new Error('Google Maps failed to load')) }
    document.head.appendChild(s)
  })
  return mapsLoadPromise
}

export default function DubaiMap({ bookings, drivers, driverLive, selected, onSelect, focusDriverId, onFocused, stopsByBooking }: Props) {
  const mapRef         = useRef<HTMLDivElement>(null)
  const mapInstance    = useRef<any>(null)
  const markersRef     = useRef<Map<string, any>>(new Map())
  const linesRef       = useRef<Map<string, any>>(new Map())
  const motionRef      = useRef<Map<string, Motion>>(new Map())
  const infoWindowRef  = useRef<any>(null)
  const initializedRef = useRef(false)
  const focusRef       = useRef<string | null>(null)

  const [layers, setLayers] = useState({ drivers: true, pickups: true, dropoffs: false })
  const [span,   setSpan]   = useState<'3h' | 'today'>('3h')

  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY
  const hasKey = Boolean(apiKey && apiKey !== 'your_google_maps_api_key_here')

  // ── Drivers: the car says what he is doing, the ring says if we can hear him ──
  const driverMarkers = useMemo(() => Object.values(driverLive).map(d => {
    const driver = drivers.find(x => x.id === d.id)
    const active = bookings.find(b => b.driver_id === d.id && [...ON_RIDE, ...FINISHING].includes(b.status))
    const ride: RideState = active && ON_RIDE.includes(active.status) ? 'onride'
      : active && FINISHING.includes(active.status) ? 'finishing' : 'free'
    const gps = gpsState(d.age_ms, ride === 'onride')
    return { d, driver, active, ride, gps, chip: ageLabel(d.age_ms, gps) }
  }), [driverLive, drivers, bookings])

  const lostCountMemo = useMemo(
    () => driverMarkers.filter(m => m.gps === 'lost').length,
    [driverMarkers]
  )

  // Trips that should show a pin, inside the chosen time window.
  const tripPins = useMemo(() => {
    const cutoff = Date.now() + WINDOW_MS
    return bookings
      .filter(b => !NO_PICKUP.includes(b.status))
      .filter(b => span === 'today' || !b.scheduled_for || new Date(b.scheduled_for).getTime() <= cutoff)
      .map(b => ({ b, ...pointsOf(b) }))
  }, [bookings, span])

  const unassignedCount = tripPins.filter(t => !t.b.driver_id).length

  // Only one chain on the map at a time: the ride you opened, plus any live ride.
  const chained = useMemo(() => {
    const ids = new Set<string>()
    if (selected) ids.add(selected)
    bookings.forEach(b => { if ([...ON_RIDE, ...FINISHING].includes(b.status)) ids.add(b.id) })
    return bookings.filter(b => ids.has(b.id)).map(b => ({ b, ...pointsOf(b) }))
  }, [bookings, selected])

  // Dim everything except the focused trip's markers.
  const applyFocus = useCallback(() => {
    const f = focusRef.current
    markersRef.current.forEach(m => {
      const base = m.__baseOpacity ?? 1
      m.setOpacity(!f || m.__focusKey === f ? base : 0.2)
    })
    linesRef.current.forEach(l => {
      l.setOptions({ strokeOpacity: !f || l.__focusKey === f ? (l.__baseOpacity ?? 0.85) : 0.2 })
    })
  }, [])

  const updateMarkers = useCallback(() => {
    const map = mapInstance.current
    if (!map) return
    try { if (!google?.maps) return } catch { return }
    const seen = new Set<string>()
    const seenLines = new Set<string>()

    const bindClick = (marker: any, focusKey: string, info: string, booking?: Booking) => {
      google.maps.event.clearListeners(marker, 'click')
      marker.addListener('click', () => {
        if (infoWindowRef.current) infoWindowRef.current.close()
        infoWindowRef.current = new google.maps.InfoWindow({ content: info })
        infoWindowRef.current.open(map, marker)
        focusRef.current = focusKey
        applyFocus()
        if (booking) onSelect(booking)
      })
    }

    // ── Driver cars ──
    driverMarkers.forEach(({ d, driver, active, ride, gps, chip }) => {
      if (!d.hasPosition) return          // never sent a position — nothing to draw
      const id = `driver-${d.id}`
      seen.add(id)
      const carColor  = CAR_COLOR[ride]
      const ringColor = RING_COLOR[gps]
      const isSel = active ? selected === active.id : false
      const scale = isSel ? 1.18 : 1
      const url   = carIconUrl(carColor, ringColor, gps === 'lost' ? 4 : 3, chip, gps)
      const chipW = Math.max(34, Math.round(chip.length * 6.4) + 14)
      const w = (46 + chipW) * scale, h = 40 * scale
      const icon = { url, scaledSize: new google.maps.Size(w, h), anchor: new google.maps.Point(20 * scale, 20 * scale) }
      const pos  = { lat: d.lat, lng: d.lng }
      let m = markersRef.current.get(id)
      if (m) { m.setIcon(icon); m.setZIndex(isSel ? 999 : gps === 'lost' ? 400 : 300) }
      else   { m = new google.maps.Marker({ position: pos, map, icon, title: d.name, zIndex: 300 }); markersRef.current.set(id, m) }

      // ── motion: slide from the previous server point to this one, nothing more ──
      const nowP   = performance.now()
      const fixKey = `${d.lat},${d.lng}`
      let mo = motionRef.current.get(d.id)
      if (!mo) {
        mo = { from: pos, to: pos, start: nowP, glideMs: ANIM_MS, fixKey, fixAt: nowP, drawn: null }
        motionRef.current.set(d.id, mo)
        m.setPosition(pos)
      } else if (mo.fixKey !== fixKey) {
        // Always start from the PREVIOUS server point, never from mid-slide, so the
        // car is only ever on the line between two points the server actually sent.
        const far  = Math.abs(pos.lat - mo.to.lat) > 0.05 || Math.abs(pos.lng - mo.to.lng) > 0.05
        mo.from    = far ? pos : mo.to           // a huge jump is placed, not flown
        mo.to      = pos
        mo.start   = nowP
        mo.glideMs = far ? 1 : Math.min(GLIDE_MAX_MS, Math.max(ANIM_MS, nowP - mo.fixAt))
        mo.fixKey  = fixKey
        mo.fixAt   = nowP
      }
      // Link the car to its trip so focusing that trip highlights the driver too.
      const myTrip = active ? active : tripPins.find(t => t.b.driver_id === d.id)?.b
      m.__focusKey = myTrip ? myTrip.id : `drv-${d.id}`
      m.__baseOpacity = 1
      m.setMap(layers.drivers ? map : null)
      const info =
        `<div style="font-family:system-ui,sans-serif;padding:6px 4px;min-width:190px">` +
        `<div style="font-size:13px;font-weight:700;color:#0f172a;margin-bottom:2px">${esc(d.name)}</div>` +
        `<div style="font-size:10px;font-family:monospace;color:#64748b;margin-bottom:6px">${esc(driver?.vehicle_plate ?? '')}</div>` +
        (active ? `<div style="font-size:11px;color:#334155;margin-bottom:1px">${esc(active.subscribers?.name ?? '')} · ${esc(active.booking_ref ?? '')}</div>` : '') +
        `<div style="font-size:10px;color:${CHIP_INK[gps]};font-weight:700;margin-bottom:6px">${esc(chip)}` +
        (gps !== 'lost' && d.speed_kmh != null ? ` · ${Math.round(Number(d.speed_kmh))} km/h` : '') + `</div>` +
        `<span style="font-size:9px;font-weight:700;padding:3px 10px;border-radius:20px;background:${carColor}18;color:${carColor};border:1px solid ${carColor}40">${CAR_LABEL[ride].toUpperCase()}</span></div>`
      bindClick(m, m.__focusKey, info, active ?? undefined)
    })

    // ── Pickup pins (one per ride) ──
    tripPins.forEach(({ b, pickup }) => {
      const route  = getRoute(b.waypoints)
      const time   = b.scheduled_for ? dubaiTimeShort(b.scheduled_for) : '?'
      const unassigned = !b.driver_id
      if (!pickup) return
      const id = `pickup-${b.id}`
      seen.add(id)
      const ic = pickupIcon(time, unassigned)
      const icon = { url: ic.url, scaledSize: new google.maps.Size(ic.w, ic.h), anchor: new google.maps.Point(ic.ax, ic.ay) }
      let m = markersRef.current.get(id)
      if (m) { m.setPosition({ lat:pickup.lat, lng:pickup.lng }); m.setIcon(icon) }
      else   { m = new google.maps.Marker({ position:{ lat:pickup.lat, lng:pickup.lng }, map, icon, zIndex:210 }); markersRef.current.set(id, m) }
      m.__focusKey = b.id
      m.__baseOpacity = 1
      m.setMap(layers.pickups ? map : null)
      const info =
        `<div style="font-family:system-ui,sans-serif;padding:6px 4px;min-width:190px">` +
        (unassigned ? `<div style="font-size:12px;font-weight:700;color:#dc2626;margin-bottom:5px">⚠ No driver assigned</div>` : '') +
        `<div style="font-size:13px;font-weight:700;color:#0f172a;margin-bottom:2px">${esc(b.subscribers?.name ?? '—')}</div>` +
        `<div style="font-size:11px;font-weight:700;color:${unassigned?'#dc2626':'#00a589'};margin-bottom:6px">Pickup at ${esc(time)}</div>` +
        `<div style="font-size:10px;color:#64748b;margin-bottom:1px">📍 ${esc(shortAddress(route.origin))}</div>` +
        `<div style="font-size:10px;color:#64748b">🏁 ${esc(shortAddress(route.dest))}</div></div>`
      bindClick(m, b.id, info, b)
    })

    // ── The open / live ride: its stops, its drop-off, its line, its number ──
    chained.forEach(({ b, stops, dropoff, all }) => {
      const route = getRoute(b.waypoints)
      // What happened at each point (done / here / next / planned).
      const jr = buildJourney(b, stopsByBooking?.[b.id])
      const now = Date.now()
      const pointAt = (i: number) => jr.points.length === all.length ? jr.points[i] : undefined
      const noteFor = (i: number): { text: string; ink: string } | null => {
        const p = pointAt(i)
        if (!p) return null
        if (p.state === 'done') return { text: `${p.kind === 'dropoff' ? 'arrived' : p.kind === 'pickup' ? 'picked up' : 'left'} ${hhmm(p.leftAt ?? p.arrivedAt)} ✓`, ink: '#64748b' }
        if (p.state === 'here') {
          const w = p.arrivedAt != null ? Math.round((now - p.arrivedAt) / 60000) : 0
          return { text: `here · ${w} min`, ink: w > p.freeMins ? '#d97706' : '#b45309' }
        }
        return null   // planned points carry no note; the pickup pill already shows its time
      }
      const stateText = (p: { state: PointState; arrivedAt: number | null; leftAt: number | null } | undefined) =>
        !p ? '' : p.state === 'done' ? `arrived ${hhmm(p.arrivedAt)} · left ${hhmm(p.leftAt)}`
          : p.state === 'here' ? `arrived ${hhmm(p.arrivedAt)} · still here` : p.state === 'next' ? 'driving here now' : 'planned'
      const isOpen = selected === b.id

      // Small notes beside the open ride's points only (one ride, no clutter).
      const placeNote = (key: string, pos: { lat: number; lng: number }, i: number) => {
        const id = `note-${b.id}-${key}`
        const n = isOpen ? noteFor(i) : null
        if (!n) return
        seen.add(id)
        const ic = noteIcon(n.text, n.ink)
        const icon = { url: ic.url, scaledSize: new google.maps.Size(ic.w, ic.h), anchor: new google.maps.Point(ic.ax, ic.ay) }
        let m = markersRef.current.get(id)
        if (m) { m.setPosition(pos); m.setIcon(icon) }
        else   { m = new google.maps.Marker({ position: pos, map, icon, zIndex:196, clickable:false }); markersRef.current.set(id, m) }
        m.__focusKey = b.id; m.__baseOpacity = 1; m.setMap(map)
      }

      stops.forEach((s, i) => {
        const id = `stop-${b.id}-${i}`
        seen.add(id)
        const p = pointAt(i + 1)
        const ic = stopIcon(i + 1, p?.state)
        const icon = { url: ic.url, scaledSize: new google.maps.Size(ic.w, ic.h), anchor: new google.maps.Point(ic.ax, ic.ay) }
        let m = markersRef.current.get(id)
        if (m) { m.setPosition({ lat:s.lat, lng:s.lng }); m.setIcon(icon) }
        else   { m = new google.maps.Marker({ position:{ lat:s.lat, lng:s.lng }, map, icon, zIndex:195 }); markersRef.current.set(id, m) }
        m.__focusKey = b.id; m.__baseOpacity = 1; m.setMap(map)
        bindClick(m, b.id, `<div style="font-family:system-ui,sans-serif;padding:6px 4px">` +
          `<div style="font-size:12px;font-weight:700;color:#0f172a;margin-bottom:3px">Stop ${i + 1}</div>` +
          `<div style="font-size:10px;color:#64748b;margin-bottom:3px">${esc(shortAddress(s.address))}</div>` +
          `<div style="font-size:10px;color:#334155">${esc(stateText(p))}</div></div>`, b)
        placeNote(`s${i}`, { lat: s.lat, lng: s.lng }, i + 1)
      })

      if (dropoff) {
        const id = `dropoff-${b.id}`
        seen.add(id)
        const p = pointAt(all.length - 1)
        const ic = dropoffIcon(p?.state)
        const icon = { url: ic.url, scaledSize: new google.maps.Size(ic.w, ic.h), anchor: new google.maps.Point(ic.ax, ic.ay) }
        let m = markersRef.current.get(id)
        if (m) { m.setPosition({ lat:dropoff.lat, lng:dropoff.lng }); m.setIcon(icon) }
        else   { m = new google.maps.Marker({ position:{ lat:dropoff.lat, lng:dropoff.lng }, map, icon, zIndex:190 }); markersRef.current.set(id, m) }
        m.__focusKey = b.id; m.__baseOpacity = 1; m.setMap(map)
        bindClick(m, b.id, `<div style="font-family:system-ui,sans-serif;padding:6px 4px;min-width:170px">` +
          `<div style="font-size:11px;font-weight:700;color:#0f172a;margin-bottom:3px">🏁 Drop-off</div>` +
          `<div style="font-size:12px;color:#334155;margin-bottom:1px">${esc(b.subscribers?.name ?? '—')}</div>` +
          `<div style="font-size:10px;color:#64748b;margin-bottom:3px">${esc(shortAddress(route.dest))}</div>` +
          `<div style="font-size:10px;color:#334155">${esc(p?.state === 'done' ? `arrived ${hhmm(p.arrivedAt)}` : p?.state === 'next' ? 'driving here now' : 'planned')}</div></div>`, b)
        placeNote('d', { lat: dropoff.lat, lng: dropoff.lng }, all.length - 1)
      }
      // The pickup pin of a live ride has gone (customer in the car) — still note it on the open ride.
      if (all[0]) placeNote('p', { lat: all[0].lat, lng: all[0].lng }, 0)

      // The line that says "these pins are one ride".
      if (all.length >= 2) {
        const lineId = `line-${b.id}`
        seenLines.add(lineId)
        const live = [...ON_RIDE, ...FINISHING].includes(b.status)
        const path = all.map(p => ({ lat: p.lat, lng: p.lng }))
        let l = linesRef.current.get(lineId)
        const opts: any = {
          path, map,
          strokeColor: TRACK_GREEN,
          strokeOpacity: live ? 0.85 : 0,
          strokeWeight: live ? 5 : 3,
          zIndex: 50,
          icons: live ? [] : [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.85, strokeColor: TRACK_GREEN, strokeWeight: 3, scale: 2.5 }, offset: '0', repeat: '11px' }],
        }
        if (l) l.setOptions(opts)
        else { l = new google.maps.Polyline(opts); linesRef.current.set(lineId, l) }
        l.__focusKey = b.id
        l.__baseOpacity = live ? 0.85 : 0

        // The ride number, on the line.
        const refText = b.booking_ref || b.group_ref || ''
        if (refText) {
          const id = `ref-${b.id}`
          seen.add(id)
          const mid = path[Math.floor(path.length / 2)]
          const ic = refIcon(refText)
          const icon = { url: ic.url, scaledSize: new google.maps.Size(ic.w, ic.h), anchor: new google.maps.Point(ic.ax, ic.ay) }
          let m = markersRef.current.get(id)
          if (m) { m.setPosition(mid); m.setIcon(icon) }
          else   { m = new google.maps.Marker({ position: mid, map, icon, zIndex:60 }); markersRef.current.set(id, m) }
          m.__focusKey = b.id; m.__baseOpacity = 1; m.setMap(map)
          bindClick(m, b.id, `<div style="font-family:system-ui,sans-serif;padding:6px 4px">` +
            `<div style="font-size:12px;font-weight:700;color:#0f172a">${esc(refText)}</div>` +
            `<div style="font-size:10px;color:#64748b">${esc(b.subscribers?.name ?? '')}</div></div>`, b)
        }
      }
    })

    // Remove markers and lines no longer present.
    markersRef.current.forEach((marker, id) => {
      if (!seen.has(id)) {
        marker.setMap(null); markersRef.current.delete(id)
        if (id.startsWith('driver-')) motionRef.current.delete(id.slice(7))
      }
    })
    linesRef.current.forEach((line, id) => {
      if (!seenLines.has(id)) { line.setMap(null); linesRef.current.delete(id) }
    })

    // If the focused trip vanished, clear focus so the map doesn't stay dimmed.
    const f = focusRef.current
    if (f) {
      let stillThere = false
      markersRef.current.forEach(m => { if (m.__focusKey === f) stillThere = true })
      if (!stillThere) focusRef.current = null
    }
    applyFocus()
  }, [driverMarkers, tripPins, chained, layers, selected, onSelect, applyFocus, stopsByBooking])

  useEffect(() => {
    if (!hasKey || !mapRef.current || initializedRef.current) return
    initializedRef.current = true
    loadGoogleMaps(apiKey).then(() => {
      if (!mapRef.current || mapInstance.current) return
      const map = new google.maps.Map(mapRef.current, {
        center: DUBAI_CENTER, zoom: 12, mapTypeId:'roadmap',
        zoomControl:true, streetViewControl:false, mapTypeControl:false, fullscreenControl:true,
        styles:[ { featureType:'poi', elementType:'labels', stylers:[{visibility:'off'}] }, { featureType:'transit', elementType:'labels.icon', stylers:[{visibility:'off'}] } ],
      })
      map.addListener('click', () => {
        focusRef.current = null; applyFocus()
        if (infoWindowRef.current) infoWindowRef.current.close()
      })
      mapInstance.current = map
      setTimeout(() => updateMarkers(), 100)
    }).catch((err: Error) => { console.error('Google Maps error:', err.message); initializedRef.current = false })
  }, [hasKey, apiKey, updateMarkers, applyFocus])

  // One animation loop for every car, like the tracking page.
  useEffect(() => {
    let raf = 0
    const tick = (now: number) => {
      motionRef.current.forEach((m, id) => {
        const marker = markersRef.current.get(`driver-${id}`)
        if (!marker) return
        const p = positionAt(m, now)
        if (m.drawn && m.drawn.lat === p.lat && m.drawn.lng === p.lng) return   // nothing moved
        marker.setPosition(p); m.drawn = p
      })
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  useEffect(() => { if (mapInstance.current) updateMarkers() }, [updateMarkers])

  // The driver panel asked to see someone.
  useEffect(() => {
    if (!focusDriverId) return
    const d = driverLive[focusDriverId]
    const map = mapInstance.current
    if (map && d?.hasPosition) {
      map.panTo({ lat: d.lat, lng: d.lng })
      if (map.getZoom() < 13) map.setZoom(14)
    }
    onFocused?.()
  }, [focusDriverId, driverLive, onFocused])

  useEffect(() => {
    const markers = markersRef.current
    const lines   = linesRef.current
    return () => {
      markers.forEach(m => m.setMap?.(null))
      markers.clear()
      lines.forEach(l => l.setMap?.(null))
      lines.clear()
      if (infoWindowRef.current) infoWindowRef.current.close()
    }
  }, [])

  const onRideCount = driverMarkers.filter(d => d.ride === 'onride').length
  const freeCount   = driverMarkers.filter(d => d.ride === 'free' && d.gps !== 'lost').length
  const staleCount  = driverMarkers.filter(d => d.gps === 'stale').length
  const lostCount   = lostCountMemo

  const toggle = (k: 'drivers'|'pickups'|'dropoffs') => setLayers(p => ({ ...p, [k]: !p[k] }))

  return (
    <div style={{ display:'flex', flexDirection:'column', height:'100%', background:'white', position:'relative' }}>
      <div style={{ background:'white', borderBottom:'1px solid #e2e8f0', padding:'8px 12px', display:'flex', alignItems:'center', justifyContent:'space-between', gap:10, flexShrink:0, flexWrap:'wrap' }}>
        <span style={{ fontSize:10, color:'#475569', fontWeight:700, letterSpacing:'0.12em' }}>LIVE MAP · DUBAI</span>
        <div style={{ display:'flex', gap:6 }}>
          <LayerToggle active={layers.drivers}  label="Drivers"   onClick={() => toggle('drivers')} />
          <LayerToggle active={layers.pickups}  label="Pickups"   onClick={() => toggle('pickups')} />
          <LayerToggle active={layers.dropoffs} label="Drop-offs" onClick={() => toggle('dropoffs')} />
        </div>
        <div style={{ display:'flex', gap:6 }}>
          <LayerToggle active={span === '3h'}    label="Now → 3h" onClick={() => setSpan('3h')} />
          <LayerToggle active={span === 'today'} label="Today"    onClick={() => setSpan('today')} />
        </div>
        <div style={{ display:'flex', alignItems:'center', gap:12, flexWrap:'wrap' }}>
          {onRideCount>0     && <Count color="#0f6e56">{onRideCount} on a ride</Count>}
          {freeCount>0       && <Count color="#2563eb">{freeCount} free</Count>}
          {staleCount>0      && <Count color="#d97706">{staleCount} stale</Count>}
          {lostCount>0       && <Count color="#dc2626">{lostCount} no signal</Count>}
          {unassignedCount>0 && <Count color="#dc2626">{unassignedCount} unassigned</Count>}
        </div>
      </div>

      {!hasKey ? (
        <div style={{ flex:1, display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', background:'#f8fafc', gap:12 }}>
          <div style={{ fontSize:36 }}>🗺️</div>
          <div style={{ fontSize:14, fontWeight:600, color:'#0f172a' }}>Google Maps not configured</div>
        </div>
      ) : (
        <div ref={mapRef} style={{ flex:1 }} />
      )}

    </div>
  )
}
