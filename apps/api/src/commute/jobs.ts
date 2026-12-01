// ============================================================
// GOZY — COMMUTE JOBS   (B2, 31 Oct 2026)
// File: apps/api/src/commute/jobs.ts   (NEW)
//
// Every 10 minutes:
//   A6  main driver set (planner or ops) → the green card is sent again, now
//       with the driver box. No extra text. Only inside the 24-hour WhatsApp
//       window; otherwise it waits until the customer writes (templates come
//       at the end of the build).
//   A7  ONE reminder at 6 PM Dubai the day before the package starts, if
//       there is still no commute plan. Window closed → skipped (marked).
// B3 (1 Nov 2026), same 10-minute tick:
//   • Saturday 6 PM → the card for next week (week.ts runSaturdayCards)
//   • Sunday 6 PM → no reply = same plan, rides + green card (runSundayAuto)
//   • Mon–Fri safety net: a week with no rides line → rides from the plan (runWeekCatchup)
//   • package ending, 3 days before (reminders.ts)
// and every minute: the check-in cards + their reactions (checkin.ts).
// COMMUTE_JOBS=off disables all of them; COMMUTE_CHECKIN=off only the check-in cards.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { isWindowOpen } from '../window'
import { trace } from '../trace'
import { confirmedSpec, sendGreen, dubaiTodayYmd, addDaysYmd, COMMUTE_PLAN_KEY, loadState, missingPlaces } from './plan'
import { sendButtons, remember } from './send'
import { sendRichTemplate } from '../templates'   // 20 Nov: package_starts template for a quiet customer
import { callName } from '../callName'
import * as T from './texts'
import { runSaturdayCards, runSundayAuto, runWeekCatchup, currentWeekSpec } from './week'
import { checkinTick, reactionsTick } from './checkin'
import { runPackageEndingReminders } from './reminders'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }

/** A6 — green card again for a new main driver. */
export async function resendDriverCards(): Promise<number> {
  const subs = rowsOf(await db.execute(sql`
    select s.id, s.phone, s.main_driver_id, s.driver_card_sent_for, g.group_ref
      from subscribers s
      join schedule_groups g on g.subscriber_id = s.id and g.group_type = 'routine' and g.status = 'active'
     where s.main_driver_id is not null
       and s.main_driver_id is distinct from s.driver_card_sent_for
       and coalesce(s.phone, '') not like 'pending:%'
       and s.last_inbound_at > now() - interval '24 hours'          -- only open windows (no starving behind closed ones)
       and exists (select 1 from pending_schedules ps where ps.group_ref = g.group_ref and ps.status = 'confirmed' and ps.spec ? 'commute')
     order by s.last_inbound_at desc
     limit 50`))
  let sent = 0
  for (const s of subs) {
    try {
      if (!(await isWindowOpen(String(s.phone)))) continue          // wait for the window (template later)
      const spec = (await currentWeekSpec(String(s.group_ref))) ?? await confirmedSpec(String(s.group_ref))   // B3: this week's plan
      if (!spec) continue
      // claim: only one runner sends for this driver
      const claimed = rowsOf(await db.execute(sql`
        update subscribers set driver_card_sent_for = main_driver_id
         where id = ${s.id}::uuid and main_driver_id = ${s.main_driver_id}::uuid
           and main_driver_id is distinct from driver_card_sent_for
         returning id`))
      if (!claimed.length) continue
      try {
        await sendGreen(String(s.phone), String(s.id), spec, String(s.group_ref))
        await remember(String(s.phone), `[Green commute card sent again — the main driver is now set] ${s.group_ref}`, true)
        sent++
      } catch (e: any) {
        // give it back so the next run tries again
        await db.execute(sql`update subscribers set driver_card_sent_for = ${s.driver_card_sent_for ?? null}::uuid where id = ${s.id}::uuid`)
        throw e
      }
    } catch (e: any) {
      console.warn('[commute] driver card re-send failed:', e?.message)
      trace.event({ stage: 'net', name: 'commute_driver_card', ok: false, error: e?.message })
    }
  }
  return sent
}

/** A7 — 6 PM the day before the package starts, once, if still no plan. */
export async function sendStartReminders(now = Date.now()): Promise<number> {
  const dubaiHour = new Date(now + 4 * 3600_000).getUTCHours()
  if (dubaiHour < 18) return 0
  const tomorrow = addDaysYmd(dubaiTodayYmd(now), 1)
  const subs = rowsOf(await db.execute(sql`
    select s.id, s.phone, s.name, s.title from subscribers s join packages p on p.id = s.package_id
     where p.plan_key = ${COMMUTE_PLAN_KEY} and s.package_start = ${tomorrow}::date
       and s.status = 'active' and s.commute_welcome_at is not null and s.commute_reminder_sent_at is null
       and not exists (select 1 from schedule_groups g where g.subscriber_id = s.id and g.group_type = 'routine' and g.status = 'active'
            and (g.label = 'commute' or exists (select 1 from recurring_bookings rb where rb.group_ref = g.group_ref and rb.status = 'active'
            and lower(trim(rb.waypoints->0->>'tag')) in ('home','house','office','work') and lower(trim(rb.waypoints->-1->>'tag')) in ('home','house','office','work'))))
     limit 50`))
  let sent = 0
  for (const s of subs) {
    const claimed = rowsOf(await db.execute(sql`
      update subscribers set commute_reminder_sent_at = now() where id = ${s.id}::uuid and commute_reminder_sent_at is null returning id`))
    if (!claimed.length) continue
    try {
      if (!(await isWindowOpen(String(s.phone)))) {
        // AK 20 Nov: quiet for 24 hours → the same words as the approved template `package_starts` + [Set my commute].
        // Not approved yet / refused → nothing is sent, exactly as before.
        try {
          const who = callName(String(s.title ? `${s.title} ${s.name}` : s.name ?? ''))
          await sendRichTemplate(String(s.phone), 'package_starts', { values: [who], payloads: [T.BTN_SET] })
          await remember(String(s.phone), T.REMINDER(String(s.title ? `${s.title} ${s.name}` : s.name ?? '')))
          trace.event({ stage: 'net', name: 'commute_reminder', ok: true, payload: { how: 'template' } })
          sent++
        } catch (e: any) {
          trace.event({ stage: 'net', name: 'commute_reminder', ok: false, error: e?.message, payload: { skipped: 'window closed, template not sent' } })
        }
        continue
      }
      const st = await loadState(String(s.id))
      const text = T.REMINDER(String(s.title ? `${s.title} ${s.name}` : s.name ?? ''))
      // places still missing → the button asks for them first (same button)
      await sendButtons(String(s.phone), text, [{ id: T.BTN_SET, title: T.SET_TITLE }])
      await remember(String(s.phone), text + (st && missingPlaces(st).length ? ' (home/office still missing)' : ''))
      sent++
    } catch (e: any) {
      console.warn('[commute] reminder failed:', e?.message)
      trace.event({ stage: 'net', name: 'commute_reminder', ok: false, error: e?.message })
    }
  }
  return sent
}

let running = false
let runningMinute = false
/** One step never stops the others. */
async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
  try { await fn() } catch (e: any) { console.warn(`[commute] ${name} failed:`, e?.message); trace.event({ stage: 'net', name: `commute_job_${name}`, ok: false, error: e?.message }) }
}
export function registerCommuteJobs(): void {
  if ((process.env.COMMUTE_JOBS ?? 'on').toLowerCase() === 'off') { console.log('[commute] jobs off (COMMUTE_JOBS=off)'); return }
  const tick = async () => {
    if (running) return
    running = true
    try {
      await step('driver_cards', resendDriverCards)
      await step('start_reminder', () => sendStartReminders())
      await step('sunday_auto', () => runSundayAuto())          // before the Saturday card job: after Sunday 6 PM nothing is proposed any more
      await step('saturday_cards', () => runSaturdayCards())
      await step('week_catchup', () => runWeekCatchup())
      await step('package_ending', () => runPackageEndingReminders())
    } finally { running = false }
  }
  const minute = async () => {
    if (runningMinute) return
    runningMinute = true
    try {
      await step('cancel_holds', async () => { const { runCancelHolds } = await import('../planActions'); return runCancelHolds() })   // free cancel with Undo: the 5 minutes are over → the normal cancel
      await step('reactions', () => reactionsTick())
      await step('checkin_cards', () => checkinTick())
    } finally { runningMinute = false }
  }
  setInterval(() => { void tick() }, 10 * 60_000).unref?.()
  setTimeout(() => { void tick() }, 90_000).unref?.()
  if ((process.env.COMMUTE_CHECKIN ?? 'on').toLowerCase() !== 'off') {
    setInterval(() => { void minute() }, 60_000).unref?.()
  } else console.log('[commute] check-in cards off (COMMUTE_CHECKIN=off)')
  console.log('[commute] jobs on: driver card · start reminder · Saturday / Sunday weekly cycle · package ending (10 min) · check-in cards (1 min)')
}
