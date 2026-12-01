// ============================================================
// GOZY — CONFIRMED ("GREEN") CARD RENDERER — Status Banner v2
// File: apps/api/src/templates/confirmedCardRenderer.ts (drop-in)
//
// v2 — "same width" fix (Option B, identical elements):
//   • SINGLE-trip cards (0 stops) render EXACTLY as before (byte-for-byte).
//   • MULTI-trip cards (1+ stops) use the SAME layout, SAME fonts, SAME
//     driver panel, SAME spacing as the single card — only rendered on a
//     wider canvas (auto-sized) so WhatsApp shows the taller card at
//     (near) full width instead of a shrunken narrow one.
//   Every element is identical to single-trip; nothing is shrunk in the
//   design. Multi cards display a little smaller only because they are
//   taller (more stops) — that part is WhatsApp's scaling, unavoidable.
//
// Same exports & model as v1 (buildConfirmedCardSvg / renderConfirmedCardPng).
// ============================================================

import {
  W, PAD, STRIP_H, C, F, esc, wrap, splitWhen,
  logoLockup, routeIcon, plateSvg, plateDims, circlePhoto, renderPng, idStripSvg, ID_STRIP_H,
  STD_W, standardSvg, fitWidth, rowContent,
} from './gozyCardKit';

export interface ConfirmedCardRow {
  label: 'Pickup' | 'Stop' | 'Drop-off';
  place_name?: string;    // Google place name (never the customer's tag)
  tag?: string;           // the customer's own name for the place ("Home")
  access_point?: string;  // chosen door, e.g. "Grand Parking P2"
  address: string;
}
export interface ConfirmedCardModel {
  when_label: string;
  rows: ConfirmedCardRow[];
  driver: { name: string; carLine: string; plate: string };
  faceDataUri?: string;
  carDataUri?: string;
  bookingRef?: string;   // e.g. "A6914" — shown top-left in the banner
  gozyId?: string;       // Fix 1: the member's gozy ID (DR83721-1), next to REF
  bannerTitle?: string;  // B3: "COMMUTE RIDE" on the commute check-in card (default RIDE CONFIRMED)
  driverLabel?: string;  // B3: "YOUR DRIVER:" when the ride's driver is not the main one (default YOUR MAIN DRIVER:)
}

const BANNER_H = 250 + ID_STRIP_H;   // the REF / GOZY ID strip sits on top (AK, 19 Nov)
const ICON_CX = PAD + 20;
const TEXT_X = PAD + 96;
const PANEL_H = 268;

// WhatsApp display box (measured on AK's phone). Cards taller than ~BOX ratio
// get scaled down; we pick the multi-card canvas WIDTH so the card shows at
// (near) full width, with all elements/fonts identical to the single card.
const ADDR_CHARS = 40, ADDR_LINES = 2;     // single-trip wrapping (unchanged)
// wider cards let long addresses use the extra width (same font); count of
// characters that fit on one line at a given canvas width.
function addrCharsFor(width: number): number { return Math.max(ADDR_CHARS, Math.round((width - 170) / 21)); }

interface RowCalc { label: 'Pickup' | 'Stop' | 'Drop-off'; disp: string; name: string; nameRest: string[]; addrLines: string[]; h: number; }

function capFirst(s: string): string {
  const t = (s ?? '').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}
function wrapOffset(text: string, firstMax: number, restMax: number, maxLines: number): string[] {
  const words = (text ?? '').trim().split(/\s+/).filter(Boolean);
  const lines: string[] = []; let cur = ''; let max = firstMax;
  for (const w of words) {
    if (!cur) { cur = w; }
    else if ((cur + ' ' + w).length <= max) { cur += ' ' + w; }
    else { lines.push(cur); cur = w; max = restMax; if (lines.length >= maxLines) break; }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  if (lines.length > maxLines) lines.length = maxLines;
  return lines;
}

// Row content rule (Build 6): access point, then tag or place name, bold;
// address line = access point + place name + full address.
function calcRow(r: ConfirmedCardRow, disp: string, placeChars: number, _noPlaceChars: number): RowCalc {
  const label = (r.label === 'Pickup' || r.label === 'Stop') ? r.label : 'Drop-off';
  const rc = rowContent(r.tag, r.place_name, r.address, r.access_point);
  const addrLines = rc.address ? wrap(rc.address, placeChars, ADDR_LINES) : [];
  const nameChars = Math.max(10, Math.round(placeChars * 0.72) - (disp.length + 2));
  const nl = wrap(capFirst(rc.name), nameChars, 2);
  return {
    label, disp,
    name: nl[0] ?? '',
    nameRest: nl.slice(1),
    addrLines,
    h: 80 + nl.slice(1).length * 62 + addrLines.length * 54 + 22,
  };
}

function cardHeight(rows: RowCalc[]): number {
  const bodyTop = BANNER_H + 50;
  const rowsH = rows.reduce((a, r) => a + r.h, 0);
  const panelY = bodyTop + rowsH + 20;
  const noteY = panelY + PANEL_H + 58;
  return noteY + 30 + STRIP_H;
}

// The one true renderer — used for BOTH single and multi. `width` is the only
// thing that differs (single = 1200; multi = auto-sized). Every element,
// font, and spacing value is identical.
function render(m: ConfirmedCardModel, rows: RowCalc[], width: number, minH = 0): string {
  const bodyTop = BANNER_H + 50;
  const rowsH = rows.reduce((a, r) => a + r.h, 0);
  const naturalH = bodyTop + rowsH + 20 + PANEL_H + 58 + 30 + STRIP_H;
  const H = Math.max(naturalH, minH);
  // Driver panel + note + strip pinned to the bottom edge.
  const noteY = H - 30 - STRIP_H;
  const panelY = noteY - 58 - PANEL_H;
  const { day, time } = splitWhen(m.when_label);

  let banner = `<rect width="${width}" height="${BANNER_H}" fill="${C.green}"/>`
    + `<g transform="translate(0,${ID_STRIP_H})">`
    + `<circle cx="${PAD + 20}" cy="78" r="21" fill="${C.white}"/>`
    + `<path d="M${PAD + 11} 78 l6 7 l13 -14" stroke="${C.green}" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
    + `<text x="${PAD + 58}" y="91" font-family=${JSON.stringify(F.mono)} font-size="39" font-weight="700" letter-spacing="3" fill="${C.white}">${esc(m.bannerTitle ?? 'RIDE CONFIRMED')}</text>`;
  let timeX = PAD;
  if (day) {
    const pillW = day.length * 22 + 62;
    banner += `<rect x="${PAD}" y="120" width="${pillW}" height="72" rx="18" fill="${C.white}"/>`
      + `<text x="${PAD + pillW / 2}" y="170" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="38" font-weight="700" letter-spacing="3" fill="${C.greenDeep}">${esc(day.toUpperCase())}</text>`;
    timeX = PAD + pillW + 32;
  }
  banner += `<text x="${timeX}" y="192" font-family=${JSON.stringify(F.display)} font-size="98" font-weight="800" letter-spacing="-2" fill="${C.white}">${esc(time)}</text>`
    + logoLockup(width - PAD, 48);
  banner += `</g>` + idStripSvg(width, C.greenDeep, m.bookingRef, m.gozyId);

  let body = ''; let y = bodyTop;
  rows.forEach((r, i) => {
    const iconCy = y + 38;
    body += routeIcon(r.label, ICON_CX, iconCy, C.green);
    const GAP = 18;
    const head = 58;
    body += `<text x="${TEXT_X}" y="${y + 58}" font-family=${JSON.stringify(F.display)} font-size="${head}" font-weight="800" letter-spacing="-1">`
      + `<tspan fill="${C.greenDeep}">${esc(r.disp)}:</tspan>`
      + `<tspan dx="${GAP}" fill="${C.ink}">${esc(r.name)}</tspan></text>`;
    r.nameRest.forEach((ln, li) => {
      body += `<text x="${TEXT_X}" y="${y + 58 + (li + 1) * 62}" font-family=${JSON.stringify(F.display)} font-size="${head}" font-weight="800" letter-spacing="-1" fill="${C.ink}">${esc(ln)}</text>`;
    });
    const addrTop = y + 112 + r.nameRest.length * 62;
    r.addrLines.forEach((ln, li) => {
      body += `<text x="${TEXT_X}" y="${addrTop + li * 54}" font-family=${JSON.stringify(F.sans)} font-size="43" font-weight="500" fill="${C.mutSoft}">${esc(ln)}</text>`;
    });
    if (i < rows.length - 1) {
      body += `<line x1="${ICON_CX}" y1="${iconCy + 30}" x2="${ICON_CX}" y2="${y + r.h + 16}" stroke="${C.greenLine}" stroke-width="6"/>`;
    }
    y += r.h;
  });

  const faceR = 76, faceCx = PAD + 34 + faceR, faceCy = panelY + PANEL_H / 2;
  const textX = faceCx + faceR + 32;
  const carW = 300, carH = 158, carX = width - PAD - 34 - carW, carY = panelY + 22;
  const carCx = carX + carW / 2;
  const pdFull = plateDims(m.driver.plate);
  const plateScale = Math.max(0.62, Math.min(1, carW / pdFull.w));
  const plateW = Math.round(pdFull.w * plateScale);
  const plateX = Math.min(width - PAD - 14 - plateW, Math.round(carCx - plateW / 2));
  const plateY = carY + carH + 14;
  const nameMax = Math.floor((carX - 28 - textX) / 28);
  const carLineMax = Math.floor((carX - 28 - textX) / 20);
  const carImg = m.carDataUri
    ? `<image x="${carX}" y="${carY}" width="${carW}" height="${carH}" href="${m.carDataUri}" preserveAspectRatio="xMidYMid meet"/>`
    : `<rect x="${carX}" y="${carY}" width="${carW}" height="${carH}" rx="16" fill="#EEF4EC"/>`
      + `<text x="${carCx}" y="${carY + carH / 2 + 7}" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="20" fill="#8FA89A">car photo</text>`;
  const panel = `<rect x="${PAD}" y="${panelY}" width="${width - 2 * PAD}" height="${PANEL_H}" rx="32" fill="${C.greenPanel}" stroke="${C.greenPanelLine}" stroke-width="2.5"/>`
    + circlePhoto(faceCx, faceCy, faceR, C.green, 'gz-face', m.faceDataUri, m.driver.name)
    + `<text x="${textX}" y="${panelY + 74}" font-family=${JSON.stringify(F.mono)} font-size="24" font-weight="700" letter-spacing="3" fill="${C.greenDeep}">${esc(m.driverLabel ?? 'YOUR MAIN DRIVER:')}</text>`
    + `<text x="${textX}" y="${panelY + 134}" font-family=${JSON.stringify(F.display)} font-size="50" font-weight="800" letter-spacing="-0.9" fill="${C.ink}">${esc(truncName(m.driver.name, nameMax))}</text>`
    + `<text x="${textX}" y="${panelY + 182}" font-family=${JSON.stringify(F.sans)} font-size="40" font-weight="500" fill="${C.dk}">${esc(truncName(m.driver.carLine, carLineMax))}</text>`
    + carImg + plateSvg(plateX, plateY, m.driver.plate, plateScale);
  const note = `<text x="${PAD}" y="${noteY}" font-family=${JSON.stringify(F.sans)} font-size="40" font-style="italic" fill="${C.mut}">We’ll message you 15 min before pickup.</text>`;

  return standardSvg(
    `<rect width="${width}" height="${H}" fill="${C.white}"/>`
    + banner + body + panel + note
    + `<rect x="0" y="${H - STRIP_H}" width="${width}" height="${STRIP_H}" fill="${C.mint}"/>`,
    width, H);
}

export function buildConfirmedCardSvg(m: ConfirmedCardModel): string {
  const totalStops = m.rows.filter(r => r.label === 'Stop').length;
  let stopN = 0;
  const disps = m.rows.map(r => {
    if (r.label === 'Pickup') return 'Pickup';
    if (r.label === 'Stop') { stopN++; return totalStops > 1 ? `Stop ${stopN}` : 'Stop'; }
    return 'Drop-off';
  });

  // Standard canvas: grow the virtual width only when the content needs it,
  // then pin the driver panel to the bottom and scale the frame uniformly.
  const makeRows = (width: number) => m.rows.map((r, i) => calcRow(r, disps[i], addrCharsFor(width), addrCharsFor(width)));
  const { vw, vh } = fitWidth((width) => cardHeight(makeRows(width)), STD_W);
  return render(m, makeRows(vw), vw, vh);
}

function truncName(t: string, max: number): string {
  const s = t ?? '';
  return s.length <= max ? s : s.slice(0, Math.max(1, max - 1)).replace(/[\s,]+$/, '') + '…';
}

export function renderConfirmedCardPng(m: ConfirmedCardModel): Buffer {
  return renderPng(buildConfirmedCardSvg(m));
}
