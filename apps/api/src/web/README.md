# apps/api/src/web — website checkout routes (step 2, 9 Sep 2026)

Mounted by `registerWebRoutes(app)` in `apps/api/src/index.ts`. **Inert unless `WEB_CHECKOUT=on`.**
Own DB pool (3 connections), CORS limited to gozy.ai, per-IP rate limits, no new npm dependencies
(Stripe and Twilio are called over plain HTTPS).

| File | Role |
|---|---|
| index.ts | mount point + flag + CORS (try/catch: a fault here can never stop the server) |
| jobs.ts | plan job, every 10 min: applies queued plans (option B). Does NOT lapse expired plans (separate decision) |
| routes.ts | the 8 routes (see header comment) |
| plans.ts | plans from `packages`, whole-AED pricing, Dubai dates |
| stripe.ts | create/retrieve Checkout Session (API version 2026-08-26.dahlia, ui_mode elements, mode payment), webhook signature check |
| twilio.ts | Twilio Verify send / check |
| db.ts | small dedicated pool |
| env.ts | configuration |
| rate.ts | rate limiter |

## Environment variables (ECS task definition / Secrets Manager)
| Name | Value | Needed for |
|---|---|---|
| `WEB_CHECKOUT` | `on` | switches the routes on (anything else = off) |
| `SITE_URL` | `https://gozy.ai` | Stripe return URL → `/welcome?session=…` |
| `WEB_ALLOWED_ORIGINS` | `https://gozy.ai,https://www.gozy.ai` (add the preview URL while testing) | CORS |
| `STRIPE_SECRET_KEY` | `sk_test_…` then `sk_live_…` | checkout/session |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` | webhooks/stripe |
| `ACTIVATION_MODE` | `whatsapp` (default) or `otp` | how a paid customer connects their WhatsApp — see below |
| `GOZY_WA_NUMBER` | `971556520110` | wa.me link on /welcome (whatsapp mode) |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SID` | from Twilio console | otp/send, otp/check (otp mode) |
| `OTP_CHANNEL` | `whatsapp` or `sms` | which channel Verify uses |
| `OPS_WHATSAPP` | digits, e.g. `971556520110` | waitlist alert to ops (optional) |

Stripe webhook endpoint: `https://api.gozy.ai/api/web/webhooks/stripe`
Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `invoice.paid`.

## Behaviour notes
- Amounts: whole AED, `total = round(list × (1 − pct/100))`, discount = list − total (Signature 12 % → 2,287).
- The invite code is retired (`used`) when the payment succeeds; `used_by` is filled at OTP.
- The subscriber row is created (or, for a returning number, updated) at OTP confirmation, phone stored as digits without `+`, status `active`, `package_start/expiry` = today / +30 days.
- **Option B (AK, 9 Sep):** a returning member whose plan is still running keeps it untouched; the new plan is *queued* (`checkout_sessions.applied_at = null`, `valid_from` = day after the old expiry). The daily plan job (step: jobs) applies it on that date.
- **Refunds are never automatic** (AK, 9 Sep): `charge.refunded` is acknowledged and ignored; ops handles each case by hand.
- Zoho Books invoice job: not yet (after launch); `invoice.paid` already stores the Stripe invoice id.

## Review (9 Sep 2026)
Independent adversarial review + end-to-end run against a copy of the schema. Fixed: Stripe API version (ui_mode `elements` needs a dahlia version), X-Forwarded-For handling behind the ALB + memory cap on the limiter, plan job for queued plans, Stripe "configured" now requires the webhook secret, status route asks Stripe directly if a webhook is late, try/catch around mounting, suspended members stay suspended after paying, open session reused on refresh (no duplicate Stripe sessions), OTP confirm locks the session row (double-tap safe), hex check on signatures, discount/total bounds, places input validation, waitlist leading-zero phones.
**Stripe Dashboard: set the webhook endpoint's API version to 2026-08-26.dahlia** (Developers → Webhooks → endpoint → API version) so event payloads match.

## gozy IDs (10 Sep 2026)
One number per person for life, stored in **`member_ref`**: **DR83721-1** — city letter (D Dubai, A Abu Dhabi, S Sharjah) · type letter (R resident, C company, T tourist) · 5 random digits (the account, never sequential) · `-1` the person (1 = holder, 2… = family / staff). Replaces the earlier U#### format (renumbered by script 06). The DB trigger `trg_assign_member_ref` numbers any subscriber inserted without one (ops, WhatsApp); `ids.ts` does the same from the API and reserves numbers in `gozy_accounts` so one is never reused. **Given at payment** (`markPaid` → `openAccountAfterPayment`: a subscribers row with name/email from Stripe, phone `pending:<session>` and status `active_pending_setup`; a returning member is recognised by a unique email and keeps their number) and attached to the phone at OTP (`/otp/check`: the pending row becomes the member; if the phone already belongs to a member, that member keeps THEIR number, the pending row is folded in and an OPS CHECK line is logged because the invoice shows the other number). Waitlist numbers (`/waitlist`) are provisional and follow the payment number. Stamped on `prospects.member_ref`, `subscribers.member_ref`, `checkout_sessions.member_ref`, the Stripe customer (`name` + `metadata.gozy_id`), the welcome WhatsApp message and /welcome. SQL: `packages/db/sql/web-checkout/05_gozy_ids.sql` (schema) and `06_backfill_gozy_ids.sql` (existing members, run once after deploy).

## WhatsApp activation (11 Sep 2026, `ACTIVATION_MODE=whatsapp`)
After paying, the customer types the name gozy should use (title blended in: "Mr Alishir") and their WhatsApp number → `POST /activate/prepare` stores them on the session and returns a 5-character activation code plus a wa.me link with the pre-filled message `Hi gozy, activate DR83721-1 · K7Q2M`. The customer sends it from their own WhatsApp; the message arriving *from* that number is the proof. One hook at the top of the WhatsApp inbound handler (`isWebActivation` / `handleWebActivation` from `./web`) matches the strict pattern and calls `activation.ts`, which runs the same `activateMember()` as `/otp/check` (fold into an existing member by phone, Option B queue, verified, Stripe re-stamp, welcome message). Wrong or used code → a short reply, nothing changes. The sender's number wins over the typed number (OPS CHECK logged). `/welcome` polls `checkout/:id/status` (`activation_mode`, `activation {text, link, contact_name}`) and updates itself.
`ACTIVATION_MODE=otp` brings the earlier flow back (OTP box on /welcome, Twilio Verify); the activation hook is then inert. SQL: `08_activation.sql` (4 nullable columns on checkout_sessions).

## Test settings (remove before live)
`OTP_TEST_CODE=123456` — sessions paid with a `reusable` invite code (TEST1) accept this code and send nothing. Real codes still require the real OTP. **Unset it and disable TEST1 before live keys.**
