// ============================================================
// GOZY — WELCOME CARD RENDERER (Card 1)
// File: apps/api/src/templates/welcomeCardRenderer.ts
//
// Build 2 (27 Sep) → B2 commute onboarding (AK confirmed 29–30 Oct 2026):
//   WELCOME TO GOZY · name · FOUNDING MEMBER seal (founding members only)
//   Gozy ID · Package · Starting balance (+ token rule) · Valid for (last day) ·
//   Saved places · main driver box + the driver line.
// Same standard frame (1200 x 1060) and kit as the other cards.
// ============================================================

import { PAD, STRIP_H, C, F, esc, logoLockup, renderPng, STD_W, STD_H, standardSvg, circlePhoto, carPhoto, plateSvg, plateDims } from './gozyCardKit';
import { gMark } from './gozyG';

export interface WelcomeCardModel {
  name: string;          // "Mr Alishir"
  gozyId: string;        // "DR83721-1"
  packageName: string;   // "Commute Flex"
  tokens: number;        // 44
  km?: number;           // 880 (omitted → not shown)
  validLabel: string;    // "Mon 2 Nov – Tue 1 Dec (last day)"
  places?: string[];     // ["Home", "Office"]
  founding?: boolean;    // the gold FOUNDING MEMBER seal
  driver?: { name: string; carLine: string; plate: string };
  faceDataUri?: string;
  carDataUri?: string;
}

export const TOKEN_RULE_LINE = '1 ride = 1 token, each stop on the way = 0.5 token';

const BANNER_H = 250;

// Simple geometric icons in the brand colour (the card engine has no emoji font).
export function lineIcon(kind: string, cx: number, cy: number, color: string): string {
  switch (kind) {
    case 'id':
      return `<rect x="${cx - 24}" y="${cy - 16}" width="48" height="32" rx="6" fill="none" stroke="${color}" stroke-width="5"/>`
           + `<circle cx="${cx - 10}" cy="${cy}" r="6" fill="${color}"/><rect x="${cx + 2}" y="${cy - 6}" width="14" height="4" fill="${color}"/><rect x="${cx + 2}" y="${cy + 2}" width="14" height="4" fill="${color}"/>`;
    case 'ticket':
      return `<path d="M${cx - 24},${cy - 14} h48 v9 a5,5 0 0 0 0,10 v9 h-48 v-9 a5,5 0 0 0 0,-10 z" fill="none" stroke="${color}" stroke-width="5" stroke-linejoin="round"/>`
           + `<rect x="${cx - 4}" y="${cy - 8}" width="4" height="16" fill="${color}"/>`;
    case 'balance':
      return `<circle cx="${cx}" cy="${cy}" r="19" fill="none" stroke="${color}" stroke-width="5"/><circle cx="${cx}" cy="${cy}" r="8" fill="${color}"/>`;
    case 'calendar':
      return `<rect x="${cx - 20}" y="${cy - 16}" width="40" height="36" rx="5" fill="none" stroke="${color}" stroke-width="5"/>`
           + `<rect x="${cx - 20}" y="${cy - 16}" width="40" height="11" fill="${color}"/>`
           + `<rect x="${cx - 10}" y="${cy + 2}" width="6" height="6" fill="${color}"/><rect x="${cx + 2}" y="${cy + 2}" width="6" height="6" fill="${color}"/>`;
    default:
      return `<path d="M${cx},${cy + 22} C${cx - 18},${cy} ${cx - 18},${cy - 16} ${cx},${cy - 20} C${cx + 18},${cy - 16} ${cx + 18},${cy} ${cx},${cy + 22} z" fill="${color}"/>`
           + `<circle cx="${cx}" cy="${cy - 6}" r="6" fill="${C.white}"/>`;
  }
}

/** Round gold seal: dashed inner ring, the g, FOUNDING / MEMBER. */
function foundingSeal(cx: number, cy: number, r = 86): string {
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${C.amber}"/>`
    + `<circle cx="${cx}" cy="${cy}" r="${r - 10}" fill="none" stroke="${C.white}" stroke-width="2.5" stroke-dasharray="3 6" stroke-linecap="round" opacity="0.9"/>`
    + gMark(cx, cy - 26, 62)
    + `<text x="${cx}" y="${cy + 30}" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="17" font-weight="700" letter-spacing="2" fill="${C.white}">FOUNDING</text>`
    + `<text x="${cx}" y="${cy + 52}" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="17" font-weight="700" letter-spacing="2" fill="${C.white}">MEMBER</text>`;
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));

export function buildWelcomeCardSvg(m: WelcomeCardModel): string {
  const W = STD_W, H = STD_H;
  const SEAL_CX = 720, SEAL_R = 86;
  // the name never runs under the seal (founding) or the logo
  const room = (m.founding ? SEAL_CX - SEAL_R - 24 : W - PAD - 300) - PAD;
  const nameSize = Math.max(40, Math.min(84, Math.floor(room / (Math.max(1, m.name.length) * 0.54))));
  const banner =
    `<rect width="${W}" height="${BANNER_H}" fill="${C.teal}"/>` +
    `<text x="${PAD}" y="80" font-family=${JSON.stringify(F.mono)} font-size="36" font-weight="700" letter-spacing="3" fill="${C.white}">WELCOME TO GOZY</text>` +
    `<text x="${PAD}" y="186" font-family=${JSON.stringify(F.display)} font-size="${nameSize}" font-weight="800" letter-spacing="-2" fill="${C.white}">${esc(m.name)}</text>` +
    (m.founding ? foundingSeal(SEAL_CX, 125, SEAL_R) : '') +
    logoLockup(W - PAD, 48);

  // Saved places: one line; beyond what fits → "+N more"
  const tags = (m.places ?? []).map(p => p.charAt(0).toUpperCase() + p.slice(1));
  let placesLine = 'Not yet';
  if (tags.length) {
    const MAX = 34;
    let line = '', used = 0;
    for (const t of tags) {
      const cand = line ? `${line} · ${t}` : t;
      if (cand.length > MAX && line) break;
      line = cand.slice(0, MAX); used++;
    }
    placesLine = line + (tags.length > used ? ` +${tags.length - used} more` : '');
  }
  const balance = `${fmt(m.tokens)} tokens${m.km ? ` + ${m.km.toLocaleString('en-US')} km` : ''}`;
  const rows: Array<{ icon: string; label: string; value: string; sub?: string }> = [
    { icon: 'id', label: 'Gozy ID', value: m.gozyId },
    { icon: 'ticket', label: 'Package', value: m.packageName },
    { icon: 'balance', label: 'Starting balance', value: balance, sub: TOKEN_RULE_LINE },
    { icon: 'calendar', label: 'Valid for', value: m.validLabel },
    { icon: 'pin', label: 'Saved places', value: placesLine },
  ];
  let body = '';
  let y = BANNER_H + 18;
  const ICON_CX = PAD + 24, TEXT_X = PAD + 82, STEP = 82;
  rows.forEach((r, i) => {
    const base = y + 54;
    body += lineIcon(r.icon, ICON_CX, base - 14, C.teal);
    // label and value in the SAME family (resvg drops a line if fonts mix and the value has an "ffi" ligature — "Office")
    body += `<text x="${TEXT_X}" y="${base}">`
      + `<tspan font-family=${JSON.stringify(F.sans)} font-size="41" font-weight="700" fill="${C.tealDeep}">${esc(r.label)}:</tspan>`
      + `<tspan dx="14" font-family=${JSON.stringify(F.sans)} font-size="40" font-weight="500" fill="${C.ink2}">${esc(r.value)}</tspan></text>`;
    let extra = 0;
    if (r.sub) {
      body += `<text x="${TEXT_X}" y="${base + 44}" font-family=${JSON.stringify(F.sans)} font-size="28" font-weight="500" fill="${C.mut}">${esc(r.sub)}</text>`;
      extra = 40;
    }
    body += `<rect x="${PAD}" y="${y + STEP + extra - 2}" width="${W - 2 * PAD}" height="2" fill="${C.tealLine}"/>`;
    y += STEP + extra;
  });

  // Main driver box (photo · name · car · plate) or "Being assigned"
  const panelY = y + 14, PANEL_H = 168;
  let panel = `<rect x="${PAD}" y="${panelY}" width="${W - 2 * PAD}" height="${PANEL_H}" rx="28" fill="#EEF5F5" stroke="${C.tealLine}" stroke-width="2.5"/>`;
  if (m.driver) {
    const faceR = 56, faceCx = PAD + 26 + faceR, faceCy = panelY + PANEL_H / 2;
    const textX = faceCx + faceR + 28;
    const carW = 220, carH = 96, carX = W - PAD - 26 - carW, carY = panelY + 12;
    const carCx = carX + carW / 2;
    const pd = plateDims(m.driver.plate);
    const plateScale = Math.max(0.55, Math.min(0.9, carW / pd.w));
    const plateW = Math.round(pd.w * plateScale);
    const plateX = Math.min(W - PAD - 14 - plateW, Math.round(carCx - plateW / 2));
    panel += circlePhoto(faceCx, faceCy, faceR, C.teal, 'gz-wface', m.faceDataUri, m.driver.name)
      + `<text x="${textX}" y="${panelY + 52}" font-family=${JSON.stringify(F.mono)} font-size="22" font-weight="700" letter-spacing="3" fill="${C.tealDeep}">YOUR MAIN DRIVER:</text>`
      + `<text x="${textX}" y="${panelY + 104}" font-family=${JSON.stringify(F.display)} font-size="44" font-weight="800" letter-spacing="-0.9" fill="${C.ink}">${esc(m.driver.name)}</text>`
      + `<text x="${textX}" y="${panelY + 146}" font-family=${JSON.stringify(F.sans)} font-size="32" font-weight="500" fill="${C.dk}">${esc(m.driver.carLine)}</text>`
      + carPhoto(carX, carY, carW, carH, C.tealLine, 'gz-wcar', m.carDataUri)
      + (m.driver.plate.trim() ? plateSvg(plateX, carY + carH + 6, m.driver.plate, plateScale) : '');
  } else {
    panel += `<text x="${PAD + 36}" y="${panelY + 52}" font-family=${JSON.stringify(F.mono)} font-size="22" font-weight="700" letter-spacing="3" fill="${C.tealDeep}">YOUR MAIN DRIVER:</text>`
      + `<text x="${PAD + 36}" y="${panelY + 106}" font-family=${JSON.stringify(F.display)} font-size="44" font-weight="800" letter-spacing="-0.9" fill="${C.ink}">Being assigned</text>`
      + `<text x="${PAD + 36}" y="${panelY + 148}" font-family=${JSON.stringify(F.sans)} font-size="32" font-weight="500" fill="${C.dk}">You'll meet them on your first ride.</text>`;
  }

  const first = m.driver ? (m.driver.name.trim().split(' ')[0] || 'Your driver') : '';
  const noteLines = m.driver
    ? [`${first} is your main driver, the whole gozy fleet is his backup,`, `and you can switch your main driver anytime.`]
    : [`Your main driver is being assigned — the whole gozy fleet`, `is the backup, and you can switch your main driver anytime.`];
  const nY = panelY + PANEL_H + 52;
  const note = noteLines.map((ln, i) =>
    `<text x="${PAD}" y="${nY + i * 44}" font-family=${JSON.stringify(F.sans)} font-size="34" font-weight="500" fill="${C.ink2}">${esc(ln)}</text>`).join('');

  const naturalH = nY + 44 + 36 + STRIP_H;
  const HH = Math.max(H, naturalH);
  return standardSvg(
    `<rect width="${W}" height="${HH}" fill="${C.white}"/>` + banner + body + panel + note +
    `<rect x="0" y="${HH - STRIP_H}" width="${W}" height="${STRIP_H}" fill="${C.tealLine}"/>`,
    W, HH,
  );
}

export function renderWelcomeCardPng(m: WelcomeCardModel): Buffer {
  return renderPng(buildWelcomeCardSvg(m));
}
