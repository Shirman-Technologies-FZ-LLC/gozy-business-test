// ============================================================
// GOZY — COMMUTE REMINDERS   (B3 step 6, texts from 28 Oct 2026)
// File: apps/api/src/commute/reminders.ts   (NEW)
//
//   1. Package ending — 3 days before the last day (from 10 AM Dubai), once per
//      package, unless a paid renewal is already waiting. [Manage subscription]
//   2. Tokens running short — after a WEEKEND ride (Sat / Sun / public holiday),
//      when the tokens left are 2 or more short of the commute rides until the
//      package's last day. Once per package. [Top up tokens]
// Never blocks a ride. Inside the WhatsApp 24-hour window only (templates later).
// "Once per package" = plan_low_warnings (key: package expiry), like lowBalance.ts.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { isWindowOpen } from '../window'
import { callName } from '../callName'
import { sendTopUp, tokenLabel, RENEW_URL } from '../tokens'
import { trace } from '../trace'
import { remember } from './send'
import { addDaysYmd, COMMUTE_PLAN_KEY } from './plan'
import { dubaiNow, dowOf, holidaysBetween } from './week'
import { sendRichTemplate, richTemplateUsable } from '../templates'   // 20 Nov: the same reminders as templates for a quiet customer
import * as T from './texts'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
const norm = (p: string) => String(p || '').replace(/\D/g, '')

async function claim(subscriberId: string, expiry: string, kind: string): Promise<boolean> {
  return rowsOf(await db.execute(sql`
    insert into plan_low_warnings (subscriber_id, package_expiry, kind) values (${subscriberId}::uuid, ${expiry}::date, ${kind})
    on conflict do nothing returning kind`)).length > 0
}
async function unclaim(subscriberId: string, expiry: string, kind: string): Promise<void> {
  try { await db.execute(sql`delete from plan_low_warnings where subscriber_id = ${subscriberId}::uuid and package_expiry = ${expiry}::date and kind = ${kind}`) } catch { /* ignore */ }
}

// ── 1. package ending ────────────────────────────────────────
export async function runPackageEndingReminders(now = Date.now()): Promise<number> {
  const t = dubaiNow(now)
  if (t.hour < 10) return 0
  const rows = rowsOf(await db.execute(sql`
    select s.id, s.phone, s.name, s.title, to_char(s.package_expiry, 'YYYY-MM-DD') as exp, p.name as pkg
      from subscribers s join packages p on p.id = s.package_id
     where p.plan_key = ${COMMUTE_PLAN_KEY} and s.status = 'active'
       and s.package_expiry between ${t.ymd}::date and ${addDaysYmd(t.ymd, 3)}::date
       and coalesce(s.phone, '') not like 'pending:%'
       and (s.last_inbound_at > now() - interval '24 hours' or ${richTemplateUsable('package_ending')}::boolean)   -- quiet customers: only while the template can be sent
       and not exists (select 1 from plan_low_warnings w where w.subscriber_id = s.id and w.package_expiry = s.package_expiry and w.kind = 'package_ending')
     limit 50`))
  let sent = 0
  for (const s of rows) {
    try {
      // already renewed (a paid package waiting) → nothing to remind
      let renewed = false
      try {
        renewed = rowsOf(await db.execute(sql`select 1 from checkout_sessions where subscriber_id = ${s.id}::uuid and status = 'verified'
          and valid_until > ${s.exp}::date limit 1`)).length > 0
      } catch { /* no table → remind */ }
      if (renewed) continue
      const phone = norm(s.phone)
      // AK 20 Nov: quiet for 24 hours → the same words as the approved template `package_ending` (its button: Manage subscription).
      // Not approved yet / refused → nothing is sent (as before); it is tried again later.
      const open = await isWindowOpen(phone)
      if (!open && !richTemplateUsable('package_ending')) continue
      if (!(await claim(String(s.id), String(s.exp), 'package_ending'))) continue
      const text = T.PACKAGE_ENDING(callName(s.name, s.title), String(s.exp))
      try {
        if (open) {
          const { sendCtaUrl } = await import('../tripChat/send')
          await sendCtaUrl(phone, text, { title: T.MANAGE_TITLE, url: RENEW_URL })   // B4: renew = gozy ID on /start
        } else await sendRichTemplate(phone, 'package_ending', { values: [callName(s.name, s.title), T.packageEndDate(String(s.exp))] })
      } catch (e) { await unclaim(String(s.id), String(s.exp), 'package_ending'); throw e }
      await remember(phone, text)
      sent++
    } catch (e: any) {
      console.warn('[reminders] package ending failed:', e?.message)
      trace.event({ stage: 'net', name: 'commute_package_ending', ok: false, error: e?.message })
    }
  }
  return sent
}

// ── 2. tokens short (after a weekend ride) ───────────────────
const stopsTokens = (wp: any): number => {
  const w = Array.isArray(wp) ? wp : (typeof wp === 'string' ? JSON.parse(wp) : [])
  return 1 + 0.5 * w.filter((x: any) => String(x?.type ?? '').toLowerCase() === 'stop').length
}

/** Tokens the commute plan still needs from tomorrow to the package's last day. null = no commute plan. */
export async function commuteTokensNeeded(subscriberId: string, todayYmd: string, lastYmd: string): Promise<number | null> {
  const g = rowsOf(await db.execute(sql`
    select group_ref, to_char(start_date, 'YYYY-MM-DD') as sd, to_char(rides_through, 'YYYY-MM-DD') as rt from schedule_groups
     where subscriber_id = ${subscriberId}::uuid and group_type = 'routine' and status = 'active' and label = 'commute' limit 1`))[0]
  if (!g) return null
  const from = addDaysYmd(todayYmd, 1)
  if (from > lastYmd) return 0
  // rides that exist (this week / next week)
  const occ = rowsOf(await db.execute(sql`
    select to_char(pickup_at at time zone 'Asia/Dubai', 'YYYY-MM-DD') as d, waypoints from schedule_occurrences
     where group_ref = ${g.group_ref} and status in ('pending','materializing','booked','notified_1h','notified_15m')
       and (pickup_at at time zone 'Asia/Dubai')::date between ${from}::date and ${lastYmd}::date`))
  let need = occ.reduce((a: number, r: any) => a + stopsTokens(r.waypoints), 0)
  // the weeks after: the plan's templates
  const after = g.rt && g.rt >= from ? addDaysYmd(String(g.rt), 1) : from
  if (after <= lastYmd) {
    const tpl = rowsOf(await db.execute(sql`
      select day_of_week, waypoints, to_char(valid_from, 'YYYY-MM-DD') as vf, to_char(valid_to, 'YYYY-MM-DD') as vt
        from recurring_bookings where group_ref = ${g.group_ref} and status = 'active'`))
    const hol = await holidaysBetween(after, lastYmd)
    for (let d = after; d <= lastYmd; d = addDaysYmd(d, 1)) {
      const dow = dowOf(d)
      if (dow === 0 || dow === 6 || hol.has(d) || (g.sd && d < g.sd)) continue
      for (const r of tpl) {
        if (Number(r.day_of_week) !== dow) continue
        if ((r.vf && d < r.vf) || (r.vt && d > r.vt)) continue
        need += stopsTokens(r.waypoints)
      }
    }
  }
  return need
}

/** After a completed ride: a weekend ride of a Commute Flex member → is the month still covered? Never throws. */
export async function maybeTokensShort(subscriberId: string, rideAt: Date): Promise<void> {
  try {
    const day = new Date(rideAt.getTime() + 4 * 3600_000).toISOString().slice(0, 10)
    const dow = dowOf(day)
    if (dow !== 0 && dow !== 6 && !(await holidaysBetween(day, day)).has(day)) return
    const s = rowsOf(await db.execute(sql`
      select s.id, s.phone, s.name, s.title, coalesce(s.tokens_remaining, s.rides_remaining, 0) as tokens, coalesce(s.km_remaining, 0) as km,
             to_char(s.package_expiry, 'YYYY-MM-DD') as exp, p.plan_key
        from subscribers s left join packages p on p.id = s.package_id where s.id = ${subscriberId}::uuid limit 1`))[0]
    if (!s || s.plan_key !== COMMUTE_PLAN_KEY || !s.exp || !s.phone) return
    const need = await commuteTokensNeeded(subscriberId, dubaiNow().ymd, String(s.exp))
    if (need == null) return
    const left = Number(s.tokens ?? 0)
    if (need - left < 2) return
    // the low-balance warning just went out for this ride → one message is enough
    const justWarned = rowsOf(await db.execute(sql`select 1 from plan_low_warnings where subscriber_id = ${subscriberId}::uuid
      and kind like 'tokens_%' and created_at > now() - interval '2 minutes' limit 1`)).length > 0
    if (justWarned) return
    const phone = norm(s.phone)
    // AK 20 Nov: quiet for 24 hours → the same words as the approved template `tokens_short` (its button: Top up tokens)
    const open = await isWindowOpen(phone)
    if (!open && !richTemplateUsable('tokens_short')) return
    if (!(await claim(subscriberId, String(s.exp), 'commute_short'))) return
    const balance = `${tokenLabel(left)} + ${Math.max(0, Math.round(Number(s.km)))} km`
    const text = T.TOKENS_SHORT(callName(s.name, s.title), balance)
    try {
      if (open) await sendTopUp(phone, text)
      else await sendRichTemplate(phone, 'tokens_short', { values: [callName(s.name, s.title), balance] })
    } catch (e) { await unclaim(subscriberId, String(s.exp), 'commute_short'); throw e }
    await remember(phone, text)
    trace.event({ stage: 'net', name: 'commute_tokens_short', ok: true, payload: { subscriberId, need, left } })
  } catch (e: any) { console.warn('[reminders] tokens short check failed (ride unaffected):', e?.message) }
}

/** ride-complete hook: commute ride → reaction + next check-in card; other ride → tokens check. Never throws. */
export async function afterRideComplete(bookingId: string): Promise<void> {
  try {
    const b = rowsOf(await db.execute(sql`
      select b.subscriber_id, b.scheduled_for, g.label from bookings b left join schedule_groups g on g.group_ref = b.group_ref
       where b.id = ${bookingId}::uuid limit 1`))[0]
    if (!b?.subscriber_id) return
    if (b.label === 'commute') {
      const { commuteNudge } = await import('./checkin')
      await commuteNudge(String(b.subscriber_id))
    } else {
      await maybeTokensShort(String(b.subscriber_id), new Date(b.scheduled_for))
    }
  } catch (e: any) { console.warn('[reminders] after-ride step failed:', e?.message) }
}
