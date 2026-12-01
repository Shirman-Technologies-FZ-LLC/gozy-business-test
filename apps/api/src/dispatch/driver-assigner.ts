// ============================================================
// GOZY — DRIVER ASSIGNER
// File: apps/api/src/dispatch/driver-assigner.ts
//
// Standalone assignment module used by:
//   - scheduler.ts        (Sunday night batch assignments)
//   - on-demand.ts        (real-time single assignment)
//
// Two modes:
//   assignScheduled()  — scheduled/event-triggered rides
//   assignOnDemand()   — real-time, nearest driver wins
//
// Priority chain — SCHEDULED (locked Dispatch System v4):
//   1. Corridor driver (active corridor match)
//   2a. Preferred Driver 1  ← 30+ subscriber zone only
//   2b. Preferred Driver 2  ← 30+ subscriber zone only
//   2c. Preferred Driver 3  ← 30+ subscriber zone only
//   3.  Any free driver in same zone
//   4.  Any free driver in adjacent zone + ops alert
//   5.  UNRESOLVED → ops alert
//
// Priority chain — ON-DEMAND:
//   1. Nearest available driver in subscriber's zone
//   2. Nearest available driver in adjacent zone
//   3. UNRESOLVED → ops alert
// ============================================================

import { db } from '@gozy/db';
import {
  zones,
  corridors,
  driver_schedules,
  dispatches,
} from '@gozy/db/schema';
import { subscribers, drivers, bookings } from '@gozy/db/schema';
import { eq, and, gte, lte, ne } from 'drizzle-orm';
import { sendWhatsAppMessage } from '../whatsapp';

// ─── TYPES ───────────────────────────────────────────────────

export interface AssignmentInput {
  bookingId:          string;
  subscriberId:       string;
  zoneId:             string | null;
  pickupTime:         Date;
  bookingType:        'recurring' | 'day_before' | 'same_day' | 'on_demand' | 'event_triggered';
  corridorId:         string | null;
  preferredDriverIds: string[];       // In order: [1st choice, 2nd, 3rd]
}

export interface AssignmentOutput {
  success:       boolean;
  driverId:      string | null;
  driverName:    string | null;
  reason:        AssignmentReason;
  opsAlert:      boolean;
  message:       string;             // Human-readable outcome for logging
}

export type AssignmentReason =
  | 'corridor_match'
  | 'preferred_driver'
  | 'zone_driver'
  | 'adjacent_zone'
  | 'nearest_available'   // on-demand only
  | 'unresolved';

// ─── CONSTANTS ───────────────────────────────────────────────

// Zones with fewer subscribers than this use pilot mode:
// skip preferred driver check, assign nearest available instead.
const PILOT_ZONE_THRESHOLD = 30;

// A ride block is how long a driver is considered busy after an assignment.
// Used to prevent double-booking. 70 min covers longest journey + transit.
const RIDE_BLOCK_MINUTES = 70;

// On-demand: driver has this many minutes to confirm before next driver is tried.
const ON_DEMAND_CONFIRM_WINDOW_MINUTES = 2;

// ─── SCHEDULED ASSIGNMENT ────────────────────────────────────
// Used by the Sunday Night Scheduler for all non-on-demand rides.
// Checks driver availability against driver_schedules table.

export async function assignScheduled(
  input: AssignmentInput,
): Promise<AssignmentOutput> {

  const zone = input.zoneId
    ? await getZone(input.zoneId)
    : null;

  const zoneSubscriberCount = zone?.subscriber_count ?? 0;
  const isPilotZone = zoneSubscriberCount < PILOT_ZONE_THRESHOLD;

  // ── Priority 1: Corridor match ───────────────────────────
  if (input.corridorId) {
    const result = await tryCorridor(input);
    if (result) return result;
  }

  // ── Priority 2: Preferred drivers (30+ zone only) ────────
  if (!isPilotZone && input.preferredDriverIds.length > 0) {
    for (let i = 0; i < input.preferredDriverIds.length; i++) {
      const driverId = input.preferredDriverIds[i];
      const free = await isDriverFreeScheduled(driverId, input.pickupTime);
      if (free) {
        const driver = await getDriver(driverId);
        return {
          success:    true,
          driverId,
          driverName: driver?.name ?? null,
          reason:     'preferred_driver',
          opsAlert:   false,
          message:    `Preferred driver ${i + 1} (${driver?.name}) assigned`,
        };
      }
    }
  }

  // ── Priority 3: Any free driver in same zone ─────────────
  if (input.zoneId) {
    const zoneDriver = await findFreeDriverInZone(input.zoneId, input.pickupTime);
    if (zoneDriver) {
      return {
        success:    true,
        driverId:   zoneDriver.id,
        driverName: zoneDriver.name,
        reason:     'zone_driver',
        opsAlert:   false,
        message:    `Zone driver ${zoneDriver.name} assigned`,
      };
    }
  }

  // ── Priority 4: Adjacent zone driver + ops alert ─────────
  if (input.zoneId) {
    const adjacentDriver = await findFreeDriverInAdjacentZone(
      input.zoneId,
      input.pickupTime,
    );
    if (adjacentDriver) {
      await alertOps(
        `⚠️ Adjacent zone driver assigned\nBooking: ${input.bookingId}\nDriver: ${adjacentDriver.name}\nPickup: ${fmtTime(input.pickupTime)}`,
      );
      return {
        success:    true,
        driverId:   adjacentDriver.id,
        driverName: adjacentDriver.name,
        reason:     'adjacent_zone',
        opsAlert:   true,
        message:    `Adjacent zone driver ${adjacentDriver.name} assigned — ops alerted`,
      };
    }
  }

  // ── Priority 5: UNRESOLVED ───────────────────────────────
  await alertOps(
    `🚨 UNRESOLVED RIDE\nBooking: ${input.bookingId}\nSubscriber: ${input.subscriberId}\nPickup: ${fmtTime(input.pickupTime)}\nNo driver available. Immediate action required.`,
  );

  return {
    success:    false,
    driverId:   null,
    driverName: null,
    reason:     'unresolved',
    opsAlert:   true,
    message:    'No driver available — ops alerted',
  };
}

// ─── ON-DEMAND ASSIGNMENT ─────────────────────────────────────
// Real-time assignment. Finds nearest available driver NOW.
// Driver has 2 minutes to confirm. If no confirm → next driver tried.
// Called by on-demand.ts immediately after subscriber confirms booking.

export async function assignOnDemand(
  input: AssignmentInput,
): Promise<AssignmentOutput> {

  // ── Priority 1: Nearest available driver in zone ─────────
  if (input.zoneId) {
    const driver = await findNearestAvailableDriver(input.zoneId, input.pickupTime);
    if (driver) {
      return {
        success:    true,
        driverId:   driver.id,
        driverName: driver.name,
        reason:     'nearest_available',
        opsAlert:   false,
        message:    `On-demand: nearest driver ${driver.name} assigned in zone`,
      };
    }
  }

  // ── Priority 2: Nearest available in adjacent zone ───────
  if (input.zoneId) {
    const driver = await findNearestAvailableDriver(
      input.zoneId,
      input.pickupTime,
      true, // includeAdjacent = true
    );
    if (driver) {
      return {
        success:    true,
        driverId:   driver.id,
        driverName: driver.name,
        reason:     'nearest_available',
        opsAlert:   false,
        message:    `On-demand: nearest driver ${driver.name} assigned from adjacent zone`,
      };
    }
  }

  // ── No driver available ───────────────────────────────────
  await alertOps(
    `🚨 ON-DEMAND UNRESOLVED\nBooking: ${input.bookingId}\nSubscriber: ${input.subscriberId}\nPickup: ${fmtTime(input.pickupTime)}\nNo driver available for on-demand ride.`,
  );

  return {
    success:    false,
    driverId:   null,
    driverName: null,
    reason:     'unresolved',
    opsAlert:   true,
    message:    'No driver available for on-demand — ops alerted',
  };
}

// ─── CORRIDOR MATCH ───────────────────────────────────────────

async function tryCorridor(
  input: AssignmentInput,
): Promise<AssignmentOutput | null> {
  const [corridor] = await db
    .select({
      primary_driver_id: corridors.primary_driver_id,
      backup_driver_id:  corridors.backup_driver_id,
      status:            corridors.status,
    })
    .from(corridors)
    .where(eq(corridors.id, input.corridorId!))
    .limit(1);

  if (!corridor || corridor.status !== 'active') return null;

  // Try primary corridor driver first
  if (corridor.primary_driver_id) {
    const free = await isDriverFreeScheduled(
      corridor.primary_driver_id,
      input.pickupTime,
    );
    if (free) {
      const driver = await getDriver(corridor.primary_driver_id);
      return {
        success:    true,
        driverId:   corridor.primary_driver_id,
        driverName: driver?.name ?? null,
        reason:     'corridor_match',
        opsAlert:   false,
        message:    `Primary corridor driver ${driver?.name} assigned`,
      };
    }
  }

  // Try backup corridor driver
  if (corridor.backup_driver_id) {
    const free = await isDriverFreeScheduled(
      corridor.backup_driver_id,
      input.pickupTime,
    );
    if (free) {
      const driver = await getDriver(corridor.backup_driver_id);
      return {
        success:    true,
        driverId:   corridor.backup_driver_id,
        driverName: driver?.name ?? null,
        reason:     'corridor_match',
        opsAlert:   false,
        message:    `Backup corridor driver ${driver?.name} assigned`,
      };
    }
  }

  return null; // Both corridor drivers busy — fall through to next priority
}

// ─── AVAILABILITY CHECKS ─────────────────────────────────────

// Checks driver_schedules table to see if driver has a conflicting block
async function isDriverFreeScheduled(
  driverId: string,
  pickupTime: Date,
): Promise<boolean> {
  const blockStart = subMinutes(pickupTime, 20);    // 20 min before pickup
  const blockEnd   = addMinutes(pickupTime, RIDE_BLOCK_MINUTES);

  const conflicts = await db
    .select({ id: driver_schedules.id })
    .from(driver_schedules)
    .where(
      and(
        eq(driver_schedules.driver_id, driverId),
        // Overlapping block: existing departure is within our window
        gte(driver_schedules.departure_time, blockStart.toTimeString().slice(0, 5)),
        lte(driver_schedules.departure_time, blockEnd.toTimeString().slice(0, 5)),
        eq(driver_schedules.date, pickupTime.toISOString().split('T')[0]),
      ),
    )
    .limit(1);

  return conflicts.length === 0;
}

// Finds any free driver in the given zone
async function findFreeDriverInZone(
  zoneId: string,
  pickupTime: Date,
): Promise<{ id: string; name: string } | null> {
  const zoneDrivers = await db
    .select({ id: drivers.id, name: drivers.name })
    .from(drivers)
    .where(
      and(
        eq(drivers.zone_id, zoneId),
        eq(drivers.status, 'active'),
      ),
    );

  for (const driver of zoneDrivers) {
    const free = await isDriverFreeScheduled(driver.id, pickupTime);
    if (free) return driver;
  }

  return null;
}

// Finds any free driver in zones adjacent to the given zone
async function findFreeDriverInAdjacentZone(
  zoneId: string,
  pickupTime: Date,
): Promise<{ id: string; name: string } | null> {
  // Adjacent zones: all active zones except the subscriber's own zone.
  // Phase 8 will add proper spatial adjacency (geo_polygon intersection).
  // For now: any active zone driver is eligible as adjacent fallback.
  const otherZoneDrivers = await db
    .select({ id: drivers.id, name: drivers.name })
    .from(drivers)
    .where(
      and(
        eq(drivers.status, 'active'),
        ne(drivers.zone_id, zoneId),
      ),
    );

  for (const driver of otherZoneDrivers) {
    const free = await isDriverFreeScheduled(driver.id, pickupTime);
    if (free) return driver;
  }

  return null;
}

// Finds nearest available driver for on-demand rides.
// Uses driver_locations table to sort by last known position.
// includeAdjacent = true expands search to all active zones.
async function findNearestAvailableDriver(
  zoneId: string,
  pickupTime: Date,
  includeAdjacent = false,
): Promise<{ id: string; name: string } | null> {
  // For on-demand, "available" means:
  //   status = active AND no active dispatch right now
  const activeDispatchSubquery = db
    .select({ driver_id: dispatches.driver_id })
    .from(dispatches)
    .where(
      // Driver is currently on a ride
      and(
        eq(dispatches.status, 'in_progress'),
      ),
    );

  const query = db
    .select({ id: drivers.id, name: drivers.name, zone_id: drivers.zone_id })
    .from(drivers)
    .where(eq(drivers.status, 'active'));

  const allDrivers = await query;

  // Filter: not currently in_progress AND in correct zone(s)
  const activeDriverIds = (await activeDispatchSubquery).map(r => r.driver_id);

  const candidates = allDrivers.filter(d => {
    if (activeDriverIds.includes(d.id)) return false;
    if (!includeAdjacent && d.zone_id !== zoneId) return false;
    return true;
  });

  // Return first available (Phase 8 adds GPS distance sorting)
  return candidates.length > 0
    ? { id: candidates[0].id, name: candidates[0].name }
    : null;
}

// ─── DB HELPERS ──────────────────────────────────────────────

async function getZone(zoneId: string) {
  const [zone] = await db
    .select()
    .from(zones)
    .where(eq(zones.id, zoneId))
    .limit(1);
  return zone ?? null;
}

async function getDriver(driverId: string) {
  const [driver] = await db
    .select({ id: drivers.id, name: drivers.name })
    .from(drivers)
    .where(eq(drivers.id, driverId))
    .limit(1);
  return driver ?? null;
}

// ─── OPS ALERT ───────────────────────────────────────────────

async function alertOps(message: string): Promise<void> {
  const opsPhone = process.env.OPS_WHATSAPP_NUMBER;
  if (opsPhone) {
    await sendWhatsAppMessage(opsPhone, message);
  }
  console.warn(`[DriverAssigner] OPS ALERT: ${message}`);
}

// ─── UTILITY ─────────────────────────────────────────────────

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

function subMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() - minutes * 60 * 1000);
}

function fmtTime(d: Date): string {
  return d.toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Dubai',
    hour: '2-digit',
    minute: '2-digit',
  });
}