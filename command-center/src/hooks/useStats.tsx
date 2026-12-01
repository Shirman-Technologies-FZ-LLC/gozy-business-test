import { createContext, useContext, useState, ReactNode } from 'react'
import { CommandStats, SystemHealth } from '../types'

const DEFAULT_STATS: CommandStats = {
  activeRides: 0, scheduledToday: 0,
  l1Alerts: 0, l2Alerts: 0,
  unassignedRides: 0, pendingConflicts: 0,
  statusCounts: { needs_driver: 0, delayed: 0, ongoing: 0, upcoming: 0, done: 0, cancelled: 0 },
}

const DEFAULT_HEALTH: SystemHealth = {
  api: 'healthy', whatsapp: 'healthy',
  bullmq: 'healthy', supabase: 'healthy',
  lastSync: new Date().toISOString(),
}

/** How many active drivers the server can hear right now. */
export interface GpsSummary { live: number; stale: number; lost: number }

interface StatsCtx {
  stats:     CommandStats
  health:    SystemHealth
  gps:       GpsSummary | null
  setStats:  (s: CommandStats) => void
  setHealth: (h: SystemHealth) => void
  setGps:    (g: GpsSummary | null) => void
}

const Ctx = createContext<StatsCtx>({
  stats: DEFAULT_STATS, health: DEFAULT_HEALTH, gps: null,
  setStats: () => {}, setHealth: () => {}, setGps: () => {},
})

export function StatsProvider({ children }: { children: ReactNode }) {
  const [stats,  setStats]  = useState<CommandStats>(DEFAULT_STATS)
  const [health, setHealth] = useState<SystemHealth>(DEFAULT_HEALTH)
  const [gps,    setGps]    = useState<GpsSummary | null>(null)
  return (
    <Ctx.Provider value={{ stats, health, gps, setStats, setHealth, setGps }}>
      {children}
    </Ctx.Provider>
  )
}

export function useStats() { return useContext(Ctx) }
