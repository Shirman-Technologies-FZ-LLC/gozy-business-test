// ============================================================
// GOZY — RIDE-COMPLETE CARD SEND
// File: apps/api/src/completionCard.ts   (NEW)
//
// Sends message 1 of the ride-complete flow: the boarding-pass card
// as an interactive image-header message with ONE button, "⭐ Rate your
// ride". Tapping that button is handled in ratingButtons.ts, which then
// sends the native 5-star menu (message 2).
//
// FAILS LOUD: throws on genuine failure so ride-complete.ts falls back
// to its plain-text "balance remaining" message. The customer always
// gets their balance either way.
// ============================================================

import { renderBoardingPassPng } from './templates/boardingPassRenderer';
import { gozyIdByPhone } from './gozyId';   // Fix 1
import { db } from '@gozy/db';
import { sql } from 'drizzle-orm';

/** Founding member? (AK, 1 Nov 2026: the seal on the ride complete card.) Never throws. */
async function isFounding(phone: string): Promise<boolean> {
  try {
    const bare = String(phone ?? '').replace(/\D/g, '');
    if (!bare) return false;
    const res: any = await db.execute(sql`select founding_member from subscribers where phone = ${bare} or phone = ${'+' + bare} limit 1`);
    const r = (res?.rows ?? res)?.[0];
    return r?.founding_member === true;
  } catch { return false; }
}
import type { BoardingPassModel } from './templates/boardingPassRenderer';

export interface CompletionCardParams {
  to: string;
  bookingId: string;
  bookingRef?: string;
  name?: string;
  destination: string;
  arrivedLabel?: string;
  tripRides: string;      // "1 token"  (B1)
  tripKm: string;         // "12 km"
  balanceRides: string;   // tokens left, "14"
  balanceKm: string;      // km left, "283"
  expiryLabel?: string;   // "1 Sep 2026"
  lowBalance?: boolean;
  company?: string;       // Gozy Business: company name → card shows THIS TRIP tokens · km + COMPANY (AK 21 Dec)
  totalTokens?: string;   // Gozy Business: tokens of THIS trip (e.g. "2.5")
  breakdown?: { label: string; value: string }[];   // e.g. Waiting 1 h 10 min · 1.5 tokens / Trip · 1 token
}

// ---- 360dialog: upload PNG -> media id ----
async function uploadImage(png: Buffer): Promise<string> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('completionCard: 360dialog env not set');
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'card.png');
  form.append('messaging_product', 'whatsapp');
  const res = await fetch(`${baseUrl}/media`, { method: 'POST', headers: { 'D360-API-KEY': apiKey }, body: form });
  if (!res.ok) throw new Error(`completionCard: media upload ${res.status} — ${await res.text()}`);
  const data = (await res.json()) as { id?: string };
  if (!data.id) throw new Error('completionCard: no media id from 360dialog');
  return data.id;
}

// ---- 360dialog: interactive message = image header + body + ONE button ----
async function sendCardWithRateButton(to: string, mediaId: string, body: string, bookingId: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('completionCard: 360dialog env not set');
  const phone = to.replace(/\+/g, '').replace(/\s/g, '');
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'interactive',
    interactive: {
      type: 'button',
      header: { type: 'image', image: { id: mediaId } },
      body: { text: body },
      action: {
        buttons: [
          { type: 'reply', reply: { id: `rate_open:${bookingId}`, title: '⭐ Rate your trip' } },
        ],
      },
    },
  };
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`completionCard: send interactive ${res.status} — ${await res.text()}`);
}

export async function sendCompletionCard(p: CompletionCardParams): Promise<void> {
  const model: BoardingPassModel = {
    destination: p.destination || 'your destination',
    arrivedLabel: p.arrivedLabel,
    name: p.name,
    tripRides: p.tripRides,
    tripKm: p.tripKm,
    balanceRides: p.balanceRides,
    balanceKm: p.balanceKm,
    expiryLabel: p.expiryLabel,
    bookingRef: p.bookingRef,
    gozyId: await gozyIdByPhone(p.to),   // Fix 1
    lowBalance: p.company ? false : p.lowBalance,
    founding: p.company ? false : await isFounding(p.to),
    billedTo: p.company,
    totalTokens: p.company ? p.totalTokens : undefined,
    breakdown: p.company ? p.breakdown : undefined,
  };
  const png = renderBoardingPassPng(model);
  const mediaId = await uploadImage(png);
  const body = p.company
    ? 'Your feedback helps us improve ⭐'   // AK 20 Dec
    : p.lowBalance
    ? `Thank you for riding with Gozy 🙌\nSee you next time!\nYou're running low — top up at gozy.ai 🎟️`
    : `Thank you for riding with Gozy 🙌\nSee you next time!`;   // AK 20 Nov (review 3.8)
  await sendCardWithRateButton(p.to, mediaId, body, p.bookingId);
  console.log(`✅ Trip-complete card sent to ${p.to}`);
}
