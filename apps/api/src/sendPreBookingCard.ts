// ============================================================
// GOZY — SEND PRE-BOOKING CARD (File 4 of the build)
// Add these functions to: apps/api/src/whatsapp.ts
// (append below the existing sendWhatsAppMessage function)
//
// Path 1: upload the card PNG to 360dialog -> media id ->
// send an interactive button message with the image as header
// and Confirm / Edit / Cancel below.
//
// Matches the existing sendWhatsAppMessage conventions exactly:
// same DIALOG360_API_KEY / DIALOG360_BASE_URL env vars,
// same D360-API-KEY header, same phone cleaning, same throw-on-error.
// ============================================================

import type { PreBookingCardModel } from './templates/preBookingCard';
import { renderCardPng } from './templates/preBookingRenderer';
import { gozyIdByPhone } from './gozyId';   // Fix 1

/** The text above the buttons (+ the entrance hint when a place has several doors). Max 1024 chars. */
export function cardBodyText(model: PreBookingCardModel): string {
  const base = 'Your ride is ready 👆\nPlease kindly tap *Confirm* to book.'   // AK 20 Nov (review 5.1)
  const hint = String(model.bodyHint ?? '').trim()
  return (hint ? `${base}\n${hint}` : base).slice(0, 1024)
}

// ---- 0. ORCHESTRATOR — the one function the rest of the build calls ----
// Renders the card, uploads it, tries the image+buttons message, and
// automatically falls back to image-then-buttons if the account rejects
// the fancy version. Returns the WhatsApp message id of the button
// message (the one a tap will reference), so the caller can store it
// on the pending_bookings row.
export async function renderAndSendPreBookingCard(
  to: string,
  model: PreBookingCardModel,
): Promise<string> {
  // 1. Render the PNG from the fixed model (File 2). Fix 1: the member's gozy ID on the card.
  const png = renderCardPng({ ...model, gozyId: model.gozyId ?? await gozyIdByPhone(to) });

  // 2. Upload to 360dialog -> media id.
  const mediaId = await uploadWhatsAppImage(png);

  // 3. Try the nice image-header interactive message. If 360dialog
  //    rejects the header+buttons combo for this account, fall back.
  try {
    return await sendPreBookingCard(to, mediaId, model);
  } catch (err) {
    const msg = (err as Error).message;
    // Rare: media id returned but not yet processed. Wait briefly, retry once.
    if (/media/i.test(msg) && /not.*(found|ready|exist)/i.test(msg)) {
      await new Promise(r => setTimeout(r, 800));
      try {
        return await sendPreBookingCard(to, mediaId, model);
      } catch {
        // fall through to fallback below
      }
    }
    console.warn(
      `[preBookingCard] image-header message failed, using fallback: ${msg}`,
    );
    return await sendPreBookingCardFallback(to, mediaId, model);
  }
}

// ---- 1. Upload PNG bytes to 360dialog, return the media id ----
export async function uploadWhatsAppImage(png: Buffer): Promise<string> {
  const apiKey = process.env.DIALOG360_API_KEY;
  const baseUrl = process.env.DIALOG360_BASE_URL;

  if (!apiKey || !baseUrl) {
    throw new Error('360dialog credentials not set in environment');
  }

  // 360dialog media upload expects multipart/form-data with the file
  // and the messaging_product field.
  const form = new FormData();
  const blob = new Blob([new Uint8Array(png)], { type: 'image/png' });
  form.append('file', blob, 'card.png');
  form.append('messaging_product', 'whatsapp');

  const response = await fetch(`${baseUrl}/media`, {
    method: 'POST',
    headers: {
      'D360-API-KEY': apiKey,
      // NOTE: do NOT set Content-Type here — fetch sets the multipart
      // boundary automatically when body is FormData.
    },
    body: form,
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`360dialog media upload error: ${response.status} — ${error}`);
  }

  const data = (await response.json()) as { id?: string };
  if (!data.id) {
    throw new Error(`360dialog media upload: no media id in response`);
  }
  return data.id;
}

// ---- 2. Send interactive button message with image header ----
// buttons come straight from the card model (Confirm / Change / Cancel).
// Returns the WhatsApp message id of the sent card so the caller can
// store it on the pending_bookings row (to match the button tap later).
export async function sendPreBookingCard(
  to: string,
  mediaId: string,
  model: PreBookingCardModel,
): Promise<string> {
  const apiKey = process.env.DIALOG360_API_KEY;
  const baseUrl = process.env.DIALOG360_BASE_URL;

  if (!apiKey || !baseUrl) {
    throw new Error('360dialog credentials not set in environment');
  }

  const phone = to.replace(/\+/g, '').replace(/\s/g, '');

  // WhatsApp allows max 3 reply buttons — the model already has exactly 3.
  const buttons = model.buttons.slice(0, 3).map(b => ({
    type: 'reply',
    reply: { id: b.id, title: b.title },
  }));

  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'interactive',
    interactive: {
      type: 'button',
      header: {
        type: 'image',
        image: { id: mediaId },
      },
      // A body line is required by WhatsApp for button messages.
      // Explain what the buttons do (the image already shows the trip).
      body: { text: cardBodyText(model) },
      action: { buttons },
    },
  };

  const response = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: {
      'D360-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`360dialog send card error: ${response.status} — ${error}`);
  }

  const data = (await response.json()) as { messages?: Array<{ id: string }> };
  const messageId = data.messages?.[0]?.id;
  if (!messageId) {
    throw new Error('360dialog send card: no message id in response');
  }
  console.log(`✅ Pre-booking card sent to ${to} (msg ${messageId})`);
  return messageId;
}

// ---- 3. Fallback: image + buttons as two messages ----
// Used only if the image-header interactive message is rejected by the
// account. Sends the image first, then a plain button message (no header).
export async function sendPreBookingCardFallback(
  to: string,
  mediaId: string,
  model: PreBookingCardModel,
): Promise<string> {
  const apiKey = process.env.DIALOG360_API_KEY;
  const baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) {
    throw new Error('360dialog credentials not set in environment');
  }
  const phone = to.replace(/\+/g, '').replace(/\s/g, '');

  // (a) send the image on its own
  const imgBody = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'image',
    image: { id: mediaId },
  };
  const imgRes = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(imgBody),
  });
  if (!imgRes.ok) {
    throw new Error(`360dialog fallback image error: ${imgRes.status} — ${await imgRes.text()}`);
  }

  // (b) send the buttons (no header image)
  const buttons = model.buttons.slice(0, 3).map(b => ({
    type: 'reply',
    reply: { id: b.id, title: b.title },
  }));
  const btnBody = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: cardBodyText(model) },
      action: { buttons },
    },
  };
  const btnRes = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(btnBody),
  });
  if (!btnRes.ok) {
    throw new Error(`360dialog fallback buttons error: ${btnRes.status} — ${await btnRes.text()}`);
  }
  const data = (await btnRes.json()) as { messages?: Array<{ id: string }> };
  const messageId = data.messages?.[0]?.id;
  if (!messageId) {
    throw new Error('360dialog fallback: no message id in response');
  }
  console.log(`✅ Pre-booking card (fallback) sent to ${to} (msg ${messageId})`);
  return messageId;
}
