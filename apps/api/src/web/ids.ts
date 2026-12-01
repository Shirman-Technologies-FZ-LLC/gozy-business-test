// ============================================================
// GOZY — WEBSITE CHECKOUT · gozy IDs
// File: apps/api/src/web/ids.ts
//
// One number per person for life:  DR83721-1
//   D  city   D Dubai · A Abu Dhabi · S Sharjah
//   R  type   R resident · C company · T tourist
//   83721     account — 5 random digits, never sequential
//   -1        person on the account (1 = holder, 2… = family / staff)
// Account numbers are reserved in the gozy_accounts table so the same
// number can never be handed out twice.
// ============================================================

import { randomInt } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { gozy_accounts, prospects, subscribers } from '@gozy/db/schema'
import { db } from './db'

export type City = 'D' | 'A' | 'S'
export type CustomerType = 'R' | 'C' | 'T'
export const TYPE_NAME: Record<CustomerType, string> = { R: 'resident', C: 'company', T: 'tourist' }

export function memberId(account: string, member = 1): string { return `${account}-${member}` }

/** Reserve a brand-new account number, e.g. DR83721. */
export async function newAccount(city: City, type: CustomerType, source: 'waitlist' | 'checkout' | 'ops'): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const account = `${city}${type}${randomInt(10000, 100000)}`
    const inserted = await db.insert(gozy_accounts).values({ account, city, type, source })
      .onConflictDoNothing().returning({ account: gozy_accounts.account })
    if (inserted.length) return account
  }
  throw new Error('gozy id: could not reserve an account number')
}

/**
 * The account already attached to this phone (member first, then waitlist),
 * or null when the person is new to gozy.
 */
export async function accountForPhone(phone: string): Promise<string | null> {
  const [m] = await db.select({ a: subscribers.gozy_account }).from(subscribers).where(eq(subscribers.phone, phone)).limit(1)
  if (m?.a) return m.a
  const [p] = await db.select({ a: prospects.gozy_account }).from(prospects).where(eq(prospects.phone, phone)).limit(1)
  return p?.a ?? null
}
