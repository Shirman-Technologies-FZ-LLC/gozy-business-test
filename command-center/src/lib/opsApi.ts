// ============================================================
// GOZY — OPS API from the Command Center   (NEW, 12 Nov 2026 — DCM)
// File: gozy-ops/src/lib/opsApi.ts
//
// The Board changes rides through the backend (api.gozy.ai/api/ops/…), never by
// writing bookings itself: the backend tells the drivers, re-queues the reminder
// cards and writes the log. No key is stored in this page — it sends the session
// of the person who is logged in, and the backend checks that it is an ops login.
// ============================================================

import { supabase } from './supabase'

const BASE = String((import.meta.env as Record<string, string | undefined>).VITE_OPS_API_URL || 'https://api.gozy.ai').replace(/\/+$/, '')

export interface OpsAnswer { ok: boolean; message?: string; error?: string; [k: string]: unknown }

export async function opsPost(path: string, body: Record<string, unknown> = {}): Promise<OpsAnswer> {
  const { data } = await supabase.auth.getSession()
  const token = data.session?.access_token
  if (!token) return { ok: false, error: 'You are logged out — log in again.' }
  const by = data.session?.user?.email ?? 'ops'
  let r: Response
  try {
    r = await fetch(`${BASE}/api/ops${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...body, by }),
    })
  } catch {
    return { ok: false, error: "Can't reach the server. If the DCM backend is not deployed yet, deploy it first." }
  }
  let j: OpsAnswer | null = null
  try { j = await r.json() as OpsAnswer } catch { /* not JSON */ }
  if (r.status === 401) return { ok: false, error: 'Not allowed — this login is not an ops login.' }
  if (r.status === 503) return { ok: false, error: 'The server is not ready for the Board yet (DCM backend not deployed).' }
  if (j && typeof j.ok === 'boolean') return j
  return { ok: false, error: `The server answered ${r.status}.` }
}

/** Read from the ops API (same login check as opsPost). */
export async function opsGet(path: string): Promise<OpsAnswer> {
  const { data } = await supabase.auth.getSession()
  const token = data.session?.access_token
  if (!token) return { ok: false, error: 'You are logged out — log in again.' }
  let r: Response
  try { r = await fetch(`${BASE}/api/ops${path}`, { headers: { Authorization: `Bearer ${token}` } }) }
  catch { return { ok: false, error: "Can't reach the server." } }
  let j: OpsAnswer | null = null
  try { j = await r.json() as OpsAnswer } catch { /* not JSON */ }
  if (r.status === 401) return { ok: false, error: 'Not allowed — this login is not an ops login.' }
  if (r.status === 404) return { ok: false, error: 'The server does not have this yet — push the backend first.' }
  if (j && typeof j.ok === 'boolean') return j
  return { ok: false, error: `The server answered ${r.status}.` }
}
