import { Waypoint } from '../types'

// Parse waypoints from either JSON string or array
export function parseWaypoints(wp: Waypoint[] | string | null | undefined): Waypoint[] {
  if (!wp) return []
  if (typeof wp === 'string') {
    try { const p = JSON.parse(wp); return Array.isArray(p) ? p : [] } catch { return [] }
  }
  return Array.isArray(wp) ? wp : []
}

// Get origin and destination from waypoints
export function getRoute(wp: Waypoint[] | string | null | undefined) {
  const points = parseWaypoints(wp)
  const origin = points.find(w => w.type === 'origin') ?? points[0]
  const dest   = points[points.length - 1]
  return {
    origin: origin?.address ?? '—',
    dest:   dest?.address   ?? '—',
  }
}

// Short address — first part before comma
export function shortAddress(address: string): string {
  return address.split(',')[0].trim()
}

// Dubai date string YYYY-MM-DD
export function dubaiDateStr(date = new Date()): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' })
}

// Dubai time HH:MM
export function dubaiTimeShort(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit',
  })
}

// Time ago
export function timeAgo(iso: string): string {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000)
  if (m < 1)  return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

// Today at HH:MM Dubai time → ISO string
export function todayAt(hour: number, min = 0): string {
  const dateStr = dubaiDateStr()
  const hh = String(hour).padStart(2, '0')
  const mm = String(min).padStart(2, '0')
  return `${dateStr}T${hh}:${mm}:00+04:00`
}

// N days ahead at HH:MM Dubai time → ISO string
export function futureAt(daysAhead: number, hour: number, min = 0): string {
  const dateStr = dubaiDateStr(new Date(Date.now() + daysAhead * 86400000))
  const hh = String(hour).padStart(2, '0')
  const mm = String(min).padStart(2, '0')
  return `${dateStr}T${hh}:${mm}:00+04:00`
}

// Current Dubai hour (0-23)
export function dubaiHourNow(): number {
  return parseInt(
    new Date().toLocaleTimeString('en-GB', {
      timeZone: 'Asia/Dubai', hour: '2-digit', hour12: false,
    }).split(':')[0]
  )
}
