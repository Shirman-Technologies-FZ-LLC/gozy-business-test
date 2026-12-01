// ============================================================
// GOZY — SCHEDULE ENGINE (registration)
// File: apps/api/src/dispatch/schedule-engine.ts   (NEW)
//
// Registers the routine/schedule engine as BullMQ repeatable jobs,
// exactly like the Sunday scheduler cron. Call registerScheduleEngine()
// once at startup in index.ts, next to the other register* calls.
//
//   • generator  — nightly, fills the ledger to +14 days
//   • reconciler — every 5 minutes, self-heals + materializes + watchdog
//
// Stable jobIds prevent duplicate repeatable entries on redeploy.
// ============================================================

import { Queue, Worker, Job } from 'bullmq';
import { runGenerator } from './schedule-generator';
import { runReconciler } from './schedule-reconciler';
import { runNightlyReminder, runSundayCard } from './schedule-notify';

const connection = {
  host: process.env.REDIS_HOST ?? 'localhost',
  port: parseInt(process.env.REDIS_PORT ?? '6379'),
};

export const scheduleEngineQueue = new Queue('schedule-engine', { connection });

export function registerScheduleEngine(): void {
  // ROLLOUT: the engine is ON by default, so a normal git push activates it.
  // EMERGENCY KILL-SWITCH: set SCHEDULE_ENGINE=off in the environment to
  // disable it instantly (no code change needed). Safe to enable now because
  // no routines exist yet — the crons simply run and find nothing until a
  // customer sets one up.
  if (process.env.SCHEDULE_ENGINE === 'off') {
    console.log('[ScheduleEngine] disabled via SCHEDULE_ENGINE=off');
    return;
  }
  try {
    registerScheduleEngineInner();
  } catch (e: any) {
    // Never let engine registration crash server startup.
    console.error('[ScheduleEngine] registration failed (server continues):', e?.message);
  }
}

function registerScheduleEngineInner(): void {
  // Nightly generator — 22:00 UTC (02:00 Dubai), a quiet hour.
  scheduleEngineQueue.add(
    'generate',
    {},
    { repeat: { pattern: '0 22 * * *' }, jobId: 'schedule-generate-cron' },
  );

  // Reconciler — every 5 minutes.
  scheduleEngineQueue.add(
    'reconcile',
    {},
    { repeat: { pattern: '*/5 * * * *' }, jobId: 'schedule-reconcile-cron' },
  );

  // 8pm Dubai (16:00 UTC) — light "tomorrow's routine" text.
  scheduleEngineQueue.add(
    'nightly-reminder',
    {},
    { repeat: { pattern: '0 16 * * *' }, jobId: 'schedule-nightly-cron' },
  );

  // Sunday 6pm Dubai (14:00 UTC Sun) — green weekly routine card (edit window).
  scheduleEngineQueue.add(
    'sunday-card',
    {},
    { repeat: { pattern: '0 14 * * 0' }, jobId: 'schedule-sunday-cron' },
  );

  const worker = new Worker(
    'schedule-engine',
    async (job: Job) => {
      if (job.name === 'generate') {
        await runGenerator(14);
      } else if (job.name === 'reconcile') {
        await runReconciler();
      } else if (job.name === 'nightly-reminder') {
        await runNightlyReminder();
      } else if (job.name === 'sunday-card') {
        await runSundayCard();
      }
    },
    { connection, concurrency: 1 }, // serialize — never two ticks at once
  );

  worker.on('failed', (job, err) => {
    console.error(`[ScheduleEngine] Job ${job?.name} failed:`, err?.message);
  });

  console.log('[ScheduleEngine] Registered — generator nightly (02:00 Dubai), reconciler every 5 min');
}
