import { useEffect, useState, useCallback } from 'react'
import { supabase } from '../lib/supabase'

// One routine/schedule "plan" (a schedule_groups row) enriched for display.
export interface SchedulePlan {
  group_ref:     string
  group_type:    'routine' | 'schedule'
  subscriber_id: string
  status:        string
  created_at:    string
  customerName:  string
  memberRef:     string | null
  mainDriverId:  string | null
  mainDriverName: string | null
  scheduleDriverName: string | null   // actual driver on this schedule's upcoming trips ('Mixed' if more than one)
  // routine pattern (empty for one-day schedules)
  days:  number[]   // distinct day_of_week, 0=Sun … 6=Sat
  times: string[]   // distinct HH:MM pickup times
  legsPerDay: number
}

export interface DriverLite { id: string; name: string }

export function useScheduleGroups() {
  const [plans,   setPlans]   = useState<SchedulePlan[]>([])
  const [drivers, setDrivers] = useState<DriverLite[]>([])
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState(false)

  const load = useCallback(async () => {
    setLoading(true); setError(false)
    try {
      const [g, subs, drv, rec, bk] = await Promise.all([
        supabase.from('schedule_groups').select('group_ref,group_type,subscriber_id,status,created_at').order('created_at', { ascending: false }),
        supabase.from('subscribers').select('id,name,member_ref,main_driver_id'),
        supabase.from('drivers').select('id,name').order('name', { ascending: true }),
        supabase.from('recurring_bookings').select('group_ref,day_of_week,pickup_time').eq('status', 'active'),
        supabase.from('bookings').select('group_ref,driver_id,status').not('group_ref', 'is', null),
      ])

      if (g.error) { setError(true); setPlans([]); return }

      const subMap = new Map((subs.data ?? []).map((s: { id: string }) => [s.id, s as { id: string; name?: string; member_ref?: string | null; main_driver_id?: string | null }]))
      const drvList = (drv.data ?? []) as DriverLite[]
      const drvMap  = new Map(drvList.map(d => [d.id, d.name]))

      // The driver actually on each group's non-terminal trips (may differ from the main driver).
      const grpDrivers = new Map<string, Set<string>>()
      for (const b of (bk.data ?? []) as { group_ref: string | null; driver_id: string | null; status: string }[]) {
        if (!b.group_ref || !b.driver_id || ['cancelled', 'completed'].includes(b.status)) continue
        const set = grpDrivers.get(b.group_ref) ?? new Set<string>()
        set.add(b.driver_id)
        grpDrivers.set(b.group_ref, set)
      }

      // Roll up routine templates by group to build a "days × times" pattern.
      const recByGroup = new Map<string, { days: Set<number>; times: Set<string>; count: number }>()
      for (const r of (rec.data ?? []) as { group_ref: string; day_of_week: number; pickup_time: string }[]) {
        const e = recByGroup.get(r.group_ref) ?? { days: new Set<number>(), times: new Set<string>(), count: 0 }
        e.days.add(r.day_of_week)
        e.times.add(String(r.pickup_time).slice(0, 5))
        e.count++
        recByGroup.set(r.group_ref, e)
      }

      const built: SchedulePlan[] = (g.data ?? []).map((row: {
        group_ref: string; group_type: 'routine' | 'schedule'; subscriber_id: string; status: string; created_at: string
      }) => {
        const sub = subMap.get(row.subscriber_id)
        const rg  = recByGroup.get(row.group_ref)
        const days  = rg ? [...rg.days].sort((a, b) => a - b) : []
        const times = rg ? [...rg.times].sort() : []
        const legsPerDay = days.length ? Math.max(1, Math.round(rg!.count / days.length)) : times.length
        return {
          group_ref:  row.group_ref,
          group_type: row.group_type,
          subscriber_id: row.subscriber_id,
          status:     row.status,
          created_at: row.created_at,
          customerName: sub?.name ?? '—',
          memberRef:  sub?.member_ref ?? null,
          mainDriverId: sub?.main_driver_id ?? null,
          mainDriverName: sub?.main_driver_id ? (drvMap.get(sub.main_driver_id) ?? null) : null,
          scheduleDriverName: (() => {
            const sd = grpDrivers.get(row.group_ref)
            if (!sd || sd.size === 0) return null
            if (sd.size === 1) return drvMap.get([...sd][0]) ?? null
            return 'Mixed'
          })(),
          days, times, legsPerDay,
        }
      })

      setPlans(built)
      setDrivers(drvList)
    } catch {
      setError(true); setPlans([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  return { plans, drivers, loading, error, reload: load }
}

// ─── display helpers ──────────────────────────────────────────
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function daysLabel(days: number[]): string {
  if (days.length === 0) return ''
  if (days.length === 7) return 'Every day'
  const s = [...days].sort((a, b) => a - b)
  // Mon–Fri contiguous
  if (s.length === 5 && s.every((d, i) => d === i + 1)) return 'Mon–Fri'
  if (s.length === 2 && s[0] === 0 && s[1] === 6) return 'Weekends'
  return s.map(d => DAY_SHORT[d] ?? '?').join(', ')
}
