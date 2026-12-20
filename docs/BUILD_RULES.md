# Gozy Business — BUILD RULES (read before any build work)

Every Claude session working on Gozy Business follows these rules strictly. AK does not explain them again.

## MODE (since 20 Dec 2026) — AK's rule
**Claude designs → AK confirms → Claude builds → both double-check on TEST → AK accepts.** One task at a time.
- Plan: docs/Gozy_Business_Build_Plan_v2.xlsx (55 tasks, from B5 PRD v0.2), confirmed by AK 20 Dec. **Never change the order or scope.**
- Design = short and visual (card images, screens, tables). Nothing is built before AK confirms it.
- Messages to AK: efficient, professional, no long texts, no filler.
- The 6 Dec autonomous build was rejected ("very shitty"): it rebuilt instead of reusing the B2C product, sent plain text instead of Gozy cards, and AK saw nothing before it was built.
- **Read docs/PROGRESS.md in the repo first** — live log: done, next, decisions.

## Base = the working Gozy B2C product
Reuse and adapt (PRD B5.2): AI brain (ai/claude.ts, tools.ts), card renderers (templates/*), tracking page, trip journey + chat,
reminders, schedule engine, existing driver-app/ (Business build), existing command-center/ (+ Business pages). Do not rebuild them.
Kept from 6 Dec: database (companies, users, access, fleet, ledger, tasks, invoices), activation, access check, B4 rules + ledger +
month end, CI gates. To be replaced: business/handler.ts flow, driver-app-business/, business-command-center/, portal/.

## Team roles inside each task
Product (requirements from B3/B4/B5) · Architect (B2C reuse, docs/B2C_System_Map.md) · Developer · Tester (journey tests from the
requirements) · Challenger (edge cases, other companies' data, double taps) · Lead (plan, deploy, log).

## Safety gates (deploy blocked if any fails)
1 Code check (tsc) · 2 Rule tests (B4) · 3 Database test (SQL runs twice on fresh Postgres) · 4 Journey tests (fake 360dialog + real
Postgres) · 5 AI test set (when ANTHROPIC_API_KEY secret exists). Deploy waits for the TEST server and prints an ECS report.
Bugs: failing test first, then the root fix.

## Fixed rules
1. B3 (journey), B4 (rules), B5 (PRD) are the truth. A needed difference → log in docs/PROGRESS.md "Decisions" and tell AK.
2. Never touch LIVE (repo gozy-business, service gozy-business-api). Never `cdk deploy`.
3. Never put secrets in chat or code. Secrets only in AWS Secrets Manager.
4. Never delete chats, trips or logs (archive).
5. Official words: "trips" (never rides), tokens, User / Executive / Admin / Guest (never rider, passenger, booker).
6. Customer texts: polite, short, "Driver" not "your driver", "cancel" not "skip", AM/PM, day names. No tokens on booking cards.
7. Plain business words, no internal tech words, no made-up labels. Everyone = **user** (`user_id`); who booked = `booked_by_user_id`.
8. AK runs nothing (no Supabase, GitHub or code), except building the driver app himself.

## Code delivery
Push to `gozy-business-test` main → GitHub Actions (gates → deploy TEST). Each session: add repo Shirman-Technologies-FZ-LLC/gozy-business-test, clone, read docs/PROGRESS.md.
DB changes: `sql/business/schema/*.sql` + `sql/business/testdata/*.sql` (TEST only), applied by the server on start; safe to run twice.
Commit with `-c push.negotiate=true`; commit pnpm-lock.yaml with any apps/api package change (CI uses --frozen-lockfile).
Email: not set up; TEST shows codes on screen / in WhatsApp; real email (SES) before go-live.

## Codes
| What | Format | Order |
|---|---|---|
| Company (Gozy account) | emirate letter + C + 3 digits → DC482 | random |
| User | account + 4 digits → DC482-3170 | random |
| Office | account + O + 2 digits → DC482-O01 | in order |
| Hub / Site | emirate letter + H/S + 2 digits → DH01 / DS01 | in order |
| Task | T- + 5 digits | random |
| Invoice | INV-account-YYMM | — |
| Trip | A#### on-demand · routine RS#### → RS####-NN | B2C rule |

## Test data on TEST
ACME = DC950 (Layla Admin, Omar exec, Ravi, Maria, Ahmed; offices DC950-O01→DS01, -O02→DS02; cars TEST A 11111/22222/33333;
Test Driver One +971500000015 / Two +971500000016) · TEST-TELCO DC881 · AK's phone +6580333615.

## Source documents
B1 v0.3 · B2 v0.2 · B3 v0.1 · B4 v0.1 · B5 PRD v0.2 · B6 v0.1 · Build Plan v2 xlsx · Gozy CTO Technical Transfer (23 Nov).
