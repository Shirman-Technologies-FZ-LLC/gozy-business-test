// ============================================================
// GOZY BUSINESS — WHO IS WRITING   (Build plan 1.1, 6 Dec 2026)
// File: apps/api/src/business/whoIsWriting.ts
//
// Journey B3.6.3: Gozy recognises the person from the WhatsApp number.
// WhatsApp number → user (Gozy ID) → company → role, status, access.
// Read only: this file never sends anything and never changes data.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'

export interface BusinessAccess {
  workTrips:      boolean
  personalTrips:  boolean
  days:           number[]          // 1 = Mon … 7 = Sun
  hoursFrom:      string | null     // empty = 24/7
  hoursTo:        string | null
  placesScope:    'any' | 'company_places'
  vehicleType:    'executive_only' | 'executive_first' | 'team_only' | 'any'
  dedicatedCar:   boolean
  bookForOthers:  boolean
  manyCars:       boolean
  routines:       boolean
  canApprove:     boolean
}

export interface BusinessUser {
  userId:        string
  gozyId:        string             // DC950-4905
  givenName:     string
  fullName:      string
  role:          'admin' | 'executive' | 'user' | 'guest'
  status:        'invited' | 'active' | 'blocked' | 'archived'
  workEmail:     string | null
  baseOfficeId:  string | null
  company: {
    id:        string
    accountId: string               // DC950
    name:      string
    status:    'active' | 'paused' | 'closed'
  }
  access: BusinessAccess | null
}

/**
 * The same number written different ways → one form: digits only, UAE country code.
 *   "+971 50 123 4567" · "971501234567" · "0501234567" · "00971501234567" → "971501234567"
 */
export function normalisePhone(raw: string): string {
  let d = String(raw ?? '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (d.startsWith('0') && d.length === 10) d = '971' + d.slice(1)   // 05x xxx xxxx (UAE local)
  return d
}

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

/**
 * Who is writing? Returns the user (any status except archived) or null.
 * Archived users count as unknown. Never throws: on a database problem → null.
 */
export async function findBusinessUser(phone: string): Promise<BusinessUser | null> {
  const digits = normalisePhone(phone)
  if (digits.length < 8) return null
  try {
    const r = await db.execute(sql`
      select u.id, u.gozy_id, u.given_name, u.full_name, u.role, u.status, u.work_email, u.base_office_id,
             c.id as company_id, c.account_id, c.name as company_name, c.status as company_status,
             a.work_trips, a.personal_trips, a.days, a.hours_from::text as hours_from, a.hours_to::text as hours_to,
             a.places_scope, a.vehicle_type, a.dedicated_car, a.book_for_others, a.many_cars, a.routines, a.can_approve,
             (a.user_id is not null) as has_access
      from public.users u
      join public.companies c on c.id = u.company_id
      left join public.access_profiles a on a.user_id = u.id
      where u.status <> 'archived'
        and regexp_replace(coalesce(u.whatsapp, ''), '\\D', '', 'g') = ${digits}
      limit 1`)
    const x = rowsOf(r)[0]
    if (!x) return null
    return {
      userId:       String(x.id),
      gozyId:       String(x.gozy_id),
      givenName:    String(x.given_name ?? ''),
      fullName:     String(x.full_name || x.given_name || ''),
      role:         x.role,
      status:       x.status,
      workEmail:    x.work_email ?? null,
      baseOfficeId: x.base_office_id ?? null,
      company: {
        id:        String(x.company_id),
        accountId: String(x.account_id),
        name:      String(x.company_name),
        status:    x.company_status,
      },
      access: x.has_access ? {
        workTrips:     !!x.work_trips,
        personalTrips: !!x.personal_trips,
        days:          Array.isArray(x.days) ? x.days.map(Number) : [1, 2, 3, 4, 5, 6, 7],
        hoursFrom:     x.hours_from ?? null,
        hoursTo:       x.hours_to ?? null,
        placesScope:   x.places_scope,
        vehicleType:   x.vehicle_type,
        dedicatedCar:  !!x.dedicated_car,
        bookForOthers: !!x.book_for_others,
        manyCars:      !!x.many_cars,
        routines:      !!x.routines,
        canApprove:    !!x.can_approve,
      } : null,
    }
  } catch (e: any) {
    console.warn('[business] who-is-writing lookup failed:', e?.message ?? e)
    return null
  }
}

/** One short line for logs and the trace: "Layla Haddad · DC950-4905 · ACME Trading · admin · active". */
export function describe(u: BusinessUser | null): string {
  if (!u) return 'unknown number'
  return `${u.fullName} · ${u.gozyId} · ${u.company.name} · ${u.role} · ${u.status}`
}

// ── Gozy Business 1.4 — replies when Gozy can't serve the person yet (AK, 6 Dec 2026) ──
export const NOT_SERVED = {
  unknown:      "Hi 👋 This number isn't registered with Gozy. To start, scan your company's Gozy QR code, or ask your HR team.",
  notActivated: (given: string) => `Hi${given ? ' ' + given : ''} 👋 Please activate Gozy first: scan the QR code in your activation email.`,
  blocked:      'Your access is on hold. Please check with your company.',
  paused:       'Gozy is paused for your company. Please check with your HR team.',
}

/** null = active user of an active company → normal flow. Otherwise the one reply to send. */
export function notServedReply(u: BusinessUser | null): string | null {
  if (!u) return NOT_SERVED.unknown
  if (u.status === 'blocked') return NOT_SERVED.blocked
  if (u.company.status !== 'active') return NOT_SERVED.paused
  if (u.status === 'invited') return NOT_SERVED.notActivated(u.givenName)
  if (u.status !== 'active') return NOT_SERVED.unknown
  return null
}
