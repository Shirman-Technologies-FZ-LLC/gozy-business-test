// ============================================================
// GOZY — PRE-BOOKING ("YELLOW") CARD RENDERER — v2 (drop-in)
// File: apps/api/src/templates/preBookingRenderer.ts
//
// v2 — "same width" fix (Option B, identical elements):
//   • SINGLE-trip cards (0 stops) render EXACTLY as before (byte-for-byte).
//   • MULTI-trip cards (1+ stops) use the SAME layout, fonts, and spacing,
//     only on a wider auto-sized canvas so WhatsApp shows them (near) full
//     width. Every element is identical to the single card.
//
// Same exports as v1 (buildCardSvg, renderCardPng) and same model.
// ============================================================

import {
  W, PAD, STRIP_H, C, F, esc, wrap, splitWhen, logoLockup, routeIcon, renderPng,
  STD_W, standardSvg, fitWidth, rowContent, idStripSvg, ID_STRIP_H } from './gozyCardKit';

interface PreBookingCardModel {
  header: { label: string; timeEmoji?: string; timeText: string };
  gozyId?: string;   // Fix 1: the member's gozy ID, top-left of the banner
  rows: Array<{ emoji?: string; label: string; address: string; place_name?: string; tag?: string; access_point?: string }>;
  buttons?: Array<{ id: string; title: string }>;
}

const BANNER_H = 250 + ID_STRIP_H;   // the REF / GOZY ID strip sits on top (AK, 19 Nov)
const ICON_CX = PAD + 20;
const TEXT_X = PAD + 96;
const ADDR_CHARS = 40, ADDR_LINES = 2;
function addrCharsFor(width: number): number { return Math.max(ADDR_CHARS, Math.round((width - 170) / 21)); }

interface RowCalc { label: 'Pickup' | 'Stop' | 'Drop-off'; disp: string; name: string; nameRest: string[]; addrLines: string[]; h: number; }

function capFirst(s: string): string { const t = (s ?? '').trim(); return t ? t.charAt(0).toUpperCase() + t.slice(1) : t; }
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
function calcRow(r: any, disp: string, placeChars: number, _noPlaceChars: number): RowCalc {
  const label = (r.label === 'Pickup' || r.label === 'Stop') ? r.label : 'Drop-off';
  const rc = rowContent(r.tag, r.place_name, r.address, r.access_point);
  const addrLines = rc.address ? wrap(rc.address, placeChars, ADDR_LINES) : [];
  // The bold line (access point + name) wraps to a second bold line if long.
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
  const noteY = bodyTop + rowsH + 40;
  return noteY + 30 + STRIP_H;
}
// The one true renderer for BOTH single and multi. `width` is the only diff.
function render(m: PreBookingCardModel, rows: RowCalc[], width: number, minH = 0): string {
  const bodyTop = BANNER_H + 50;
  const rowsH = rows.reduce((a, r) => a + r.h, 0);
  const naturalH = bodyTop + rowsH + 40 + 30 + STRIP_H;
  const H = Math.max(naturalH, minH);
  const noteY = H - 30 - STRIP_H;   // note + strip pinned to the bottom
  const { day, time } = splitWhen(m.header.timeText);

  let banner = `<rect width="${width}" height="${BANNER_H}" fill="${C.amber}"/>`
    + `<g transform="translate(0,${ID_STRIP_H})">`
    + `<text x="${PAD}" y="91" font-family=${JSON.stringify(F.mono)} font-size="39" font-weight="700" letter-spacing="3" fill="${C.white}">${esc((m.header.label || 'Confirm your ride').toUpperCase())}</text>`;
  let timeX = PAD;
  if (day) {
    const pillW = day.length * 22 + 62;
    banner += `<rect x="${PAD}" y="120" width="${pillW}" height="72" rx="18" fill="${C.white}"/>`
      + `<text x="${PAD + pillW / 2}" y="170" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="38" font-weight="700" letter-spacing="3" fill="${C.amberDeep}">${esc(day.toUpperCase())}</text>`;
    timeX = PAD + pillW + 32;
  }
  banner += `<text x="${timeX}" y="192" font-family=${JSON.stringify(F.display)} font-size="98" font-weight="800" letter-spacing="-2" fill="${C.white}">${esc(time)}</text>`
    + logoLockup(width - PAD, 48);
  banner += `</g>` + idStripSvg(width, C.amberDeep, undefined, m.gozyId);

  let body = ''; let y = bodyTop;
  rows.forEach((r, i) => {
    const iconCy = y + 38;
    body += routeIcon(r.label, ICON_CX, iconCy, C.amber);
    const GAP = 18;
    const head = 58;
    body += `<text x="${TEXT_X}" y="${y + 58}" font-family=${JSON.stringify(F.display)} font-size="${head}" font-weight="800" letter-spacing="-1">`
      + `<tspan fill="${C.amberDeep}">${esc(r.disp)}:</tspan>`
      + `<tspan dx="${GAP}" fill="${C.ink}">${esc(r.name)}</tspan></text>`;
    r.nameRest.forEach((ln, li) => {
      body += `<text x="${TEXT_X}" y="${y + 58 + (li + 1) * 62}" font-family=${JSON.stringify(F.display)} font-size="${head}" font-weight="800" letter-spacing="-1" fill="${C.ink}">${esc(ln)}</text>`;
    });
    const addrTop = y + 112 + r.nameRest.length * 62;
    r.addrLines.forEach((ln, li) => {
      body += `<text x="${TEXT_X}" y="${addrTop + li * 54}" font-family=${JSON.stringify(F.sans)} font-size="43" font-weight="500" fill="${C.mutSoft}">${esc(ln)}</text>`;
    });
    if (i < rows.length - 1) {
      body += `<line x1="${ICON_CX}" y1="${iconCy + 30}" x2="${ICON_CX}" y2="${y + r.h + 16}" stroke="${C.amberLine}" stroke-width="6"/>`;
    }
    y += r.h;
  });

  const note = `<text x="${PAD}" y="${noteY}" font-family=${JSON.stringify(F.sans)} font-size="40" font-style="italic" fill="${C.mut}">Tap Confirm below to lock your ride.</text>`;
  return standardSvg(
    `<rect width="${width}" height="${H}" fill="${C.white}"/>`
    + banner + body + note
    + `<rect x="0" y="${H - STRIP_H}" width="${width}" height="${STRIP_H}" fill="${C.sand}"/>`,
    width, H);
}

export function buildCardSvg(m: PreBookingCardModel): string {
  const totalStops = m.rows.filter(r => r.label === 'Stop').length;
  let stopN = 0;
  const disps = m.rows.map(r => {
    if (r.label === 'Pickup') return 'Pickup';
    if (r.label === 'Stop') { stopN++; return totalStops > 1 ? `Stop ${stopN}` : 'Stop'; }
    return 'Drop-off';
  });

  // Standard canvas: grow the virtual width only when the content needs it,
  // then pin the bottom and let the frame scale everything uniformly.
  const makeRows = (width: number) => m.rows.map((r, i) => calcRow(r, disps[i], addrCharsFor(width), addrCharsFor(width)));
  const { vw, vh } = fitWidth((width) => cardHeight(makeRows(width)), STD_W);
  return render(m, makeRows(vw), vw, vh);
}

export function renderCardPng(m: PreBookingCardModel): Buffer {
  return renderPng(buildCardSvg(m));
}
