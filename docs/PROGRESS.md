# Gozy Business — build progress log (read this first in every session)

AK's order (6 Dec 2026): build ALL four products (WhatsApp AI + backend, driver app, Command Center,
customer portal) without asking questions; AK adjusts after a whole-process test. AK runs nothing
(no Supabase, no GitHub, no code). Plan: docs/Gozy_Business_Phase1_Build_Plan.xlsx (generator: docs/build_plan2.py).
Rules: project doc claude/Gozy_Business_BUILD_RULES.md. Design docs: AK's Mac ~/Downloads (stage via device bridge).

## How every task is built (team)
Product → Architect → Developer → Tester (blind to code) → Challenger → 5 gates → push to main (TEST deploys) → log here.
Gates: 1 tsc (no new errors; 3 old B2C errors known) · 2 rule tests · 3 SQL runs twice on fresh PG16 · 4 journey tests
(fake 360dialog + real PG) · 5 AI test set. Bugs: failing test first, then fix at the root.

## Environment facts
- Repo: Shirman-Technologies-FZ-LLC/gozy-business-test → push main → GitHub Actions → ECS gozy-business-api-test.
- DB changes: sql/business/schema/*.sql (all servers) + sql/business/testdata/*.sql (TEST only), applied by the
  server on start (apps/api/src/business/migrate.ts, table public.business_migrations). GOZY_ENV baked at build (test/live).
- AWS: IAM user gozy-business-deployer now has ECS, SES, S3, CloudFront, SecretsManager full access (6 Dec).
- Email: none yet. TEST shows activation codes inside WhatsApp. Real email (SES) before go-live.
- Driver app: Claude writes code only; AK builds the app himself later (VS Code / EAS).
- Test logins + phones: Claude creates test ones; handed to AK in a test sheet at the end.
- Local test DB: /tmp/pg (PG16, port 5499, db g = fresh install of all SQL). Fake 360dialog: /tmp/fake360.mjs.

## Decisions Claude made (AK reviews at the end)
- Onboarding questions = name, gender, base office (only when missing). Tips = text (no video yet).
- Activation code valid 10 min; 3 wrong → wait 10 min.
- Usage >20% above base: charged at normal price until AK sets high_token_price_aed.
- Business codes: see BUILD_RULES "Codes".

## Done
0.1–0.3, 0.5, 0.7–0.13 · 1.1 recognise person · 1.2 access check · 1.3 activation (company QR → email → code → missing
questions → profile card + tips) · 1.4 not-served replies · 1.5 portal data: people (docs/Portal_API_People.md)

## Next
0.14 Study B2C → docs/B2C_System_Map.md · 0.15 gates in CI + auto DB changes · then 1.6 onward in plan order.

## Log
- 6 Dec: plan restructured product by product; team model + 0.14/0.15 added; AK switched to autonomous build.
