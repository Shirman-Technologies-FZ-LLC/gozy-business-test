# MODE (from 20 Dec 2026) — read first
AK rejected the 6 Dec autonomous build. Plan = docs/Gozy_Business_Build_Plan_v2.xlsx (55 tasks, from B5 PRD v0.2), fixed order.
Each task: Claude designs (short, visual) → AK confirms → Claude builds → both check on TEST → accepted. No long texts.
Base = the Gozy B2C product (AI brain, rendered cards, tracking, driver app, Command Center), adapted — not rebuilt.
Kept from 6 Dec: database, activation, access check, B4 rules + ledger + month end, CI gates. Replaced: Business WhatsApp
handler, driver-app-business/, business-command-center/, portal/ (to be removed when their replacements land).
Task 0.1 (keep / replace) confirmed by AK 20 Dec. 0.2 accepted. 0.3 built 20 Dec (+ 2 live fixes: no time → ask; search places not on the list). AK: keep building, he tests all bugs at the end. 0.4 built 20 Dec. 0.5 designed card by card with AK and built 20 Dec. Next: 1.1 design.

## 0.5 card kit — confirmed by AK, 20 Dec
- Slogan on every card: "go easy & cozy" (same font, logo 'g' + Cabinet Grotesk Bold). Other "Go easy, habibi" texts (welcome, trip started, tracking page, AI reply) not changed yet.
- Rule: users never see cancel rules, charges, tokens or balance. The charge rule stays in the system for the admin (free until Driver is on the way, then 0.5; company office always free).
- 1 Yellow: card note "Tap Confirm below to book your trip." Text/buttons as B2C (Confirm / Change / Cancel).
- 2 Green: TRIP CONFIRMED · DRIVER: · text "Your trip is booked ✅" · Cancel → "Cancel this trip?" [Yes, cancel][Keep my trip] → "Cancelled ✅".
- 3 T-15: DRIVER: · "Track Driver live…" · text and buttons as B2C · Cancel trip → same question as green.
- 4 Complete (option B): TRIP COMPLETE · THIS TRIP km · COMPANY name · no tokens/balance/expiry/seal · text "Your feedback helps us improve ⭐" · ⭐ Rate your trip. Wiring into the company trip end = task 1.11 (sendCompletionCard({ company })).
- 5 Schedule: TRIP 1/2 · "2 trips · Mon 21 Dec" / "10 trips / week" · green text "Your schedule is set ✅" · cancel "Cancel the whole schedule (2 trips)?" → "Cancelled ✅".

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
- Business-only server (BUSINESS_ONLY=on): every non-activation message goes to the Business engine; unknown numbers get the fixed reply.
- Short trip (0.5) only without stops; airport pickup = max(2, inter-emirate); other inter-emirate pairs by km bands (B4.1).
- Waiting at a company-office pickup is free (like cancel / no-show there).
- Engine assigns (no accept/pass); not acknowledged in 5 min → next driver; trips > 12 h ahead assigned by the 30-s tick.
- "no" while a trip is being built drops it. A draft untouched for 6 h is forgotten.
- Change of a booked trip: change card → applied while Driver is not on the way; new time / car type → car found again.
- Logins without passwords: email / phone → 6-digit code (TEST shows it on screen); max 5 codes / 15 min, 3 tries each.
- Portal + Command Center are served by the API server (/portal, /ops): no extra hosting, no keys in the browser.
- Business Command Center is a new app (business-command-center/); the B2C command-center/ is untouched.
- Business driver app is a new lean app (driver-app-business/) on the backend API; the B2C driver-app/ is untouched.
- Team trip: max 4 people per car, 1 token per car. Many cars: one task, same team code. Routine trips 7 days ahead, day card 8 PM.
- "come": pickup = last drop-off in 12 h, else base office; always goes ahead; outside access flagged.

## Done
0.1–0.3, 0.5, 0.7–0.13 · 1.1 recognise person · 1.2 access check · 1.3 activation (company QR → email → code → missing
questions → profile card + tips) · 1.4 not-served replies · 1.5 portal data: people (docs/Portal_API_People.md)

0.14 B2C map · 0.15 CI gates + auto DB changes · 1.6–1.17 Business WhatsApp engine (one door for every message,
brain = forced tool, places by name, confirm card, booking A####, dispatch by car type/site/hub with acknowledge timer,
driver card / tracking / arrived messages once, B4 tokens to company ledger at completion, waiting, cancel, no-show).

Products built (6 Dec): WhatsApp AI + backend (business/*), customer portal (portal/ → /portal), Business Command Center
(business-command-center/ → /ops), Business driver app (driver-app-business/, Expo; AK builds). Login for all three = code
(business/auth.ts). Features: activation, one trip, change, cancel, status, my trips, places by name, pins, voice notes,
for a colleague (task), team trip, many cars, routines + day cards, "come", dispatch + acknowledge, waiting / no-show /
cancel tokens, completion → ledger, month end invoices, portal (home, trips, people, tokens, invoices, places, settings),
Command Center (live, trips + assign, drivers, cars + QR, hubs & sites, companies, tokens). Test guide: docs/TEST_GUIDE.md.

## Next
Stay with me · in-car QR · guests from WhatsApp · flight tracking (AviationStack) · SES email · WhatsApp templates for >24 h ·
run Gate 5 with an ANTHROPIC_API_KEY GitHub secret · Challenger review (agent hit a rate limit 6 Dec — rerun).

## Log
- 6 Dec: plan restructured product by product; team model + 0.14/0.15 added; AK switched to autonomous build.
- 6 Dec: 1.6–1.17 built; 101 tests (trip journey: book, confirm, assign, driver card, tracking, arrived, waiting, complete, cancel, access).
- 6 Dec: CI lockfile fixed (gates were red since 0.15); deploy now waits for the server + prints ECS report. 131 tests + 20 AI tests (need key).

## Designs confirmed by AK, 21 Dec — build at their plan task (order unchanged)
- In-trip buttons: as today (B2C), minus charge words. Driver card → arrived (I'm coming / Need 5 min) → started (Change address / Add stop / Remove stop) → complete card.
- ASAP (task 1.6 + 1.8): yellow card shows NOW · ASAP. Confirm → no green card, Driver card straight away with system ETA ("Pickup in about N min").
- Wait for me (task 1.13): button on the trip complete card next to ⭐ Rate your trip.
  - Driver still there → "Driver will wait for you at <place> ✅" [🚗 Come pick me up][✖️ Cancel wait]. Cancel wait → "Wait cancelled ✅ Let us know whenever you need a car."
  - Driver already left → "Driver has already left 🙏 Need a car now?" [🚗 Car now] → ASAP flow.
  - Waiting charged to the company 0.5 token / 30 min; never shown to the user.
- Come pick me up (task 1.12): Driver card with ETA at once, then "Where to next? Write the address or send a pin 📍" [↩️ Back to <last trip's pickup place>][🏢 Office][📍 Send location]. Send location → WhatsApp location-request message (native button opens the map). User can also just write an address or send a pin without tapping. If last pickup = base office, show only Office + Send location. After the place is chosen (button, address or pin) → yellow card NOW · ASAP (pickup = where Driver waited, drop-off = chosen place) with "Your next trip is ready 👆 Please kindly tap Confirm to book." [Confirm][Change][Cancel]. Confirm → "Next: going to <place> ✅" Cancel → "OK 👍 Tell me where to next." (Driver keeps coming). No answer by pickup → Driver asks in the car.
- Finish card shows tokens (AK 21 Dec; replaces 0.5 option B "km only"): THIS TRIP <tokens> · <km>, COMPANY. Trip after a wait = its own trip (new REF): card lists Waiting <time> <tokens> + Trip <tokens>; trip 1 tokens stay on trip 1's card only.
- Cancel wait text: "Wait cancelled ✅ Let us know whenever you need a car." 
- 22 Dec: card kit for these built (no flows yet): yellow card NOW · ASAP when pickup ≤ 5 min (live); business/tripTexts.ts holds every text/button above (wait, come, where to next, next trip, ETA, token lines); sendLocationRequest (WhatsApp Send location button). "↩️ Back to X" drops "Back to" when the name is too long for WhatsApp's 20-unit button ("↩️ Dubai Mall").
