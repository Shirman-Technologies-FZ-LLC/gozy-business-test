// ============================================================
// GOZY — T-15 ARRIVAL ("TEAL") CARD — data + send
// File: apps/api/src/arrivalCard.ts   (NEW)
//
// Called from the reminder-queue `reminder-15min` job. Builds the teal
// "driver on the way" card for the ASSIGNED driver (booking.driver_id),
// renders it, and sends it as a WhatsApp image whose CAPTION carries the
// tokenized tracking link. Mirrors confirmedCard.ts exactly for the DB
// read + Supabase Storage photo download + 360dialog upload.
//
// FAILS LOUD: on genuine failure it THROWS, so the caller (reminder-queue)
// falls back to the existing plain-text message — the customer always gets
// the link either way. Photo downloads are best-effort and never throw.
// ============================================================

import { db } from '@gozy/db';
import { sendWhatsAppMessage } from './whatsapp';
import { sql } from 'drizzle-orm';
import { renderArrivalCardPng } from './templates/arrivalCardRenderer';
import { gozyIdByPhone } from './gozyId';   // Fix 1
import type { ArrivalCardModel } from './templates/arrivalCardRenderer';
// Build 24a (9 Oct 2026): card + locked text + View Driver Location link button
// in one message, then Write to driver · Cancel ride in a second. Sent once per
// booking. (Mixed link+reply buttons were tried on 10 Oct: 360dialog accepts
// them, WhatsApp silently drops them — never again.)
import { sendImageCtaUrl, sendReplyButtons, sendImage, SendError, sendT15Template } from './tripChat/send';
import { BTN, t15Body, t15FallbackBody } from './tripChat/texts';
import { watchT15 } from './tripChat/deliveryWatch';
import { TRIP_CHAT_ENABLED } from './tripChat/poller';

const DRIVER_BUCKET = 'driver-photos';
// Build 24a (11 Oct): the T-15 as ONE approved template message (card + text +
// 📍 Driver Location + Write to driver + Cancel ride). Until the template is
// approved — or whenever it is refused — the two-message T-15 goes out instead.
// Kill switch T15_TEMPLATE=off. A refusal pauses the template for 15 min, so an
// approval is picked up by itself without a deploy.
const T15_TEMPLATE_ON = process.env.T15_TEMPLATE !== 'off';
let templateOffUntil = 0;
/** The button URL in 360dialog must be exactly this + {{1}} (the tracking token). */
export const T15_TEMPLATE_URL_PREFIX = `${process.env.APP_BASE_URL ?? 'https://gozy.ai'}/track/`;
console.log(`[T-15 template] ${T15_TEMPLATE_ON ? 'on' : 'off'} — button URL in 360dialog must be: ${T15_TEMPLATE_URL_PREFIX}{{1}}`);
const VEHICLE_BUCKET = 'vehicle-photos';

function firstRow(res: unknown): any | undefined {
  const r = res as any;
  return r?.rows?.[0] ?? (Array.isArray(r) ? r[0] : undefined);
}

// ---- Supabase Storage (private) -> data URI. BEST-EFFORT; never throws. ----
async function downloadDataUri(bucket: string, path?: string | null): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    const baseUrl = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!baseUrl || !key) { console.warn('[arrivalCard] Storage env not set — using placeholder image'); return undefined; }
    const encPath = String(path).split('/').map(encodeURIComponent).join('/');
    const res = await fetch(`${baseUrl}/storage/v1/object/${bucket}/${encPath}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!res.ok) { console.warn(`[arrivalCard] photo ${bucket}/${path} ${res.status}`); return undefined; }
    const mime = res.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch (e) {
    console.warn(`[arrivalCard] photo fetch failed ${bucket}/${path}:`, (e as Error).message);
    return undefined;
  }
}

// ---- 360dialog: upload PNG -> media id (same conventions as confirmedCard.ts) ----
async function uploadImage(png: Buffer): Promise<string> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('arrivalCard: 360dialog env not set');
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'card.png');
  form.append('messaging_product', 'whatsapp');
  const res = await fetch(`${baseUrl}/media`, { method: 'POST', headers: { 'D360-API-KEY': apiKey }, body: form });
  if (!res.ok) throw new Error(`arrivalCard: media upload ${res.status} — ${await res.text()}`);
  const data = (await res.json()) as { id?: string };
  if (!data.id) throw new Error('arrivalCard: no media id from 360dialog');
  return data.id;
}

// ---- 360dialog: send image WITH caption (the tracking link) ----
async function sendImageWithCaption(to: string, mediaId: string, caption: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('arrivalCard: 360dialog env not set');
  const phone = to.replace(/\+/g, '').replace(/\s/g, '');
  const body = { messaging_product: 'whatsapp', recipient_type: 'individual', to: phone, type: 'image', image: { id: mediaId, caption } };
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`arrivalCard: send image ${res.status} — ${await res.text()}`);
}

function buildTrackingLink(trackingToken: string | null): string {
  const base = process.env.APP_BASE_URL ?? 'https://gozy.ai';
  if (!trackingToken) return base;
  return `${base}/track/${trackingToken}`;
}

// ============================================================
// MAIN — build + send the teal arrival card. THROWS on genuine failure
// so reminder-queue can fall back to its plain-text 15-min message.
// ============================================================
export async function sendArrivalCard(
  to: string,
  driverId: string,
  trackingToken: string | null,
  pickup: Date,
  routeLabel: string = '',   // e.g. "Home → Dubai Mall" — added to the caption; optional
  bookingId?: string,        // Build 24a: for the buttons + the sent-once claim (looked up by token when missing)
  opts: { templateOnly?: boolean } = {},   // quiet customer (24 h): only the t15_driver_card template can reach him; anything else throws
): Promise<void> {
  if (!driverId) throw new Error('arrivalCard: no assigned driver');

  // ── Build 24a: resolve the booking + claim "T-15 sent" BEFORE anything goes out.
  // The claim is an atomic UPDATE … WHERE t15_sent_at IS NULL: a re-run job
  // (deploy, stalled worker) finds it taken and sends nothing a second time.
  let bid: string | null = bookingId && /^[0-9a-f-]{36}$/i.test(bookingId) ? bookingId : null;
  if (!bid && trackingToken && TRIP_CHAT_ENABLED) {
    try {
      const r = firstRow(await db.execute(sql`select id from bookings where tracking_token = ${trackingToken} limit 1`));
      bid = r?.id ? String(r.id) : null;
    } catch { /* fall through */ }
  }
  if (TRIP_CHAT_ENABLED && bid) {
    const claimed = firstRow(await db.execute(
      sql`update bookings set t15_sent_at = now() where id = ${bid}::uuid and t15_sent_at is null returning id`
    ));
    if (!claimed) { console.warn(`[arrivalCard] T-15 already sent for ${bid} — skipping`); return; }
  }
  try {
    await buildAndSend(to, driverId, trackingToken, pickup, routeLabel, bid, !!opts.templateOnly);
  } catch (e: any) {
    // A timeout means 360dialog MAY have delivered it → keep the claim (a re-run must not send a second card).
    if (bid && (e?.name === 'TimeoutError' || e?.name === 'AbortError')) sentAnything.add(bid);
    // Nothing reached the customer → give the claim back so the caller's text
    // fallback (reminder-queue) can take it and the chat still opens at T-15.
    if (TRIP_CHAT_ENABLED && bid && !sentAnything.has(bid)) {
      try { await db.execute(sql`update bookings set t15_sent_at = null where id = ${bid}::uuid`); } catch { /* best-effort */ }
    }
    throw e;
  } finally {
    if (bid) sentAnything.delete(bid);
  }
}

/** Booking ids for which at least one T-15 message went out in this call (so a later error must not release the claim). */
const sentAnything = new Set<string>();

async function buildAndSend(
  to: string, driverId: string, trackingToken: string | null, pickup: Date, routeLabel: string, bid: string | null,
  templateOnly = false,
): Promise<void> {
  // Quiet customer: the card can only go as the approved template. Template off / resting / no booking → caller sends the old template.
  if (templateOnly && !(TRIP_CHAT_ENABLED && bid && T15_TEMPLATE_ON && Date.now() >= templateOffUntil && trackingToken
      && buildTrackingLink(trackingToken) === `${T15_TEMPLATE_URL_PREFIX}${trackingToken}`)) {
    throw new Error('arrivalCard: t15_driver_card template not usable now');
  }
  // ASSIGNED driver (booking.driver_id) — NOT the main driver.
  const drv = firstRow(await db.execute(
    sql`select name, vehicle_model, vehicle_color, vehicle_plate, photo_url, vehicle_photo_url
        from drivers where id = ${driverId}::uuid limit 1`
  ));
  if (!drv) throw new Error(`arrivalCard: driver ${driverId} not found`);

  // Photos — private buckets, best-effort (missing -> placeholder in the card)
  const [faceDataUri, carDataUri] = await Promise.all([
    downloadDataUri(DRIVER_BUCKET, drv.photo_url),
    downloadDataUri(VEHICLE_BUCKET, drv.vehicle_photo_url),
  ]);

  const carLine = [drv.vehicle_color, drv.vehicle_model]
    .filter((x: any) => x && String(x).trim()).join(' · ');

  // Minutes until pickup (this job fires ~15 min before; clamp to >=1).
  const etaMinutes = Math.round((pickup.getTime() - Date.now()) / 60000);   // may be ≤0 after a late Start tap → renderer shows "0 MIN TO PICKUP"

  // Booking reference (DB-generated), looked up by the tracking token.
  // Best-effort — never blocks the card.
  let bookingRef: string | undefined;
  if (trackingToken) {
    try {
      const r = firstRow(await db.execute(sql`select booking_ref from bookings where tracking_token = ${trackingToken} limit 1`));
      bookingRef = r?.booking_ref ? String(r.booking_ref) : undefined;
    } catch { /* ignore — show card without ref */ }
  }

  const model: ArrivalCardModel = {
    etaMinutes,
    driver: {
      name: String(drv.name ?? 'Your driver'),
      carLine: carLine || String(drv.vehicle_model ?? ''),
      plate: String(drv.vehicle_plate ?? ''),
    },
    faceDataUri,
    carDataUri,
    bookingRef,
    gozyId: await gozyIdByPhone(to),   // Fix 1
  };

  const png = renderArrivalCardPng(model);
  const mediaId = await uploadImage(png);
  const link = buildTrackingLink(trackingToken);
  const firstName = String(model.driver.name ?? '').trim().split(/\s+/)[0] || 'Your driver';

  if (!TRIP_CHAT_ENABLED || !bid) {
    // Pre-Build-24 behaviour, unchanged: caption + the link as its own message.
    const routePart = routeLabel && routeLabel.trim() ? ` ${routeLabel.trim()}` : '';
    const caption = `${firstName} is on the way 🚗${routePart}`;
    await sendImageWithCaption(to, mediaId, caption);
    if (bid) sentAnything.add(bid);
    if (link) {
      try { await sendWhatsAppMessage(to, link); }
      catch (e1: any) {
        console.warn('[arrivalCard] link send failed, retrying once:', e1?.message);
        await new Promise(r => setTimeout(r, 800));
        await sendWhatsAppMessage(to, link);
      }
    }
    console.log(`✅ Teal arrival card sent to ${to}`);
    return;
  }

  // ── Build 24a: card + locked text + link button, then the two reply buttons.
  const pickupTime = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit', hour12: true }).format(pickup);   // "07:45 AM" (AK, 20 Nov)
  const body = t15Body(pickupTime, routeLabel.slice(0, 120));   // WhatsApp body cap 1024; keep the line short
  const replies = [
    { id: `write_driver:${bid}`, title: BTN.writeDriver },
    { id: `cancel_ride:${bid}`,  title: BTN.cancelRide },
  ];
  const plainCaption = `${body}\n\n📍 Driver location:\n${link}`;

  // ONE message: the approved template (only when the link is exactly what the template builds).
  if (T15_TEMPLATE_ON && Date.now() >= templateOffUntil && trackingToken && link === `${T15_TEMPLATE_URL_PREFIX}${trackingToken}`) {
    try {
      const wamid = await sendT15Template(to, {
        mediaId, pickupTime, route: routeLabel || '', token: trackingToken,
        writeId: replies[0].id, cancelId: replies[1].id,
      });
      sentAnything.add(bid);
      // WhatsApp may still drop it later → deliveryWatch re-sends card + link, then the two buttons.
      watchT15(wamid, { to, mediaId, caption: plainCaption, buttons: { body: t15FallbackBody(), replies } });
      console.log(`✅ T-15 sent (one message, template) to ${to}`);
      return;
    } catch (e: any) {
      // Not approved yet / refused / bad parameter → pause the template 15 min and use the two messages now.
      if (!(e instanceof SendError) || e.status < 400 || e.status >= 500 || e.status === 429) throw e;
      // Template-level problem (missing / paused / disabled / wrong parameters) → pause it for everyone 15 min.
      // A problem with this one customer → just use the two messages for this one.
      if (/132001|132000|132005|132007|132012|132015|132016|131008|131009/.test(e.body)) templateOffUntil = Date.now() + 15 * 60 * 1000;
      console.warn(`[arrivalCard] T-15 template refused (${e.status}) — two messages:`, e.body.slice(0, 200));
      if (templateOnly) throw e;   // quiet customer: two normal messages cannot reach him → caller sends the old template
    }
  }

  // TWO messages: card + text + the link button, then the two reply buttons.
  try {
    const wamid = await sendImageCtaUrl(to, mediaId, body, { title: BTN.viewLocation, url: link });
    sentAnything.add(bid);
    // If WhatsApp later reports this card as failed, deliveryWatch re-sends it as image + link in the caption.
    watchT15(wamid, { to, mediaId, caption: plainCaption });
  } catch (e: any) {
    // 360dialog refused the link-button message outright → same card in the proven format, right now.
    if (!(e instanceof SendError) || e.status < 400 || e.status >= 500 || e.status === 429) throw e;
    console.warn(`[arrivalCard] link-button card refused (${e.status}) — sending image + link:`, e.body.slice(0, 200));
    await sendImage(to, mediaId, plainCaption);
    sentAnything.add(bid);
  }
  // Card is out → the customer must not also get the caller's text fallback. The buttons are best-effort
  // (the driver's first relayed line carries 💬 Reply anyway).
  try { await sendReplyButtons(to, t15FallbackBody(), replies); }
  catch (e: any) { console.warn('[arrivalCard] T-15 reply buttons failed:', e?.message); }
  console.log(`✅ T-15 sent (card + buttons) to ${to}`);
}
