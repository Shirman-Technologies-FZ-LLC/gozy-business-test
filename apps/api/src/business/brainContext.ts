// ============================================================
// GOZY BUSINESS — WHAT THE GOZY AI KNOWS ABOUT A COMPANY USER   (plan 0.3, AK 20 Dec)
// File: apps/api/src/business/brainContext.ts
//
// Only what is needed to book (AK's list): first name, company name, role, base office, company places,
// the user's own places, access in short. NEVER: phone, email, Gozy ID, tokens / balance / package,
// other people's data, other companies. The access decision itself is made by code (accessGate.ts).
// ============================================================

import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const ROLE: Record<string, string> = { admin: 'Admin', executive: 'Executive', user: 'User', guest: 'Guest' }
const VEH: Record<string, string> = { any: 'any car', team_only: 'team car only', executive_first: 'executive car first', executive_only: 'executive car only' }
const DAY = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

function daysText(d: number[] | null): string {
  const s = [...new Set(d ?? [])].sort()
  if (!s.length) return 'no days'
  if (s.length === 7) return 'every day'
  return s.map(x => DAY[x]).join(', ')
}
const short = (a: unknown) => { const t = String(a ?? '').trim(); return t.length > 90 ? t.slice(0, 90) + '…' : t }

/** The context block for a company user, or null when the id is not a company user (B2C stays as it is). */
export async function businessContextFor(id: string): Promise<string | null> {
  const u = rowsOf(await db.execute(sql`
    select u.given_name, u.role, u.base_office_id, c.id as company_id, c.name as company,
           a.vehicle_type, a.hours_from, a.hours_to, a.days, a.places_scope, a.book_for_others, a.many_cars, a.routines, a.personal_trips
      from users u join companies c on c.id = u.company_id left join access_profiles a on a.user_id = u.id
     where u.id = ${id}::uuid`))[0]
  if (!u) return null
  const places = rowsOf(await db.execute(sql`select id, kind, label, address_text from company_places
    where company_id = ${u.company_id}::uuid and status = 'active' order by kind, code nulls last, label`))
  const own = rowsOf(await db.execute(sql`select label, address_text from user_places where user_id = ${id}::uuid and status = 'active' order by label`))
  const base = places.find(p => p.id === u.base_office_id) ?? places.find(p => p.kind === 'office')
  const hours = u.hours_from && u.hours_to ? `${String(u.hours_from).slice(0, 5)}–${String(u.hours_to).slice(0, 5)}` : 'any time'

  return `\n\nCURRENT USER (Gozy Business — a company user, NOT a B2C subscriber):
- Call them: ${u.given_name || 'there'}   ← always address them like this.
- Company: ${u.company}
- Role: ${ROLE[u.role] ?? u.role}
- Base office: ${base ? `${base.label} — ${short(base.address_text)}` : 'not set'}   ← "office", "work", "the office" mean THIS place.
- Internal id for tool calls ONLY (subscriber_id): ${id}   ← NEVER show it.
- Access (set by their Admin; CODE checks it before any card — never decide or promise access yourself): ${VEH[u.vehicle_type ?? 'any'] ?? 'any car'} · ${hours} · ${daysText(u.days)} · ${u.places_scope === 'company_places' ? 'company places only' : 'any place'} · book for others: ${u.book_for_others ? 'yes' : 'no'} · many cars at once: ${u.many_cars ? 'yes' : 'no'} · routines: ${u.routines === false ? 'no' : 'yes'}

COMPANY PLACES — everyone in ${u.company} can use these names:
${places.map(p => `- ${p.label} (${p.kind === 'office' ? 'office' : 'shared place'}) = ${short(p.address_text)}`).join('\n') || '- none'}

OWN PLACES — private to this user:
${own.map(p => `- ${p.label} = ${short(p.address_text)}`).join('\n') || '- none'}

RULES FOR THIS USER:
1. When they name a company place or an own place (in any language, in their own shorter words), it IS that place: pass its ADDRESS (the text after "=") to resolve_addresses. Never ask for its address.
2. ANY OTHER PLACE (a company office like "Huawei office in Business Bay", a building, mall, hotel, hospital, airport, area) → call resolve_addresses with the name EXACTLY as the user said it and let the search find it. Never ask for an exact address, building name, pin or link BEFORE searching; ask only when the search cannot find it.
3. Gozy Business is paid by the company: NEVER mention tokens, balance, km left, packages, prices, top-ups, plans, renewals or Commute Flex.
4. GOZY BUSINESS OVERRIDES — these win over anything written above:
   - Words: always "trip" (never "ride"), "Driver" (never "your driver"), "cancel" (never "skip"); times in AM/PM, days by name.
   - No minimum notice: any pickup time is fine, including "now". Ignore any rule above about notice, "earliest pickup" or booking ahead.
   - No packages, Commute Flex, weekday commute rules, plan sales, family accounts or website checkout for this user.`
}

/** Is this engine id a company user? (cheap check for the prompt builder) */
export async function hasBusinessContext(id: string): Promise<boolean> {
  return rowsOf(await db.execute(sql`select 1 from users where id = ${id}::uuid`)).length > 0
}
