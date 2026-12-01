// ============================================================
// GOZY — T-15 ARRIVAL ("TEAL") CARD RENDERER
// File: apps/api/src/templates/arrivalCardRenderer.ts  (NEW)
//
// Sent 15 min before pickup ("driver on the way"). Aligned to the
// shipped green/yellow cards: same 250px banner, same big mono label,
// same right-side logo lockup, and the SAME rounded driver panel as the
// green card (teal-tinted) with the transparent car photo + plate under
// it. The tracking link goes in the WhatsApp message (image caption),
// not inside the image.
//
// Same fonts/elements as the green card; only the colour is teal.
// ============================================================

import {
  W, PAD, STRIP_H, C, F, esc, splitWhen,
  logoLockup, plateSvg, plateDims, circlePhoto, renderPng, idStripSvg, ID_STRIP_H,
} from './gozyCardKit';

export interface ArrivalCardModel {
  etaMinutes: number;                 // e.g. 15 -> "15 MIN TO PICKUP"
  driver: { name: string; carLine: string; plate: string };
  faceDataUri?: string;
  carDataUri?: string;
  bookingRef?: string;                // e.g. "A6914" — shown top-left in the banner
  gozyId?: string;                    // Fix 1: the member's gozy ID next to REF
}

const BANNER_H = 250 + ID_STRIP_H;   // the REF / GOZY ID strip sits on top (AK, 19 Nov)
const PANEL_H = 268;
const TEAL_PANEL = '#ECF4F4', TEAL_PANEL_LINE = '#CFE0E0';

function truncName(t: string, max: number): string {
  const s = t ?? '';
  return s.length <= max ? s : s.slice(0, Math.max(1, max - 1)).replace(/[\s,]+$/, '') + '…';
}

export function buildArrivalCardSvg(m: ArrivalCardModel): string {
  const panelY = BANNER_H + 44;
  const noteY = panelY + PANEL_H + 58;
  const H = noteY + 30 + STRIP_H;

  // ---- banner (teal) — matches green/yellow banner proportions ----
  const mins = Math.max(0, Math.round(Number(m.etaMinutes) || 0));   // past pickup (late Start tap) → "0 MIN TO PICKUP"
  const eta = `${mins}`;            // Build 24a (AK): "15 MIN TO PICKUP", no tilde
  let banner = `<rect width="${W}" height="${BANNER_H}" fill="${C.teal}"/>`
    + `<g transform="translate(0,${ID_STRIP_H})">`
    + `<circle cx="${PAD + 20}" cy="78" r="23" fill="none" stroke="rgba(255,255,255,0.4)" stroke-width="4"/>`
    + `<circle cx="${PAD + 20}" cy="78" r="12" fill="${C.white}"/>`
    + `<text x="${PAD + 58}" y="91" font-family=${JSON.stringify(F.mono)} font-size="39" font-weight="700" letter-spacing="3" fill="${C.white}">DRIVER ON THE WAY</text>`;
  const etaW = eta.length * 54;
  banner += `<text x="${PAD}" y="192" font-family=${JSON.stringify(F.display)} font-size="98" font-weight="800" letter-spacing="-2" fill="${C.white}">${esc(eta)}</text>`
    + `<text x="${PAD + etaW + 26}" y="182" font-family=${JSON.stringify(F.mono)} font-size="34" font-weight="700" letter-spacing="3" fill="rgba(255,255,255,0.9)">MIN TO PICKUP</text>`
    + logoLockup(W - PAD, 48);
  banner += `</g>` + idStripSvg(W, '#135F66', m.bookingRef, m.gozyId);

  // ---- driver panel — identical to the green card, teal-tinted ----
  const faceR = 76, faceCx = PAD + 34 + faceR, faceCy = panelY + PANEL_H / 2;
  const textX = faceCx + faceR + 32;
  const carW = 300, carH = 158, carX = W - PAD - 34 - carW, carY = panelY + 22;
  const carCx = carX + carW / 2;
  const pdFull = plateDims(m.driver.plate);
  const plateScale = Math.max(0.62, Math.min(1, carW / pdFull.w));
  const plateW = Math.round(pdFull.w * plateScale);
  const plateX = Math.min(W - PAD - 14 - plateW, Math.round(carCx - plateW / 2));
  const plateY = carY + carH + 14;
  const nameMax = Math.floor((carX - 28 - textX) / 28);
  const carLineMax = Math.floor((carX - 28 - textX) / 20);
  const carImg = m.carDataUri
    ? `<image x="${carX}" y="${carY}" width="${carW}" height="${carH}" href="${m.carDataUri}" preserveAspectRatio="xMidYMid meet"/>`
    : `<rect x="${carX}" y="${carY}" width="${carW}" height="${carH}" rx="16" fill="#EAF3F3"/>`
      + `<text x="${carCx}" y="${carY + carH / 2 + 7}" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="20" fill="#8FA8A8">car photo</text>`;
  const panel = `<rect x="${PAD}" y="${panelY}" width="${W - 2 * PAD}" height="${PANEL_H}" rx="32" fill="${TEAL_PANEL}" stroke="${TEAL_PANEL_LINE}" stroke-width="2.5"/>`
    + circlePhoto(faceCx, faceCy, faceR, C.teal, 'gz-face-a', m.faceDataUri, m.driver.name)
    + `<text x="${textX}" y="${panelY + 74}" font-family=${JSON.stringify(F.mono)} font-size="24" font-weight="700" letter-spacing="3" fill="${C.tealDeep}">YOUR DRIVER:</text>`
    + `<text x="${textX}" y="${panelY + 134}" font-family=${JSON.stringify(F.display)} font-size="50" font-weight="800" letter-spacing="-0.9" fill="${C.ink}">${esc(truncName(m.driver.name, nameMax))}</text>`
    + `<text x="${textX}" y="${panelY + 182}" font-family=${JSON.stringify(F.sans)} font-size="40" font-weight="500" fill="${C.dk}">${esc(truncName(m.driver.carLine, carLineMax))}</text>`
    + carImg + plateSvg(plateX, plateY, m.driver.plate, plateScale);

  const note = `<text x="${PAD}" y="${noteY}" font-family=${JSON.stringify(F.sans)} font-size="40" font-style="italic" fill="${C.mut}">Track your driver live with the link below.</text>`;

  return `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`
    + `<rect width="${W}" height="${H}" fill="${C.white}"/>`
    + banner + panel + note
    + `<rect x="0" y="${H - STRIP_H}" width="${W}" height="${STRIP_H}" fill="${C.mint}"/>`
    + `</svg>`;
}

export function renderArrivalCardPng(m: ArrivalCardModel): Buffer {
  return renderPng(buildArrivalCardSvg(m));
}
