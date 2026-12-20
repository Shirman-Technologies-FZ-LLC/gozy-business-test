import 'dotenv/config'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { handleMessage } from './ai'
import { sendWhatsAppMessage } from './whatsapp'
// P0 (30 Oct 2026): the old Sunday scheduler is switched off — it re-created
// routine rides every Sunday next to the new schedule engine (duplicates).
import { registerReminderWorker, handleDriverAssigned }     from './dispatch/reminder-queue'
import { registerEventTriggerWorker } from './dispatch/event-trigger'
import { registerNotifier }           from './push/notifier'
import { onDriverAssigned }           from './push/events'      // Build 26: push on assignment
import { registerWaitCharges }        from './billing/wait-charges' // Build 27: pickup / stop / no-show charges
import { registerAssignmentEngine }   from './dispatch/assignment-jobs' // Build 28: live offers (main → backups → ops)
import { getTrackingPosition, getTrackingHTML } from './tracking'
import { getLive, startSilenceWatch } from './trackingLive'
import { sendOpsAlert } from './opsAlert'   // 15 Oct (tracking step 4)
import { transcribeVoiceNote } from './whisper'
import { lookupFlight, extractFlightNumber, extractFlightDate } from './flight'
import { extractPdfText } from './pdf'
import { completeRideBilling } from './ride-complete'
import { extractPreBookingButtonId, handlePreBookingButton, answerTypedCancelReply, answerTypedConfirmReply, isTypedYes } from './preBookingButtons'   // answerTypedConfirmReply: AK 30 Sep 2026
import { extractPlanButton, handlePlanButton } from './planButtons'                 // P1: skip / cancel plan taps
import { answerTypedPlanReply, registerPlanActionsCheck } from './planActions'      // P1: typed yes/no + nightly check
import { registerOpsRoutes } from './web/opsRoutes'                                 // P1: ops API (off unless OPS_API_KEY)
import { registerCommutePlanner } from './dispatch/commutePlanner'                  // P2.5: driver chains (COMMUTE_PLANNER=off disables)
import { registerEtaWatch, checkNextPickupOfRide } from './dispatch/etaWatch'             // P2.6: must-leave + Google ETA checks (drop-off / 20 / 10 min), late alert (ETA_WATCH=off disables)
import { extractRatingOpen, handleRatingOpen, extractRatingReply, handleRatingReply, maybeCaptureRatingFeedback } from './ratingButtons'
import { registerScheduleEngine } from './dispatch/schedule-engine'
import { extractRoutineButton, handleRoutineButton } from './routineButtons'
import { extractOnboardingButton, handleOnboardingButton } from './onboarding'   // Build 2 onboarding buttons
import { extractCommuteTap, handleCommuteTap } from './commute/buttons'           // B2: commute setup taps (Set my commute / Later / Confirm / Edit / lists)
import { registerCommuteJobs } from './commute/jobs'                              // B2: green card again for a new main driver + 6 PM start reminder (COMMUTE_JOBS=off disables) · B3: weekly cycle + check-in cards
import { extractCheckinTap, handleCheckinTap } from './commute/checkin'          // B3: ✅ Check in / ❌ Cancel on the commute ride card
import { registerWebRoutes, isWebActivation, handleWebActivation, maskCode } from './web'   // website checkout — inert unless WEB_CHECKOUT=on
import { isBusinessActivation, handleBusinessActivation } from './business/activation'   // Gozy Business 1.3
import { registerPortalPeopleRoutes } from './business/portalPeople'                     // Gozy Business 1.5
import { runBusinessMigrations, lastMigrationRun } from './business/migrate'                                // Gozy Business: DB changes applied on start
import { findBusinessUser, notServedReply } from './business/whoIsWriting'                  // Gozy Business 0.2: who is writing
import { sendText as sendBusinessText } from './tripChat/send'
import { ensureEngineRecord, logEngineRecordFacts } from './business/engineRecord'                                 // Gozy Business 0.2: company user ↔ Gozy brain
import { registerBusinessTick } from './business/tripMessages'                               // Gozy Business 1.16: assign · acknowledge · messages · waiting
import { registerAuthRoutes } from './business/auth'                                        // Gozy Business: login by code (portal · Command Center · driver app)
import { registerDriverRoutes } from './business/driverApi'                                 // Gozy Business step 2: driver app API
import { registerOpsRoutes as registerBusinessOpsRoutes } from './business/opsApi'         // Gozy Business step 3: Command Center API
import { registerPortalDataRoutes } from './business/portalData'                            // Gozy Business step 4: portal data
import { registerWebApps } from './business/webApps'                                        // Gozy Business: portal + Command Center pages
import { trace } from './trace'   // request-id tracing → system_events (Build 1b)
import { recordInbound } from './window'   // WhatsApp 24-hour window clock
import { deliverPendingFollowup } from './followup'   // Build 5 — full message after a template
import { enrichPlaceAddress, exactPointForNameLink } from './tools'   // real address at a pin's coordinates · fix 2 C
// Build 24a (9 Oct 2026): driver chat on WhatsApp — buttons + "connected" relay + driver→customer poller.
import { extractTripChatButton, handleTripChatButton, handleConnectedInbound } from './tripChat/inbound'
import { onDeliveryFailed } from './tripChat/deliveryWatch'
import { extractJourneyButton, handleJourneyButton, handleJourneyInbound, handleJourneyMedia, journeyTick, JOURNEY_CHANGES_ENABLED } from './tripChat/journey'   // Build 24b
import { registerTripChat, TRIP_CHAT_ENABLED } from './tripChat/poller'
import { readMapLink, mapReadText, isGoogleMapsLink, extractMapsLink } from './mapsLink'   // moved out of this file (11 Oct); Group 2 reader (13 Oct)
import { rememberPoint, extractPlacePick, PICK_RIDE, customerTypedPoint, pinNameOf, rememberPinName } from './addressCheck'   // address fix (13 Oct) · pin name (9 Nov)
import { CARD_NOT_ACTIVE } from './tripChat/texts'

// Google Maps link reader: see ./mapsLink.ts (shared with the in-ride changes).

const app = new Hono()

const processedIds = new Set<string>()
// 1 hour (was 5 min). If 360dialog re-delivers a webhook we already handled,
// this window lets us ignore it. With the fast-ack change below, retries should
// essentially stop — this longer window is a belt-and-suspenders backstop.
const DEDUP_TTL_MS = 60 * 60 * 1000

function isDuplicate(msgId: string): boolean {
  return processedIds.has(msgId)
}

function markProcessed(msgId: string): void {
  processedIds.add(msgId)
  setTimeout(() => processedIds.delete(msgId), DEDUP_TTL_MS)
}

// ─── BACKGROUND PROCESSING (fast-ack) ────────────────────────
// The WhatsApp webhook must return 200 to 360dialog FAST. If we do the slow AI
// work (classifier + tool loop + Google + save, 10–40s) before replying, 360dialog
// times out and RE-DELIVERS the same message minutes/hours later → duplicate
// replies (the bug). Fix: ack 360dialog immediately, run the work here in the
// background. Per-user chaining keeps one customer's messages STRICTLY IN ORDER
// (so "this one" then "yes" never race on conversation state); different customers
// run in parallel. Any failure is caught so it can never crash the process, and the
// customer gets a short "please resend" note instead of silence.
const userChains = new Map<string, Promise<void>>()
const BG_TASK_TIMEOUT_MS = 90 * 1000
// Guard one task so a stuck external call (a hung fetch to Google/360dialog, a
// wedged handleMessage) can NEVER freeze a customer's chain or leak its Map entry.
// On timeout the task rejects → the catch/finally below unblock the next message.
function withTimeout(work: () => Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let done = false
    const t = setTimeout(() => { if (!done) { done = true; reject(new Error('background task timeout')) } }, ms)
    work().then(
      () => { if (!done) { done = true; clearTimeout(t); resolve() } },
      (e) => { if (!done) { done = true; clearTimeout(t); reject(e) } },
    )
  })
}
function processInBackground(from: string, work: () => Promise<void>): void {
  const prev = userChains.get(from) ?? Promise.resolve()
  const next = prev
    .then(() => withTimeout(work, BG_TASK_TIMEOUT_MS))
    .catch(async (err: any) => {
      console.error(`[bg] processing failed for ${from}:`, err?.message)
      trace.event({ stage: 'error', name: 'background', error: err?.message ?? String(err) })
      try {
        await sendWhatsAppMessage(from, 'Sorry — something hiccuped on my side. Could you send that again? 🙏')
      } catch (_) { /* ignore — never throw from the background */ }
    })
    .finally(() => {
      // Drop the chain entry once it drains, so the map can't grow forever.
      if (userChains.get(from) === next) userChains.delete(from)
    })
  userChains.set(from, next)
}

// ── Health check ─────────────────────────────────────────────
app.get('/health', (c) => c.json({ status: 'ok', service: 'gozy-api' }))

// ── Tracking page — served at gozy.ai/track/[token] ─────────
app.get('/track/:token', async (c) => {
  const token = c.req.param('token')
  const mapsKey = process.env.GOOGLE_MAPS_API_KEY ?? ''
  const html = getTrackingHTML(token, mapsKey)
  return c.html(html)
})

// ── Tracking position API — polled every 15 seconds ──────────
app.get('/api/track/:token/position', async (c) => {
  const token = c.req.param('token')
  try {
    const position = await getTrackingPosition(token)
    return c.json(position, 200, { 'Cache-Control': 'no-store, no-cache, must-revalidate' })
  } catch (err: any) {
    console.error('Tracking position error:', err)
    return c.json({ error: 'server_error' }, 500)
  }
})
// ── Tracking step 4 (15 Oct): the light call the page makes every second (one DB read, no Google),
//    and the full state call every ~10 s (same JSON as /position).
app.get('/api/track/:token/live', async (c) => {
  try {
    const v = await getLive(c.req.param('token'))
    return c.json(v, 200, { 'Cache-Control': 'no-store, no-cache, must-revalidate' })
  } catch (err: any) {
    console.error('Tracking live error:', err)
    return c.json({ ok: false, error: 'server_error' }, 500)
  }
})
app.get('/api/track/:token/state', async (c) => {
  try {
    const v = await getTrackingPosition(c.req.param('token'))
    return c.json(v, 200, { 'Cache-Control': 'no-store, no-cache, must-revalidate' })
  } catch (err: any) {
    console.error('Tracking state error:', err)
    return c.json({ error: 'server_error' }, 500)
  }
})
// ── Ride completion / km billing — called by driver app ──────
app.post('/api/internal/ride-completed', async (c) => {
  const secret = c.req.header('x-internal-secret')
  if (secret !== process.env.INTERNAL_WEBHOOK_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  try {
    const body = await c.req.json()
    const bookingId = body.booking_id ?? body.record?.id
    if (!bookingId) return c.json({ error: 'booking_id required' }, 400)
    // P2.6: he just finished a customer → is he in time for his next pickup? (fire-and-forget, never throws)
    void checkNextPickupOfRide(String(bookingId))
    const result = await completeRideBilling(bookingId)
    return c.json(result)
  } catch (err: any) {
    console.error('Trip completion error:', err)
    return c.json({ error: 'server_error' }, 500)
  }
})
// ── Driver assigned — queue tracking cascade (ops sets driver_id) ──
app.post('/api/internal/driver-assigned', async (c) => {
  const secret = c.req.header('x-internal-secret')
  if (secret !== process.env.INTERNAL_WEBHOOK_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  try {
    const body = await c.req.json()
    const bookingId = body.booking_id ?? body.record?.id
    if (!bookingId) return c.json({ error: 'booking_id required' }, 400)
    // Build 26: tell the driver's phone. Fire-and-forget - it reads the booking
    // itself, dedupes in gozy_push_log, and can never affect this response.
    // Placed before the cascade so a cascade error cannot swallow the push.
    onDriverAssigned(String(bookingId))
    const result = await handleDriverAssigned(bookingId)
    return c.json(result)
  } catch (err: any) {
    console.error('Driver-assigned error:', err)
    return c.json({ error: 'server_error' }, 500)
  }
})
// ── WhatsApp webhook verification ────────────────────────────
app.get('/api/whatsapp/inbound', (c) => {
  const mode      = c.req.query('hub.mode')
  const token     = c.req.query('hub.verify_token')
  const challenge = c.req.query('hub.challenge')
  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return c.text(challenge ?? '')
  }
  return c.text('OK', 200)
})

// ── WhatsApp inbound messages ─────────────────────────────────
app.post('/api/whatsapp/inbound', async (c) => {
  const rawBody = await c.req.text()
  try {
    const body     = JSON.parse(rawBody)
    const messages = body?.entry?.[0]?.changes?.[0]?.value?.messages
    if (!messages || messages.length === 0) {
      // Build 24a fix (10 Oct): a message WhatsApp accepted but could not deliver comes
      // back here as a status 'failed'. Log it so a silently dropped message is visible.
      const statuses = body?.entry?.[0]?.changes?.[0]?.value?.statuses
      if (Array.isArray(statuses)) {
        for (const st of statuses) {
          if (st?.status !== 'failed') continue
          const errs = Array.isArray(st.errors) ? st.errors.map((e: any) => `${e?.code ?? ''} ${e?.title ?? ''} ${e?.error_data?.details ?? ''}`.trim()).join(' | ') : ''
          console.error(`[WhatsApp] message FAILED to ${st.recipient_id}: ${errs} (wamid ${st.id})`)
          trace.event({ stage: 'outbound', name: 'delivery_failed', ok: false, phone: String(st.recipient_id ?? ''),
                        rid: `wa_${String(st.id ?? '').slice(-12)}`, error: errs || 'failed',
                        payload: { wamid: st.id, to: st.recipient_id } })
          if (st.id) onDeliveryFailed(String(st.id)).catch(() => {})   // T-15 card → re-send in the proven format
        }
      }
      return c.json({ status: 'ignored' }, 200)
    }

    const message = messages[0]
    const from    = message.from
    const msgId   = message.id
    const msgType = message.type

    // TRACE — one request id for everything this message causes (background
    // chain, AI loop, tools, cards, activation). Inherited automatically.
    trace.begin({ wamid: msgId, phone: from, kind: msgType })

    // ── 24-HOUR WINDOW CLOCK ─────────────────────────────────
    // Every inbound message AND every button tap reopens WhatsApp's
    // 24-hour window, so this is stamped here — before any branching —
    // to be sure nothing is missed. Fire-and-forget: it never delays the
    // reply and never fails the webhook.
    recordInbound(from)
    trace.event({ stage: 'inbound', name: msgType, payload: {
      text:        message.text?.body ? maskCode(String(message.text.body)) : undefined,   // never store an activation code in clear
      button:      message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id ?? message.button?.payload,
      location:    message.location ? { lat: message.location.latitude, lng: message.location.longitude, name: message.location.name } : undefined,
      media:       message.image?.id ?? message.audio?.id ?? message.document?.id,
    } })

    // ── Gozy Business 1.3: activation ("Hi Gozy, activate · DC950" + the steps after it) ──
    // Text or button replies only; everything else flows exactly as before.
    if ((msgType === 'text' || msgType === 'interactive') && await isBusinessActivation(from, message)) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      processInBackground(from, async () => { await handleBusinessActivation(from, message) })
      return c.json({ status: 'ok_business_activation', message_id: msgId }, 200)
    }

    // ── Gozy Business 0.2: who is writing? ──
    //   active company user → link to the Gozy brain, then the normal Gozy flow below (cards, tracking, trip chat …)
    //   anyone else (unknown, not activated, blocked, company paused) → one fixed Business reply
    if ((process.env.BUSINESS_ONLY ?? 'on').toLowerCase() !== 'off') {
      const bizUser = await findBusinessUser(from)
      const notYet = notServedReply(bizUser)
      if (notYet) {
        if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
        markProcessed(msgId)
        trace.event({ stage: 'net', name: bizUser ? 'business_not_served' : 'business_unknown', payload: bizUser ? { user: bizUser.gozyId, status: bizUser.status } : null })
        processInBackground(from, async () => { await sendBusinessText(from, notYet) })
        return c.json({ status: 'ok_business', message_id: msgId }, 200)
      }
      try { await ensureEngineRecord(bizUser!, from) }
      catch (e: any) {
        console.error('[business] engine record failed:', e?.message, e?.detail ?? '')
        trace.event({ stage: 'error', name: 'engine_record_failed', error: String(e?.message ?? e).slice(0, 300) })
        processInBackground(from, async () => { await sendBusinessText(from, 'Sorry, something went wrong on my side. Please try again in a minute.') })
        return c.json({ status: 'engine_record_failed' }, 200)
      }
      trace.event({ stage: 'net', name: 'business_user', payload: { user: bizUser!.gozyId, company: bizUser!.company.accountId, role: bizUser!.role } })
    }

  // ── B2: commute setup taps (cm_…) ──
    const commuteTap = extractCommuteTap(message)
    if (commuteTap) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`🔘 Commute tap "${commuteTap.kind}" from ${from}`)
      processInBackground(from, async () => { await handleCommuteTap(from, commuteTap) })
      return c.json({ status: 'ok_commute_button', message_id: msgId }, 200)
    }
  // ── B3: check-in card taps (ck_…) ──
    const checkinTap = extractCheckinTap(message)
    if (checkinTap) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`🔘 Check-in tap "${checkinTap.kind}" from ${from}`)
      processInBackground(from, async () => { await handleCheckinTap(from, checkinTap) })
      return c.json({ status: 'ok_checkin_button', message_id: msgId }, 200)
    }

  // ── P1: plan question taps (Yes / Keep / ride list / Skip this ride) ──
    const planBtn = extractPlanButton(message)
    if (planBtn) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`🔘 Plan button "${planBtn.action}" from ${from} (${planBtn.id})`)
      processInBackground(from, async () => { await handlePlanButton(from, planBtn) })
      return c.json({ status: 'ok_plan_button', message_id: msgId }, 200)
    }

  // ── Pre-booking card button taps ─────────────────────────
    const preBookingBtn = extractPreBookingButtonId(message)
    if (preBookingBtn) {
      if (isDuplicate(msgId)) {
        trace.event({ stage: 'inbound', name: 'duplicate', ok: false })
        console.log(`⏭️  Duplicate button tap ignored: ${msgId}`)
        return c.json({ status: 'duplicate' }, 200)
      }
      markProcessed(msgId)
      console.log(`🔘 Pre-booking button "${preBookingBtn}" from ${from}`)
      processInBackground(from, async () => { await handlePreBookingButton(from, preBookingBtn) })
      return c.json({ status: 'ok_button', message_id: msgId }, 200)
    }

    // ── Routine/Schedule card Confirm / Edit / Cancel taps ────
    const routineBtn = extractRoutineButton(message)
    if (routineBtn) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`🔘 Routine button "${routineBtn.action}" from ${from} (${routineBtn.pendingId})`)
      processInBackground(from, async () => { await handleRoutineButton(from, routineBtn.action, routineBtn.pendingId) })
      return c.json({ status: 'ok_routine_button', message_id: msgId }, 200)
    }

    // ── Onboarding buttons (Save my places / Ride or schedule / Khallas) — Build 2 ──
    const onbBtn = extractOnboardingButton(message)
    if (onbBtn) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`🔘 Onboarding button "${onbBtn}" from ${from}`)
      processInBackground(from, async () => { await handleOnboardingButton(from, onbBtn) })
      return c.json({ status: 'ok_onboarding_button', message_id: msgId }, 200)
    }

    // ── Rating: "⭐ Rate your ride" button tap → send 5-star menu ──
    const ratingOpenBid = extractRatingOpen(message)
    if (ratingOpenBid) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`⭐ Rating menu requested by ${from} for booking ${ratingOpenBid}`)
      processInBackground(from, async () => { await handleRatingOpen(from, ratingOpenBid) })
      return c.json({ status: 'ok_rate_open', message_id: msgId }, 200)
    }

    // ── Rating: 5-star menu pick → save the star ──
    const ratingPick = extractRatingReply(message)
    if (ratingPick) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`⭐ Rating ${ratingPick.stars}★ from ${from} for booking ${ratingPick.bookingId}`)
      processInBackground(from, async () => { await handleRatingReply(from, ratingPick.bookingId, ratingPick.stars) })
      return c.json({ status: 'ok_rate', message_id: msgId }, 200)
    }

    // ── Build 24a: driver-chat buttons (Write to driver / Reply / Back to Gozy / quick replies) ──
    const chatBtn = TRIP_CHAT_ENABLED ? extractTripChatButton(message) : null
    if (chatBtn) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`🔘 Trip-chat button "${chatBtn.action}" from ${from} (${chatBtn.bookingId})`)
      processInBackground(from, async () => { await handleTripChatButton(from, chatBtn.action, chatBtn.bookingId) })
      return c.json({ status: 'ok_chat_button', message_id: msgId }, 200)
    }

    // ── Build 24b: journey-change buttons (which one · before/after · Confirm · Try again · Keep current) ──
    const jBtn = JOURNEY_CHANGES_ENABLED ? extractJourneyButton(message) : null
    if (jBtn) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`🔘 Journey button "${jBtn.action}" from ${from} (${jBtn.changeId})`)
      processInBackground(from, async () => { await handleJourneyButton(from, jBtn.action, jBtn.changeId, jBtn.arg) })
      return c.json({ status: 'ok_journey_button', message_id: msgId }, 200)
    }

    // ── Address fix (13 Oct): a tap on a "Which Carrefour?" list ──
    const placePick = extractPlacePick(message)
    if (placePick) {
      if (isDuplicate(msgId)) { trace.event({ stage: 'inbound', name: 'duplicate', ok: false }); return c.json({ status: 'duplicate' }, 200) }
      markProcessed(msgId)
      console.log(`🔘 Place pick "${placePick.other ? 'other' : placePick.title}" from ${from}`)
      processInBackground(from, async () => {
        const label = [placePick.title, placePick.description].filter(Boolean).join(' — ')
        if (!placePick.other) await rememberPoint(from, placePick.lat!, placePick.lng!, label, 'choice')
        // During a ride: the open ✏️ / ➕ change takes the chosen branch like a pin.
        if (placePick.prefix === PICK_RIDE) {
          if (placePick.other) { await sendWhatsAppMessage(from, 'Please send a location pin 📍 of the exact spot.'); return }
          const msg = { type: 'location', location: { latitude: placePick.lat, longitude: placePick.lng, name: placePick.title, _chosen: true } }
          if (await handleJourneyInbound(from, msg)) return
          // The ride change is no longer open (15 min passed / the ride ended) → never a new booking from it.
          await sendWhatsAppMessage(from, CARD_NOT_ACTIVE)
          return
        }
        // In the chat: the AI continues with the exact place the customer chose.
        const text = placePick.other
          ? 'None of these — I will send a location pin instead.'
          : `[Place chosen] ${label} (lat: ${placePick.lat}, lng: ${placePick.lng})`
        const reply = await handleMessage(from, text)
        if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)
      })
      return c.json({ status: 'ok_place_pick', message_id: msgId }, 200)
    }

    // Debug — log all message types to diagnose image/pdf handling
    console.log(`📬 Message type: ${msgType} from ${from}`)
    if (msgType !== 'text' && msgType !== 'audio') {
      console.log(`📬 Full message object: ${JSON.stringify(message)}`)
    }

    // ── Voice note handler — transcribe with Whisper ────────
    if (msgType === 'audio') {
      const mediaId  = message.audio?.id
      const mimeType = message.audio?.mime_type ?? 'audio/ogg'

      if (!mediaId) {
        return c.json({ status: 'audio_no_media_id' }, 200)
      }

      if (isDuplicate(msgId)) {
        trace.event({ stage: 'inbound', name: 'duplicate', ok: false })
        console.log(`⏭️  Duplicate voice note ignored: ${msgId}`)
        return c.json({ status: 'duplicate' }, 200)
      }
      markProcessed(msgId)

      processInBackground(from, async () => {
        // Build 24a: connected to the driver? → relayed, the AI is not called.
        if (TRIP_CHAT_ENABLED && await handleConnectedInbound(from, message)) return
        console.log(`🎤 Voice note from ${from} — transcribing with Whisper`)
        const transcribed = await transcribeVoiceNote(mediaId, mimeType)

        if (!transcribed) {
          await sendWhatsAppMessage(
            from,
            "I didn't catch that — could you type it out for me? 🙏"
          )
          return
        }

        console.log(`📝 Transcribed: "${transcribed}"`)
        // 24b fix 5: a spoken place / "add one more stop" during the ride → same as typing it.
        try { if (await handleJourneyInbound(from, { type: 'text', text: { body: transcribed } }, 'voice')) return }
        catch (e: any) { console.warn('[journey] voice hook failed, AI answers:', e?.message) }
        const reply = await handleMessage(from, transcribed)
        if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)
      })
      return c.json({ status: 'ok_voice', message_id: msgId }, 200)
    }

    // ── Location pin handler ────────────────────────────────
    if (msgType === 'location') {
      const lat     = message.location?.latitude
      const lng     = message.location?.longitude
      const name    = message.location?.name ?? ''
      const address = message.location?.address ?? ''

      if (!lat || !lng) return c.json({ status: 'location_no_coords' }, 200)

      if (isDuplicate(msgId)) {
        trace.event({ stage: 'inbound', name: 'duplicate', ok: false })
        console.log(`⏭️  Duplicate location ignored: ${msgId}`)
        return c.json({ status: 'duplicate' }, 200)
      }
      markProcessed(msgId)

      // Whatever WhatsApp's own label says — often useless. A pin dropped in
      // Dubai arrives labelled "迪拜", which just means "Dubai".
      const waLabel = name && address ? `${name}, ${address}` : (name || address || '')

      processInBackground(from, async () => {
        // Build 24a: connected to the driver? → relayed, the AI is not called.
        if (TRIP_CHAT_ENABLED && await handleConnectedInbound(from, message)) return
        // Build 24b: a pin for an open Change address / Add stop → handled there.
        if (await handleJourneyInbound(from, message)) return
        // ── LOOK UP THE REAL ADDRESS BEFORE THE AI SEES ANYTHING ──
        // Handing the model a useless label leaves it a gap to fill, and it
        // fills it by INVENTING a place name: on 14 Sep 2026 a pin at
        // 25.214466, 55.276649 was passed on as "DIFC Trade Centre Dubai",
        // which resolved 900 m away, and a card went out with that address.
        // Asking Google what is actually at the point removes the gap.
        //
        // Order, and it never produces a guess:
        //   1. the real address at those coordinates  (the normal case)
        //   2. WhatsApp's own label, if Google cannot answer
        //   3. the coordinates themselves — honest, and the driver is routed
        //      by the coordinates anyway, so the car still arrives exactly
        //      where the customer pointed.
        let pinText = waLabel
        try {
          const mapsKey = process.env.GOOGLE_MAPS_API_KEY ?? ''
          if (mapsKey) {
            // Empty name on purpose: enrichPlaceAddress skips the lookup when
            // the text it is given already looks like an address, and a label
            // such as "迪拜, 迪拜" looks exactly like one.
            const real = (await enrichPlaceAddress('', Number(lat), Number(lng), mapsKey)) || ''
            if (real.trim()) {
              pinText = real.trim()
              console.log(`📍 Pin resolved on arrival: ${pinText}`)
            }
          }
        } catch (e: any) {
          console.warn('[pin] address lookup failed, using what WhatsApp gave:', e?.message)
        }
        if (!pinText.trim()) pinText = `Pinned location (${lat}, ${lng})`
        // AK 9 Nov 2026: a pin that carries a real place name keeps it — "Gems International School - Dubai Hills, Al Khail Rd …".
        // The name goes first (the cards' rule) and is what save_subscriber_place stores as the place name.
        const pinName = pinNameOf(name, address)
        if (pinName) {
          // a shared place comes with its own address too ("Al Marabea Street, Exit 18 Al Khail Road …") — better than the street at the point
          const waAddr = String(address ?? '').replace(/\s+/g, ' ').trim()
          const waReal = waAddr.length > 8 && !!pinNameOf(waAddr) && waAddr.replace(/\b(dubai|uae|u\.a\.e\.?|united arab emirates|دبي|الإمارات|迪拜)\b|[\s,.–-]/gi, '').length > 3   // not just "Dubai, UAE"
          const base = waReal ? waAddr : pinText
          pinText = base.toLowerCase().startsWith(pinName.toLowerCase()) ? base : `${pinName}, ${base}`
          rememberPinName(from, Number(lat), Number(lng), pinName, waReal ? waAddr : null)
        }

        // The coordinates stay in the text as a second line of defence: if the
        // model passes this along, resolve_addresses reads them and uses the
        // exact point (see parsePinnedCoords in tools.ts).
        const locationText = `[Location pin] ${pinText} (lat: ${lat}, lng: ${lng})`
        // A12 — remember the customer's own pin: the booking uses THESE numbers.
        await rememberPoint(from, Number(lat), Number(lng), pinText, 'pin')

        console.log(`📍 Location pin from ${from}: ${locationText}`)
        const reply = await handleMessage(from, locationText)
        if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)
      })
      return c.json({ status: 'ok_location', message_id: msgId }, 200)
    }

    // ── Image handler — pass to Claude Vision ────────────────
    if (msgType === 'image') {
      const mediaId   = message.image?.id
      const mimeType  = message.image?.mime_type ?? 'image/jpeg'
      const caption   = message.image?.caption ?? ''
      const directUrl = message.image?.url

      if (!mediaId) return c.json({ status: 'image_no_media_id' }, 200)

      if (isDuplicate(msgId)) {
        trace.event({ stage: 'inbound', name: 'duplicate', ok: false })
        console.log(`⏭️  Duplicate image ignored: ${msgId}`)
        return c.json({ status: 'duplicate' }, 200)
      }
      markProcessed(msgId)

      processInBackground(from, async () => {
        // Build 24a: connected to the driver? → relayed, the AI is not called.
        if (TRIP_CHAT_ENABLED && await handleConnectedInbound(from, message)) return
        console.log(`📸 Image from ${from} — downloading for Vision`)
        try {
          const apiKey = process.env.DIALOG360_API_KEY ?? ''
          let downloadUrl: string

          if (directUrl) {
            downloadUrl = directUrl.replace('lookaside.fbsbx.com', 'waba-v2.360dialog.io')
            console.log(`📸 Using direct URL from webhook`)
          } else {
            const metaRes = await fetch(`https://waba-v2.360dialog.io/${mediaId}`, {
              headers: { 'D360-API-KEY': apiKey }
            })
            if (!metaRes.ok) throw new Error(`Media URL fetch failed: ${metaRes.status}`)
            const metaData = await metaRes.json() as { url?: string }
            if (!metaData.url) throw new Error('No URL in media response')
            downloadUrl = metaData.url.replace('lookaside.fbsbx.com', 'waba-v2.360dialog.io')
          }

          const imgRes = await fetch(downloadUrl, { headers: { 'D360-API-KEY': apiKey } })
          if (!imgRes.ok) throw new Error(`Image download failed: ${imgRes.status}`)

          const imgBuffer = await imgRes.arrayBuffer()
          const base64    = Buffer.from(imgBuffer).toString('base64')
          const text      = caption || 'The subscriber sent this image. Extract any address, location, event, date, time, or place information from it.'

          // 24b fix 5: a photo answering "where should we stop / go instead?" during the ride.
          try { if (await handleJourneyMedia(from, { kind: 'image', base64, mimeType, caption })) return }
          catch (e: any) { console.warn('[journey] photo hook failed, AI reads it:', e?.message) }
          console.log(`📸 Image downloaded — ${Math.round(imgBuffer.byteLength / 1024)}KB — passing to Claude Vision`)
          const reply = await handleMessage(from, text, { base64, mimeType })
          if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)

        } catch (err: any) {
          console.error('[Image] Failed:', err.message)
          await sendWhatsAppMessage(from, "I couldn't read that image. Could you drop a location pin instead? 📍")
        }
      })
      return c.json({ status: 'ok_image', message_id: msgId }, 200)
    }

    // ── PDF handler ───────────────────────────────────────────
    if (msgType === 'document') {
      const mediaId   = message.document?.id
      const mimeType  = message.document?.mime_type ?? ''
      const caption   = message.document?.caption ?? ''
      const directUrl = message.document?.url

      if (!mediaId) return c.json({ status: 'document_no_media_id' }, 200)

      if (isDuplicate(msgId)) {
        trace.event({ stage: 'inbound', name: 'duplicate', ok: false })
        console.log(`⏭️  Duplicate document ignored: ${msgId}`)
        return c.json({ status: 'duplicate' }, 200)
      }
      markProcessed(msgId)

      if (mimeType === 'application/pdf') {
        processInBackground(from, async () => {
          // Build 24a: connected to the driver? → relayed, the AI is not called.
          if (TRIP_CHAT_ENABLED && await handleConnectedInbound(from, message)) return
          console.log(`📄 PDF from ${from} — extracting`)
          const base64 = await extractPdfText(mediaId, directUrl)

          if (!base64) {
            await sendWhatsAppMessage(from, "I couldn't read that PDF. Could you copy and paste the key details? 🙏")
            return
          }

          // 24b fix 5: a PDF answering "where should we stop / go instead?" during the ride.
          try { if (await handleJourneyMedia(from, { kind: 'document', base64, mimeType: 'application/pdf', caption })) return }
          catch (e: any) { console.warn('[journey] PDF hook failed, AI reads it:', e?.message) }
          const text  = caption || 'Please read this document and extract any event, location, date, time, or address information relevant to planning a trip.'
          const reply = await handleMessage(from, text, undefined, { base64, mimeType: 'application/pdf' })
          if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)
        })
        return c.json({ status: 'ok_pdf', message_id: msgId }, 200)
      }

      processInBackground(from, async () => {
        // Build 24a: connected to the driver? → relayed, the AI is not called.
        if (TRIP_CHAT_ENABLED && await handleConnectedInbound(from, message)) return
        await sendWhatsAppMessage(from, "I can read PDFs — for other file types, please copy and paste the key details. 🙏")
      })
      return c.json({ status: 'unsupported_document' }, 200)
    }

    if (isDuplicate(msgId)) {
        trace.event({ stage: 'inbound', name: 'duplicate', ok: false })
      console.log(`⏭️  Duplicate message ignored: ${msgId}`)
      return c.json({ status: 'duplicate' }, 200)
    }
    markProcessed(msgId)

    const text = message.text?.body
    if (!text) {
      // Build 24a: a sticker / video / contact from a CONNECTED customer gets
      // "please type or send a photo"; not connected → ignored, as before.
      if (TRIP_CHAT_ENABLED && msgType !== 'text') {
        processInBackground(from, async () => {
          try { await handleConnectedInbound(from, message) }
          catch (e: any) { console.warn('[tripChat] non-text hook:', e?.message) }   // not connected → stay silent, as before
        })
      }
      return c.json({ status: 'non_text_ignored' }, 200)
    }

    // ── Website activation: "Hi gozy, activate DRxxxxx-1 · CODE" (inert unless WEB_CHECKOUT=on) ──
    if (isWebActivation(text)) {
      processInBackground(from, async () => { await handleWebActivation(from, text) })
      return c.json({ status: 'ok_activation', message_id: msgId }, 200)
    }

    // Everything slow (rating-feedback capture, maps-link resolve, flight lookup,
    // and the AI itself) runs in the background so 360dialog gets its 200 instantly.
    processInBackground(from, async () => {
      // Build 24a: connected to the driver? → relayed (or the word "Gozy" closes
      // the chat). Runs BEFORE every typed net so "ok" can never cancel/confirm.
      if (TRIP_CHAT_ENABLED && await handleConnectedInbound(from, message)) return
      // A12 — map numbers the CUSTOMER typed or pasted ("25.0763, 55.1406", or
      // 25°07'36.5"N 55°18'50.9"E) are his own point, like a pin.
      try {
        const typed = extractMapsLink(text) ? null : customerTypedPoint(text)   // a link is read by its own reader
        if (typed) await rememberPoint(from, typed.lat, typed.lng, null, 'pin')
      } catch (_) { /* never blocks the message */ }
      // Build 24b: the place typed for an open Change address / Add stop → handled there.
      if (await handleJourneyInbound(from, message)) return

      // ── Rating feedback capture ───────────────────────────────
      // If they just gave a low rating and we asked "what went wrong?",
      // save this reply as feedback instead of sending it to the AI.
      const captured = await maybeCaptureRatingFeedback(from, text)
      if (captured) return

      // ── Build 5: a template promised "reply and I'll send the full list" —
      // the reply re-opened the window, so send the parked message now.
      if (await deliverPendingFollowup(from, text)) return

      // ── P1: open skip / cancel-plan question: a plain "yes" / "no" is answered
      // by CODE (the AI can never skip or cancel). Other text closes the question.
      if (await answerTypedPlanReply(from, text, isTypedYes)) {
        trace.event({ stage: 'net', name: 'plan_typed_reply', payload: { text: text.slice(0, 40) } })
        return
      }

      // ── Open cancel quote: a plain "yes"/"ok"/"no" is answered by the system,
      // not the assistant (hotfix 2 — the assistant kept re-quoting).
      if (await answerTypedCancelReply(from, text)) {
        trace.event({ stage: 'net', name: 'cancel_quote_typed_reply', payload: { text: text.slice(0, 40) } })
        return
      }

      // ── Typed yes to a waiting yellow card (AK, 30 Sep 2026): CODE presses
      // Confirm — the same path as the button. The assistant has no booking
      // tool any more, so this is the only way a typed "yes" can book a ride.
      // No card waiting (or expired) → false → the assistant answers as before.
      if (await answerTypedConfirmReply(from, text)) {
        trace.event({ stage: 'net', name: 'yellow_card_typed_yes', payload: { text: text.slice(0, 40) } })
        return
      }

      // ── Google Maps link detection ───────────────────────────
      // The link may come with words in the same message ("<link> save as gym",
      // "<link> pick me up from here at 5pm"). Resolve just the link and keep the
      // words after it, so the same message works as link-then-text used to.
      let processedText = text
      if (isGoogleMapsLink(text)) {
        console.log(`🗺️  Map link from ${from} — resolving`)
        const linkMatch = text.match(/(?:https?:\/\/)?(?:www\.)?(?:maps\.app\.goo\.gl|goo\.gl\/maps|maps\.google\.com|google\.com\/maps|maps\.google\.ae|google\.ae\/maps|maps\.apple\.com|(?:ul\.)?waze\.com\/(?:ul|live-map))\S*/i)
        const link = extractMapsLink(text) ?? text.trim()   // scheme added, trailing punctuation dropped
        const words = linkMatch
          ? text.replace(linkMatch[0], ' ').replace(/\s+/g, ' ').trim().replace(/^[("'\[\s]+/, '').replace(/[)"'\]\s]+$/, '').trim()   // brackets/quotes that wrapped the link
          : ''
        let read = await readMapLink(link)
        // C (fix 2, AK 13 Oct 2026): an iPhone Google link (…?g_st=ic) often carries
        // only the place NAME and address, no map numbers (live 10:29: "DIFC
        // Conference Centre, DIFC Gate Village" → nothing could be saved). Code looks
        // that exact name + address up on Google now, with the same exactness rules
        // (area / road / street / branches / outside Dubai). Exact → the link becomes
        // that exact point. Not exact or not found → exactly as before (the name).
        if (read?.kind === 'name') read = await exactPointForNameLink(read, from)
        if (read) {
          // A12 — the link's pin is the customer's own point (exact numbers kept).
          // (A point found from the link's NAME is Google's answer — already remembered as a search result.)
          if (read.kind === 'point' && !(read as any).fromName) await rememberPoint(from, read.lat, read.lng, read.name, 'link')
          const resolved = mapReadText(read)
          console.log(`🗺️  Resolved: ${resolved}`)
          processedText = words ? `${resolved} — ${words}` : resolved
        }
      }

      // ── Flight number detection ───────────────────────────────
      const flightNumber = extractFlightNumber(processedText)
      if (flightNumber) {
        console.log(`✈️  Flight number detected: ${flightNumber}`)
        const flightDate = extractFlightDate(processedText)
        const flightInfo = await lookupFlight(flightNumber, flightDate ?? undefined)

        if (flightInfo) {
          const flightContext = [
            `[Flight lookup result]`,
            `Flight: ${flightInfo.flight_number} (${flightInfo.airline})`,
            `Date: ${flightInfo.flight_date}`,
            `Status: ${flightInfo.status}`,
            `Departure: ${flightInfo.departure_airport} (${flightInfo.departure_iata}) at ${flightInfo.departure_time}`,
            `Arrival: ${flightInfo.arrival_airport} (${flightInfo.arrival_iata}) at ${flightInfo.arrival_time}`,
            `Original message: ${processedText}`,
          ].join('\n')
          processedText = flightContext
          console.log(`✈️  Flight info: ${flightInfo.flight_number} ${flightInfo.departure_iata}→${flightInfo.arrival_iata} at ${flightInfo.departure_time}`)
        }
      }

      console.log(`📨 Message from ${from}: ${processedText}`)
      const reply = await handleMessage(from, processedText)
      console.log(`📤 Sending reply to ${from}: ${(reply ?? '').substring(0, 100)}`)
      if (reply && reply.trim()) await sendWhatsAppMessage(from, reply)
      console.log(`✅ Reply sent to ${from}`)
    })

    return c.json({ status: 'ok', message_id: msgId }, 200)
  } catch (err) {
    console.error('Webhook error:', err)
    return c.json({ status: 'error' }, 200)
  }
})

// ── Server start ─────────────────────────────────────────────
const PORT = Number(process.env.PORT) || 3000
trace.patchConsole()       // [rid=… sub=…] prefix on every log line inside a request
trace.patchOutbound()      // record every outbound WhatsApp send (text / cards / templates)
trace.start()              // batched writer → system_events, 90-day retention
registerReminderWorker()
registerEventTriggerWorker()
registerScheduleEngine()   // routine/schedule engine — inert unless SCHEDULE_ENGINE=on
registerNotifier()         // driver push notifications — inert unless FCM key is configured
registerAssignmentEngine() // Build 28: live offers + 17:00 gate — on by default, ASSIGNMENT_ENGINE=off disables
registerWaitCharges()      // Build 27: wait & no-show ride charges, every 30s (numbers only, no messages)
registerWebRoutes(app)     // website checkout routes — inert unless WEB_CHECKOUT=on
registerOpsRoutes(app)     // P1: /api/ops/* manage & cancel — 503 unless OPS_API_KEY is set
registerPortalPeopleRoutes(app)   // Gozy Business 1.5: /api/portal/* — customer portal, Admin login only
registerAuthRoutes(app)            // Gozy Business: /api/auth/code + /api/auth/verify
registerPortalDataRoutes(app)      // Gozy Business: /api/portal/dashboard, trips, tokens, invoices, places, settings
registerDriverRoutes(app)          // Gozy Business: /api/driver/*
registerBusinessOpsRoutes(app)     // Gozy Business: /api/ops/b/*
registerWebApps(app)               // Gozy Business: /portal (customers) · /ops (Gozy team)
// Gozy Business: build + database-change status (no data, file names only) — lets the team check a deploy without DB access.
app.get('/api/business/status', c => c.json({ env: process.env.GOZY_ENV ?? null, migrations: lastMigrationRun }))
registerPlanActionsCheck() // P1: nightly check 02:xx Dubai (log vs rides) → ops alert
registerCommutePlanner()   // P2.5: main → backups → nearest, 20-min rule, every 30 min for the next days
registerCommuteJobs()      // B2: green card again when the main driver is set · 6 PM start reminder · B3: Saturday / Sunday cycle, check-in cards, reminders
registerEtaWatch()         // P2.6: every minute: must-leave check (free) + Google ETA at 20 / 10 min before pickup; late → ops alert once
registerTripChat()         // Build 24a: driver chat relay (every 3 s) — TRIP_CHAT=off disables
if (JOURNEY_CHANGES_ENABLED) setInterval(() => { void journeyTick() }, 10_000).unref?.()   // Build 24b: driver told about route changes (retries) + expiry
startSilenceWatch((p, r, d) => sendOpsAlert(p, r, d).then(() => {}))   // 15 Oct (tracking step 4): a ride whose phone is quiet 2 min → ops told
// Gozy Business: apply pending database changes (sql/business) right after start. Never blocks or crashes start-up.
void runBusinessMigrations().then(() => { if ((process.env.GOZY_ENV ?? '') === 'test') void logEngineRecordFacts() }).catch((e: any) => console.error('[migrate] crashed:', e?.message))
// registerBusinessTick() — 6 Dec Business dispatch/messages switched off (plan v2: the Gozy engine runs trips; Business dispatch = task 1.8)

serve({ fetch: app.fetch, port: PORT }, () => {
  console.log(`🚗 Gozy API running on port ${PORT}`)
  console.log(`   AI provider: ${process.env.AI_PROVIDER ?? 'claude (default)'}`)
  console.log(`   Anthropic:   ${process.env.ANTHROPIC_API_KEY ? '✅' : '❌'}`)
  console.log(`   360dialog:   ${process.env.DIALOG360_API_KEY ? '✅' : '❌'}`)
  console.log(`   Firebase:    ${process.env.FCM_SERVICE_ACCOUNT_JSON ? '✅' : '❌'}`)
})
