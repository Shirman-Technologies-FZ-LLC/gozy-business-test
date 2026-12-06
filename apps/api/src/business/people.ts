// ============================================================
// GOZY BUSINESS — FIND A COLLEAGUE BY NAME   (plan 1.24 book for others)
// File: apps/api/src/business/people.ts
// Same company only. Exact full name first, then given name, then any part of the name.
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
export interface Colleague { id: string; fullName: string; givenName: string; status: string; whatsapp: string | null }
export type FindResult = { kind: 'one'; user: Colleague } | { kind: 'many'; names: string[] } | { kind: 'none' }

export async function findColleague(companyId: string, words: string): Promise<FindResult> {
  const w = words.trim().toLowerCase().replace(/\s+/g, ' ')
  if (!w) return { kind: 'none' }
  const rows = rowsOf(await db.execute(sql`select id, full_name, given_name, status, whatsapp from users
    where company_id = ${companyId}::uuid and status in ('active','invited')`)).map(r => ({
      id: String(r.id), fullName: String(r.full_name ?? ''), givenName: String(r.given_name ?? ''), status: String(r.status), whatsapp: r.whatsapp ?? null }))
  const pick = (list: Colleague[]): FindResult | null =>
    list.length === 1 ? { kind: 'one', user: list[0] } : list.length > 1 ? { kind: 'many', names: list.map(x => x.fullName).slice(0, 5) } : null
  return pick(rows.filter(r => r.fullName.toLowerCase() === w))
    ?? pick(rows.filter(r => r.givenName.toLowerCase() === w))
    ?? pick(rows.filter(r => w.split(' ').every(p => r.fullName.toLowerCase().split(' ').includes(p))))
    ?? { kind: 'none' }
}
