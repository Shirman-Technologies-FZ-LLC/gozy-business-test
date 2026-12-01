// ============================================================
// GOZY - THE PUSH SERVICE'S OWN DATABASE CONNECTION
// File: apps/api/src/push/db.ts
//
// Deliberately NOT the pool the customer WhatsApp flow uses.
//
// WHY
//   Driver dispatch and the customer flow must not be able to starve each
//   other. Sharing one pool means the slowest thing in the process decides how
//   well everything else works - and that is exactly what happened: the
//   notifier took connections and, when a pass was abandoned, did not give
//   them back, until the pool the whole application shares was empty.
//
//   Three connections is generous. The notifier runs at most three queries at a
//   time (reminder pass, offer pass, gps-wake pass) and each is a single indexed
//   read. It cannot use more, so it cannot take more.
//
// THE THREE LIMITS, AND WHAT EACH ONE PREVENTS
//   max                - it can never hold more than three connections
//   connect_timeout    - an unreachable database FAILS in ten seconds with a
//                        message naming the host, instead of hanging for ever
//   statement_timeout  - a query the database will not finish is ended BY the
//                        database after eight seconds, so a connection can
//                        never be left holding one
// ============================================================

import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error('DATABASE_URL is not set - the push service cannot start.');
}

export const pushClient = postgres(url, {
  max:             3,   // Build 32/36: reminder pass + offer pass + gps-wake pass may run at the same time
  idle_timeout:    30,
  connect_timeout: 10,
  // Supabase's transaction pooler cannot hold prepared statements between
  // queries. Leaving this on against the pooler produces errors that look
  // like the query is wrong when it is not.
  prepare:         false,
  connection: {
    statement_timeout: 8000,
    application_name:  'gozy-push',   // so it is obvious in pg_stat_activity
  },
  onnotice: () => {},
});

export const db = drizzle(pushClient);

/** Close cleanly on shutdown so no connection is left behind. */
export async function closePushDb(): Promise<void> {
  try { await pushClient.end({ timeout: 5 }); } catch { /* shutting down anyway */ }
}
