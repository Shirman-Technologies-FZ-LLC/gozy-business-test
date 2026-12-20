// ============================================================
// GOZY BUSINESS — ACCESS GATE INSIDE THE GOZY BRAIN   (plan 0.3 · PRD PA-06, BK-16)
// File: apps/api/src/business/accessGate.ts
//
// Code, never the AI: before any trip card (preview_booking) and before any booking is written
// (create_booking), a company user's trip goes through the Admin's access settings.
// Not allowed → one fixed line with the reason; no card, nothing booked.
// B2C customers: returns null (nothing changes for them).
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { trace } from '../trace'
import { isCompanyUser } from './engineRecord'
import { checkAccess } from './accessCheck'
import { haversineKm } from './rules'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const NEAR_KM = 0.25      // a point within 250 m of a company office / shared place IS that place

export interface GatePoint { lat?: number | null; lng?: number | null; address?: string | null }

async function isCompanyPlace(companyId: string, p: GatePoint | undefined): Promise<boolean> {
  if (!p) return false
  const places = rowsOf(await db.execute(sql`select lat, lng, address_text, label from company_places
    where company_id = ${companyId}::uuid and status = 'active'`))
  const addr = String(p.address ?? '').trim().toLowerCase()
  return places.some(c =>
    (p.lat != null && p.lng != null && c.lat != null && c.lng != null &&
      haversineKm({ lat: Number(p.lat), lng: Number(p.lng) }, { lat: Number(c.lat), lng: Number(c.lng) }) <= NEAR_KM)
    || (!!addr && (addr === String(c.address_text ?? '').trim().toLowerCase() || addr === String(c.label ?? '').trim().toLowerCase())))
}

/** null = allowed (or not a company user). Otherwise the fixed line to send, and the rule. */
export async function businessAccessBlock(
  engineId: string, trip: { pickupAt: Date; pickup?: GatePoint; dropoff?: GatePoint },
): Promise<{ reason: string; message: string } | null> {
  if (!(await isCompanyUser(engineId))) return null
  const u = rowsOf(await db.execute(sql`select company_id from users where id = ${engineId}::uuid`))[0]
  if (!u) return null
  const a = await checkAccess(engineId, {
    pickupAt: trip.pickupAt,
    pickupCompanyPlace: trip.pickup ? await isCompanyPlace(u.company_id, trip.pickup) : null,
    dropoffCompanyPlace: trip.dropoff ? await isCompanyPlace(u.company_id, trip.dropoff) : null,
  })
  if (a.allowed) return null
  trace.event({ stage: 'net', name: 'business_access_denied', payload: { rule: a.rule } })
  return { reason: `access:${a.rule ?? 'not_allowed'}`, message: a.reason ?? 'This trip is not allowed for you. Please ask your Admin.' }
}
