// ============================================================
// GOZY - WHAT EACH NOTIFICATION SAYS
// File: apps/api/src/push/messages.ts
//
// One builder per kind. The app reads data.kind and opens the right screen,
// so the kind string is a contract - do not rename one without the app team.
//
//   offer_main        -> Offer screen
//   offer_backup      -> Offer screen (he is a backup)
//   confirm_tomorrow  -> Schedule   (also used for the same-day 1-hour reminder)
//   schedule_assigned -> Schedule   (new trip / schedule / routine assigned - Build 26)
//   trip_cancelled    -> Schedule   (Build 26)
//   departure         -> that trip
//
// Times: every timestamp in `data` is UTC ISO. Every time in the words the
// driver reads is Dubai. That split is deliberate - the app does maths on the
// first and shows the second.
// ============================================================

import { db } from './db';
import { sql } from 'drizzle-orm';
import { sendToDriver, PushMessage, PushResult } from './fcm';

// ─── DUBAI TIME ──────────────────────────────────────────────

const DUBAI = 'Asia/Dubai';

export function dubaiTime(d: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: DUBAI, hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d);
}

export function dubaiDayTime(d: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: DUBAI, day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d).replace(',', '');
}

// ─── THE AREAS ───────────────────────────────────────────────
// Read from gozy_booking_areas, the view built with the zone tables. No
// Google call, no cost. If it cannot name an area we simply leave it out
// rather than showing the customer's street on a notification.

export async function tripAreas(bookingId: string): Promise<{ pickup: string; dropoff: string }> {
  try {
    // Hard statement_timeout so a stuck area read can never hold a push-pool
    // connection (same guard as notifier.q).
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`set local statement_timeout = 8000`);
      return tx.execute(sql`
        select coalesce(pickup_area, '')  as pickup,
               coalesce(dropoff_area, '') as dropoff
          from gozy_booking_areas
         where booking_id = ${bookingId}::uuid
         limit 1`);
    });
    const r = (rows as unknown as Array<{ pickup: string; dropoff: string }>)[0];
    return { pickup: r?.pickup ?? '', dropoff: r?.dropoff ?? '' };
  } catch (e) {
    console.error('[push] could not read the trip areas:', (e as Error).message);
    return { pickup: '', dropoff: '' };
  }
}

function route(pickup: string, dropoff: string): string {
  if (pickup && dropoff) return `${pickup} to ${dropoff}`;
  if (pickup)            return `from ${pickup}`;
  if (dropoff)           return `to ${dropoff}`;
  return '';
}

// ─── 1 + 2. AN OFFER ─────────────────────────────────────────

export interface OfferPush {
  driverId:         string;
  offerId:          string;
  bookingId:        string;
  bookingRef:       string;
  pickupAt:         Date;
  expiresInMinutes: number;
  isBackup:         boolean;
  /** Seconds left on the countdown. After that the alarm is worthless. */
  ttlSeconds?:      number;
  /** Build 31: which ring this is (0 = first). Decides the sound: rings 0 and 3 →
   *  chime + voice (gozy_offers_v2, file gozy_offer.wav); every other ring → single chime. */
  ringN?:           number;
}

// Build 31: ring schedule is 0:00, 1:00, 2:00, 3:00, 4:00, 4:30 (see notifier.ts).
// Voice on the first ring and on the 3:00 ring (index 3); chime only on the rest.
export const VOICE_RINGS = new Set<number>([0, 3]);

export async function pushOffer(o: OfferPush): Promise<PushResult> {
  const { pickup, dropoff } = await tripAreas(o.bookingId);
  const where = route(pickup, dropoff);

  const msg: PushMessage = {
    title: o.isBackup ? 'Trip needs a driver' : 'New trip for you',
    body: [
      `${o.bookingRef} - ${dubaiDayTime(o.pickupAt)}`,
      where,
      `Tap to accept, ${o.expiresInMinutes} min.`,
    ].filter(Boolean).join('. '),
    data: {
      kind:             o.isBackup ? 'offer_backup' : 'offer_main',
      offerId:          o.offerId,
      bookingId:        o.bookingId,
      bookingRef:       o.bookingRef,
      pickupAt:         o.pickupAt.toISOString(),
      expiresInMinutes: String(o.expiresInMinutes),
      pickupArea:       pickup,
      dropoffArea:      dropoff,
    },
    channel: VOICE_RINGS.has(o.ringN ?? 0) ? 'gozy_offers_v2' : 'gozy_offer_remind_v1',   // Build 31: voice (v2, same file name → new audio) vs chime
    tag: `offer_${o.offerId}`,          // Build 28: repeat rings replace, never stack
    ttlSeconds: o.ttlSeconds,
  };
  return sendToDriver(o.driverId, msg);
}

// ─── 3. CONFIRM TOMORROW ─────────────────────────────────────

export interface ConfirmPush {
  driverId:      string;
  count:         number;
  firstPickupAt: Date;
  isNudge:       boolean;
  /** What he is being held to. Shown in words, so sub-flow B reads correctly. */
  deadlineLabel?: string;      // e.g. '5 PM' or '1 hour before pickup'
}

export async function pushConfirm(c: ConfirmPush): Promise<PushResult> {
  const trips    = c.count === 1 ? '1 trip' : `${c.count} trips`;
  const deadline = c.deadlineLabel ?? '5 PM';

  const msg: PushMessage = {
    title: c.isNudge ? `${trips} still unconfirmed` : `Tomorrow - ${trips}`,
    body:  c.isNudge
      ? `Confirm before ${deadline} or they go to another driver.`
      : `First pickup ${dubaiDayTime(c.firstPickupAt)}. Confirm all before ${deadline}.`,
    data: {
      kind:          'confirm_tomorrow',
      count:         String(c.count),
      firstPickupAt: c.firstPickupAt.toISOString(),
      isNudge:       c.isNudge ? 'true' : 'false',
      deadlineLabel: deadline,
    },
    channel: 'gozy_offers',
  };
  return sendToDriver(c.driverId, msg);
}

// ─── 4. A WHOLE NEW SCHEDULE ─────────────────────────────────

export interface SchedulePush {
  driverId:      string;
  scheduleRef:   string;
  tripCount?:    number;
  firstPickupAt?: Date;
}

export async function pushScheduleAssigned(s: SchedulePush): Promise<PushResult> {
  const trips = s.tripCount
    ? (s.tripCount === 1 ? '1 trip' : `${s.tripCount} trips`)
    : 'New trips';

  const msg: PushMessage = {
    title: 'New schedule for you',
    body: s.firstPickupAt
      ? `${trips}. First pickup ${dubaiDayTime(s.firstPickupAt)}. Tap to see them.`
      : `${trips}. Tap to see them.`,
    data: {
      kind:        'schedule_assigned',
      scheduleRef: s.scheduleRef,
      ...(s.tripCount     ? { count: String(s.tripCount) } : {}),
      ...(s.firstPickupAt ? { firstPickupAt: s.firstPickupAt.toISOString() } : {}),
    },
    channel: 'gozy_offers',
  };
  return sendToDriver(s.driverId, msg);
}

// ─── 5. TIME TO LEAVE ────────────────────────────────────────
// 45 and 30 are plain. 20 is a warning. 15 is urgent. Same trip, rising tone.

export type DepartureMinutes = 45 | 30 | 20 | 15;

export interface DeparturePush {
  driverId:   string;
  bookingId:  string;
  bookingRef: string;
  pickupName: string;          // the AREA, never the customer's own word
  pickupAt:   Date;
  minutes:    DepartureMinutes;
  /** Real minutes to pickup. May differ from `minutes` on a short-notice trip. */
  minutesToPickup?: number;
}

export async function pushDeparture(d: DeparturePush): Promise<PushResult> {
  const at    = dubaiTime(d.pickupAt);
  const where = d.pickupName ? ` - ${d.pickupName}` : '';

  let title: string;
  let body:  string;
  switch (d.minutes) {
    case 45:
      title = `Pickup in 45 min`;
      body  = `${d.bookingRef} at ${at}${where}.`;
      break;
    case 30:
      title = `Pickup in 30 min`;
      body  = `${d.bookingRef} at ${at}${where}. Time to get ready.`;
      break;
    case 20:
      title = `Leave soon - 20 min`;
      body  = `${d.bookingRef} at ${at}${where}. Set off now to arrive on time.`;
      break;
    case 15:
      title = `Leave now - 15 min`;
      body  = `${d.bookingRef} at ${at}${where}. You are due to leave.`;
      break;
  }

  const msg: PushMessage = {
    title,
    body,
    data: {
      kind:       'departure',
      bookingId:  d.bookingId,
      bookingRef: d.bookingRef,
      pickupName: d.pickupName,
      pickupAt:   d.pickupAt.toISOString(),
      minutes:    String(d.minutes),
      urgency:    d.minutes === 15 ? 'urgent' : d.minutes === 20 ? 'warning' : 'normal',
    },
    channel: d.minutes <= 20 ? 'gozy_offers' : 'ride-alarms',
    // Dead at the pickup time, never later. Using the mark alone would give a
    // "45 min" alarm a 45-minute life even when the trip is 12 minutes away,
    // so it could still arrive half an hour after the customer was collected.
    ttlSeconds: Math.max(
      60,
      Math.min(
        d.minutes * 60,
        Math.floor((d.pickupAt.getTime() - Date.now()) / 1000),
        ...(d.minutesToPickup !== undefined ? [d.minutesToPickup * 60] : []),
      ),
    ),
  };
  return sendToDriver(d.driverId, msg);
}

// ─── 6. BUILD 26 — A SINGLE NEW TRIP (A) ─────────────────────
// One on-demand trip booked to him. Same kind as a schedule so the app opens
// the Schedule page, where he confirms it. The ref and time tell him which.

export interface TripAssignedPush {
  driverId:   string;
  bookingId:  string;
  bookingRef: string;
  pickupAt:   Date;
}

export async function pushTripAssigned(t: TripAssignedPush): Promise<PushResult> {
  const { pickup, dropoff } = await tripAreas(t.bookingId);
  const where = route(pickup, dropoff);
  const msg: PushMessage = {
    title: 'New trip for you',
    body: [
      `${t.bookingRef} - ${dubaiDayTime(t.pickupAt)}`,
      where,
      'Tap to confirm.',
    ].filter(Boolean).join('. '),
    data: {
      kind:       'schedule_assigned',
      bookingId:  t.bookingId,
      bookingRef: t.bookingRef,
      pickupAt:   t.pickupAt.toISOString(),
      tripType:   'A',
    },
    channel: 'gozy_offers',
  };
  return sendToDriver(t.driverId, msg);
}

// ─── 7. BUILD 26 — A NEW ROUTINE (RS) ────────────────────────
// Same shape as pushScheduleAssigned, different words. Kept separate so the
// existing function stays byte-for-byte as it was.

export async function pushRoutineAssigned(s: SchedulePush): Promise<PushResult> {
  const trips = s.tripCount
    ? (s.tripCount === 1 ? '1 trip' : `${s.tripCount} trips`)
    : 'New trips';
  const msg: PushMessage = {
    title: 'New routine for you',
    body: s.firstPickupAt
      ? `${s.scheduleRef} - ${trips}. First pickup ${dubaiDayTime(s.firstPickupAt)}. Tap to confirm.`
      : `${s.scheduleRef} - ${trips}. Tap to confirm.`,
    data: {
      kind:        'schedule_assigned',
      scheduleRef: s.scheduleRef,
      tripType:    'RS',
      ...(s.tripCount     ? { count: String(s.tripCount) } : {}),
      ...(s.firstPickupAt ? { firstPickupAt: s.firstPickupAt.toISOString() } : {}),
    },
    channel: 'gozy_offers',
  };
  return sendToDriver(s.driverId, msg);
}

// ─── 8. BUILD 26 — CONFIRM TODAY (same-day schedule, 1 h before) ──
// AK, 6 Oct: a schedule created for today has no "day before", so the
// "New schedule" push is the confirm request and this is the ONE reminder,
// an hour before his first unconfirmed trip. Same kind as confirm_tomorrow
// so the app opens the Schedule page.

export interface ConfirmTodayPush {
  driverId:      string;
  count:         number;
  firstPickupAt: Date;
}

export async function pushConfirmToday(c: ConfirmTodayPush): Promise<PushResult> {
  const trips = c.count === 1 ? '1 trip' : `${c.count} trips`;
  const msg: PushMessage = {
    title: `Confirm today's ${trips}`,
    body:  `First pickup ${dubaiTime(c.firstPickupAt)}. Please confirm now.`,
    data: {
      kind:          'confirm_tomorrow',
      count:         String(c.count),
      firstPickupAt: c.firstPickupAt.toISOString(),
      isNudge:       'true',
      deadlineLabel: 'pickup time',
      sameDay:       'true',
    },
    channel: 'gozy_offers',
  };
  return sendToDriver(c.driverId, msg);
}

// ─── 9. BUILD 26 — TRIP CANCELLED ────────────────────────────
// The customer (or ops) cancelled a trip the driver was on. Opens Schedule,
// where the trip now shows as cancelled.

export interface CancelledPush {
  driverId:   string;
  bookingId:  string;
  bookingRef: string;
  pickupAt:   Date;
  groupRef?:  string | null;    // S#### / RS#### when it belongs to a schedule
  moved?:     boolean;          // P1: ops gave the trip to another driver (not a cancel)
}

export async function pushTripCancelled(x: CancelledPush): Promise<PushResult> {
  const isRoutine = !!x.groupRef && x.groupRef.toUpperCase().startsWith('RS');
  const label     = x.groupRef ? (isRoutine ? 'Routine trip' : 'Schedule trip') : 'Trip';
  const msg: PushMessage = {
    title: `${label} ${x.moved ? 'moved' : 'cancelled'}`,
    body:  x.moved
      ? `${x.bookingRef} at ${dubaiDayTime(x.pickupAt)} was moved to another driver.`
      : `${x.bookingRef} at ${dubaiDayTime(x.pickupAt)} was cancelled by the customer.`,
    data: {
      kind:       'trip_cancelled',
      bookingId:  x.bookingId,
      bookingRef: x.bookingRef,
      pickupAt:   x.pickupAt.toISOString(),
      ...(x.groupRef ? { scheduleRef: x.groupRef } : {}),
    },
    channel: 'gozy_offers',
  };
  return sendToDriver(x.driverId, msg);
}

// ─── 9b. P1 — TRIP TIME CHANGED (ops) ────────────────────────
// Ops moved the pickup time of one of his trips. Same kind as a new trip, so
// the app opens the Schedule page where he sees (and confirms) the new time.
export interface TimeChangedPush {
  driverId:   string;
  bookingId:  string;
  bookingRef: string;
  pickupAt:   Date;             // the NEW pickup time
}

export async function pushTripTimeChanged(t: TimeChangedPush): Promise<PushResult> {
  const msg: PushMessage = {
    title: 'Trip time changed',
    body:  `${t.bookingRef} is now ${dubaiDayTime(t.pickupAt)}. Tap to check.`,
    data: {
      kind:       'schedule_assigned',
      bookingId:  t.bookingId,
      bookingRef: t.bookingRef,
      pickupAt:   t.pickupAt.toISOString(),
    },
    channel: 'gozy_offers',
  };
  return sendToDriver(t.driverId, msg);
}

// ─── 10. BUILD 24a — CUSTOMER CHAT MESSAGE ───────────────────
// The customer wrote to the driver on WhatsApp (trip chat). The row is already
// in trip_messages; this only wakes the driver's phone. Tap → trip page, chat open.
// Title = customer first name only. Never the phone number.

export interface ChatPush {
  driverId:   string;
  bookingId:  string;
  bookingRef: string;
  customerFirst: string;
  body:       string;          // text, or "📷 Photo"
}

// ─── ROUTE UPDATED (17 Oct 2026, AK) ─────────────────────────
// During the ride the customer changed the place the driver is driving to RIGHT
// NOW (tripChat/journey.ts decides). One banner over Google Maps with the Gozy
// route sound (chime + voice); a tap opens Google Maps on lat/lng (driver app
// Build 36+, kind 'route_changed'). Older apps: default sound, tap → ride page.
export interface RouteChangedPush {
  driverId:   string;
  bookingId:  string;
  bookingRef: string;
  lat:        number;
  lng:        number;
  head:       string;          // "New stop" · "New drop-off" · "Stop changed" · "Stop removed. Next"
  place:      string;          // door + place, as the driver sees it (never the customer's private word)
}

export async function pushRouteChanged(x: RouteChangedPush): Promise<PushResult> {
  const body = Array.from(`${x.head}: ${x.place}`);            // by character: an emoji is never cut in half
  const msg: PushMessage = {
    title: x.bookingRef ? `Route updated · ${x.bookingRef}` : 'Route updated',
    body:  body.length > 160 ? body.slice(0, 157).join('') + '…' : body.join(''),
    data: {
      kind:       'route_changed',
      bookingId:  x.bookingId,
      bookingRef: x.bookingRef,
      lat:        String(x.lat),
      lng:        String(x.lng),
      label:      Array.from(x.place).slice(0, 120).join(''),
    },
    channel: 'gozy_route_v1',
    tag:     `route_${x.bookingId}`,     // a newer change replaces the older banner
    ttlSeconds: 10 * 60,                 // phone without signal for a while: still told when it is back
  };
  return sendToDriver(x.driverId, msg);
}

export async function pushChatMessage(x: ChatPush): Promise<PushResult> {
  const msg: PushMessage = {
    title: x.customerFirst,
    body:  x.body.length > 120 ? x.body.slice(0, 117) + '…' : x.body,
    data: {
      kind:       'chat_message',
      bookingId:  x.bookingId,
      bookingRef: x.bookingRef,
    },
    channel: 'gozy_chat',
    tag:     `chat_${x.bookingId}`,
    ttlSeconds: 30 * 60,
  };
  return sendToDriver(x.driverId, msg);
}
