// ============================================================
// GOZY — Performance page: the numbers that matter, vs the period before
// File: gozy-ops/src/hooks/usePerformanceData.ts   (rewritten 21 Nov 2026 — task 10.3, approved by AK)
//
// Rides come from the same reader as the Rides page (useRidesData), so both pages
// always show the same numbers. Read only — this page changes nothing.
// ============================================================

import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useRidesData } from './useRidesData'
import { PerfPreset, perfPeriods, perfStats, driverPerf } from '../lib/ridesView'
import { PackageRow, SubLike, dubaiToday, groupOf, packageOf, toCall, tokensLeft } from '../lib/subscriberView'

export interface CallRow { id: string; name: string; phone: string; gozyId: string; pkg: string; left: number; total: number | null; days: number }
type Sub = SubLike & { id: string; name?: string | null; member_ref?: string | null }

export function usePerformanceData(preset: PerfPreset) {
  const today = dubaiToday()                                   // a page left open past midnight moves to the new day
  const { cur, prev, vs } = useMemo(() => perfPeriods(preset), [preset, today])   // eslint-disable-line react-hooks/exhaustive-deps
  const now = useRidesData(cur)
  const before = useRidesData(prev)

  const [subs, setSubs] = useState<Sub[]>([])
  const [pkgs, setPkgs] = useState<Record<string, PackageRow>>({})
  const [subsLoading, setSubsLoading] = useState(true)
  const [subsError, setSubsError] = useState<string | null>(null)
  const loadSubs = useCallback(async () => {
    setSubsLoading(true); setSubsError(null)
    // all customers, 1,000 per call (the database gives at most 1,000 rows per call)
    const all: Sub[] = []
    let err: string | null = null, total: number | null = null
    for (let n = 0; n < 100; n++) {
      const s = await supabase.from('subscribers').select('*', n === 0 ? { count: 'exact' } : undefined).order('id', { ascending: true }).range(all.length, all.length + 999)
      if (s.error) { err = s.error.message; break }
      if (n === 0 && typeof s.count === 'number') total = s.count
      const part = (s.data ?? []) as Sub[]
      all.push(...part)
      if (!part.length || (total != null ? all.length >= total : part.length < 1000)) break
    }
    const p = await supabase.from('packages').select('id,name,plan_key,tokens,rides_per_month,km_per_month')
    if (err) setSubsError(`Customers could not be read: ${err}`)
    setSubs(err ? [] : all)
    setPkgs(Object.fromEntries(((p.data ?? []) as PackageRow[]).map(x => [x.id, x])))
    setSubsLoading(false)
  }, [])
  useEffect(() => { void loadSubs() }, [loadSubs])

  const stats = useMemo(() => perfStats(now.rides), [now.rides])
  const prevStats = useMemo(() => perfStats(before.rides), [before.rides])
  const drivers = useMemo(() => driverPerf(now.rides), [now.rides])
  const active = useMemo(() => subs.filter(s => groupOf(s, today) === 'active').length, [subs, today])
  const call: CallRow[] = useMemo(() => toCall(subs, today).map(({ sub, days }) => {
    const p = packageOf(sub, pkgs)
    const phone = String(sub.phone ?? '')
    return { id: sub.id, name: String(sub.name ?? ''), phone: phone.startsWith('pending:') ? '' : phone, gozyId: String(sub.member_ref ?? ''), pkg: p.name ?? '', left: tokensLeft(sub), total: p.tokens, days }
  }), [subs, pkgs, today])

  const reload = () => { void now.reload(); void before.reload(); void loadSubs() }
  return {
    cur, prev, vs, stats, prevStats, drivers, active, call,
    driverName: (id: string) => now.driverById.get(id)?.name ?? '—',
    loading: now.loading || before.loading || subsLoading,
    error: now.error ?? before.error ?? subsError,
    reload,
  }
}
