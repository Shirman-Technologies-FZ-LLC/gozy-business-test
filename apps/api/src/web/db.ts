// ============================================================
// GOZY — WEBSITE CHECKOUT · own database pool
// File: apps/api/src/web/db.ts
//
// Same idea as push/db.ts: the website must never be able to starve the
// customer WhatsApp flow of connections. Three connections, short
// timeouts, prepared statements off (Supabase transaction pooler).
// ============================================================

import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import * as schema from '@gozy/db/schema'

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set - website routes cannot start.')

export const webClient = postgres(url, {
  max:             3,
  idle_timeout:    30,
  connect_timeout: 10,
  prepare:         false,
  connection: {
    statement_timeout: 8000,
    application_name:  'gozy-web',
  },
  onnotice: () => {},
})

export const db = drizzle(webClient, { schema })
