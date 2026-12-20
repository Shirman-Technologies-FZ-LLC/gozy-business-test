// ============================================================
// GOZY — LOW BALANCE WARNING
// File: apps/api/src/lowBalance.ts   (Build 4 · Commute B1, 28 Oct 2026)
//
// Tell a member their tokens are running low BEFORE it stops them
// mid-booking. Checked right after a ride completes, which is both when
// the balance actually drops and a moment the customer has just been in
// contact — so the 24-hour window is open and the message always lands.
// That is why this never needs a WhatsApp template.
//
// THRESHOLDS (AK, 28 Oct 2026): 4 tokens left, 2 tokens left, and km at a
// fifth of the package's km (each token comes with 20 km). Each fires ONCE
// per package. Tokens and km low at the same moment → ONE message naming
// both. (A ride longer than the km left is refused at booking — tools.ts.)
//
// "Once per package" is remembered in plan_low_warnings, keyed by the
// package's expiry date. A new package has a new expiry, so the slate
// wipes itself clean with no cleanup job and no risk of a stale row
// silencing a real warning.
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { sendTopUp, tokenLabel } from './tokens'
import { isCompanyUser } from './business/engineRecord'   // Gozy Business 0.4
import { callName } from './callName'

// Ascending ON PURPOSE. We warn at the LOWEST step the member has
// reached, so someone at 2 tokens gets the 2-token warning even though 4
// was already sent. Listing them high-to-low and breaking on the first
// match would pin everyone to the 4-token step forever.
const TOKEN_STEPS = [2, 4]

function rowsOf(res: any): any[] { return res?.rows ?? (Array.isArray(res) ? res : []) }
// How Gozy calls the customer: title + first name, else first name (AK, 11 Oct).
function firstName(n: any): string { return callName(n, undefined, 'Hi there') }   // starts the sentence

/**
 * Claim a warning for this package. Returns true only for the ONE caller
 * that wins — so a repeated ride-complete callback cannot double-send.
 */
async function claim(subscriberId: string, expiry: string, kind: string): Promise<boolean> {
  const rows = rowsOf(await db.execute(sql`
    insert into plan_low_warnings (subscriber_id, package_expiry, kind)
    values (${subscriberId}::uuid, ${expiry}::date, ${kind})
    on conflict do nothing
    returning kind
  `))
  return rows.length > 0
}

/**
 * Called after a ride is billed. Best-effort by design: a failure here
 * must never affect the ride, so everything is caught and logged.
 */
const KM_SHARE = 0.20

/** km at or below a fifth of the package's km (km_per_month; tokens × 20 for token packages). */
export async function kmIsLow(subscriberId: string, kmLeft: number): Promise<boolean> {
  try {
    const r = rowsOf(await db.execute(sql`
      select coalesce(nullif(p.km_per_month, 0), coalesce(p.tokens, 0) * 20) as pool
        from subscribers s left join packages p on p.id = s.package_id
       where s.id = ${subscriberId}::uuid limit 1`))[0]
    const pool = Number(r?.pool ?? 0)
    return pool > 0 && kmLeft <= Math.round(pool * KM_SHARE)
  } catch { return false }
}

export async function maybeWarnLowBalance(
  subscriberId: string,
  phone: string,
  name: string | null,
  tokensLeft: number,
  kmLeft: number,
): Promise<void> {
  // Gozy Business (PRD TB-04): company users never get balance or top-up messages
  if (await isCompanyUser(subscriberId)) return
  try {
    if (!phone) return

    // The expiry is both the key for "once per package" and the proof that
    // a package exists at all. No expiry → nothing to warn about.
    const sub = rowsOf(await db.execute(sql`
      select to_char(s.package_expiry, 'YYYY-MM-DD') as expiry
      from subscribers s
      where s.id = ${subscriberId}::uuid
      limit 1
    `))[0]
    if (!sub?.expiry) return

    let warn = false
    // TOKENS — the lowest step reached, warned once each.
    for (const st of TOKEN_STEPS) {
      if (tokensLeft <= st) {
        if (await claim(subscriberId, sub.expiry, `tokens_${st}`)) warn = true
        break
      }
    }
    // KM — once per package.
    if (await kmIsLow(subscriberId, kmLeft)) {
      if (await claim(subscriberId, sub.expiry, 'km_low')) warn = true
    }
    if (!warn) return

    const who = firstName(name)
    const bal = `${tokenLabel(tokensLeft)} + ${Math.max(0, Math.round(kmLeft))} km`
    // Confirmed by AK (28 Oct): text + one [Top up tokens] button (design A).
    await sendTopUp(phone, `${who}, your gozy balance is *${bal}*. Top up any time to keep riding 🎟️`)
    console.log(`[low-balance] warned ${subscriberId}: ${bal}`)
  } catch (e: any) {
    console.warn('[low-balance] warning failed (trip unaffected):', e?.message)
  }
}
