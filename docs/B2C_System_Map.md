# B2C system map → Gozy Business (Architect, 6 Dec 2026)

Plan task 0.14. Three parts: (1) message / AI / booking path, (2) dispatch / trips / jobs / DB, (3) driver app + Command Center.
Every later task works from this map. Decisions taken from it are in docs/PROGRESS.md.

## Architecture decision (Lead, from this map)

1. **Do not make the B2C ClaudeAdapter serve Business.** claude.ts is 2,453 lines, about 40% B2C nets. Business gets its own handler (`business/handler.ts`): a lean prompt, one forced-tool classifier that returns a structured request, and code that acts.
2. **One Owner type replaces subscriber_id everywhere a rider is looked up:**
   ```ts
   Owner = { kind: 'b2c', subscriberId } | { kind: 'business', userId, companyId, bookedByUserId? }
   ownerByPhone(phone)
   riderOfBooking(bookingId) → { phone, displayName, gozyId, mainDriverId?, backupDriverIds[] }   // the ONLY place that joins subscribers / users
   ```
3. **Reuse the deterministic B2C parts underneath:**
   - checkPlaces / resolve_addresses (company places are fed in as "saved")
   - storeResolution, sendYellowCard, routeButton (Confirm)
   - createBookingFromCache (pulled out of create_booking)
   - green card, reminder cascade (T-15 / tracking), tracking pages, trip chat, journey changes
   - the card renderers, cancelChargeFor bands, wait-charge engine
4. **Strategies by owner:**
   - `allowance(owner)`: B2C uses checkPlanAllows; Business uses checkAccess plus the company package.
   - `charge(owner, amount, reason, bookingId)`: B2C writes token_ledger; Business writes company_token_ledger.
5. **Database:** add user_id / company_id where subscriber_id is still NOT NULL:
   - pending_bookings, address_resolutions, pending_schedules, schedule_groups, schedule_occurrences, access_point_choices, incidents
   - plus users.last_inbound_at (the WhatsApp window)
6. **Command Center** needs `is_ops()` read policies on every Business table. Today the Business tables only have portal policies, so the CC would see nothing.
7. **Business-only deployment:** a number that is not in `users` gets the Business "not registered" reply, so B2C subscribers are not served on this server. That is intended: the test number belongs to Business now.

Build order:
1. Owner + rider lookup
2. Database changes
3. Business entry seam + single trip
4. Dispatch / reminders on the rider lookup
5. Cancel + wait charges
6. Schedules / routines
7. The rest

---

## Part 1 — Message, AI and booking path

### 0. Problems to know first
- **Active Business users can't book.** ai/index.ts passes them to ClaudeAdapter.handleMessage (claude.ts:309), which looks for a subscriber, finds none, writes a prospect and replies NON_MEMBER_WELCOME. B2C subscribers not in `users` get NOT_SERVED.unknown.
- **Button handlers find the person by subscribers.phone:** preBookingButtons.handlePreBookingButton (:58-79), answerTypedConfirmReply (:459-465), answerTypedCancelReply, routineButtons, planActions.subscriberByPhone.
- **Dispatch, reminders and driver chat look up the rider in subscribers:**
  - assignment-engine.startAdhocOffer (:405-411) takes the main driver from subscribers.
  - seekReplacement (:290-312) sends a booking with no subscriber to ops.
  - reminder-queue worker (:516-523) skips the booking silently when there is no subscriber phone: no T-15, no tracking link.
  - tripChat/session.readTrip (:98-110) and connect.ts:30-35 find the phone through subscribers.
  - window.ts uses subscribers.last_inbound_at.
- **Old tool trigger_moove_dispatch** sets bookings.status='confirmed' on any id (tools.ts:2535). Hide it.
- **MIN_NOTICE_MIN = 20** in tools.ts:260 is marked "TEST ONLY".

### 1. One WhatsApp text, from webhook to reply
POST /api/whatsapp/inbound (index.ts:206) returns 200 at once and does the work in processInBackground: one chain per phone, 90 s timeout, duplicate ids dropped for 1 h.

Order of steps:
1. Status callbacks (resend of T-15 on failure).
2. trace.begin + recordInbound.
3. Business activation.
4. Button taps (commute, check-in, plan, pre-booking, routine, onboarding, rating, trip chat, journey, place pick).
5. By type:
   - audio → Whisper → journey → handleMessage
   - location → connected chat → journey → reverse geocode → rememberPoint → handleMessage("[Location pin]…")
   - image / PDF → handleMessage with base64
6. Text:
   1. Web activation, then in the background the connected chat relay.
   2. customerTypedPoint, journey, rating feedback, pending follow-up.
   3. Typed plan / cancel / confirm replies (code answers a bare yes/no).
   4. Maps link, flight lookup.
   5. **handleMessage** → reply.

Inside ClaudeAdapter.handleMessage:
1. Conversation (72 h).
2. Subscriber context: balance, member_ref, saved places, open schedule card, packages, Commute Flex.
3. Fixed code questions (entranceTurn, generic place).
4. Classifier classifyBookingIntent (forced submit_intent: single / schedule / routine / other).
5. precheckTripPlaces.
6. Main call (Sonnet 4.6) with tools, at most 8 rounds, with code guards (no create_booking; no preview_booking during a schedule; stray-yes guard; cancel guards).
7. After the tool loop:
   - The card trigger (:1633-1990) resolves places, takes the time from codeTime, and forces preview_booking.
   - Safety nets (routine, save place, fake "saved").
   - Save the conversation.

Tools the AI sees:
- check_subscriber_balance [B2C]
- cancel_booking (quote only, with Yes/Keep)
- plan_request [B2C], ride_in_progress [B2C], trigger_topup_prompt [B2C]
- connect_to_driver, get_driver_rating, log_stop_event, generate_tracking_link
- read_calendar (stub)
- trigger_moove_dispatch [dangerous]
- get_subscriber_places, get_my_bookings, escalate_to_ops
- search_place, save_subscriber_place, resolve_addresses, preview_booking
- plan_commute [B2C], change_start_date [B2C], preview_routine

Hidden from the AI: create_booking (code only), assign_driver, trigger_ride_reset, send_whatsapp_message.

### 2. One booking, start to finish
1. **resolve_addresses** (tools.ts:2788) → checkPlaces → door choice → storeResolution(subscriber_id) → cache_id.
2. **Card trigger**, then **preview_booking** (tools.ts:2979):
   - cache present, 2–5 points
   - resolveDubaiDateTime → validateBookingTime (MIN_NOTICE)
   - every point has coordinates, isSamePlaceRide, findActiveBookingAt duplicate check
   - estimateTripKm → checkPlanAllows → isTodayRide (if not today: preview_routine kind "schedule")
   - sendYellowCard
3. **sendYellowCard** (tools.ts:1186):
   - renderPreBookingCard; older awaiting rows superseded
   - insert pending_bookings {subscriber_id, waypoints v:6, scheduled_for, when_label, booking_type on_demand if ≤90 min else day_before, cache_id, status awaiting_confirmation, expires 10 min}
   - renderAndSendPreBookingCard (PNG + 3 buttons)
4. **Confirm** (tap or typed yes): preBookingButtons.routeButton (:134-331) claims the row atomically → checkPlanAllows → create_booking.
5. **create_booking** (tools.ts:2036-2316):
   - insert bookings {subscriber_id, waypoints pickup/stop/destination, slot_code, scheduled_for, status 'scheduled', tracking_token, rides_declared}
   - estimated_km, logDoorChoice, stops rows
   - ensureRideCascade, startAdhocOffer
   - **No tokens are taken at booking.** They are taken at completion (ride-complete.ts:753-800, debitTokens + km_remaining).
6. **booking_ref** is made by a database trigger that is not in the repo: A####, S####-NN, RS####-NN.
7. **Statuses:**
   - bookings: scheduled → confirmed / assigned → active → completed, plus cancelled, reset, no_show, expired, failed
   - pending_bookings: awaiting_confirmation / confirmed / cancelled / expired / superseded
8. **Green card:** confirmedCard.sendConfirmedCard (:236) throws without a main driver (subscribers.main_driver_id); the caller then sends a text. It stamps green_card_at and adds a cancel_ride:<id> button.
9. **Reminders:** ensureRideCascade → queueRideCascade:
   - on-demand: reminder-15min + late-driver-check T+5
   - scheduled: also 12 h and 1 h
   - The worker at T-15 sends sendArrivalCard + the tracking link /track/<token>, or the driver_on_the_way template when the 24 h window is closed.
   - Tracking reads only the token, so it is generic.
10. **Dispatch:** startAdhocOffer (main driver 5-min offer → seekReplacement with backups → escalateToOps). Schedules and routines go through dispatch/schedule-*, using schedule_groups / schedule_occurrences / recurring_bookings, all keyed on subscriber_id.

### 3. Where subscriber-specific data is used ([B2C] switch off · [GEN] reuse once the owner is generalised)
- **subscriber context in claude.ts** [B2C prompt]
- **tools.ts** [GEN, filter by owner]: storeResolution :69, findActiveBookingAt :106-176, sendYellowCard :1186-1233, create_booking :2036-2316, resolveBookingId :1242, get_my_bookings :2463, cancel owner lookup :2324
- **commuteOwner** [B2C]
- **preBookingButtons** :58-79, :409-421, :459-465 [GEN]
- **confirmedCard** :189-196 main driver, :229 gozyId [GEN]
- **gozyId.ts**, **window.ts**, **reminder-queue** :516-523 + buildRouteLabel, **tripChat** session / connect / journey [GEN]
- **packages / balances** [B2C]:
  - checkPlanAllows :1923-1987 (planHasKmPool, estimateTripKm is GEN)
  - tokens.ts debit/credit (token_ledger)
  - ride-complete :753-800
  - wait-charges takeTokens (its charging logic is GEN)
  - top-ups, balanceLine, the preview_routine plan note
- **prospects / waitlist** (claude.ts:87-97, :317-339) [B2C]
- **Commute Flex** (claude.ts, tools commuteDayBlock / plan_commute / change_start_date, commute/*, planActions, the cancelChargeFor RS branch) [B2C]
- **main / backup driver** (confirmedCard, assignment-engine, mainDriverPanel) [B2C model]
- **subscriber_places** (claude.ts context, resolve_addresses :2803, resolvePlaceForRide :617, save_subscriber_place :2620-2786, lastDoorFor / logDoorChoice) [GEN after swapping the place source]
- **Pure, reuse as is:** addressCheck.ts, the accessPoints catalog / chooseDoor, card renderers, cancelChargeFor, validateBookingTime, tracking.

### 4. How addresses are resolved
checkPlaces(raws, saved, mapsKey, phone) → resolveAddress, in this order:
1. A saved label (exact → plainLabel → canonicalLabel, e.g. house = home, work = office).
2. A generic word (school, airport…) → fixed question.
3. Coordinates (only when they match a point the customer really sent).
4. Google with exactness rules (an area, a road or a chain becomes a question; branches are listed nearest first).
5. Doors: places / access_points catalog → matchPlace → chooseDoor (saved → named → last used → default).

**Business:** build `saved` from user_places ∪ company_places (same SavedRow shape plus pickup_ap_id / dropoff_ap_id). Mark ResolvedEntry.company_place = true, so checkAccess can apply places_scope.

### 5. Change, cancel, status
- **Yellow card:** Change supersedes it and the next text builds a new card; Cancel is free; the card expires after 10 min.
- **Green card cancel:** quoteCancel → Yes/Keep → cancelRideWithCharge (claims the status, debitTokens 'cancel', cancelRideCascade, push).
- **cancelChargeFor** (B2C):
  - on-demand: free for 5 min after the green card, then 0.5 until T-15, then 1
  - S and RS: free until T-60, then 1
  - **Business (B4.2):** free until the driver is on the way, then 0.5; always free at a company office.
- **Wait charges** (billing/wait-charges.ts, every 30 s):
  - B2C now: pickup 10 min free then 0.5 once; stop 5 min free then 0.5; no-show 1.
  - **Business (B4.2):** pickup 20 free, stop 10 free, then +0.5 per 30 min started; airport 40 min free after landing; stay with me +0.5 per 30 min.
- **Status:** get_my_bookings, generate_tracking_link, connect_to_driver. In-ride changes: tripChat/journey.ts.

### 6. Card renderers
All take plain models and touch no database, so they work for any channel:

| Renderer | Card |
|---|---|
| preBookingCard / preBookingRenderer | yellow |
| confirmedCardRenderer | green: when_label, rows, driver, bookingRef, gozyId |
| arrivalCardRenderer | T-15 |
| routineCardRenderer | routine |
| boardingPassRenderer | completion; has B2C balance fields |
| welcomeCardRenderer / packageCardRenderer | B2C |
| businessProfileCardRenderer | Business |
| gozyCardKit | shared parts |

WhatsApp templates are in templates.ts.

---

## Part 3 — Driver app + Command Center

Neither is in the pnpm workspace; each has its own npm lock. CI does not deploy them (deploy.yml ignores command-center/**, driver-app/**, portal/**).

### Driver app (Expo SDK 54, RN 0.81, expo-router 6)
**Routes:**
- **_layout:** session → current_driver_id → always-on GPS → retag → SetupScreen gate. Push taps route by kind.
- **index, (auth)/login:** phone + password; the phone becomes 971…@drivers.gozy.ae and signs in with signInWithPassword. Ops creates logins via /api/ops/drivers/add.
- **Tabs:** Schedule (today.tsx, 30-day timeline, polls my_trips every 30 s), Earnings, Profile. Hidden: offers, ride/[id], ride-history, future-ride, flag-confirm.
- **ride/[id].tsx (1282 lines):** reads my_trip_detail, polling every 5 s while active. Actions are RPCs taking p_booking_id / p_driver_id:
  - start_trip, arrive_pickup, begin_ride, arrive_stop / depart_stop
  - complete_trip, driver_abort_trip (no_show, passenger_end, car, emergency, late, other)
  - cancel_confirmed_trip, report_incident
  - Navigation via navRoute.ts; chat via TripChat.
- **Data:** RPCs only. These RPCs exist only in the Supabase database, not in the repo:
  - my_trips, my_trip_detail, my_offers, my_profile, my_earnings, my_history, current_driver_id
  - confirm_trip, decline_trip, cancel_confirmed_trip, respond_offer, flag_conflict
  - start_trip, arrive_pickup, begin_ride, arrive_stop, depart_stop, complete_trip, driver_abort_trip
  - confirm_adult_present, report_child_alone, report_incident
  - my_trip_messages, send_trip_message
  - register_device, unregister_device, update_my_locations, update_my_location, driver_alive, log_app_events
- **Phases** (computed in the backend): needs_confirmation, not_started, overdue, on_the_way, waiting, driving, at_stop, finished, cancelled.
- **Timers:** TimerBox shows the server's wait_minutes_now / wait_band.
- **GPS:** services/location.ts (1 fix/s, batched update_my_locations, driver_alive every 10 s). Keep the patches.
- **Push:** FCM token → register_device; channels ride-alarms, gozy_offers(_v2), gozy_chat, gozy_route_v1. Sender: apps/api/src/push/fcm.ts (FCM_SERVICE_ACCOUNT_JSON).
- **Config for a Business build:**
  - src/lib/supabase.ts:6-7 is hard-coded to LIVE. Move it to EXPO_PUBLIC_SUPABASE_URL / _ANON_KEY (eas.json env per profile).
  - app.json: name, slug, package ai.gozy.business.driver, scheme, eas projectId.
  - src/services/setup.ts:20 PACKAGE.
  - google-services.json: new Android app.
  - Bundle the stop beep (ride/[id].tsx:247 uses the pixabay CDN).
- **Business changes:**
  - **Acknowledge only:** one "Got it" (new RPC acknowledge_trip) replaces confirm/decline; hide offers / flag-confirm / hand-back; needs_confirmation becomes needs_ack; start_trip accepts acknowledged trips; hide Earnings.
  - **Pick car at shift start:** a ShiftGate in _layout scans the car QR with expo-camera → rpc start_shift(p_driver_id, p_qr) against vehicles.qr_code; end_shift closes it; my_profile returns the current car; start_trip stamps bookings.vehicle_id.
  - **"Come":** show "Destination: set later"; begin_ride / complete_trip must work without a destination; the destination arrives through route_changed push + polling.
  - **Stop list:** StopList.tsx (passenger per stop).
  - **Airport:** AirportCard.tsx (flight, ETA, terminal, meeting point; wait clock from landing).
  - **Team trip:** team/[ref].tsx + rpc my_team_trip.

### Command Center (React 18 + Vite 5 + Tailwind 3 + react-router 6 + lucide-react + supabase-js)
**Routes:**
- `/` Command: schedule, map, alerts, drivers. Realtime via useCommandData, useDriverLive, useDriverLocations, useJourney. Still writes some tables directly.
- `/dcm`: Board, Customer slots, Driver shifts, Earnings, Financials.
- `/rides`: read-only; logic in lib/ridesView.ts.
- `/subscribers`, `/drivers` (clean: writes through opsPost /drivers/*), `/performance`, `/settings`.

**Auth and data:**
- Login: supabase signInWithPassword (email). The UI never checks is_ops(); data is protected by RLS is_ops().
- Backend: opsLogin (rpc is_ops with the user token, fallback ops_users).
- opsApi.ts posts to VITE_OPS_API_URL, which **defaults to https://api.gozy.ai (LIVE B2C)**. The Business build must set it.

**UI kit:**
- tailwind gozy palette (teal #00a589 / TEAL #217a81)
- index.css .btn-primary .btn-ghost .card .section-label .input
- AppLayout: 52 px sidebar + 76 px header
- List pattern (Drivers.tsx:182-226, Rides.tsx:292-352): toolbar, attention chips, number boxes, grid table, 400 px right drawer
- DriverForms exports Modal / ConfirmModal / BTN; also TripChip, utils (Dubai time), xlsxRead, dcm.css

**Env:** VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, VITE_GOOGLE_MAPS_API_KEY, VITE_OPS_API_URL. Build with `tsc && vite build`; Netlify-style _redirects. CORS allows business-test.gozy.pro.

**Business plan:**
- One sidebar entry "Business" → /business, with tabs: Companies · Packages · Offices · Hubs & Sites · Cars (+ printable QR) · Users · Day plan · Team trips · Month close.
- Each tab uses the Drivers list pattern. Writes go only through /api/ops/business/*.
- Add **is_ops() select policies** on the Business tables.
- Business tags in TripChip (company, team_ref, is_come, vehicle_type) and a company filter in Rides.
- Add an is_ops check to AuthGate.

### New customer portal (`portal/`)
- Same stack and gozy palette, without the CC "bigger text" !important hack.
- Supabase email login (users.login_id). Data only through /api/portal/* via portalApi.ts (Bearer token, VITE_PORTAL_API_URL with no LIVE default).
- Layout: Sidebar + Header; the Drivers list pattern for People / Trips / Usage; a Financials-style page for package and invoices.

---

## Part 2 — Dispatch, trips, jobs, database

### 0. Main finding
Most of the trip state machine lives **only in Supabase**, not in the repo:
- **Driver RPCs:** start_trip, arrive_pickup, begin_ride, arrive_stop / depart_stop, complete_trip, driver_abort_trip, cancel_confirmed_trip, confirm_trip, decline_trip, respond_offer, my_trips, my_offers, my_trip_detail, send_trip_message.
- **The bookings AFTER UPDATE webhook.**
- **Tables:** assignment_offers, gozy_push_log, driver_devices, schedule_groups, schedule_occurrences, ride_km_audit, trip_messages, places, access_points.
- **Columns and functions:** bookings.booking_ref (and its trigger), en_route_at, journey_started_at, gozy_config_num(), gozy_booking_areas.

The TEST DB is a clone of B2C, so these exist there.

**Rule for Business:** never edit them in place. Add new SQL in sql/business/schema with new names where possible (acknowledge_trip, start_shift, my_team_trip…), and keep the B2C RPCs working.
**Acknowledge-only uses the existing confirm_trip semantics:** "Got it" = confirm, and decline is hidden. So start_trip and the T-15 gate work unchanged.

### 1. Tables
- **B2C-only:** packages, subscribers, prospects, gozy_accounts, invite_codes, checkout_sessions, webhook_events, token_ledger, token_packs, subscriber_places, the commute / DCM / cluster tables, plan_actions.
- **Generic:**
  - conversations, messages (keyed by phone)
  - pending_bookings (subscriber_id NOT NULL → needs owner columns)
  - bookings, stops, driver_locations, dispatches (legacy), recurring_bookings
  - schedule_groups / schedule_occurrences, assignment_offers, journey_changes, trip_chat_*, trip_messages, ride_km_audit, customer_pins
  - drivers (vehicle_plate / model on the driver row), driver_devices, gozy_push_log
- **Dead:** ride_resets, calendar_tokens, corridors, subscriber_corridors, driver_schedules, corridor_timing, stop_timers, events.

### 2. Trip lifecycle
**Status:** scheduled → assigned ('confirmed' is legacy) → completed / cancelled (+ reset, no_show). The phase is carried by timestamps: en_route_at (Start) → arrived_at → journey_started_at → completed_at.

**Who changes what:**
- **Backend:** insert (tools.ts:2222, reconciler), cancel (cancelRideWithCharge), driver_id (planner / engine), billing columns (ride-complete).
- **Driver app RPCs:** start / arrive / begin / stops / complete / abort / hand-back / decline / confirm / respond_offer.
- **Ops:** edits driver_id.
- **DB webhook:** bookings UPDATE → /api/internal/driver-assigned and /api/internal/ride-completed (idempotent; the reconciler is the backup).

**Events:**
- **Created:** ensureRideCascade (BullMQ 12h / 1h / 15min / late-check) + startAdhocOffer.
- **Assigned:** handleDriverAssigned + driver push.
- **Arrived:** "Driver has arrived"; the wait clock starts.
- **Started:** the chat closes; the km clock starts.
- **Completed:** completeRideBilling (km from GPS, routed, with the booked-route floor; ride_km_audit; tokens + km debit; completion card).
- **Cancelled:** charge + cascade removed + push.
- **No-show:** driver_abort_trip → noShowCharges.

### 3. Dispatch (3 layers)
- **A · Live offers** (assignment-engine + assignment-jobs):
  - main driver 5 min → backups 2 / 3 for 5 min → escalateToOps (the trip is never cancelled)
  - isAvailable: active, no other trip within 60 min, DCM shift checks
  - offer tick every 10 s; 17:00 gate for tomorrow; sweep every 5 min; ops always wins
- **B · Commute chain planner** (commutePlanner / plannerV2): B2C commute only.
- **C · Schedule engine:** generator 14 days ahead + reconciler every 5 min (materialize 15 days, driver_id = main driver) + plan pause.

**Business plugs in at:**
- (a) a candidate ranker (dedicated car → site → chain → hub → cloud fleet) feeding startAdhocOffer / seekReplacement
- (b) isAvailable joined to the open driver_vehicle_assignments → vehicles.status active + vehicle_type
- (c) stamp bookings.vehicle_id on accept
- (d) the car shown to the customer comes from bookings.vehicle_id → vehicles (driver columns as fallback)

### 4. Tokens / km (B2C)
- **Balance:** checked at booking (checkPlanAllows) and deducted at completion (ride-complete.ts:683-801): 1 + 0.5 per stop + journey-change charges.
- **Wait charges (every 30 s):** pickup 10 min free → 0.5 once (marker: incidents 'wait_charged_pickup'); stop 5 min free → 0.5 once (marker: stops.rides_penalty); no-show 1 in total; nothing if the driver is 15+ min late; an advisory lock per booking.
- **Cancel:** cancelChargeFor (tools.ts:1274).

**Business:**
- business/ledger.ts chargeTrip(bookingId, reason, tokens, km, ref), branching on bookings.company_id, called at ride-complete:758, at the cancel debit and in wait-charges.
- Add `ref` + a unique index (booking_id, reason, ref) to company_token_ledger, so repeated "+0.5 per started 30 min" charges are idempotent ('wait:2', 'stop:3').
- No balance refusal: companies are post-paid above the base.

### 5. Background jobs (index.ts:765-787)

| Job | Status for Business |
|---|---|
| Reminder worker (12h / 1h / T-15 / late check, t15GateScan 5 s) | keep; rider lookup |
| Event trigger (calendar) | off |
| Schedule engine (generate 22:00 UTC, reconcile 5 min, 8 PM text, Sunday card) | keep core; texts adapted |
| Notifier (departure pushes, confirm rings, GPS wake, offer ring) | keep; confirm rings off for acknowledge-only |
| Assignment engine (tick 10 s, 17:00 gate, clash scan, digests) | keep mechanics; Business candidates |
| Wait charges 30 s | Business rules |
| Web plan job, plan-actions nightly, commute planner, commute jobs | off |
| ETA watch, trip chat poller, journey tick, silence watch, opsAlert minute tick, trace, rate cleanup | keep |
| runBusinessMigrations on start | Business |

### 6. Tracking / trip chat / T-15
- **Tracking:** /track/:token, polls /live every 1 s and /state every ~10 s. Reads only the booking token, driver location and stops, so it is reusable as is. The car shown should come from vehicles.
- **T-15:** arrivalCard + the t15_driver_card template (or driver_on_the_way when the window is closed); the T15_GATE delay line; deliveryWatch resends.
- **Trip chat:** from t15_sent_at to journey_started_at; readTrip takes the phone from subscribers. For Business it comes from users.whatsapp via bookings.user_id.

### 7. Switch off for Business (env flags)
COMMUTE_PLANNER=off, COMMUTE_JOBS=off, WEB_CHECKOUT off, the event trigger, the low-balance texts, the 17:00 gate (ASSIGNMENT_SCHEDULED=off) and the notifier confirm rings. T15_GATE treats acknowledged as confirmed.

### 8. Dedicated car (schema decision, Lead)
New table `vehicle_dedications (vehicle_id, company_id, from, to)`. The ranker picks a free car dedicated to the trip's company first. A dedicated car is never offered another company's trip during its company's hours. A user's access_profiles.dedicated_car means a car of the right type is always kept free for that person: a reservation check in the ranker.
