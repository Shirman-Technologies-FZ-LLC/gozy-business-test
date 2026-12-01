// ============================================================
// GOZY — SUNDAY NIGHT SCHEDULER
// File: apps/api/src/dispatch/scheduler.ts
//
// Runs: Every Sunday at 11:00pm Dubai time (UTC+4 = 19:00 UTC)
// Cron: "0 19 * * 0"
//
// Generates ALL ride assignments for the coming week.
// On-demand rides bypass this scheduler entirely.
//
// Execution order (locked — Dispatch System v4):
//  1. Read zone status
//  2. Expand recurring bookings into rides for the week
//  3. Read day-before + same-day bookings already confirmed
//  4. Read event-triggered rides queued for the week
//  5. Read all driver availability
//  6. Assign drivers to each ride (earliest first)
//  7. Calculate departure_time per ride
//  8. Write assignments to driver_schedules
//  9. Queue BullMQ reminder cascades for every ride
// 10. Push schedule to driver apps (via Supabase Realtime)
// 11. Send ops summary + UNRESOLVED alerts
// ============================================================

import crypto from 'node:crypto';
import { Queue, Worker, Job } from 'bullmq';
import { db } from '@gozy/db';
import {
  zones,
  clusters,
  corridors,
  corridor_timing,
  driver_schedules,
  dispatches,
  subscriber_corridors,
} from '@gozy/db/schema';
import {
  subscribers,
  drivers,
  bookings,
  recurring_bookings,
  events,
} from '@gozy/db/schema';
import { eq, and, gte, lte, inArray, isNull, sql } from 'drizzle-orm';
import { sendWhatsAppMessage } from '../whatsapp';

// ─── TYPES ───────────────────────────────────────────────────

interface RideToAssign {
  bookingId: string;
  subscriberId: string;
  zoneId: string | null;
  pickupTime: Date;          // Exact pickup time subscriber expects
  bookingType: 'recurring' | 'day_before' | 'same_day' | 'event_triggered';
  corridorId: string | null; // Set if subscriber is on a corridor
  preferredDriverIds: string[]; // In preference order [1st, 2nd, 3rd]
}

interface DriverAvailability {
  driverId: string;
  zoneId: string | null;
  adjacentZoneIds: string[];
  assignedBlocks: Array<{ start: Date; end: Date }>; // Busy windows
}

interface AssignmentResult {
  bookingId: string;
  driverId: string | null;
  departureTime: Date | null;
  reason: 'corridor_match' | 'preferred_driver' | 'zone_driver' | 'adjacent_zone' | 'unresolved';
  opsAlert: boolean;
}

// ─── CONSTANTS ───────────────────────────────────────────────

// Dubai timezone offset — UTC+4
const DUBAI_TZ = 'Asia/Dubai';

// Pilot threshold: below this subscriber count per zone,
// skip preferred driver check and assign nearest available.
// Locked in Phase 7 design session.
const PREFERRED_DRIVER_MIN_ZONE_SIZE = 30;

// Minutes added to peak drive time as scheduler buffer
const DISPATCH_BUFFER_MINUTES = 15;

// Minutes for driver to park and walk to door
const ARRIVAL_BUFFER_MINUTES = 5;

// Average ride block duration in minutes (used when no corridor_timing exists)
const DEFAULT_RIDE_BLOCK_MINUTES = 50;

// ─── BULLMQ SETUP ────────────────────────────────────────────

const connection = {
  host: process.env.REDIS_HOST ?? 'localhost',
  port: parseInt(process.env.REDIS_PORT ?? '6379'),
};

// The scheduler job queue — triggered by cron
export const schedulerQueue = new Queue('sunday-scheduler', { connection });

// The reminder cascade queue — populated by this scheduler
export const reminderQueue = new Queue('ride-reminders', { connection });

// ─── MAIN ENTRY POINT ────────────────────────────────────────
// Called by the BullMQ cron worker (see registerSchedulerCron below)

export async function runSundayScheduler(): Promise<void> {
  const now = new Date();
  const weekStart = getNextMonday(now);      // Monday 00:00 Dubai
  const weekEnd   = addDays(weekStart, 7);   // Following Sunday 23:59 Dubai

  console.log(`[Scheduler] Starting Sunday run for week ${fmtDate(weekStart)} → ${fmtDate(weekEnd)}`);

  // ── STEP 1: Read zone status ──────────────────────────────
  const allZones = await db.select().from(zones);
  const zoneMap  = new Map(allZones.map(z => [z.id, z]));

  // ── STEP 2: Expand recurring bookings into concrete rides ─
  const recurringRides = await expandRecurringBookings(weekStart, weekEnd);

  // ── STEP 3: Confirmed day-before + same-day bookings ─────
  const manualRides = await getManualBookingsForWeek(weekStart, weekEnd);

  // ── STEP 4: Event-triggered rides queued this week ───────
  const eventRides = await getEventTriggeredRidesForWeek(weekStart, weekEnd);

  // Merge + sort all rides by pickup time ascending
  const allRides: RideToAssign[] = [
    ...recurringRides,
    ...manualRides,
    ...eventRides,
  ].sort((a, b) => a.pickupTime.getTime() - b.pickupTime.getTime());

  console.log(`[Scheduler] Total rides to assign: ${allRides.length}`);

  // ── STEP 5: Build driver availability map ─────────────────
  const availability = await buildDriverAvailability(weekStart, weekEnd);

  // ── STEP 6: Assign drivers — earliest ride first ──────────
  const assignments: AssignmentResult[] = [];
  const unresolved: RideToAssign[]      = [];

  for (const ride of allRides) {
    const zone = ride.zoneId ? zoneMap.get(ride.zoneId) : null;
    const result = await assignDriver(ride, zone, availability);
    assignments.push(result);

    if (result.reason === 'unresolved') {
      unresolved.push(ride);
    } else if (result.driverId) {
      // Block this driver for the ride duration so next iteration sees them as busy
      markDriverBusy(
        availability,
        result.driverId,
        result.departureTime!,
        addMinutes(ride.pickupTime, DEFAULT_RIDE_BLOCK_MINUTES),
      );
    }
  }

  // ── STEP 7 + 8: departure_time already calculated in assignDriver.
  //   Write all assignments to driver_schedules. ─────────────
  await writeDriverSchedules(assignments, allRides, weekStart);

  // ── STEP 9: Queue BullMQ reminder cascades for every ride ─
  await queueReminderCascades(assignments, allRides);

  // ── STEP 10: Push schedule to driver apps via Supabase Realtime
  await notifyDriverApps(assignments);

  // ── STEP 11: Send ops summary + UNRESOLVED alerts ─────────
  await sendOpsSummary(assignments, unresolved, weekStart);

  console.log(`[Scheduler] Complete. Assigned: ${assignments.length - unresolved.length}. Unresolved: ${unresolved.length}`);
}

// ─── STEP 2: EXPAND RECURRING BOOKINGS ───────────────────────

async function expandRecurringBookings(
  weekStart: Date,
  weekEnd: Date,
): Promise<RideToAssign[]> {
  // recurring_bookings holds the template (day_of_week + pickup_time).
  // We expand each active template into a concrete booking for this week
  // if one doesn't already exist.
  const templates = await db
    .select()
    .from(recurring_bookings)
    .where(eq(recurring_bookings.status, 'active'));

  const rides: RideToAssign[] = [];

  for (const tmpl of templates) {
    // day_of_week: 0=Sun, 1=Mon ... 6=Sat
    const rideDate = getWeekdayDate(weekStart, tmpl.day_of_week as number);
    if (!rideDate || rideDate >= weekEnd) continue;

    // Build pickup datetime from date + time
    const pickupTime = combineDateAndTime(rideDate, tmpl.pickup_time as string);

    // Check if a booking already exists (avoid duplicates from retries)
    const existing = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.subscriber_id, tmpl.subscriber_id as string),
          eq(bookings.recurring_booking_id, tmpl.id),
          gte(bookings.scheduled_for, weekStart),
          lte(bookings.scheduled_for, weekEnd),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      // Booking already exists — include it but reference the existing ID
      rides.push(await buildRideToAssign(existing[0].id, tmpl.subscriber_id as string, pickupTime, 'recurring'));
      continue;
    }

    // Create the concrete booking from the recurring template
    const [newBooking] = await db
      .insert(bookings)
      .values({
        subscriber_id:       tmpl.subscriber_id as string,
        status:              'confirmed',
        waypoints:           tmpl.waypoints,
        rides_declared:      tmpl.rides_declared,
        km_estimated:        tmpl.km_estimated,
        recurring_booking_id: tmpl.id,
        scheduled_for:       pickupTime,
        booking_type:        'recurring',
        tracking_token:      crypto.randomUUID(),   // 15 Oct (tracking step 4): every ride gets a link
      })
      .returning({ id: bookings.id });

    rides.push(await buildRideToAssign(newBooking.id, tmpl.subscriber_id as string, pickupTime, 'recurring'));
  }

  return rides;
}

// ─── STEP 3: MANUAL BOOKINGS FOR THE WEEK ────────────────────

async function getManualBookingsForWeek(
  weekStart: Date,
  weekEnd: Date,
): Promise<RideToAssign[]> {
  const rows = await db
    .select({
      id:           bookings.id,
      subscriber_id: bookings.subscriber_id,
      scheduled_for: bookings.scheduled_for,
      booking_type:  bookings.booking_type,
    })
    .from(bookings)
    .where(
      and(
        inArray(bookings.booking_type, ['day_before', 'same_day']),
        inArray(bookings.status, ['confirmed', 'scheduled']),
        gte(bookings.scheduled_for, weekStart),
        lte(bookings.scheduled_for, weekEnd),
      ),
    );

  return Promise.all(
    rows.map(r =>
      buildRideToAssign(
        r.id,
        r.subscriber_id as string,
        r.scheduled_for as Date,
        r.booking_type as 'day_before' | 'same_day',
      ),
    ),
  );
}

// ─── STEP 4: EVENT-TRIGGERED RIDES ───────────────────────────

async function getEventTriggeredRidesForWeek(
  weekStart: Date,
  weekEnd: Date,
): Promise<RideToAssign[]> {
  // Events where the subscriber confirmed + booking was created
  // and the event falls in this week's window
  const rows = await db
    .select({
      booking_id:    events.booking_id,
      subscriber_id: events.subscriber_id,
      event_datetime: events.event_datetime,
    })
    .from(events)
    .where(
      and(
        eq(events.status, 'booking_created'),
        gte(events.event_datetime, weekStart),
        lte(events.event_datetime, weekEnd),
      ),
    );

  const rides: RideToAssign[] = [];
  for (const r of rows) {
    if (!r.booking_id) continue;
    rides.push(
      await buildRideToAssign(
        r.booking_id,
        r.subscriber_id,
        r.event_datetime as Date,
        'event_triggered',
      ),
    );
  }
  return rides;
}

// ─── BUILD RIDE HELPER ────────────────────────────────────────
// Enriches a booking ID with subscriber zone + corridor + preferred drivers

async function buildRideToAssign(
  bookingId: string,
  subscriberId: string,
  pickupTime: Date,
  bookingType: RideToAssign['bookingType'],
): Promise<RideToAssign> {
  const [sub] = await db
    .select({
      cluster_id:          subscribers.cluster_id,
      preferred_driver_ids: subscribers.preferred_driver_ids,
    })
    .from(subscribers)
    .where(eq(subscribers.id, subscriberId))
    .limit(1);

  // Look up zone from cluster
  let zoneId: string | null = null;
  if (sub?.cluster_id) {
    const [cl] = await db
      .select({ zone_id: clusters.zone_id })
      .from(clusters)
      .where(eq(clusters.id, sub.cluster_id as string))
      .limit(1);
    zoneId = cl?.zone_id ?? null;
  }

  // Look up corridor for this subscriber
  const corridorRows = await db
    .select({ corridor_id: subscriber_corridors.corridor_id })
    .from(subscriber_corridors)
    .where(eq(subscriber_corridors.subscriber_id, subscriberId))
    .limit(1);
  const corridorId = corridorRows[0]?.corridor_id ?? null;

  const preferredDriverIds: string[] = Array.isArray(sub?.preferred_driver_ids)
    ? (sub.preferred_driver_ids as string[])
    : [];

  return {
    bookingId,
    subscriberId,
    zoneId,
    pickupTime,
    bookingType,
    corridorId,
    preferredDriverIds,
  };
}

// ─── STEP 5: BUILD DRIVER AVAILABILITY ───────────────────────

async function buildDriverAvailability(
  weekStart: Date,
  weekEnd: Date,
): Promise<Map<string, DriverAvailability>> {
  const allDrivers = await db
    .select({
      id:      drivers.id,
      zone_id: drivers.zone_id,
      status:  drivers.status,
    })
    .from(drivers)
    .where(eq(drivers.status, 'active'));

  const map = new Map<string, DriverAvailability>();

  for (const d of allDrivers) {
    // Fetch adjacent zones (zones that share a border — stored in zones.geo_polygon)
    // For now we use a simple zone lookup; Phase 8 adds spatial queries
    const adjacentZoneIds: string[] = [];

    map.set(d.id, {
      driverId:        d.id,
      zoneId:          d.zone_id as string | null,
      adjacentZoneIds,
      assignedBlocks:  [],
    });
  }

  // Pre-populate existing assignments from this week (reruns are safe)
  const existing = await db
    .select({
      driver_id:      driver_schedules.driver_id,
      date:           driver_schedules.date,
      departure_time: driver_schedules.departure_time,
    })
    .from(driver_schedules)
    .where(
      and(
        gte(driver_schedules.date, weekStart.toISOString().split('T')[0]),
        lte(driver_schedules.date, weekEnd.toISOString().split('T')[0]),
      ),
    );

  for (const row of existing) {
    const av = map.get(row.driver_id);
    if (!av) continue;
    const start = combineDateAndTime(new Date(row.date as string), row.departure_time as string);
    av.assignedBlocks.push({ start, end: addMinutes(start, DEFAULT_RIDE_BLOCK_MINUTES + 20) });
  }

  return map;
}

// ─── STEP 6: DRIVER ASSIGNMENT LOGIC ─────────────────────────
// Priority chain (locked in Phase 7 design session):
//
//  Pilot zones (<30 subs):  skip preferred check → nearest zone driver
//  Growth/scale zones (30+): check preferred 1 → 2 → 3 → zone driver
//
// Full chain:
//  1. Corridor driver (if ride matches corridor)
//  2a. Preferred Driver 1 available (30+ zone only)
//  2b. Preferred Driver 2 available (30+ zone only)
//  2c. Preferred Driver 3 available (30+ zone only)
//  3.  Any free driver in same zone
//  4.  Any free driver in adjacent zone + ops alert
//  5.  UNRESOLVED → ops

async function assignDriver(
  ride: RideToAssign,
  zone: typeof zones.$inferSelect | null | undefined,
  availability: Map<string, DriverAvailability>,
): Promise<AssignmentResult> {
  const zoneSubscriberCount = zone?.subscriber_count ?? 0;
  const isPilotZone = zoneSubscriberCount < PREFERRED_DRIVER_MIN_ZONE_SIZE;

  // ── 1. Corridor match ────────────────────────────────────
  if (ride.corridorId) {
    const [corridor] = await db
      .select({
        primary_driver_id: corridors.primary_driver_id,
        backup_driver_id:  corridors.backup_driver_id,
        status:            corridors.status,
      })
      .from(corridors)
      .where(eq(corridors.id, ride.corridorId))
      .limit(1);

    if (corridor?.status === 'active') {
      // Try primary corridor driver
      if (corridor.primary_driver_id) {
        const av = availability.get(corridor.primary_driver_id);
        if (av && isDriverFree(av, ride.pickupTime)) {
          return buildResult(ride, corridor.primary_driver_id, 'corridor_match', false);
        }
      }
      // Try backup corridor driver
      if (corridor.backup_driver_id) {
        const av = availability.get(corridor.backup_driver_id);
        if (av && isDriverFree(av, ride.pickupTime)) {
          return buildResult(ride, corridor.backup_driver_id, 'corridor_match', false);
        }
      }
    }
  }

  // ── 2. Preferred drivers (30+ subscriber zone only) ──────
  if (!isPilotZone && ride.preferredDriverIds.length > 0) {
    for (const driverId of ride.preferredDriverIds) { // Checks 1st, 2nd, 3rd in order
      const av = availability.get(driverId);
      if (av && isDriverFree(av, ride.pickupTime)) {
        return buildResult(ride, driverId, 'preferred_driver', false);
      }
    }
  }

  // ── 3. Any free driver in the same zone ──────────────────
  if (ride.zoneId) {
    for (const [driverId, av] of availability) {
      if (av.zoneId === ride.zoneId && isDriverFree(av, ride.pickupTime)) {
        return buildResult(ride, driverId, 'zone_driver', false);
      }
    }
  }

  // ── 4. Adjacent zone driver + ops alert ──────────────────
  if (ride.zoneId) {
    for (const [driverId, av] of availability) {
      if (av.adjacentZoneIds.includes(ride.zoneId) && isDriverFree(av, ride.pickupTime)) {
        return buildResult(ride, driverId, 'adjacent_zone', true); // opsAlert = true
      }
    }
  }

  // ── 5. UNRESOLVED ────────────────────────────────────────
  return {
    bookingId:     ride.bookingId,
    driverId:      null,
    departureTime: null,
    reason:        'unresolved',
    opsAlert:      true,
  };
}

// ─── BUILD RESULT + CALCULATE DEPARTURE TIME ─────────────────

async function buildResult(
  ride: RideToAssign,
  driverId: string,
  reason: AssignmentResult['reason'],
  opsAlert: boolean,
): Promise<AssignmentResult> {
  const departureTime = await calculateDepartureTime(ride);
  return { bookingId: ride.bookingId, driverId, departureTime, reason, opsAlert };
}

// departure = pickup - drive_time(peak) - DISPATCH_BUFFER_MINUTES - ARRIVAL_BUFFER_MINUTES
async function calculateDepartureTime(ride: RideToAssign): Promise<Date> {
  let peakMinutes = DEFAULT_RIDE_BLOCK_MINUTES;

  if (ride.corridorId) {
    const pickupHour  = ride.pickupTime.getHours();
    const direction   = pickupHour < 14 ? 'am' : 'pm';
    const dayOfWeek   = ride.pickupTime.getDay(); // 0=Sun,5=Fri,6=Sat
    const dayType     = dayOfWeek === 5 ? 'friday'
                      : dayOfWeek === 6 || dayOfWeek === 0 ? 'weekend'
                      : 'weekday';

    const [timing] = await db
      .select({ duration_peak: corridor_timing.duration_peak })
      .from(corridor_timing)
      .where(
        and(
          eq(corridor_timing.corridor_id, ride.corridorId),
          eq(corridor_timing.day_type, dayType),
          eq(corridor_timing.direction, direction),
        ),
      )
      .limit(1);

    if (timing) peakMinutes = timing.duration_peak;
  }

  const totalOffset = peakMinutes + DISPATCH_BUFFER_MINUTES + ARRIVAL_BUFFER_MINUTES;
  return subMinutes(ride.pickupTime, totalOffset);
}

// ─── STEP 8: WRITE driver_schedules ──────────────────────────

async function writeDriverSchedules(
  assignments: AssignmentResult[],
  rides: RideToAssign[],
  weekStart: Date,
): Promise<void> {
  const rideMap = new Map(rides.map(r => [r.bookingId, r]));

  for (const a of assignments) {
    if (a.reason === 'unresolved') continue;
    const ride = rideMap.get(a.bookingId);
    if (!ride || !a.driverId || !a.departureTime) continue;

    await db
      .insert(driver_schedules)
      .values({
        driver_id:        a.driverId,
        booking_id:       a.bookingId,
        date:             a.departureTime.toISOString().split('T')[0],
        departure_time:   a.departureTime.toTimeString().slice(0, 5), // "HH:MM"
        status:           'scheduled',
        assignment_reason: a.reason,
        week_start_date:  weekStart.toISOString().split('T')[0],
      })
      .onConflictDoNothing(); // Safe re-run — don't duplicate

    // Also create the dispatches row
    await db
      .insert(dispatches)
      .values({
        booking_id:   a.bookingId,
        driver_id:    a.driverId,
        booking_type: ride.bookingType,
        status:       'assigned',
        assigned_at:  new Date(),
      })
      .onConflictDoNothing();
  }
}

// ─── STEP 9: QUEUE REMINDER CASCADES ─────────────────────────
// Scheduled rides: 12h → 1h → 15min → arrived → started → complete
// Cascade is compressed if ride is <12h or <1h away (see Section 4.4)

async function queueReminderCascades(
  assignments: AssignmentResult[],
  rides: RideToAssign[],
): Promise<void> {
  const rideMap = new Map(rides.map(r => [r.bookingId, r]));

  for (const a of assignments) {
    if (a.reason === 'unresolved' || !a.driverId) continue;
    const ride = rideMap.get(a.bookingId);
    if (!ride) continue;

    const now      = new Date();
    const pickup   = ride.pickupTime;
    const hoursOut = (pickup.getTime() - now.getTime()) / (1000 * 60 * 60);

    const jobs = [];

    // 12h reminder — only if ride is >12h away
    if (hoursOut > 12) {
      jobs.push({
        name:  'reminder-12h',
        data:  { bookingId: a.bookingId, driverId: a.driverId, type: '12h' },
        delay: pickup.getTime() - now.getTime() - 12 * 60 * 60 * 1000,
      });
    }

    // 1h reminder — only if ride is >1h away
    if (hoursOut > 1) {
      jobs.push({
        name:  'reminder-1h',
        data:  { bookingId: a.bookingId, driverId: a.driverId, type: '1h' },
        delay: pickup.getTime() - now.getTime() - 60 * 60 * 1000,
      });
    }

    // 15min reminder — always queued (minimum cascade)
    if (hoursOut > 0.25) {
      jobs.push({
        name:  'reminder-15min',
        data:  { bookingId: a.bookingId, driverId: a.driverId, departureTime: a.departureTime },
        delay: pickup.getTime() - now.getTime() - 15 * 60 * 1000,
      });
    }

    // Queue all jobs — BullMQ handles the delays
    for (const job of jobs) {
      await reminderQueue.add(job.name, job.data, { delay: job.delay });
    }
  }
}

// ─── STEP 10: NOTIFY DRIVER APPS ─────────────────────────────
// Writes a flag to driver_schedules that Supabase Realtime
// broadcasts to each driver's connected app session.

async function notifyDriverApps(assignments: AssignmentResult[]): Promise<void> {
  // Supabase Realtime picks up the INSERT/UPDATE to driver_schedules
  // automatically. No additional push needed here — driver app
  // subscribes to: SELECT * FROM driver_schedules WHERE driver_id = [me]
  // This step is a no-op in the scheduler; logging only.
  const assigned = assignments.filter(a => a.reason !== 'unresolved').length;
  console.log(`[Scheduler] ${assigned} driver schedule rows written — Realtime will push to apps`);
}

// ─── STEP 11: OPS SUMMARY ────────────────────────────────────

async function sendOpsSummary(
  assignments: AssignmentResult[],
  unresolved: RideToAssign[],
  weekStart: Date,
): Promise<void> {
  const total      = assignments.length;
  const assigned   = assignments.filter(a => a.reason !== 'unresolved').length;
  const opsAlerts  = assignments.filter(a => a.opsAlert && a.reason !== 'unresolved').length;
  const unresolvedCount = unresolved.length;

  const byReason = {
    corridor_match:    assignments.filter(a => a.reason === 'corridor_match').length,
    preferred_driver:  assignments.filter(a => a.reason === 'preferred_driver').length,
    zone_driver:       assignments.filter(a => a.reason === 'zone_driver').length,
    adjacent_zone:     assignments.filter(a => a.reason === 'adjacent_zone').length,
  };

  const summary =
    `📅 *Sunday Scheduler — Week of ${fmtDate(weekStart)}*\n\n` +
    `✅ Assigned: ${assigned}/${total}\n` +
    `🔴 UNRESOLVED: ${unresolvedCount}\n` +
    `⚠️ Adjacent zone (ops aware): ${opsAlerts}\n\n` +
    `Breakdown:\n` +
    `  Corridor match:   ${byReason.corridor_match}\n` +
    `  Preferred driver: ${byReason.preferred_driver}\n` +
    `  Zone driver:      ${byReason.zone_driver}\n` +
    `  Adjacent zone:    ${byReason.adjacent_zone}\n` +
    (unresolvedCount > 0
      ? `\n🚨 ${unresolvedCount} rides have NO driver. Immediate action required.`
      : '\n✅ All rides covered.');

  // Send to ops WhatsApp number (configured in env)
  const opsPhone = process.env.OPS_WHATSAPP_NUMBER;
  if (opsPhone) {
    await sendWhatsAppMessage(opsPhone, summary);
  }

  console.log(`[Scheduler] Ops summary sent:\n${summary}`);
}

// ─── CRON REGISTRATION ───────────────────────────────────────
// Call this once when the server starts (in apps/api/src/index.ts)

export function registerSchedulerCron(): void {
  // "0 19 * * 0" = Every Sunday at 19:00 UTC = 11:00pm Dubai (UTC+4)
  schedulerQueue.add(
    'weekly-run',
    {},
    {
      repeat: { pattern: '0 19 * * 0' },
      jobId: 'sunday-scheduler-cron', // Stable ID prevents duplicate cron entries on restart
    },
  );

  const worker = new Worker(
    'sunday-scheduler',
    async (job: Job) => {
      console.log(`[Scheduler] Cron job triggered: ${job.id}`);
      await runSundayScheduler();
    },
    { connection },
  );

  worker.on('completed', job => {
    console.log(`[Scheduler] Job ${job.id} completed`);
  });

  worker.on('failed', (job, err) => {
    console.error(`[Scheduler] Job ${job?.id} failed:`, err);
  });

  console.log('[Scheduler] Sunday cron registered — fires every Sunday 19:00 UTC (11pm Dubai)');
}

// ─── UTILITY FUNCTIONS ───────────────────────────────────────

function getNextMonday(from: Date): Date {
  const d = new Date(from);
  const day = d.getDay(); // 0=Sun
  // If today is Sunday (scheduler just ran), next Monday is tomorrow
  const daysUntilMonday = day === 0 ? 1 : (8 - day) % 7 || 7;
  d.setDate(d.getDate() + daysUntilMonday);
  d.setHours(0, 0, 0, 0);
  return d;
}

function getWeekdayDate(weekStart: Date, dayOfWeek: number): Date | null {
  // dayOfWeek: 0=Sun,1=Mon,...,6=Sat
  // weekStart is a Monday. Map: Mon=1,Tue=2,...,Sun=0
  const offset = dayOfWeek === 0 ? 6 : dayOfWeek - 1; // Days from Monday
  const d = new Date(weekStart);
  d.setDate(d.getDate() + offset);
  return d;
}

function combineDateAndTime(date: Date, timeStr: string): Date {
  // timeStr format: "HH:MM" or "HH:MM:SS"
  const [hours, minutes] = timeStr.split(':').map(Number);
  const d = new Date(date);
  d.setHours(hours, minutes, 0, 0);
  return d;
}

function addDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

function subMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() - minutes * 60 * 1000);
}

function fmtDate(d: Date): string {
  return d.toISOString().split('T')[0];
}

function isDriverFree(av: DriverAvailability, pickupTime: Date): boolean {
  const rideEnd = addMinutes(pickupTime, DEFAULT_RIDE_BLOCK_MINUTES + 20); // 20 min buffer
  return !av.assignedBlocks.some(
    block => pickupTime < block.end && rideEnd > block.start,
  );
}

function markDriverBusy(
  availability: Map<string, DriverAvailability>,
  driverId: string,
  start: Date,
  end: Date,
): void {
  const av = availability.get(driverId);
  if (av) av.assignedBlocks.push({ start, end });
}