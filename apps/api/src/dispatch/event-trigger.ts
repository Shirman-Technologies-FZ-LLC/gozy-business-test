// ============================================================
// GOZY — EVENT TRIGGER
// File: apps/api/src/dispatch/event-trigger.ts
//
// BullMQ jobs that fire proactively from stored events.
// Sends nudges to subscriber and initiates booking flow.
//
// Flow (locked — Dispatch System v4):
//   Event stored → schedule Job 1 (24h before event)
//   Job 1 fires  → soft nudge to subscriber
//     Subscriber YES → standard booking flow
//     Subscriber NO  → archive event, no ride
//     No response    → Job 2 fires at 6h before event
//   Job 2 fires  → second soft nudge
//     Subscriber YES → booking flow
//     No response    → quietly archived. NEVER a third message.
//
// Edge cases:
//   Event 90+ days away → 30-day check-in job instead
//   Subscriber cancels event → events.status = customer_cancelled
//   Low confidence parse → ask subscriber first (handled in event-parser)
// ============================================================

import { Queue, Worker, Job } from 'bullmq';
import { db } from '@gozy/db';
import { events, subscribers, bookings } from '@gozy/db/schema';
import { eq, and, isNull, lte, gte } from 'drizzle-orm';
import { sendWhatsAppMessage } from '../whatsapp';
import { callName } from '../callName'   // title + first name (11 Oct)

// ─── BULLMQ CONNECTION ───────────────────────────────────────

const connection = {
  host: process.env.REDIS_HOST ?? 'localhost',
  port: parseInt(process.env.REDIS_PORT ?? '6379'),
};

// ─── QUEUES ──────────────────────────────────────────────────

export const eventTriggerQueue = new Queue('event-triggers', { connection });

// ─── JOB TYPES ───────────────────────────────────────────────

type EventJobType = 'nudge-24h' | 'nudge-6h' | 'checkin-30day';

interface EventJobData {
  eventId:      string;
  subscriberId: string;
  type:         EventJobType;
}

// ─── SCHEDULE TRIGGER JOBS FOR A NEW EVENT ───────────────────
// Called by event-parser.ts after successfully storing an event.
// Schedules the correct job based on how far away the event is.

export async function scheduleEventTrigger(
  eventId:       string,
  subscriberId:  string,
  eventDatetime: Date,
): Promise<void> {
  const now          = new Date();
  const msUntilEvent = eventDatetime.getTime() - now.getTime();
  const daysUntil    = msUntilEvent / (1000 * 60 * 60 * 24);

  if (daysUntil >= 90) {
    // Far future event: schedule a 30-day check-in
    const checkInDelay = msUntilEvent - 30 * 24 * 60 * 60 * 1000;
    await eventTriggerQueue.add(
      'checkin-30day',
      { eventId, subscriberId, type: 'checkin-30day' } satisfies EventJobData,
      {
        delay: checkInDelay,
        jobId: `checkin-30day-${eventId}`,
      },
    );
    console.log(`[EventTrigger] Far-future event ${eventId} — 30-day check-in scheduled`);
    return;
  }

  // Schedule 24h nudge
  const nudge24hDelay = msUntilEvent - 24 * 60 * 60 * 1000;

  if (nudge24hDelay > 0) {
    await eventTriggerQueue.add(
      'nudge-24h',
      { eventId, subscriberId, type: 'nudge-24h' } satisfies EventJobData,
      {
        delay: nudge24hDelay,
        jobId: `nudge-24h-${eventId}`, // Stable ID prevents duplicates
      },
    );
    console.log(`[EventTrigger] Event ${eventId} — 24h nudge scheduled`);
  } else {
    // Less than 24h away — fire 6h nudge instead if time allows
    const nudge6hDelay = msUntilEvent - 6 * 60 * 60 * 1000;
    if (nudge6hDelay > 0) {
      await eventTriggerQueue.add(
        'nudge-6h',
        { eventId, subscriberId, type: 'nudge-6h' } satisfies EventJobData,
        {
          delay: nudge6hDelay,
          jobId: `nudge-6h-${eventId}`,
        },
      );
      console.log(`[EventTrigger] Event ${eventId} — less than 24h away, 6h nudge scheduled`);
    }
  }
}

// ─── CANCEL EVENT TRIGGER ────────────────────────────────────
// Called when subscriber cancels event or booking is created

export async function cancelEventTrigger(eventId: string): Promise<void> {
  const jobIds = [
    `nudge-24h-${eventId}`,
    `nudge-6h-${eventId}`,
    `checkin-30day-${eventId}`,
  ];

  for (const jobId of jobIds) {
    const job = await eventTriggerQueue.getJob(jobId);
    if (job) {
      await job.remove();
      console.log(`[EventTrigger] Cancelled job ${jobId}`);
    }
  }
}

// ─── WORKER ──────────────────────────────────────────────────

export function registerEventTriggerWorker(): void {
  const worker = new Worker<EventJobData>(
    'event-triggers',
    async (job: Job<EventJobData>) => {
      const { eventId, subscriberId, type } = job.data;

      // Load event — check it's still pending
      const [event] = await db
        .select({
          id:                   events.id,
          event_name:           events.event_name,
          event_datetime:       events.event_datetime,
          event_location:       events.event_location,
          effective_destination: events.effective_destination,
          status:               events.status,
          nudge_sent_24h_at:    events.nudge_sent_24h_at,
          nudge_sent_6h_at:     events.nudge_sent_6h_at,
        })
        .from(events)
        .where(eq(events.id, eventId))
        .limit(1);

      if (!event) {
        console.log(`[EventTrigger] Event ${eventId} not found — skipping`);
        return;
      }

      // Skip if already handled
      if (!['pending_confirmation', 'far_future'].includes(event.status as string)) {
        console.log(`[EventTrigger] Event ${eventId} is ${event.status} — skipping`);
        return;
      }

      // Load subscriber
      const [sub] = await db
        .select({ phone: subscribers.phone, name: subscribers.name, title: subscribers.title })
        .from(subscribers)
        .where(eq(subscribers.id, subscriberId))
        .limit(1);

      if (!sub?.phone) return;

      const eventDt   = new Date(event.event_datetime as unknown as string);
      const eventName = event.event_name as string;
      const location  = event.event_location as string | null;

      switch (type) {

        case 'nudge-24h': {
          // Send 24h soft nudge
          const message = buildNudgeMessage(
            callName(sub.name, sub.title, ''),
            eventName,
            eventDt,
            location,
            '24h',
          );
          await sendWhatsAppMessage(sub.phone, message);

          // Mark nudge sent
          await db
            .update(events)
            .set({ nudge_sent_24h_at: new Date() })
            .where(eq(events.id, eventId));

          // Schedule 6h follow-up in case of no response
          const msUntilEvent = eventDt.getTime() - Date.now();
          const nudge6hDelay = msUntilEvent - 6 * 60 * 60 * 1000;

          if (nudge6hDelay > 0) {
            await eventTriggerQueue.add(
              'nudge-6h',
              { eventId, subscriberId, type: 'nudge-6h' } satisfies EventJobData,
              {
                delay: nudge6hDelay,
                jobId: `nudge-6h-${eventId}`,
              },
            );
          }

          console.log(`[EventTrigger] 24h nudge sent for event ${eventId}`);
          break;
        }

        case 'nudge-6h': {
          // Only send if subscriber has NOT already responded to the 24h nudge
          if (event.nudge_sent_24h_at && event.status === 'pending_confirmation') {
            // 24h nudge was sent but subscriber didn't respond — send 6h nudge
            const message = buildNudgeMessage(
              callName(sub.name, sub.title, ''),
              eventName,
              eventDt,
              location,
              '6h',
            );
            await sendWhatsAppMessage(sub.phone, message);

            await db
              .update(events)
              .set({ nudge_sent_6h_at: new Date() })
              .where(eq(events.id, eventId));

            console.log(`[EventTrigger] 6h nudge sent for event ${eventId}`);
          } else {
            console.log(`[EventTrigger] 6h nudge skipped — event ${eventId} already handled`);
          }
          // NEVER send a third message — no further jobs scheduled
          break;
        }

        case 'checkin-30day': {
          // Far-future event: check in 30 days before
          // Update status back to pending_confirmation and schedule normal 24h nudge
          await db
            .update(events)
            .set({ status: 'pending_confirmation' })
            .where(eq(events.id, eventId));

          await scheduleEventTrigger(eventId, subscriberId, eventDt);

          console.log(`[EventTrigger] 30-day check-in fired for event ${eventId} — nudge cascade rescheduled`);
          break;
        }
      }
    },
    { connection, concurrency: 20 },
  );

  worker.on('completed', job => {
    console.log(`[EventTrigger] Job ${job.id} (${job.data.type}) completed`);
  });

  worker.on('failed', (job, err) => {
    console.error(`[EventTrigger] Job ${job?.id} failed:`, err.message);
  });

  console.log('[EventTrigger] Worker registered');
}

// ─── SUBSCRIBER RESPONSE HANDLER ─────────────────────────────
// Called by tools.ts when subscriber replies YES or NO to a nudge.

export async function handleEventResponse(
  eventId:  string,
  response: 'yes' | 'no',
): Promise<{ proceed: boolean; eventName: string; eventDatetime: Date; effectiveDestination: string | null }> {

  const [event] = await db
    .select({
      event_name:            events.event_name,
      event_datetime:        events.event_datetime,
      effective_destination: events.effective_destination,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);

  if (!event) {
    return { proceed: false, eventName: '', eventDatetime: new Date(), effectiveDestination: null };
  }

  if (response === 'yes') {
    // Mark confirmed — booking flow will create the booking and set booking_id
    await db
      .update(events)
      .set({
        status:               'confirmed',
        customer_confirmed_at: new Date(),
      })
      .where(eq(events.id, eventId));

    // Cancel any remaining nudge jobs
    await cancelEventTrigger(eventId);

  } else {
    // Subscriber declined
    await db
      .update(events)
      .set({ status: 'declined' })
      .where(eq(events.id, eventId));

    await cancelEventTrigger(eventId);
  }

  return {
    proceed:              response === 'yes',
    eventName:            event.event_name as string,
    eventDatetime:        new Date(event.event_datetime as unknown as string),
    effectiveDestination: event.effective_destination as string | null,
  };
}

// ─── MARK EVENT EXPIRED ──────────────────────────────────────
// Called when event time has passed with no subscriber response.

export async function expireUnrespondedEvents(): Promise<void> {
  const now = new Date();

  await db
    .update(events)
    .set({ status: 'expired' })
    .where(
      and(
        eq(events.status, 'pending_confirmation'),
        lte(events.event_datetime, now),
      ),
    );
}

// ─── NUDGE MESSAGE BUILDER ───────────────────────────────────

function buildNudgeMessage(
  subscriberName: string,
  eventName:      string,
  eventDt:        Date,
  location:       string | null,
  nudgeType:      '24h' | '6h',
): string {
  const name     = callName(subscriberName, undefined, 'Hi there');   // starts the sentence   // 'Mr Alishir' (AK, 11 Oct)
  const timeStr  = formatTime(eventDt);
  const loc      = location ? ` at ${location}` : '';

  if (nudgeType === '24h') {
    return `${name} — ${eventName} is tomorrow at ${timeStr}${loc}. Should I plan a ride?`;
  } else {
    return `Heads up — ${eventName} starts at ${timeStr}${loc}. Still need a ride?`;
  }
}

// ─── UTILITY ─────────────────────────────────────────────────

function firstName(fullName: string): string {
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
