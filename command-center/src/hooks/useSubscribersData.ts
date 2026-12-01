import { useEffect, useState, useCallback, useMemo } from 'react'
import { supabase } from '../lib/supabase'
import { Subscriber } from '../types'
import { Group, PackageRow, PayRow, dubaiToday, groupOf } from '../lib/subscriberView'

export type GroupFilter = 'all' | Group

export function useSubscribersData() {
  const [subscribers,   setSubscribers]   = useState<Subscriber[]>([])
  const [packages,      setPackages]      = useState<Record<string, PackageRow>>({})
  const [payments,      setPayments]      = useState<Record<string, PayRow>>({})
  const [loading,       setLoading]       = useState(true)
  const [error,         setError]         = useState<string | null>(null)
  const [search,        setSearch]        = useState('')
  const [groupFilter,   setGroupFilter]   = useState<GroupFilter>('all')

  const load = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from('subscribers')
        .select('*')
        .order('name', { ascending: true })

      if (error) throw new Error(error.message)
      // An empty table is an empty table. It is never nine invented members.
      setSubscribers((data ?? []) as Subscriber[])
      setError(null)
    } catch (err) {
      setSubscribers([])
      setError(err instanceof Error ? err.message : 'Could not load members')
    } finally {
      setLoading(false)
    }
    // Package names and sizes. If they cannot be read the list still works (package shows "—").
    try {
      const { data } = await supabase.from('packages').select('id,name,plan_key,tokens,rides_per_month,km_per_month')
      const map: Record<string, PackageRow> = {}
      for (const p of (data ?? []) as PackageRow[]) map[p.id] = p
      setPackages(map)
    } catch { /* keep what we had */ }
    // Paid months per customer (SQL 18: ops_member_months). Without it "With Gozy" counts from the join date.
    try {
      const { data, error } = await supabase.rpc('ops_member_months')
      if (!error) {
        const map: Record<string, PayRow> = {}
        for (const r of (data ?? []) as PayRow[]) map[r.subscriber_id] = r
        setPayments(map)
      }
    } catch { /* keep what we had */ }
  }, [])

  useEffect(() => { load() }, [load])

  const today = dubaiToday()
  const counts = useMemo(() => {
    const c = { all: subscribers.length, active: 0, expired: 0, not_started: 0 }
    for (const s of subscribers) c[groupOf(s, today)]++
    return c
  }, [subscribers, today])

  const q = search.trim().toLowerCase()
  const filtered = subscribers.filter(s => {
    const matchSearch = !q || s.name.toLowerCase().includes(q) || String(s.phone ?? '').includes(q)
    const matchGroup  = groupFilter === 'all' || groupOf(s, today) === groupFilter
    return matchSearch && matchGroup
  })

  return {
    subscribers: filtered, allSubscribers: subscribers, packages, payments, counts, today,
    loading, error, search, setSearch,
    groupFilter, setGroupFilter, reload: load,
  }
}
