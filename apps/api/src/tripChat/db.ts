// ============================================================
// GOZY — TRIP CHAT — its own small database connection (Build 24a, 9 Oct 2026)
// File: apps/api/src/tripChat/db.ts
//
// Same reasoning as push/db.ts: the driver chat must never be able to
// starve the customer WhatsApp flow of connections, and vice versa. Two
// connections, hard timeouts, prepared statements off (Supabase pooler).
// ============================================================

import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { sql, type SQL } from 'drizzle-orm'

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set - trip chat cannot start.')

export const chatClient = postgres(url, {
  max:             2,
  idle_timeout:    30,
  connect_timeout: 10,
  prepare:         false,
  connection: {
    statement_timeout: 8000,
    application_name:  'gozy-chat',
  },
  onnotice: () => {},
})

export const db = drizzle(chatClient)

/** Rows of a drizzle execute() result, whatever shape the driver returns. */
export function rowsOf<T = any>(res: unknown): T[] {
  const r = res as any
  return (r?.rows ?? (Array.isArray(r) ? r : [])) as T[]
}

/**
 * One query, one short transaction, one statement timeout. Returns null when
 * the database did not answer ("I do not know"), never an empty array for that.
 */
export async function q<T = any>(what: string, query: SQL): Promise<T[] | null> {
  try {
    return await db.transaction(async (tx: { execute: (x: SQL) => Promise<unknown> }) => {
      await tx.execute(sql`set local statement_timeout = 8000`)
      return rowsOf<T>(await tx.execute(query))
    })
  } catch (e) {
    console.error(`[tripChat] ${what}: ${(e as any)?.code ?? ''} ${(e as Error).message}`)   // 42P01 = SQL not applied yet
    return null
  }
}

export async function closeChatDb(): Promise<void> {
  try { await chatClient.end({ timeout: 5 }) } catch { /* shutting down anyway */ }
}

/**
 * Several statements in ONE transaction (all or nothing). Throws on any error,
 * so the caller can tell the customer plainly that nothing was changed.
 */
export async function txn<T>(fn: (exec: (query: SQL) => Promise<any[]>) => Promise<T>): Promise<T> {
  return db.transaction(async (tx: { execute: (x: SQL) => Promise<unknown> }) => {
    await tx.execute(sql`set local statement_timeout = 8000`)
    await tx.execute(sql`set local lock_timeout = 2000`)
    return fn(async (query: SQL) => rowsOf(await tx.execute(query)))
  })
}
