// ============================================================
// GOZY — GOZY ID LOOKUP (Fix 1, 30 Sep 2026)
// File: apps/api/src/gozyId.ts   (NEW)
//
// The member's gozy ID (subscribers.member_ref, e.g. DR83721-1) printed on
// every card. Best-effort: never throws, returns undefined when unknown, so a
// missing ID can never stop a card.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

function firstRow(res: any): any { return res?.rows?.[0] ?? (Array.isArray(res) ? res[0] : undefined) }

/** gozy ID by WhatsApp phone (digits, with or without a leading "+" in the DB). */
export async function gozyIdByPhone(phone: string): Promise<string | undefined> {
  try {
    const bare = String(phone ?? '').replace(/\D/g, '')
    if (!bare) return undefined
    const r = firstRow(await db.execute(
      sql`select member_ref from subscribers where phone = ${bare} or phone = ${'+' + bare} limit 1`))
    const v = r?.member_ref ? String(r.member_ref).trim() : ''
    return v || undefined
  } catch (e: any) { console.warn('[gozyId] lookup by phone failed:', e?.message); return undefined }
}

/** gozy ID by subscriber row id. */
export async function gozyIdBySubscriber(subscriberId: string): Promise<string | undefined> {
  try {
    if (!subscriberId) return undefined
    const r = firstRow(await db.execute(sql`select member_ref from subscribers where id = ${subscriberId}::uuid limit 1`))
    const v = r?.member_ref ? String(r.member_ref).trim() : ''
    return v || undefined
  } catch (e: any) { console.warn('[gozyId] lookup by id failed:', e?.message); return undefined }
}
