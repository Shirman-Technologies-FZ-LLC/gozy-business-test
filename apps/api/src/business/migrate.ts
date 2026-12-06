// ============================================================
// GOZY BUSINESS — DATABASE CHANGES APPLIED BY THE SERVER ITSELF   (6 Dec 2026)
// File: apps/api/src/business/migrate.ts
//
// AK runs nothing by hand. On every start the server applies the SQL files it has not
// applied yet, in name order, and records each one in public.business_migrations:
//   sql/business/schema/*.sql    → every server (TEST and LIVE)
//   sql/business/testdata/*.sql  → only the TEST server (GOZY_ENV=test, set at build time)
// Every file is written to be safe to run again. A file that fails is logged loudly and
// NOT recorded (it is tried again on the next start); later files still run only if they
// don't depend on it — so one bad file never takes the server down.
// ============================================================

import { readdirSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { createHash } from 'crypto'
import postgres from 'postgres'

const ROOTS = [join(process.cwd(), 'sql', 'business'), join(process.cwd(), '..', '..', 'sql', 'business')]

export const GOZY_ENV = (process.env.GOZY_ENV ?? '').trim().toLowerCase()   // 'test' | 'live' | ''

function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
}

export let lastMigrationRun: { at: string; env: string; applied: string[]; failed: string[]; errors: Record<string, string> } | null = null

export async function runBusinessMigrations(): Promise<{ applied: string[]; failed: string[] }> {
  const root = ROOTS.find(existsSync)
  const url = process.env.DATABASE_URL
  const out = { applied: [] as string[], failed: [] as string[] }
  const errors: Record<string, string> = {}
  if (!root || !url) { console.warn('[migrate] skipped — no sql/business folder or no DATABASE_URL'); return out }

  const sets: Array<{ kind: 'schema' | 'testdata'; dir: string }> = [{ kind: 'schema', dir: join(root, 'schema') }]
  if (GOZY_ENV === 'test') sets.push({ kind: 'testdata', dir: join(root, 'testdata') })

  const pg = postgres(url, { prepare: false, max: 1, onnotice: () => {} })
  try {
    await pg.unsafe(`create table if not exists public.business_migrations (
      name text primary key, checksum text not null, applied_at timestamptz not null default now())`)
    await pg.unsafe(`alter table public.business_migrations enable row level security`)
    const done = new Map<string, string>(
      (await pg.unsafe(`select name, checksum from public.business_migrations`)).map((r: any) => [r.name, r.checksum]))

    for (const set of sets) {
      for (const f of filesIn(set.dir)) {
        const name = `${set.kind}/${f}`
        const body = readFileSync(join(set.dir, f), 'utf8')
        const sum = createHash('sha256').update(body).digest('hex').slice(0, 16)
        if (done.get(name) === sum) continue                     // applied, unchanged
        try {
          await pg.unsafe(body)
          await pg.unsafe(`insert into public.business_migrations (name, checksum) values ($1, $2)
                           on conflict (name) do update set checksum = excluded.checksum, applied_at = now()`, [name, sum])
          out.applied.push(name)
          console.log(`[migrate] applied ${name}`)
        } catch (e: any) {
          out.failed.push(name)
          errors[name] = String(e?.message ?? e).slice(0, 300)
          console.error(`[migrate] FAILED ${name}: ${e?.message ?? e}`)
        }
      }
    }
  } catch (e: any) {
    console.error('[migrate] could not run:', e?.message ?? e)
  } finally {
    await pg.end({ timeout: 5 }).catch(() => {})
  }
  lastMigrationRun = { at: new Date().toISOString(), env: GOZY_ENV, applied: out.applied, failed: out.failed, errors }
  console.log(`[migrate] done — env=${GOZY_ENV || 'unset'} · applied ${out.applied.length} · failed ${out.failed.length}`)
  return out
}
