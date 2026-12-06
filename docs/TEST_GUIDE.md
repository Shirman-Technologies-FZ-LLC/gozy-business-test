# Gozy Business — whole-process test guide (TEST server)

Everything runs on the TEST server. On TEST, every login / activation code is **shown on screen or in WhatsApp** (no email needed).

## 1. Where things are

| Product | Where | Login |
|---|---|---|
| WhatsApp AI + backend | Gozy WhatsApp number (the TEST Business number) | your WhatsApp |
| Customer portal (Admin) | https://business-api-test.gozy.ai/portal/ | `layla@acme.test` → code shown on screen |
| Command Center (Gozy team) | https://business-api-test.gozy.ai/ops/ | `ops@gozy.test` → code shown on screen |
| Driver app | folder `driver-app-business` (you build it, see §5) | phone `+971 50 000 0015` → code shown on screen |

## 2. Test data (company ACME, account DC950)

| Who | Role | Note |
|---|---|---|
| Layla Haddad | Admin | can book for others, many cars |
| Omar Saeed | Executive | executive car only, dedicated |
| Ravi Kumar | User | team car only, 07:00–22:00 |
| Maria Santos | User | any car |
| Ahmed Ali | User | company places only |

Offices: ACME HQ (DC950-O01, Business Bay) · ACME Warehouse (DC950-O02, Al Quoz). Shared places: DXB T1 / T3 arrivals, Dubai Mall.
Cars: TEST A 11111 (team) · TEST A 22222 (team) · TEST A 33333 (executive). Drivers: Test Driver One (+971500000015), Test Driver Two (+971500000016).
Each car's QR code: Command Center → Cars → click the code.

## 3. Test in this order

| # | Step | Expected |
|---|---|---|
| 1 | WhatsApp the Gozy number: `Hi Gozy, activate · DC950` | asks work email (if your number is already on a test user, Gozy says you're set up — skip to 4) |
| 2 | Send `yourname@acme.test` | 6-digit code shown in WhatsApp (TEST) |
| 3 | Type the code, answer name / gender / office | profile card + tips |
| 4 | Driver app: log in as +971500000015, scan TEST A 11111 QR | shift started |
| 5 | WhatsApp: `from the office to Dubai Mall in 30 min` | yellow card, Confirm / Change / Cancel |
| 6 | Tap Confirm | ✅ Trip booked · A#### + green card (driver, car, plate) |
| 7 | Driver app: Got it → On my way | WhatsApp: tracking link |
| 8 | Arrived → Start trip → Complete | WhatsApp: arrived, then “Trip complete · km · tokens” |
| 9 | Portal (Layla): Home / Trips / Tokens | trip, km and tokens shown |
| 10 | Command Center: Live / Trips | trip completed; assign / cancel work |
| 11 | WhatsApp: `cancel A####` on a new trip | free before Driver is on the way, 0.5 after |
| 12 | `change A#### to 5pm` | change card → changed |
| 13 | `every weekday at 8am from the office to Dubai Mall` | routine RS#### + trips RS####-01… ; 8 PM day card |
| 14 | `send me a car at the office`, later `to Dubai Mall` | car comes; destination set later |
| 15 | As Layla: `book a car for Ravi …`, `team trip with Ravi and Maria …`, `3 cars …` | booked for others / team / many cars |
| 16 | `my trips`, `where is my driver`, `my routines`, `stop routine RS####` | answers |
| 17 | Portal: People → Add person / Excel / Company QR | person invited; QR + email text |
| 18 | Command Center: Companies → Add company | account code, office code, first Admin can log in |

## 4. Token rules used (B4)
Same emirate 1 · under 7.1 km 0.5 · airport pickup 2 · stop +0.5 · Dubai↔Sharjah 2, Dubai↔Abu Dhabi 3, other pairs by km bands ·
waiting pickup 20 / stop 10 / airport 40 min free, then +0.5 per started 30 min · no-show 1 · cancel 0.5 after Driver is on the way ·
company office pickup: cancel / no-show / waiting free · month end: invoice INV-DC950-YYMM, carry-over up to 10%.

## 5. Driver app — build it yourself
```
cd driver-app-business
npm install
npx eas build -p android --profile preview      # APK for test phones
```
(or `npx expo run:android` with a phone on USB). The app talks only to the TEST server.

## 6. Not in this build yet
Stay with me · in-car QR for users · guests booked from WhatsApp · approval (on hold in B3) · flight tracking (needs AviationStack key) ·
real email (SES) · WhatsApp templates for messages sent after 24 h of silence (day cards, “booked for you”) — needed before LIVE.
