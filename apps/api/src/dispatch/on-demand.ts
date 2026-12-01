// ============================================================
// GOZY — ON-DEMAND BOOKING HANDLER
// File: apps/api/src/dispatch/on-demand.ts
//
// Handles on-demand rides — the only booking type where
// driver assignment happens in real time, not Sunday night.
//
// Flow (locked — Dispatch System v4):
//   1. Subscriber says "I need a car now"
//   2. AI checks: is pickup 30+ min from now?
//      NO  → reply with earliest available time
//      YES → proceed
//   3. Subscriber confirms → this module fires
//   4. Find nearest available driver in zone
//   5. Push notification to driver app (2 min confirm window)
//   6. If no confirm → try next nearest driver
//   7. Send confirmation + tracking link to subscriber
//   8. Queue compressed reminder cascade (no pre-ride reminders)
//
// Minimum notice: 30 minutes from NOW
// Driver confirm window: 2 minutes
// ============================================================

import { db } from '@gozy/db';
import { bookings, subscribers, drivers, dispatches, clusters } from '@gozy/db/schema';
import { eq, and } from 'drizzle-orm';
import { assignOnDemand }    from './driver-assigner';
import { queueRideCascade }  from './reminder-queue';
import { sendWhatsAppMessage } from '../whatsapp';
import { callName } from '../callName'   // title + first name (11 Oct)

// ─── CONSTANTS ───────────────────────────────────────────────

// Minimum minutes from now for on-demand pickup
const ON_DEMAND_MIN_NOTICE_MINUTES = 60;   // AK, 30 Sep 2026: 30 → 60

// How long driver has to confirm before next driver is tried
const DRIVER_CONFIRM_WINDOW_MINUTES = 2;

// ─── MAIN ENTRY POINT ────────────────────────────────────────
// Called by tools.ts → trigger_on_demand_booking tool
// after subscriber has confirmed YES to the booking.

export async function handleOnDemandBooking(
  bookingId: string,
): Promise<{ success: boolean; message: string }> {

  // Load booking
  const [booking] = await db
    .select({
      id:            bookings.id,
      subscriber_id: bookings.subscriber_id,
      scheduled_for: bookings.scheduled_for,
      status:        bookings.status,
      waypoints:     bookings.waypoints,
    })
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);

  if (!booking) {
    return { success: false, message: `Booking ${bookingId} not found` };
  }

  if (booking.status !== 'confirmed') {
    return { success: false, message: `Booking ${bookingId} is ${booking.status} — expected confirmed` };
  }

  const pickupTime = new Date(booking.scheduled_for as unknown as string);
  const now        = new Date();
  const minutesOut = (pickupTime.getTime() - now.getTime()) / (1000 * 60);

  // Enforce 30 min minimum notice
  if (minutesOut < ON_DEMAND_MIN_NOTICE_MINUTES) {
    const earliestPickup = new Date(now.getTime() + ON_DEMAND_MIN_NOTICE_MINUTES * 60 * 1000);
    return {
      success: false,
      message: `Too soon. Earliest on-demand pickup is ${formatTime(earliestPickup)}.`,
    };
  }

  // Load subscriber for zone + phone
  const [subscriber] = await db
    .select({
      id:         subscribers.id,
      phone:      subscribers.phone,
      name:       subscribers.name,
      title:      subscribers.title,
      cluster_id: subscribers.cluster_id,
    })
    .from(subscribers)
    .where(eq(subscribers.id, booking.subscriber_id as string))
    .limit(1);

  if (!subscriber) {
    return { success: false, message: 'Subscriber not found' };
  }

  // Resolve zone from cluster
  const zoneId = await getZoneIdFromCluster(subscriber.cluster_id as string | null);

  // Build assignment input
  const assignmentInput = {
    bookingId,
    subscriberId:       subscriber.id,
    zoneId,
    pickupTime,
    bookingType:        'on_demand' as const,
    corridorId:         null,   // On-demand never uses corridors
    preferredDriverIds: [],     // On-demand skips preferred driver — nearest wins
  };

  // Assign nearest available driver
  const assignment = await assignOnDemand(assignmentInput);

  if (!assignment.success || !assignment.driverId) {
    // No driver available — notify subscriber
    await sendWhatsAppMessage(
      subscriber.phone as string,
      `Sorry ${callName(subscriber.name, subscriber.title)}, no driver is available right now. ` +
      `Our team has been alerted and will follow up shortly.`,
    );
    return { success: false, message: assignment.message };
  }

  // Write dispatch record
  await db.insert(dispatches).values({
    booking_id:   bookingId,
    driver_id:    assignment.driverId,
    booking_type: 'on_demand',
    status:       'assigned',
    assigned_at:  new Date(),
  });

  // Update booking with assigned driver
  await db
    .update(bookings)
    .set({ driver_id: assignment.driverId, status: 'confirmed' })
    .where(eq(bookings.id, bookingId));

  // Push notification to driver app
  await notifyDriver(assignment.driverId, booking, subscriber, pickupTime);

  // Queue compressed reminder cascade (on-demand: immediate confirm only)
  await queueRideCascade(bookingId, assignment.driverId, pickupTime, 'on_demand');

  console.log(
    `[OnDemand] Booking ${bookingId} assigned to driver ${assignment.driverName} — pickup ${formatTime(pickupTime)}`,
  );

  return {
    success: true,
    message: `Driver ${assignment.driverName} assigned for ${formatTime(pickupTime)}`,
  };
}

// ─── DRIVER NOTIFICATION ─────────────────────────────────────
// Sends push notification to driver app via Supabase Realtime.
// Driver has 2 minutes to confirm. If no confirm → on-demand.ts
// retries with next nearest (handled by driver app response webhook).

async function notifyDriver(
  driverId:   string,
  booking:    { id: string; waypoints: unknown },
  subscriber: { name: string | null; phone: string | null },
  pickupTime: Date,
): Promise<void> {
  const [driver] = await db
    .select({ phone: drivers.phone, name: drivers.name })
    .from(drivers)
    .where(eq(drivers.id, driverId))
    .limit(1);

  if (!driver?.phone) {
    console.warn(`[OnDemand] Driver ${driverId} has no phone — cannot notify`);
    return;
  }

  const waypoints = booking.waypoints as Array<{
    seq: number;
    address: string;
    type: string;
  }>;

  const pickup      = waypoints?.find(w => w.type === 'origin')?.address      ?? 'Pickup location';
  const destination = waypoints?.find(w => w.type === 'destination')?.address ?? 'Destination';

  const message =
    `🚗 *New On-Demand Ride*\n\n` +
    `Passenger: ${subscriber.name ?? 'Gozy Subscriber'}\n` +
    `Pickup: ${pickup}\n` +
    `Destination: ${destination}\n` +
    `Time: ${formatTime(pickupTime)}\n\n` +
    `You have ${DRIVER_CONFIRM_WINDOW_MINUTES} minutes to confirm.\n` +
    `Reply *CONFIRM* to accept or *PASS* to decline.`;

  await sendWhatsAppMessage(driver.phone, message);

  console.log(`[OnDemand] Driver ${driver.name} notified via WhatsApp`);
}

// ─── EARLIEST AVAILABLE TIME ─────────────────────────────────
// Called by AI tool when subscriber requests a ride too soon.
// Returns the earliest time a driver can realistically arrive.

export function getEarliestOnDemandTime(): Date {
  return new Date(Date.now() + ON_DEMAND_MIN_NOTICE_MINUTES * 60 * 1000);
}

// ─── VALIDATE MIN NOTICE ─────────────────────────────────────
// Called by AI before creating the booking, to check the time.

export function validateOnDemandNotice(requestedPickup: Date): {
  valid:           boolean;
  earliestPickup:  Date;
  minutesShort:    number;
} {
  const now            = new Date();
  const minutesOut     = (requestedPickup.getTime() - now.getTime()) / (1000 * 60);
  const earliestPickup = getEarliestOnDemandTime();
  const minutesShort   = Math.max(0, ON_DEMAND_MIN_NOTICE_MINUTES - minutesOut);

  return {
    valid:          minutesOut >= ON_DEMAND_MIN_NOTICE_MINUTES,
    earliestPickup,
    minutesShort:   Math.round(minutesShort),
  };
}

// ─── HELPERS ─────────────────────────────────────────────────

async function getZoneIdFromCluster(
  clusterId: string | null,
): Promise<string | null> {
  if (!clusterId) return null;

  const [cluster] = await db
    .select({ zone_id: clusters.zone_id })
    .from(clusters)
    .where(eq(clusters.id, clusterId))
    .limit(1);

  return cluster?.zone_id ?? null;
}

function firstName(fullName: string | null): string {
  if (!fullName) return 'there';
  return fullName.split(' ')[0];
}

function formatTime(d: Date): string {
  return d.toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Dubai',
    hour:     '2-digit',
    minute:   '2-digit',
  });
}