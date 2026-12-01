// ============================================================
// GOZY — WEBSITE CHECKOUT · the plan job
// File: apps/api/src/web/jobs.ts
//
// Runs every 10 minutes (database poll, not a Redis job — same reasoning
// as push/notifier.ts: a poll cannot be evicted and survives restarts).
//
// ONE thing only: apply queued plans (option B). A member who bought while
// their current plan was still running has a checkout_sessions row with
// status = 'verified' and applied_at = null; on its valid_from date the
// plan is put on the subscriber (rides, km, dates, status active).
//
// It deliberately does NOT lapse expired plans: today's members were set up
// by hand and the WhatsApp flow does not yet read package_expiry that way.
// Expiry handling is a separate, later decision with AK.
// ============================================================

import { and, eq, isNull, lte, sql } from 'drizzle-orm'
import { checkout_sessions, subscribers } from '@gozy/db/schema'
import { db } from './db'
import { loadPlans, dubaiToday, isoDate, prettyDate, lastDayOf } from './plans'
import { sendWhatsAppMessage } from '../whatsapp'
import { callName } from '../callName'   // title + first name (11 Oct)

const EVERY_MS = 10 * 60 * 1000
let running = false

export async function applyQueuedPlans(): Promise<number> {
  const today = dubaiToday()
  const due = await db.select().from(checkout_sessions).where(and(
    eq(checkout_sessions.status, 'verified'),
    isNull(checkout_sessions.applied_at),
    lte(checkout_sessions.valid_from, isoDate(today)),
  ))
  if (!due.length) return 0

  const plans = await loadPlans()
  let applied = 0
  for (const row of due) {
    if (!row.subscriber_id) continue
    const plan = plans[String(row.plan_key)]
    if (!plan) { console.error(`[web-job] session ${row.id}: plan "${row.plan_key}" is not active — not applied`); continue }
    const start = new Date(row.valid_from! + 'T00:00:00Z')
    const end = lastDayOf(start)   // B2.14: 30 days including the first day
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('gozy.ledger', '1', true)`)   // B1: this transaction writes its own token_ledger row
        // claim the row first: only one runner can flip applied_at
        const claimed = await tx.update(checkout_sessions).set({ applied_at: new Date() })
          .where(and(eq(checkout_sessions.id, row.id), isNull(checkout_sessions.applied_at))).returning({ id: checkout_sessions.id })
        if (!claimed.length) return
        const [sub] = await tx.select({ status: subscribers.status, rides_remaining: subscribers.rides_remaining }).from(subscribers).where(eq(subscribers.id, row.subscriber_id!))
        const leftBefore = Number(sub?.rides_remaining ?? 0) || 0
        await tx.update(subscribers).set({
          package_id: row.package_id,
          rides_remaining: String(plan.trips), km_remaining: plan.km,
          package_start: isoDate(start), package_expiry: isoDate(end),
          // a member ops suspended stays suspended; everyone else becomes active
          status: sub?.status === 'suspended' ? 'suspended' : 'active',
          checkout_session_id: row.id,
        }).where(eq(subscribers.id, row.subscriber_id!))
        // B1: token ledger row for the package credit (rides_remaining → tokens_remaining via trigger)
        await tx.execute(sql`
          insert into token_ledger (subscriber_id, delta, balance_after, reason, note, created_by)
          values (${row.subscriber_id}::uuid, ${Number(plan.trips) - Number(leftBefore)}, ${Number(plan.trips)}, 'package', ${`${plan.name} · queued session ${row.id}${leftBefore ? ` · ${leftBefore} left from the old package` : ''}`}, 'web-job')`)
        applied++
      })
      const [sub] = await db.select({ phone: subscribers.phone, name: subscribers.name, title: subscribers.title }).from(subscribers).where(eq(subscribers.id, row.subscriber_id))
      if (sub?.phone) {
        // Wording unchanged in B1 — the package-start message is redesigned with onboarding (B2).
        sendWhatsAppMessage(sub.phone, `Your new ${plan.name} plan starts today, ${callName(sub.name, sub.title)} 👋 ${plan.trips} tokens + ${plan.km.toLocaleString('en-US')} km, last day ${prettyDate(end)}. Go easy.`)
          .catch(err => console.error('[web-job] start message failed:', err?.message))
      }
    } catch (err: any) {
      console.error('[web-job] apply failed for session', row.id, err?.message)
    }
  }
  return applied
}

/**
 * B4: a renewal of an ENDED package waits for the start date picked on /welcome. If nobody picks one
 * within 24 hours of paying, it starts on the earliest day (the day after tomorrow); the member can
 * still move it on WhatsApp ("change my start date"). Ops is told.
 */
export async function startWaitingRenewals(): Promise<number> {
  const { applyRenewal } = await import('./routes')
  const { earliestStart } = await import('./plans')
  const { sendOpsAlert } = await import('../opsAlert')
  const due = await db.select().from(checkout_sessions).where(and(
    eq(checkout_sessions.kind, 'renew'), eq(checkout_sessions.status, 'paid'), isNull(checkout_sessions.start_chosen_at),
    lte(checkout_sessions.paid_at, new Date(Date.now() - 24 * 3600 * 1000)),
  ))
  let n = 0
  for (const row of due) {
    const from = earliestStart()
    const claimed = await db.update(checkout_sessions).set({ valid_from: isoDate(from), valid_until: isoDate(lastDayOf(from)), start_chosen_at: new Date() })
      .where(and(eq(checkout_sessions.id, row.id), eq(checkout_sessions.status, 'paid'), isNull(checkout_sessions.start_chosen_at))).returning({ id: checkout_sessions.id })
    if (!claimed.length) continue
    try {
      const r = await applyRenewal(row.id)
      if (r === 'applied') n++
      sendOpsAlert('Renewal started without a picked date', row.member_ref ?? row.id,
        `Paid ${row.paid_at?.toISOString().slice(0, 10)}, no start date picked on /welcome in 24 h → starts ${prettyDate(from)} (${r}). The member can move it on WhatsApp.`).catch(() => {})
    } catch (err: any) { console.error('[web-job] waiting renewal failed for session', row.id, err?.message) }
  }
  return n
}

/**
 * B4 review: a paid top-up / renewal whose apply step failed (restart, DB timeout) is tried again here,
 * 5 minutes after payment. Both steps are safe to run twice; ones that needed ops are not retried.
 */
export async function sweepPaid(): Promise<number> {
  const { applyTopup, applyRenewal } = await import('./routes')
  const rows = await db.select({ id: checkout_sessions.id, kind: checkout_sessions.kind }).from(checkout_sessions).where(and(
    eq(checkout_sessions.status, 'paid'), sql`${checkout_sessions.kind} in ('topup','renew')`, isNull(checkout_sessions.ops_alerted_at),
    lte(checkout_sessions.paid_at, new Date(Date.now() - 5 * 60 * 1000)),
  )).limit(50)
  let n = 0
  for (const r of rows) {
    try {
      const res = r.kind === 'topup' ? await applyTopup(r.id) : await applyRenewal(r.id)
      if (res === 'applied') { n++; console.warn(`[web-job] ${r.kind} session ${r.id} applied by the sweep`) }
    } catch (err: any) { console.error(`[web-job] sweep failed for ${r.kind} session ${r.id}:`, err?.message) }
  }
  return n
}

export function registerPlanJob(): void {
  const tick = async () => {
    if (running) return
    running = true
    try {
      const n = await applyQueuedPlans()
      if (n) console.log(`[web-job] applied ${n} queued plan(s)`)
      const sw = await sweepPaid()   // B4
      if (sw) console.log(`[web-job] applied ${sw} paid top-up/renewal(s) left behind`)
      const w = await startWaitingRenewals()   // B4
      if (w) console.log(`[web-job] started ${w} renewal(s) without a picked date`)
    } catch (err: any) {
      console.error('[web-job] tick failed:', err?.message)
    } finally { running = false }
  }
  setTimeout(tick, 30 * 1000).unref()          // first pass shortly after boot
  setInterval(tick, EVERY_MS).unref()
  console.log('   Plan job:    every 10 min (queued plans only)')
}
