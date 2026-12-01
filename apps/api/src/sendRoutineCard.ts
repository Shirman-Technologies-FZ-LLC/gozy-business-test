// ============================================================
// GOZY — SEND ROUTINE / SCHEDULE CARD
// File: apps/api/src/sendRoutineCard.ts   (NEW)
//
// Renders the ROUTINE SCHEDULE / SCHEDULE card (routineCardRenderer)
// to PNG and sends it over 360dialog. Two modes:
//   • 'confirm'  → yellow card + Confirm / Edit / Cancel buttons
//                  (setup preview, before the plan is created)
//   • 'plain'    → green card as a plain image (confirmed card, and the
//                  Sunday 6pm weekly card — no buttons)
//
// Mirrors the upload + interactive-send pattern already used by
// completionCard.ts. FAILS LOUD so callers can fall back to text.
// ============================================================

import { renderRoutineCardPng } from './templates/routineCardRenderer';
import { gozyIdByPhone } from './gozyId';   // Fix 1
import type { RoutineCardModel } from './templates/routineCardRenderer';

async function uploadImage(png: Buffer): Promise<string> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('sendRoutineCard: 360dialog env not set');
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'routine.png');
  form.append('messaging_product', 'whatsapp');
  const res = await fetch(`${baseUrl}/media`, { method: 'POST', headers: { 'D360-API-KEY': apiKey }, body: form });
  if (!res.ok) throw new Error(`sendRoutineCard: media upload ${res.status} — ${await res.text()}`);
  const data = (await res.json()) as { id?: string };
  if (!data.id) throw new Error('sendRoutineCard: no media id');
  return data.id;
}

function normPhone(to: string): string {
  return to.replace(/\+/g, '').replace(/\s/g, '');
}

// Green / plain image card (confirmed + Sunday weekly). No buttons.
async function sendPlainImage(to: string, mediaId: string, caption: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normPhone(to),
    type: 'image',
    image: { id: mediaId, caption },
  };
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey!, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`sendRoutineCard: image send ${res.status} — ${await res.text()}`);
}

// Yellow confirm card + Confirm / Edit / Cancel buttons.
// pendingId is echoed back in the button reply id so the webhook can
// resolve which pending routine/schedule to create.
async function sendConfirmButtons(to: string, mediaId: string, body: string, pendingId: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normPhone(to),
    type: 'interactive',
    interactive: {
      type: 'button',
      header: { type: 'image', image: { id: mediaId } },
      body: { text: body },
      action: {
        buttons: [
          { type: 'reply', reply: { id: `routine_confirm:${pendingId}`, title: 'Confirm' } },
          { type: 'reply', reply: { id: `routine_edit:${pendingId}`,    title: 'Change' } },
          { type: 'reply', reply: { id: `routine_cancel:${pendingId}`,  title: 'Cancel' } },
        ],
      },
    },
  };
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey!, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`sendRoutineCard: buttons send ${res.status} — ${await res.text()}`);
}

// ── Public: yellow confirm preview ───────────────────────────
export async function sendRoutineConfirmCard(
  to: string, model: RoutineCardModel, pendingId: string, bodyText?: string,
): Promise<void> {
  const png = renderRoutineCardPng({ ...model, confirmed: false, gozyId: model.gozyId ?? await gozyIdByPhone(to) });   // Fix 1
  const mediaId = await uploadImage(png);
  const body = bodyText ?? 'Tap Confirm to set up your schedule, Change to edit, or Cancel to discard.';
  await sendConfirmButtons(to, mediaId, body, pendingId);
  console.log(`✅ Routine confirm card sent to ${to}`);
}

// ── Public: green confirmed / weekly card ────────────────────
export async function sendRoutinePlainCard(
  to: string, model: RoutineCardModel, caption: string,
): Promise<void> {
  const png = renderRoutineCardPng({ ...model, confirmed: true, gozyId: model.gozyId ?? await gozyIdByPhone(to) });   // Fix 1
  const mediaId = await uploadImage(png);
  await sendPlainImage(to, mediaId, caption);
  console.log(`✅ Routine card (plain) sent to ${to}`);
}

// ── Public: green confirmed card WITH a Cancel button (Build 6) ──
// Cancel = the whole schedule, free (AK, 22 Sep 2026: the schedule itself is
// never charged; charges live on each ride's own green card). The tap carries
// the group ref; routineButtons quotes "nothing is charged" and asks first.
// If the account rejects image-header buttons, falls back to the plain card.
export async function sendRoutineConfirmedCard(
  to: string, model: RoutineCardModel, body: string, groupRef: string,
): Promise<void> {
  const png = renderRoutineCardPng({ ...model, confirmed: true, gozyId: model.gozyId ?? await gozyIdByPhone(to) });   // Fix 1
  const mediaId = await uploadImage(png);
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normPhone(to),
    type: 'interactive',
    interactive: {
      type: 'button',
      header: { type: 'image', image: { id: mediaId } },
      body: { text: body },
      action: { buttons: [{ type: 'reply', reply: { id: `sched_cancel:${groupRef}`, title: '❌ Cancel' } }] },
    },
  };
  const res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: { 'D360-API-KEY': apiKey!, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    console.warn(`[sendRoutineCard] Cancel-button send ${res.status}, falling back to plain image`);
    await sendPlainImage(to, mediaId, body);
  }
  console.log(`✅ Routine confirmed card sent to ${to} (${groupRef})`);
}
