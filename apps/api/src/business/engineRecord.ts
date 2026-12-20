// ============================================================
// GOZY BUSINESS — LINK A COMPANY USER TO THE GOZY BRAIN   (plan 0.2, AK 20 Dec: "yes, we reuse")
// File: apps/api/src/business/engineRecord.ts
//
// The working Gozy brain (ai/claude.ts, tools.ts, cards, tracking, reminders, trip chat, driver app)
// reads one customer record per phone. Each ACTIVE company user gets one hidden technical record with
// the SAME id as the user (users.id). It is internal plumbing only: never shown, never part of the
// Business data model or screens. Kept in sync on every message (name, phone, status).
// Trips the brain books for it get company_id + user_id from the database trigger in 15_engine_link.sql.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { trace } from '../trace'
import type { BusinessUser } from './whoIsWriting'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]

/** Make sure the brain has the record for this user. `phone` = WhatsApp digits as 360dialog sends them. */
export async function ensureEngineRecord(u: BusinessUser, phone: string): Promise<void> {
  const digits = phone.replace(/\D/g, '')
  // a different (old B2C) record holding this phone on the TEST copy steps aside — the company user wins
  const moved = rowsOf(await db.execute(sql`
    update subscribers set phone = 'b2c:' || phone where phone = ${digits} and id <> ${u.userId}::uuid returning id`))
  if (moved.length) trace.event({ stage: 'net', name: 'engine_record_phone_moved', payload: { from: moved.map(m => m.id) } })
  await db.execute(sql`
    insert into subscribers (id, name, phone, status, any_day_rides, member_ref, gozy_account, main_driver_id)
    values (${u.userId}::uuid, ${u.fullName || u.givenName || 'Gozy user'}, ${digits}, 'active', true, ${u.gozyId}, ${u.company.accountId}, null)
    on conflict (id) do update set name = excluded.name, phone = excluded.phone, status = 'active', any_day_rides = true,
                                   member_ref = excluded.member_ref, gozy_account = excluded.gozy_account`)
}

/** TEST diagnostics (once per start): what the copied database does on customer records. */
export async function logEngineRecordFacts(): Promise<void> {
  try {
    const trg = rowsOf(await db.execute(sql`select tgname, pg_get_triggerdef(t.oid) as def from pg_trigger t
      where tgrelid = 'public.subscribers'::regclass and not tgisinternal`))
    const def = rowsOf(await db.execute(sql`select column_default from information_schema.columns
      where table_schema = 'public' and table_name = 'subscribers' and column_name = 'main_driver_id'`))[0]
    const orphan = rowsOf(await db.execute(sql`select count(*)::int as n from subscribers s
      where main_driver_id is not null and not exists (select 1 from drivers d where d.id = s.main_driver_id)`))[0]
    console.log('[business] subscribers triggers:', JSON.stringify(trg.map(t => String(t.def).slice(0, 220))))
    console.log('[business] subscribers.main_driver_id default:', def?.column_default ?? 'none', '· dangling links:', orphan?.n)
  } catch (e: any) { console.warn('[business] engine record facts failed:', e?.message) }
}

/** Is this brain record a company user? (company rules apply: tokens never block — B5 TB-04) */
const cache = new Map<string, { v: boolean; at: number }>()
export async function isCompanyUser(id: string | null | undefined): Promise<boolean> {
  if (!id) return false
  const hit = cache.get(id)
  if (hit && Date.now() - hit.at < 60_000) return hit.v
  const v = rowsOf(await db.execute(sql`select 1 from users where id = ${id}::uuid`)).length > 0
  cache.set(id, { v, at: Date.now() })
  return v
}
