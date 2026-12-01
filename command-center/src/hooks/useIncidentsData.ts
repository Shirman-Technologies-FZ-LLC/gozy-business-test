import { useEffect, useState, useCallback } from 'react'
import { supabase } from '../lib/supabase'
import { Incident, IncidentType, IncidentLevel, IncidentStatus } from '../types'

// Mock incidents — only used when Supabase connection fails (not when table is empty)
const MOCK_INCIDENTS: Incident[] = [
  {
    id: 'i1', type: 'driver', level: 1, status: 'open',
    title: 'Driver no-show — ride abandoned',
    ops_notes: null, created_at: new Date(Date.now() - 25 * 60000).toISOString(),
    subscriber_id: 's3', driver_id: 'd3', booking_id: 'b3',
    subscribers: { name: 'Ahmed Khalidi',     phone: '+971503456789' },
    drivers:     { name: 'Mohammed Al Farsi', vehicle_plate: 'Dubai C 33333' },
    bookings:    { scheduled_for: new Date(Date.now() - 90 * 60000).toISOString(), waypoints: [] },
  },
  {
    id: 'i2', type: 'capacity', level: 1, status: 'open',
    title: 'No driver assigned — 2h to pickup',
    ops_notes: null, created_at: new Date(Date.now() - 120 * 60000).toISOString(),
    subscriber_id: 's6', driver_id: null, booking_id: 'b6',
    subscribers: { name: 'Priya Sharma', phone: '+971506789012' },
    bookings:    { scheduled_for: new Date(Date.now() + 120 * 60000).toISOString(), waypoints: [] },
  },
  {
    id: 'i3', type: 'driver', level: 2, status: 'in_progress',
    title: 'Driver not activated — 22 min to pickup',
    ops_notes: 'Called driver, no answer. Trying again.',
    created_at: new Date(Date.now() - 8 * 60000).toISOString(),
    subscriber_id: 's5', driver_id: 'd5', booking_id: 'b5',
    subscribers: { name: 'Layla Hassan',  phone: '+971505678901' },
    drivers:     { name: 'Hamad Blooshi', vehicle_plate: 'Dubai E 55555' },
    bookings:    { scheduled_for: new Date(Date.now() + 22 * 60000).toISOString(), waypoints: [] },
  },
  {
    id: 'i4', type: 'subscriber', level: 2, status: 'open',
    title: 'Subscriber complaint — driver late yesterday',
    ops_notes: null, created_at: new Date(Date.now() - 3 * 3600000).toISOString(),
    subscriber_id: 's2', driver_id: null, booking_id: null,
    subscribers: { name: 'Sarah Mitchell', phone: '+971502345678' },
  },
  {
    id: 'i5', type: 'driver', level: 3, status: 'open',
    title: 'Tomorrow cancellation — 3 subscribers affected',
    ops_notes: null, created_at: new Date(Date.now() - 5 * 3600000).toISOString(),
    driver_id: 'd7', subscriber_id: null, booking_id: null,
    drivers: { name: 'Omar Badr', vehicle_plate: 'Dubai G 77777' },
  },
  {
    id: 'i6', type: 'subscriber', level: 4, status: 'open',
    title: 'Quiet subscriber — 24 days no rides',
    ops_notes: null, created_at: new Date(Date.now() - 24 * 3600000).toISOString(),
    subscriber_id: 's8', driver_id: null, booking_id: null,
    subscribers: { name: 'Rachel Kim', phone: '+971508901234' },
  },
]

export function useIncidentsData() {
  const [incidents,  setIncidents]  = useState<Incident[]>([])
  const [loading,    setLoading]    = useState(true)
  const [usingMock,  setUsingMock]  = useState(false)

  const load = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from('incidents')
        .select('*, subscribers(name,phone), drivers(name,vehicle_plate,phone), bookings(scheduled_for,waypoints)')
        .neq('status', 'resolved')
        .order('level', { ascending: true })
        .order('created_at', { ascending: false })

      // Only use mock data if there is a real connection error
      // Empty table = show empty state (not mock data)
      if (error) {
        setIncidents(MOCK_INCIDENTS)
        setUsingMock(true)
      } else {
        setIncidents(data as Incident[])
        setUsingMock(false)
      }
    } catch {
      setIncidents(MOCK_INCIDENTS)
      setUsingMock(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  /** null when it worked, the reason when it did not. A failed save is never silent. */
  async function resolveIncident(id: string, notes: string): Promise<string | null> {
    const { error } = await supabase
      .from('incidents')
      .update({ status: 'resolved', resolved_at: new Date().toISOString(), ops_notes: notes })
      .eq('id', id)
    if (error) return error.message
    setIncidents(prev => prev.filter(i => i.id !== id))
    return null
  }

  async function updateNotes(id: string, notes: string): Promise<string | null> {
    const { error } = await supabase
      .from('incidents')
      .update({ ops_notes: notes, status: 'in_progress' })
      .eq('id', id)
    if (error) return error.message
    setIncidents(prev => prev.map(i => i.id === id ? { ...i, ops_notes: notes, status: 'in_progress' as IncidentStatus } : i))
    return null
  }

  return { incidents, loading, usingMock, resolveIncident, updateNotes, reload: load }
}
