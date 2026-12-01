#!/usr/bin/env node
// Runs one SQL file against the database in .env (DATABASE_URL), then prints a check.
//   node apps/api/scripts/run-sql.js packages/db/sql/commute/03_p2_clusters.sql
//   node apps/api/scripts/run-sql.js --query "select count(*) from zone_clusters"
// Never prints the connection string.
const path = require('path')
const fs = require('fs')
const repo = path.resolve(__dirname, '../../..')
function load(name) {
  for (const base of [path.join(repo, 'apps/api'), path.join(repo, 'packages/db'), repo]) {
    try { return require(path.join(base, 'node_modules', name)) } catch { /* next */ }
  }
  throw new Error(`cannot find module ${name} — run pnpm install first`)
}
for (const f of [path.join(repo, 'apps/api/.env'), path.join(repo, '.env')]) {
  if (fs.existsSync(f)) load('dotenv').config({ path: f })
}
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL not found in apps/api/.env or .env'); process.exit(1) }
const postgres = load('postgres')
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 })

async function main() {
  const [a, b] = process.argv.slice(2)
  if (a === '--query') {
    const rows = await sql.unsafe(b)
    console.table(rows)
  } else {
    const file = path.resolve(process.cwd(), a)
    const text = fs.readFileSync(file, 'utf8')
    await sql.unsafe(text)
    console.log(`✅ ran ${path.relative(repo, file)}`)
  }
}
main().then(() => sql.end()).then(() => process.exit(0)).catch((e) => { console.error('❌', e.message); sql.end(); process.exit(1) })
