// ============================================================
// GOZY — COMMUTE TAPS   (B2, 31 Oct 2026)
// File: apps/api/src/commute/buttons.ts   (NEW)
//
//   cm_set / cm_later                     welcome + reminder buttons
//   cm_ok:<pending> / cm_edit:<pending>   yellow card
//   cm_lt:<pending>                       yellow card [🕒 Later] (AK 19 Nov: nothing changes, the card stays)
//   cm_et|cm_ed|cm_es|cm_ep:<pending>     edit list (times / days / stop / places)
//   cm_t:<pending>:<w|h>:<HHMM>           pickup-times list
// Routed from index.ts like the other card buttons. Writes happen ONLY here,
// after a tap (✅ Confirm creates the plan). Never throws to the webhook.
// ============================================================

import { db } from '@gozy/db'
import { sql, eq } from 'drizzle-orm'
import { subscribers } from '@gozy/db/schema'
import { createRoutine } from '../dispatch/schedule-create'
import { cancelScheduleGroup } from '../routineButtons'
import { ensureDriverTeam } from '../dispatch/commutePlanner'
import { checkPlanAllows } from '../tools'
import { sendTopUp } from '../tokens'
import { forgetCancelQuote } from '../cancelQuoteMemory'
import { trace } from '../trace'
import {
  loadState, missingPlaces, loadOwnPending, planStart, sendYellow, sendTimesList, sendGreen, withTimes, planSummary,
  type CommuteMeta,
} from './plan'
import { openSlots, BUSY_CHECK, firstWeekDates, timeRows, nearestSlot, toMin, ampm } from './slots'
import { say, remember, sendText } from './send'
import * as T from './texts'
import { confirmWeekCard, firstWeekEnd, blockStart, weekTokens } from './week'

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
const norm = (p: string) => String(p || '').replace(/\D/g, '')

export interface CommuteTap { kind: 'set' | 'later' | 'ok' | 'edit' | 'lt' | 'et' | 'ed' | 'es' | 'ep' | 't'; pendingId?: string; leg?: 'w' | 'h'; time?: string }

export function extractCommuteTap(message: any): CommuteTap | null {
  const id: string = message?.interactive?.button_reply?.id ?? message?.interactive?.list_reply?.id ?? message?.button?.payload ?? ''
  if (!id || !id.startsWith('cm_')) return null
  if (id === T.BTN_SET) return { kind: 'set' }
  if (id === T.BTN_LATER) return { kind: 'later' }
  const t = /^cm_t:([0-9a-f-]{36}):(w|h):(\d{4})$/i.exec(id)
  if (t) return { kind: 't', pendingId: t[1], leg: t[2] as 'w' | 'h', time: `${t[3].slice(0, 2)}:${t[3].slice(2)}` }
  const m = /^cm_(ok|edit|lt|et|ed|es|ep):([0-9a-f-]{36})$/i.exec(id)
  if (m) return { kind: m[1] as CommuteTap['kind'], pendingId: m[2] }
  return null
}

async function subscriberIdByPhone(phone: string): Promise<string | null> {
  const p = norm(phone)
  const r = rowsOf(await db.execute(sql`select id from subscribers where phone = ${p} or phone = ${'+' + p} limit 1`))[0]
  return r?.id ? String(r.id) : null
}

export async function handleCommuteTap(from: string, tap: CommuteTap): Promise<void> {
  forgetCancelQuote(from)
  try {
    await route(from, tap)
    trace.event({ stage: 'net', name: `commute_${tap.kind}`, ok: true, payload: { pending: tap.pendingId } })
  } catch (e: any) {
    console.error(`[commute] tap ${tap.kind} failed:`, e?.message)
    trace.event({ stage: 'net', name: `commute_${tap.kind}`, ok: false, error: e?.message })
    try { await sendText(from, 'Something went wrong on our side. Mind trying once more? 🙏') } catch { /* ignore */ }
  }
}

async function route(from: string, tap: CommuteTap): Promise<void> {
  if (tap.kind === 'set' || tap.kind === 'later') {
    const sid = await subscriberIdByPhone(from)
    const st = sid ? await loadState(sid) : null
    if (st?.planRef) { await say(from, T.ALREADY_SET); return }          // B2.13: an old button after the plan is set
    if (tap.kind === 'later') { await say(from, T.LATER_REPLY); return }
    const missing = st ? missingPlaces(st) : []
    await say(from, missing.length ? T.placesAsk(missing) : T.SETUP_TIMES_ASK)   // T9: one place at a time
    return
  }

  const pend = await loadOwnPending(from, tap.pendingId!)
  if (!pend) { await say(from, T.EXPIRED); return }
  if (pend.status !== 'awaiting_confirmation') {
    // an older card: say so once, never act on it
    if (pend.spec?.week && (pend.status === 'confirmed' || pend.status === 'expired')) await say(from, T.WEEK_ALREADY_SET)   // B3: a weekly card after Confirm / Sunday 6 PM
    else if (pend.status === 'confirmed') await say(from, T.ALREADY_SET)
    else await say(from, 'That card was replaced by a newer one — please use the latest card 👇')
    return
  }
  const meta: CommuteMeta = pend.spec.commute

  switch (tap.kind) {
    case 'lt': {
      // [🕒 Later] — nothing is changed: the card stays open and can still be confirmed (AK, 19 Nov).
      let text = T.CARD_LATER_FIRST
      if (pend.spec?.week) {
        // The card for next week was sent between Saturday 6 PM and Sunday 6 PM (the Saturday card, or a change made then):
        // it must be confirmed by Sunday 6 PM → that reply. Any other week card is a change card → "stays the same until you confirm".
        let saturday = false
        try {
          const r = rowsOf(await db.execute(sql`select created_at from pending_schedules where id = ${pend.id}::uuid`))[0]
          const at = r?.created_at ? new Date(r.created_at).getTime() : NaN
          if (Number.isFinite(at)) {
            const d = new Date(at + 4 * 3600_000), dow = d.getUTCDay(), h = d.getUTCHours()   // Dubai
            saturday = (dow === 6 && h >= 18) || (dow === 0 && h < 18)
          }
        } catch (e: any) { console.warn('[commute] later: card time not read:', e?.message) }
        text = saturday ? T.CARD_LATER_SAT : T.CARD_LATER_CHANGE
      }
      await say(from, text)
      return
    }
    case 'edit': await say(from, T.EDIT_WRITE); return   // T9: no list — the customer writes the change (old list taps below still work)
    case 'ed': await say(from, T.DAYS_ASK); return
    case 'es': await say(from, T.STOP_ASK); return
    case 'ep': await say(from, T.PLACE_ASK); return
    case 'et': {
      const pin = { slots: meta.slots, openW: meta.open?.w ?? meta.slots, openH: meta.open?.h ?? meta.slots,
        workStart: meta.workStart, workFinish: meta.workFinish, travelMin: meta.travelMin, earlyMin: meta.earlyMin }
      await sendTimesList(from, pend.id, pend.spec, timeRows(pin, meta.w.time, meta.h.time,
        { w: meta.w.alts, h: meta.h.alts }, { w: meta.w.days.length > 0, h: meta.h.days.length > 0 }))
      return
    }
    case 't': {
      const w = tap.leg === 'w' ? tap.time! : meta.w.time
      const h = tap.leg === 'h' ? tap.time! : meta.h.time
      if (!meta.slots.includes(tap.time!) || toMin(h) <= toMin(w)) {
        await say(from, 'That time doesn’t fit with your other ride — please pick another one 🙂')
        return
      }
      const r = await sendYellow(from, pend.subscriber_id, withTimes(pend.spec, w, h))
      if (!r.ok) await sendText(from, 'Sorry, I couldn’t update the card just now. Your last card still works — please try once more 🙏')
      return
    }
    case 'ok': await confirm(from, pend); return
  }
}

/** ✅ Confirm: plan gate → slot still open → claim → create the plan → driver team → green card. */
async function confirm(from: string, pend: { id: string; subscriber_id: string; spec: any }): Promise<void> {
  if (pend.spec?.week) { await confirmWeekCard(from, pend); return }     // B3: next week's card (Saturday / a change)
  const sid = pend.subscriber_id
  const st = await loadState(sid)
  if (!st) return
  if (st.planRef) { await say(from, T.ALREADY_SET); return }

  // PLAN GATE — same as every card (checked before the claim, so the card stays alive for a retry)
  try {
    const [rSub] = await db.select().from(subscribers).where(eq(subscribers.id, sid))
    const block = rSub ? await checkPlanAllows(rSub, 1.0) : null
    if (block) {
      try { if (block.button) await sendTopUp(from, block.message); else await sendText(from, block.message) } catch { /* ignore */ }
      return
    }
  } catch (e: any) { console.warn('[commute] plan check failed (allowing):', e?.message) }

  // the start date may have moved since the card was sent (A5) — the plan starts with the package
  let spec = { ...pend.spec, startYMD: planStart(st.sub) }
  // SLOT RACE — someone may have taken the last car since the card was sent
  const meta: CommuteMeta = spec.commute
  // the slot re-check knows the home ↔ office rides only; a T12 plan written as rides skips it (the planner alerts ops)
  if (BUSY_CHECK && meta.open && !meta.w.from && !meta.h.from && !Object.keys(meta.more ?? {}).length) {   // D8: off (cards made before the change carry an old busy list)
    const now = await openSlots({
      subscriberId: sid, slots: meta.slots, dates: firstWeekDates(spec.startYMD, spec.daysOfWeek ?? []),
      homeCluster: st.home?.cluster_id ?? null, officeCluster: st.office?.cluster_id ?? null,
      team: { main: st.sub.main_driver_id ?? null, backup1: st.sub.backup_driver_2_id ?? null, backup2: st.sub.backup_driver_3_id ?? null },
    })
    if (now) {
      // an empty list = no driver fits ANY slot (no signal) → every slot counts, exactly like the card did
      const nowW = now.w.length ? now.w : meta.slots, nowH = now.h.length ? now.h : meta.slots
      const wOk = !meta.w.days.length || nowW.includes(meta.w.time)
      const hOk = !meta.h.days.length || nowH.includes(meta.h.time)
      if (!wOk || !hOk) {
        const w = wOk ? meta.w.time : (nearestSlot(meta.w.time, nowW.filter(s => toMin(s) < toMin(meta.h.time)), 'w') ?? meta.w.time)
        const h = hOk ? meta.h.time : (nearestSlot(meta.h.time, nowH.filter(s => toMin(s) > toMin(w)), 'h') ?? meta.h.time)
        // only re-send when there IS another time; otherwise go on with the customer's choice (never a loop)
        if (w !== meta.w.time || h !== meta.h.time) {
          const fresh = withTimes({ ...spec, commute: { ...meta, open: now } }, w, h)
          const r = await sendYellow(from, sid, fresh, T.TAKEN(ampm(!wOk ? meta.w.time : meta.h.time)))
          if (!r.ok) await sendText(from, 'Sorry, that time just filled up and I couldn’t send a new card. Please tap Confirm once more 🙏')
          return
        }
      }
    }
  }

  // claim atomically (a double tap can't create two plans)
  const claimed = rowsOf(await db.execute(sql`
    update pending_schedules set status = 'confirmed', spec = ${JSON.stringify(spec)}::jsonb
     where id = ${pend.id}::uuid and status = 'awaiting_confirmation' returning id`))   // the plan as created (start date included) — the driver re-send reads it
  if (!claimed.length) { await say(from, 'That card was replaced by a newer one — please use the latest card 👇'); return }

  let groupRef: string
  try {
    groupRef = (await createRoutine({
      subscriberId: sid, daysOfWeek: spec.daysOfWeek ?? [], startYMD: spec.startYMD, label: 'commute',
      ridesThrough: firstWeekEnd(spec.startYMD),          // B3: rides for the FIRST week only; next weeks come with the Saturday card
      legs: spec.legs.map((l: any) => ({ timeHHMM: l.timeHHMM, waypoints: l.waypoints, daysOfWeek: l.daysOfWeek })),
    })).groupRef
  } catch (e: any) {
    console.error('[commute] create failed:', e?.message)
    await db.execute(sql`update pending_schedules set status = 'awaiting_confirmation' where id = ${pend.id}::uuid`)
    await sendText(from, 'Something went wrong setting that up. Mind tapping Confirm once more? 🙏')
    return
  }
  // created — from here nothing resets the pending row
  try { await db.execute(sql`update pending_schedules set group_ref = ${groupRef} where id = ${pend.id}::uuid`) } catch { /* best effort */ }

  // never two weekly plans: if another one appeared at the same moment (two taps on two servers), ours is undone
  try {
    const plans = rowsOf(await db.execute(sql`
      select g.group_ref from schedule_groups g where g.subscriber_id = ${sid}::uuid and g.group_type = 'routine' and g.status = 'active'
         and (g.label = 'commute' or exists (select 1 from recurring_bookings rb where rb.group_ref = g.group_ref and rb.status = 'active'
            and lower(trim(rb.waypoints->0->>'tag')) in ('home','house','office','work') and lower(trim(rb.waypoints->-1->>'tag')) in ('home','house','office','work'))) order by g.created_at`))
    if (plans.length > 1 && plans[0].group_ref !== groupRef) {
      await cancelScheduleGroup(groupRef)
      await say(from, T.ALREADY_SET)
      return
    }
  } catch (e: any) { console.warn('[commute] duplicate plan check failed:', e?.message) }
  // B3: the first week is confirmed (its row stops the Saturday / Sunday jobs for that week)
  try {
    await db.execute(sql`
      insert into commute_weeks (subscriber_id, group_ref, week_start, status, rows, tokens_needed, confirmed_at, confirmed_by, pending_id)
      values (${sid}::uuid, ${groupRef}, ${blockStart(spec.startYMD)}::date, 'confirmed', ${JSON.stringify(spec)}::jsonb, ${weekTokens(spec)}, now(), 'customer', ${pend.id}::uuid)
      on conflict (subscriber_id, week_start) do update set group_ref = excluded.group_ref, status = 'confirmed', rows = excluded.rows,
        tokens_needed = excluded.tokens_needed, confirmed_at = now(), confirmed_by = 'customer', pending_id = excluded.pending_id, updated_at = now()`)
  } catch (e: any) { console.warn('[commute] first week row not written:', e?.message) }

  // main + 2 backups now (P2.5), so the green card can already show the main driver.
  // The card's driver is marked BEFORE the send, so the 10-min job never sends a second card meanwhile.
  try { await ensureDriverTeam(sid) } catch (e: any) { console.warn('[commute] driver team not set yet (planner will):', e?.message) }
  const mainNow = rowsOf(await db.execute(sql`
    update subscribers set driver_card_sent_for = main_driver_id where id = ${sid}::uuid returning main_driver_id`))[0]?.main_driver_id ?? null

  // the tip only under the FIRST green card
  const tipRow = rowsOf(await db.execute(sql`
    update subscribers set commute_tip_sent_at = now() where id = ${sid}::uuid and commute_tip_sent_at is null returning id`))
  const caption = tipRow.length ? `${T.GREEN_BODY}\n${T.TIP}` : T.GREEN_BODY   // 4th line, no empty line (AK, 19 Nov)
  try {
    const { driverId } = await sendGreen(from, sid, spec, groupRef, caption)
    // the card could not show the driver (panel failed) → let the job send it again with him
    if (mainNow && !driverId) await db.execute(sql`update subscribers set driver_card_sent_for = null where id = ${sid}::uuid and driver_card_sent_for = ${mainNow}::uuid`)
  } catch (e: any) {
    if (mainNow) { try { await db.execute(sql`update subscribers set driver_card_sent_for = null where id = ${sid}::uuid and driver_card_sent_for = ${mainNow}::uuid`) } catch { /* ignore */ } }
    console.warn('[commute] green card failed, text instead:', e?.message)
    try { await sendText(from, `${caption}\nPlan number ${groupRef}.`) } catch { /* ignore */ }
  }
  await remember(from, `[Commute plan set ✅ ${groupRef}] ${planSummary(spec)} — nothing else is pending.`, true)
}
