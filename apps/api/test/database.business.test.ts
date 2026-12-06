// Gate 3 — every database change runs on a fresh database, twice, without errors; codes come out right.
import { describe, it, expect } from 'vitest'
import postgres from 'postgres'
import { freshDatabase } from './helpers/db'

describe('database changes', () => {
  it('apply on a fresh database and again (safe to re-run)', async () => {
    const url = await freshDatabase('gozy_mig_check', { testdata: true })
    process.env.DATABASE_URL = url
    const { runBusinessMigrations } = await import('../src/business/migrate')
    const first = await runBusinessMigrations()
    expect(first.failed).toEqual([])
    const second = await runBusinessMigrations()
    expect(second.failed).toEqual([])
    expect(second.applied).toEqual([])
    const pg = postgres(url, { max: 1 })
    const [c] = await pg`select account_id from companies where join_code = 'TEST-ACME'`
    expect(c.account_id).toMatch(/^DC\d{3}$/)
    const users = await pg`select gozy_id from users u join companies c on c.id = u.company_id where c.join_code = 'TEST-ACME'`
    for (const u of users) expect(u.gozy_id).toMatch(new RegExp(`^${c.account_id}-\\d{4}$`))
    const offices = await pg`select code from company_places where kind = 'office' and company_id = (select id from companies where join_code = 'TEST-ACME') order by code`
    expect(offices.map(o => o.code)).toEqual([`${c.account_id}-O01`, `${c.account_id}-O02`])
    await pg.end()
  })

  it('refuses wrong data (cars more than tokens, two active packages, ledger edits)', async () => {
    const pg = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} })
    const [c] = await pg`select id from companies where join_code = 'TEST-ACME'`
    await expect(pg`insert into company_packages (company_id, base_tokens, team_vehicles, executive_vehicles, status) values (${c.id}, 300, 2, 0, 'ended')`).rejects.toThrow()
    await expect(pg`insert into company_packages (company_id, base_tokens) values (${c.id}, 500)`).rejects.toThrow()
    const [l] = await pg`insert into company_token_ledger (company_id, reason, tokens) values (${c.id}, 'correction', 0) returning id`
    await expect(pg`update company_token_ledger set tokens = 5 where id = ${l.id}`).rejects.toThrow()
    await expect(pg`delete from company_token_ledger where id = ${l.id}`).rejects.toThrow()
    await pg.end()
  })
})
