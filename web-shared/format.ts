// Dates in Dubai time, AM/PM, day names (BUILD_RULES 7).
const TZ = 'Asia/Dubai'
export const dubaiDay = (d = new Date()) => new Date(d.getTime() + 4 * 3600_000).toISOString().slice(0, 10)
export const addDays = (day: string, n: number) => new Date(new Date(day + 'T00:00:00Z').getTime() + n * 86400_000).toISOString().slice(0, 10)
export const time = (iso?: string | null) => iso ? new Date(iso).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }) : '—'
export const dayTime = (iso?: string | null) => iso ? new Date(iso).toLocaleString('en-US', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—'
export const dayLabel = (day: string) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long' })
export const monthLabel = (m: string) => new Date(m.slice(0, 7) + '-15T12:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
export const num = (n: number | null | undefined, d = 1) => n == null ? '—' : (Math.round(n * 10 ** d) / 10 ** d).toLocaleString('en-US')
export const aed = (n: number | null | undefined) => n == null ? '—' : `AED ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export const PHASE: Record<string, { label: string; tone: 'grey' | 'amber' | 'blue' | 'teal' | 'green' | 'red' }> = {
  no_driver: { label: 'Finding car', tone: 'amber' }, new: { label: 'Booked', tone: 'grey' }, assigned: { label: 'Driver set', tone: 'blue' },
  acknowledged: { label: 'Driver confirmed', tone: 'blue' }, on_the_way: { label: 'On the way', tone: 'teal' }, at_pickup: { label: 'At pickup', tone: 'teal' },
  on_trip: { label: 'On trip', tone: 'teal' }, completed: { label: 'Completed', tone: 'green' }, cancelled: { label: 'Cancelled', tone: 'red' },
  no_show: { label: 'No-show', tone: 'red' },
}
export const REASON: Record<string, string> = {
  trip: 'Trip', short_trip: 'Short trip', airport: 'Airport pickup', stop: 'Stops', waiting: 'Waiting', stay_with_me: 'Stay with me',
  no_show: 'No-show', cancel: 'Cancellation', extra_km: 'Extra km', carry_over: 'Carried over', correction: 'Correction',
}
