// ============================================================
// GOZY — CONFIRMED ("GREEN") CARD — data + send
// File: apps/api/src/confirmedCard.ts
//
// Fired right after a booking is created (yellow-card confirm),
// from preBookingButtons.ts. Trip section is built from the SAME
// data the yellow card used (the pending_bookings row's waypoints
// + when_label), so it matches the yellow card exactly.
//
// DB reads use Drizzle (the existing Postgres connection) — same
// pattern as tools.ts / reminder-queue.ts. NO Supabase REST, NO new
// DB env var. Photos are read from Supabase Storage (private) with
// the service key — BEST-EFFORT: if the Storage env/keys are absent
// or a photo is missing, the card still renders with the driver's
// name/car/plate and placeholder images (never a dead card).
//
// Throws on genuine failure (no main driver, render/upload/send
// error) so the caller can fall back to a plain text confirmation.
// ============================================================

import { db } from '@gozy/db';
import { sql } from 'drizzle-orm';
import { renderConfirmedCardPng } from './templates/confirmedCardRenderer';
import { gozyIdBySubscriber } from './gozyId';   // Fix 1
import type { ConfirmedCardModel, ConfirmedCardRow } from './templates/confirmedCardRenderer';

const DRIVER_BUCKET = 'driver-photos';
const VEHICLE_BUCKET = 'vehicle-photos';

export interface ConfirmedCardTrip {
  waypoints: any[];                       // pending_bookings.waypoints (type + place_name)
  when_label?: string | null;            // pending_bookings.when_label
  scheduled_for?: string | Date | null;  // fallback if when_label missing
}

// Drizzle db.execute returns { rows: [...] } (node-postgres) or an array — handle both.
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
    if (!baseUrl || !key) { console.warn('[confirmedCard] Storage env not set — using placeholder image'); return undefined; }
    const encPath = String(path).split('/').map(encodeURIComponent).join('/');
    const res = await fetch(`${baseUrl}/storage/v1/object/${bucket}/${encPath}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!res.ok) { console.warn(`[confirmedCard] photo ${bucket}/${path} ${res.status}`); return undefined; }
    const mime = res.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch (e) {
    console.warn(`[confirmedCard] photo fetch failed ${bucket}/${path}:`, (e as Error).message);
    return undefined;
  }
}

// ---- Dubai (UTC+4) label — ONLY used if when_label is missing ----
const WD = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MO = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function dubaiWhenLabel(iso: string): string {
  const t = new Date(iso).getTime();
  const d = new Date(t + 4*3600*1000);
  const now = new Date(Date.now() + 4*3600*1000);
  const key = (x: Date) => `${x.getUTCFullYear()}-${x.getUTCMonth()}-${x.getUTCDate()}`;
  const tom = new Date(now.getTime() + 24*3600*1000);
  let day: string;
  if (key(d) === key(now)) day = 'Today';
  else if (key(d) === key(tom)) day = 'Tomorrow';
  else day = `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MO[d.getUTCMonth()]}`;
  let h = d.getUTCHours(); const m = d.getUTCMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM'; h = h % 12; if (h === 0) h = 12;
  return `${day} · ${h}:${String(m).padStart(2,'0')} ${ampm}`;
}

// ---- waypoints -> ordered rows. Handles 'origin' (pending) AND 'pickup' (bookings). ----
function rowsFromWaypoints(waypoints: any[]): ConfirmedCardRow[] {
  const wp = Array.isArray(waypoints) ? [...waypoints] : [];
  wp.sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0));
  return wp.map((w): ConfirmedCardRow => {
    const t = String(w?.type ?? '').toLowerCase();
    const label: ConfirmedCardRow['label'] =
      (t === 'origin' || t === 'pickup') ? 'Pickup'
      : t === 'destination' ? 'Drop-off'
      : 'Stop';
    const clean = (v: any) => (v && String(v).trim() ? String(v).trim() : undefined);
    // Bookings made before Build 6 carry the TAG in place_name (no v:6):
    // show it bold and keep it off the address line.
    const legacy = (Number(w?.v) || 0) < 6;
    return {
      label,
      address: String(w?.address ?? ''),
      place_name: legacy ? undefined : clean(w?.place_name),
      tag: legacy ? clean(w?.place_name) : clean(w?.tag),
      access_point: legacy ? undefined : clean(w?.access_point_name),
    };
  });
}

// ---- 360dialog: upload PNG -> media id (same conventions as whatsapp.ts) ----
export async function uploadImage(png: Buffer): Promise<string> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('confirmedCard: 360dialog env not set');
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'card.png');
  form.append('messaging_product', 'whatsapp');
  const res = await fetch(`${baseUrl}/media`, { method: 'POST', headers: { 'D360-API-KEY': apiKey }, body: form });
  if (!res.ok) throw new Error(`confirmedCard: media upload ${res.status} — ${await res.text()}`);
  const data = (await res.json()) as { id?: string };
  if (!data.id) throw new Error('confirmedCard: no media id from 360dialog');
  return data.id;
}

// ---- 360dialog: send a plain image (no buttons) ----
async function sendImage(to: string, mediaId: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('confirmedCard: 360dialog env not set');
  const phone = to.replace(/\+/g,'').replace(/\s/g,'');
  const body = { messaging_product: 'whatsapp', recipient_type: 'individual', to: phone, type: 'image', image: { id: mediaId } };
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`confirmedCard: send image ${res.status} — ${await res.text()}`);
}

// ---- 360dialog: send the card as an image header with a single "Cancel" button ----
// Build 6 (AK): the green card can only be CANCELLED, not changed. The tap
// carries the booking id ('cancel_ride:<id>'); preBookingButtons quotes the
// charge first (free / ½ ride / 1 ride) and asks before cancelling. If the
// account rejects image-header interactive messages, the caller falls back
// to a plain image (card still shows).
async function sendImageWithCancelButton(to: string, mediaId: string, bookingId: string, bodyText: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('confirmedCard: 360dialog env not set');
  const phone = to.replace(/\+/g,'').replace(/\s/g,'');
  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'interactive',
    interactive: {
      type: 'button',
      header: { type: 'image', image: { id: mediaId } },
      body: { text: bodyText },
      action: { buttons: [{ type: 'reply', reply: { id: `cancel_ride:${bookingId}`, title: 'Cancel' } }] },
    },
  };
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`confirmedCard: send interactive ${res.status} — ${await res.text()}`);
}

// ============================================================
// The card model. Throws on genuine failure (incl. "no main driver"),
// so the caller falls back to text.
// ============================================================
// B3: the card model on its own (the commute check-in card uses it too).
// driverId: the ride's own driver (check-in card); default = the MAIN driver.
// allowNoDriver: render "Driver being confirmed" instead of throwing.
export async function buildConfirmedCardModel(
  subscriberId: string,
  trip: ConfirmedCardTrip,
  bookingId?: string,
  opts: { driverId?: string | null; allowNoDriver?: boolean; noMainFallback?: boolean } = {},
): Promise<ConfirmedCardModel> {
  // Trip rows come from the SAME data the yellow card used (pending row).
  const rows = rowsFromWaypoints(trip.waypoints);
  if (rows.length < 2) throw new Error('confirmedCard: trip has no usable waypoints');

  // Booking reference (DB-generated). Best-effort — never blocks the card.
  let bookingRef: string | undefined;
  if (bookingId) {
    try {
      const r = firstRow(await db.execute(sql`select booking_ref from bookings where id = ${bookingId}::uuid limit 1`));
      bookingRef = r?.booking_ref ? String(r.booking_ref) : undefined;
    } catch { /* ignore — show card without ref */ }
  }

  // The ride's driver (B3) or the subscriber's MAIN driver
  let driverId: string | null = opts.driverId ?? null;
  if (!driverId && !opts.noMainFallback) {
    const subRow = firstRow(await db.execute(
      sql`select main_driver_id from subscribers where id = ${subscriberId}::uuid limit 1`
    ));
    driverId = subRow?.main_driver_id ?? null;
  }
  const drv = driverId ? firstRow(await db.execute(
    sql`select name, vehicle_model, vehicle_color, vehicle_plate, photo_url, vehicle_photo_url
        from drivers where id = ${driverId}::uuid limit 1`
  )) : undefined;
  if (!drv && !opts.allowNoDriver) {
    throw new Error(driverId ? `confirmedCard: driver ${driverId} not found` : `confirmedCard: subscriber ${subscriberId} has no main_driver_id`);
  }

  // Photos (private buckets; best-effort — missing photo -> placeholder)
  const [faceDataUri, carDataUri] = drv ? await Promise.all([
    downloadDataUri(DRIVER_BUCKET, drv.photo_url),
    downloadDataUri(VEHICLE_BUCKET, drv.vehicle_photo_url),
  ]) : [undefined, undefined];

  const carLine = drv ? [drv.vehicle_color, drv.vehicle_model]
    .filter((x: any) => x && String(x).trim()).join(' · ') : '';

  const when_label = (trip.when_label && String(trip.when_label).trim())
    ? String(trip.when_label)
    : (trip.scheduled_for ? dubaiWhenLabel(new Date(trip.scheduled_for as any).toISOString()) : '');

  return {
    when_label,
    rows,
    driver: drv ? {
      name: String(drv.name ?? 'Your driver'),
      carLine: carLine || String(drv.vehicle_model ?? ''),
      plate: String(drv.vehicle_plate ?? ''),
    } : { name: 'Your driver', carLine: 'Being confirmed', plate: '' },
    faceDataUri,
    carDataUri,
    bookingRef,
    gozyId: await gozyIdBySubscriber(subscriberId),   // Fix 1
  };
}

// ============================================================
// MAIN — build + send the green card (see above).
// ============================================================
export async function sendConfirmedCard(
  to: string,
  subscriberId: string,
  trip: ConfirmedCardTrip,
  bookingId?: string,
): Promise<void> {
  const model = await buildConfirmedCardModel(subscriberId, trip, bookingId);
  const png = renderConfirmedCardPng(model);
  const mediaId = await uploadImage(png);
  // Send the card with a Cancel button (needs the booking id). If image-header
  // interactive messages are rejected, fall back to a plain image so the card
  // still arrives.
  if (bookingId) {
    // One policy for EVERY green card (AK, 22 Sep 2026): the 5 free minutes
    // start when THIS card is sent — a normal ride's card or the 1-hour-before
    // card of a schedule ride alike. The moment is stamped on the booking
    // (green_card_at) and the cancel rule reads it.
    const body = 'Your ride is booked ✅ Free to cancel for the next 5 minutes ⏱️ — after that a charge applies.';
    // Stamp first (the card is rendered and uploaded by now), so the window
    // starts even if WhatsApp rejects the message and the text fallback goes
    // out instead — a ride must never stay free-to-cancel forever.
    try {
      await db.execute(sql`update bookings set green_card_at = coalesce(green_card_at, now()) where id = ${bookingId}::uuid`);
    } catch (e: any) {
      console.warn('[confirmedCard] could not stamp green_card_at (non-fatal):', e?.message);
    }
    try {
      await sendImageWithCancelButton(to, mediaId, bookingId, body);
    } catch (e: any) {
      console.warn('[confirmedCard] interactive (Cancel button) send failed, falling back to plain image:', e?.message);
      await sendImage(to, mediaId);
    }
  } else {
    await sendImage(to, mediaId);
  }
  console.log(`✅ Green confirmed card sent to ${to}`);
}
