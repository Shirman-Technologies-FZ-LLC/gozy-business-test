// ============================================================
// GOZY BUSINESS — ACCESS CHECK   (Build plan 1.2, 6 Dec 2026)
// File: apps/api/src/business/accessCheck.ts
//
// Journey B3.7.8 "When access doesn't allow it".
// ONE check for every channel (WhatsApp, email, portal). The rules live in the database
// function public.business_access_check (sql/business/09_access_check.sql), so the backend,
// the portal and any future channel always get the same answer.
// Gozy only follows what the Admin set; it never decides access itself.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'

export interface AccessRequest {
  pickupAt?:            Date | string | null      // empty = now
  tripType?:            'work' | 'personal'       // default work
  vehicleType?:         'team' | 'executive' | null
  pickupCompanyPlace?:  boolean | null            // empty = not known yet ("come")
  dropoffCompanyPlace?: boolean | null
  forOthers?:           boolean
  manyCars?:            boolean
  routine?:             boolean
  tokens?:              number                    // tokens this trip will use (guests)
}

export type AccessRule =
  | 'unknown_user' | 'blocked' | 'not_activated' | 'company_not_active' | 'no_access_profile'
  | 'guest_dates' | 'guest_tokens' | 'personal' | 'work' | 'day' | 'hours'
  | 'vehicle_executive' | 'vehicle_team' | 'places' | 'for_others' | 'many_cars' | 'routines'

export interface AccessAnswer {
  allowed: boolean
  rule:    AccessRule | null   // which rule said no
  reason:  string | null       // one line the user sees (null for blocked / not activated / unknown — own replies)
}

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

/** Is this user allowed this trip? On a database problem → not allowed (never books by mistake). */
export async function checkAccess(userId: string, req: AccessRequest = {}): Promise<AccessAnswer> {
  const body = {
    pickup_at:             req.pickupAt ? new Date(req.pickupAt).toISOString() : null,
    trip_type:             req.tripType ?? 'work',
    vehicle_type:          req.vehicleType ?? null,
    pickup_company_place:  req.pickupCompanyPlace ?? null,
    dropoff_company_place: req.dropoffCompanyPlace ?? null,
    for_others:            !!req.forOthers,
    many_cars:             !!req.manyCars,
    routine:               !!req.routine,
    tokens:                req.tokens ?? null,
  }
  try {
    const r = await db.execute(sql`select public.business_access_check(${userId}::uuid, ${JSON.stringify(body)}::jsonb) as j`)
    const j = rowsOf(r)[0]?.j
    const o = typeof j === 'string' ? JSON.parse(j) : j
    return { allowed: !!o?.allowed, rule: o?.rule ?? null, reason: o?.reason ?? null }
  } catch (e: any) {
    console.warn('[business] access check failed:', e?.message ?? e)
    return { allowed: false, rule: null, reason: 'Sorry, I could not check your access right now. Please try again in a minute.' }
  }
}
