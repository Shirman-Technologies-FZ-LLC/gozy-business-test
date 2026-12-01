// ============================================================
// GOZY — ASSIGNMENT ENGINE (registration)
// File: apps/api/src/dispatch/assignment-jobs.ts   (NEW)
//
// Same shape as schedule-engine.ts. Call registerAssignmentEngine()
// once at startup in index.ts.
//
// SWITCHES (Build 28: default ON — only an explicit 'off' disables)
//   ASSIGNMENT_ENGINE=off     master. Nothing runs when off.
//   ASSIGNMENT_ADHOC=off      stops live offers for on-demand rides
//   ASSIGNMENT_SCHEDULED=off  stops the 17:00 confirmation gate
//   CONFIRM_PUSH              no longer registered here at all (Build 28):
//                             the notifier owns the 09:00 / 15:30 / 16:45
//                             confirm rings, so the engine never sends its own.
//
// Set one to 'off' and that behaviour stops on the next deploy. Set the
// master to 'off' and the system is exactly what it was before this file.
//
// Container runs UTC; Dubai is UTC+4 with no daylight saving. Every
// cron is pinned to tz:'UTC' so that setting TZ on the task definition
// one day cannot silently move the 17:00 gate to a different hour.
// ============================================================

import { Queue, Worker, Job } from 'bullmq'
import {
  runOfferTick,
  runConfirmDeadline,
  runClashScan,
  runUnscheduledDigest,
} from './assignment-engine'

const connection = {
  host: process.env.REDIS_HOST ?? 'localhost',
  port: parseInt(process.env.REDIS_PORT ?? '6379'),
}

export const assignmentQueue = new Queue('assignment-engine', { connection })

// The 10-second tick would otherwise leave ~8,600 finished job records
// in Redis every day. Redis runs volatile-lru here, so that memory
// matters — throw completed jobs away, keep a few failures.
const KEEP = { removeOnComplete: true, removeOnFail: 50 }
const UTC = 'UTC'

export function registerAssignmentEngine(): void {
  // Build 28: on unless explicitly switched off.
  if ((process.env.ASSIGNMENT_ENGINE ?? '').trim().toLowerCase() === 'off') {
    console.log('[Assignment] disabled — ASSIGNMENT_ENGINE=off')
    return
  }
  try {
    registerInner()
  } catch (e: any) {
    // Never let this crash server startup.
    console.error('[Assignment] registration failed (server continues):', e?.message)
  }
}

// A Redis hiccup at boot must not take the API down with an unhandled
// promise rejection — these adds are fire-and-forget by design.
function addJob(name: string, data: any, opts: any) {
  return assignmentQueue.add(name, data, opts)
    .catch((e: any) => console.error(`[Assignment] could not schedule ${name}:`, e?.message))
}

function registerInner(): void {
  // Every 10 seconds — react to drivers accepting or declining, time
  // out offers nobody answered, pick up trips a driver released. This
  // replaces per-offer delayed jobs entirely, so nothing in this
  // engine can be lost by Redis eviction.
  void addJob('offer-tick', {},
    { repeat: { every: 10_000 }, jobId: 'assignment-offer-tick', ...KEEP })

  // Build 28: the engine's own 09:00 confirm push and 15:00 nudge are NOT
  // registered. The notifier (push/notifier.ts) already rings 09:00 / 15:30 /
  // 16:45 Dubai plus the Build 26 same-day reminder; a second set of rings
  // from here would double them. Any repeat jobs left over from an earlier
  // deploy are removed so they cannot keep firing out of Redis.
  void assignmentQueue.removeRepeatable('confirm-push',  { pattern: '0 5 * * *',  tz: UTC }, 'assignment-confirm-push')
    .catch(() => undefined)
  void assignmentQueue.removeRepeatable('confirm-nudge', { pattern: '0 11 * * *', tz: UTC }, 'assignment-confirm-nudge')
    .catch(() => undefined)

  // THE GATE. 13:00 UTC = 17:00 Dubai. Runs every 10 minutes until
  // midnight Dubai rather than once, so that a trip created after the
  // deadline still gets gated, and a redeploy at exactly 17:00 cannot
  // make the whole night's gate silently not happen. Trips already
  // released have no driver and are skipped, so repeating is harmless.
  void addJob('confirm-deadline', {},
    { repeat: { pattern: '*/10 13-19 * * *', tz: UTC }, jobId: 'assignment-confirm-deadline', ...KEEP })

  // 22:30 UTC = 02:30 Dubai — double-booking scan across the horizon
  void addJob('clash-scan', {},
    { repeat: { pattern: '30 22 * * *', tz: UTC }, jobId: 'assignment-clash-scan', ...KEEP })

  // 17:00 UTC = 21:00 Dubai — evening "needs attention" digest
  void addJob('digest-evening', {},
    { repeat: { pattern: '0 17 * * *', tz: UTC }, jobId: 'assignment-digest-evening', ...KEEP })

  // 02:00 UTC = 06:00 Dubai — morning "needs attention" digest
  void addJob('digest-morning', {},
    { repeat: { pattern: '0 2 * * *', tz: UTC }, jobId: 'assignment-digest-morning', ...KEEP })

  const worker = new Worker(
    'assignment-engine',
    async (job: Job) => {
      switch (job.name) {
        case 'offer-tick':        await runOfferTick();          break
        // Build 28: 'confirm-push' / 'confirm-nudge' deliberately have no
        // case — the notifier rings, the engine does not.
        case 'confirm-deadline':  await runConfirmDeadline();    break
        case 'clash-scan':        await runClashScan();          break
        case 'digest-evening':    await runUnscheduledDigest();  break
        case 'digest-morning':    await runUnscheduledDigest();  break
      }
    },
    { connection, concurrency: 1 },   // serialize — never two ticks at once
  )

  worker.on('failed', (job, err) => {
    console.error(`[Assignment] job ${job?.name} failed:`, err?.message)
  })

  // BullMQ emits 'error' on connection loss; an unhandled 'error' event
  // would throw and kill the process.
  worker.on('error', (err: any) => {
    console.error('[Assignment] worker error:', err?.message)
  })

  console.log(
    '[Assignment] registered — tick 10s | confirm rings: notifier (not here) | ' +
    'GATE from 17:00 every 10 min | clash scan 02:30 | digests 21:00 + 06:00 (Dubai)   ' +
    `adhoc=${process.env.ASSIGNMENT_ADHOC ?? 'on'} ` +            // Build 28: default on
    `scheduled=${process.env.ASSIGNMENT_SCHEDULED ?? 'on'} ` +    // Build 28: default on
    `push=${process.env.CONFIRM_PUSH ?? 'off'} ` +
    `fcm=${process.env.FCM_SERVICE_ACCOUNT_JSON ? 'configured' : 'NOT configured'}`,
  )
}
