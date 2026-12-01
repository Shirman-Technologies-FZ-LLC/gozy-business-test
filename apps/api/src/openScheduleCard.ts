// ============================================================
// GOZY — T1: the schedule card the customer is working on right now
// File: apps/api/src/openScheduleCard.ts   (NEW, 2 Nov 2026)
//
// WHY (live test, 2 Nov): a 2-ride Saturday schedule was destroyed while the
// customer changed an entrance — the AI rebuilt it from memory as ONE 9 AM ride,
// and the "forced card" net pushed one-ride cards over gozy's own answers.
//
// What this file gives the rest of the code:
//   · cardOpenRecently()   — a yellow card (schedule, routine OR commute) was sent
//                             or changed in the last 30 min → the forced-card net
//                             stays quiet (ai/claude.ts).
//   · openScheduleCard()   — the latest still-open schedule/routine card (not the
//                             commute card) with its rides, for the AI's context.
//   · describeCard()       — "Ride 1 09:00: Home → Office · Ride 2 12:00: …"
//   · ridesDropped()       — a new card would have FEWER rides than the open one
//                             and the customer did not ask to remove one → refused.
//   · resendOpenCard()     — send the last correct card again (nothing lost).
//
// Read-only except resendOpenCard (which goes through previewRoutine as usual).
// Every DB read is best-effort: on an error the callers behave exactly as before.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import type { ScheduleSpec } from './routineCardModel'

const WINDOW_MIN = 30
const OPEN = ['awaiting_confirmation', 'superseded']

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
function specOf(v: any): ScheduleSpec | null {
  if (!v) return null
  if (typeof v === 'string') { try { return JSON.parse(v) } catch { return null } }
  return v
}

/** Any yellow card (schedule / routine / commute) sent or changed in the last 30 minutes and still open. */
export async function cardOpenRecently(subscriberId: string): Promise<boolean> {
  try {
    const r = rowsOf(await db.execute(sql`
      select status from pending_schedules
       where subscriber_id = ${subscriberId}::uuid
         and created_at > now() - make_interval(mins => ${WINDOW_MIN})
       order by created_at desc limit 1`))
    return !!r[0] && OPEN.includes(String(r[0].status))
  } catch { return false }
}

/** D11b (AK 20 Nov): the open card of the last 30 minutes is a COMMUTE plan card (not a schedule / routine card). */
export async function openCardIsCommute(subscriberId: string): Promise<boolean> {
  try {
    const r = rowsOf(await db.execute(sql`
      select status, (spec ? 'commute') as commute from pending_schedules
       where subscriber_id = ${subscriberId}::uuid
         and created_at > now() - make_interval(mins => ${WINDOW_MIN})
       order by created_at desc limit 1`))[0]
    return !!r && OPEN.includes(String(r.status)) && r.commute === true
  } catch { return false }
}

/** The latest schedule/routine card (NOT the commute card) still open — the one the customer is working on. */
export async function openScheduleCard(subscriberId: string): Promise<{ id: string; status: string; spec: ScheduleSpec } | null> {
  try {
    const r = rowsOf(await db.execute(sql`
      select id, status, spec from pending_schedules
       where subscriber_id = ${subscriberId}::uuid
         and not (spec ? 'commute')
         and created_at > now() - make_interval(mins => ${WINDOW_MIN})
       order by created_at desc limit 1`))[0]
    if (!r || !OPEN.includes(String(r.status))) return null
    const spec = specOf(r.spec)
    if (!spec || !Array.isArray(spec.legs) || !spec.legs.length) return null
    return { id: String(r.id), status: String(r.status), spec }
  } catch { return null }
}

function placeName(w: any): string {
  const tag = String(w?.tag ?? '').trim()
  const name = String(w?.place_name ?? '').trim()
  const door = String(w?.access_point_name ?? '').trim()
  const base = tag ? tag.charAt(0).toUpperCase() + tag.slice(1) : (name || String(w?.address ?? '').split(',')[0].trim() || 'a place')
  const named = tag && name && name.toLowerCase() !== tag.toLowerCase() ? `${base} (${name})` : base
  return door ? `${named} — entrance: ${door}` : named
}

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** One line per ride, in order: "Ride 1 09:00: Home → Office". */
export function describeCard(spec: ScheduleSpec): string {
  const when = spec.kind === 'schedule'
    ? `one-day schedule for ${spec.dateYMD ?? '?'}`
    : `weekly routine on ${(spec.daysOfWeek ?? []).map(d => WD[d] ?? d).join(', ')}`
  const rides = spec.legs.map((l, i) => `Ride ${i + 1} at ${l.timeHHMM}: ${(l.waypoints ?? []).map(placeName).join(' → ')}`)
  return `${when}, ${spec.legs.length} ride${spec.legs.length === 1 ? '' : 's'}:\n` + rides.map(r => `- ${r}`).join('\n')
}

// "remove / cancel / drop / without / only …" in the customer's own words (EN + AR + RU + ZH).
const REMOVE_RE = /\b(remove|delete|drop|cancel|skip|without|only|just one|just the|no need|don'?t need|do not need|forget)\b|احذف|حذف|الغ|إلغاء|الغاء|بدون|فقط|удали|убери|отмени|без\b|только|删除|取消|不要|只要/i

/**
 * A new card for the same day (schedule) or the same kind (routine) that has FEWER rides
 * than the open card, without the customer asking to remove one → the open card's rides.
 * null = fine (no open card, same or more rides, or a removal the customer asked for).
 */
export async function ridesDropped(subscriberId: string, next: ScheduleSpec, customerWords: string, removeFlag: boolean): Promise<{ open: ScheduleSpec } | null> {
  try {
    if (removeFlag || REMOVE_RE.test(customerWords || '')) return null
    const open = await openScheduleCard(subscriberId)
    if (!open) return null
    const o = open.spec
    if (o.kind !== next.kind) return null
    if (o.kind === 'schedule' && o.dateYMD !== next.dateYMD) return null
    if ((next.legs?.length ?? 0) >= o.legs.length) return null
    return { open: o }
  } catch { return null }
}

/** Send the open (last correct) card again, unchanged. true = a card went out. */
export async function resendOpenCard(subscriberId: string, phone: string): Promise<boolean> {
  try {
    const open = await openScheduleCard(subscriberId)
    if (!open) return false
    const { previewRoutine } = await import('./previewRoutine')
    const res = await previewRoutine(subscriberId, phone, open.spec)
    return !!res.ok
  } catch { return false }
}

export const KEPT_TEXT = 'I kept your schedule as it was 🙏 Tell me again what you’d like to change.'
