// Test databases on a local / CI Postgres. TEST_PG_ADMIN = admin URL (e.g. postgres://postgres:pw@localhost:5499/postgres).
// mode 'business': minimal B2C stubs + all Business migrations (strict constraints) — fast.
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import postgres from 'postgres'

const ROOT = join(__dirname, '..', '..', '..', '..')          // repo root
const FIX = join(__dirname, '..', 'fixtures')

export function adminUrl(): string {
  const u = process.env.TEST_PG_ADMIN
  if (!u) throw new Error('TEST_PG_ADMIN is not set (admin URL of a Postgres 16 server for tests)')
  return u
}

export async function freshDatabase(name: string, opts: { testdata?: boolean } = {}): Promise<string> {
  const admin = postgres(adminUrl(), { max: 1, onnotice: () => {} })
  await admin.unsafe(`drop database if exists ${name} with (force)`)
  await admin.unsafe(`create database ${name}`)
  await admin.end()
  const url = adminUrl().replace(/\/[^/?]+(\?|$)/, `/${name}$1`)
  const pg = postgres(url, { max: 1, onnotice: () => {} })
  await pg.unsafe(readFileSync(join(FIX, 'supabase_stubs.sql'), 'utf8'))
  await pg.unsafe(readFileSync(join(FIX, 'b2c_minimal.sql'), 'utf8'))
  const dirs = ['schema', ...(opts.testdata ? ['testdata'] : [])]
  for (const d of dirs) {
    const dir = join(ROOT, 'sql', 'business', d)
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      try { await pg.unsafe(readFileSync(join(dir, f), 'utf8')) }
      catch (e: any) { await pg.end(); throw new Error(`${d}/${f}: ${e.message}`) }
    }
  }
  await pg.end()
  return url
}
