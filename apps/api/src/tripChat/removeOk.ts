// ============================================================
// GOZY — Build 24b fix 3 — is ➖ Remove stop switched on? (11 Oct 2026)
// File: apps/api/src/tripChat/removeOk.ts   (NEW)
//
// Remove stop needs sql/build24b-fix3-remove-stop.sql (journey_changes.kind
// may be 'remove'). Until that SQL is run the button is simply not shown.
// Own tiny file (db only) so events.ts and journey.ts can both use it
// without a load-order cycle.
// ============================================================

import { sql } from 'drizzle-orm'
import { q } from './db'

let cache: { at: number; ok: boolean } | null = null

export async function removeStopAvailable(): Promise<boolean> {
  if (process.env.JOURNEY_CHANGES === 'off') return false
  if (cache && Date.now() - cache.at < 5 * 60_000) return cache.ok
  const r = await q<{ ok: boolean }>('journey remove ok', sql`
    select coalesce(bool_or(pg_get_constraintdef(oid) like '%remove%'), false) as ok
      from pg_constraint
     where conrelid = to_regclass('public.journey_changes') and conname = 'journey_changes_kind_check'`)
  const ok = !!(r && r[0] && r[0].ok === true)
  if (r !== null) cache = { at: Date.now(), ok }        // a DB blip is not cached
  return ok
}
