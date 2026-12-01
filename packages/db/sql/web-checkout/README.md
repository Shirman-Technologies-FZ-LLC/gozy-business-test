# Website checkout · database scripts (9 Sep 2026)

Run in the Supabase SQL editor, project **gozy-prod**, in this order, one at a time.
Each script is additive and safe to run twice. Read the comment block at the top before running.

| # | File | What it does | Expected result |
|---|---|---|---|
| 1 | `01_web_checkout_schema.sql` | 3 new tables, 9 new nullable columns, row security on | 12 rows: 3 tables with rls = t, 9 columns |
| 2 | `02_packages_update.sql` | Explorer 20/400/1,499 · Signature 40/800/2,599 · Premium 80/2,000/5,499 | AFTER table shows those three lines |
| 3 | `03_invite_codes.sql` | 100 founding codes GOZY-F001…F100, 12% | `founding · 12 · active · 100` |

Then re-run `gozy_FULL_HEALTH_CHECK.sql` (12 areas, zero problems expected).

The matching Drizzle definitions are in `packages/db/src/schema.ts`, section 24 (WEB CHECKOUT).
