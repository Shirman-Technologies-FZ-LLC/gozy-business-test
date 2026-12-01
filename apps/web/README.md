# gozy website — apps/web (static, no build step)

Plain HTML/CSS/JS, served from S3 + CloudFront as gozy.ai. Nothing to compile; nothing here is part of the API build.

| Path | Page |
|---|---|
| `/` (index.html) | landing + waitlist (→ `POST /api/web/waitlist`) |
| `/start/` | invite code + plan (→ `POST /api/web/invite/validate`) |
| `/pay/` | Stripe Payment Element on our page (→ `POST /api/web/checkout/session`) |
| `/welcome/` | paid card (polls `/api/web/checkout/:id/status`), OTP (`/otp/send`, `/otp/check`), places (`/places`) |
| `/terms/`, `/privacy/` | legal pages |

## Settings
`config.js` is the only file to edit: `API_BASE`, `STRIPE_PK` (pk_test → pk_live), optional `GOOGLE_MAPS_KEY` (browser key restricted to gozy.ai with Places API; empty = plain address text).

## Hosting (one-time)
1. S3 bucket for the site (private) + CloudFront distribution with that bucket as origin (OAC), default root object `index.html`.
2. CloudFront Function `cloudfront-function.js` attached on **viewer request** (clean URLs like `/start/`).
3. Response headers policy (optional, recommended): `Content-Security-Policy` allowing `https://js.stripe.com` (script + frame), `https://api.gozy.ai` (connect), `https://maps.googleapis.com` (script + connect).
4. Certificate for gozy.ai in ACM us-east-1, alternate domain names `gozy.ai`, `www.gozy.ai`; GoDaddy CNAME/ALIAS → the distribution.
5. Deploy: `./deploy.sh <bucket> <distribution-id>`.

Test values while Stripe is in test mode: any founding code from `packages/db/sql/web-checkout/founding_codes.csv`, card 4242 4242 4242 4242, OTP from your own WhatsApp.
