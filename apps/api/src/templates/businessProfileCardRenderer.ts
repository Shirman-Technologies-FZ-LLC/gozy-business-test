// ============================================================
// GOZY BUSINESS — PROFILE CARD (sent right after activation)
// File: apps/api/src/templates/businessProfileCardRenderer.ts
// Same frame and kit as the B2C welcome card. Business shows no tokens or balances
// (users never see them) and no main driver (cars are never fixed to a person).
// ============================================================

import { PAD, STRIP_H, C, F, esc, logoLockup, renderPng, STD_W, STD_H, standardSvg } from './gozyCardKit';
import { lineIcon } from './welcomeCardRenderer';

export interface BusinessProfileCardModel {
  name: string;          // "Ravi Kumar"
  gozyId: string;        // "DC950-9412"
  company: string;       // "ACME Trading"
  role: string;          // "User" | "Executive" | "Admin" | "Guest"
  baseOffice: string;    // "ACME HQ, Business Bay"
  cars: string;          // "Team cars" | "Executive cars" | "Executive first" | "Any car"
  dedicatedCar?: boolean;
}

const BANNER_H = 250;

export function buildBusinessProfileCardSvg(m: BusinessProfileCardModel): string {
  const W = STD_W, H = STD_H;
  const room = W - PAD - 300 - PAD;
  const nameSize = Math.max(40, Math.min(84, Math.floor(room / (Math.max(1, m.name.length) * 0.54))));
  const banner =
    `<rect width="${W}" height="${BANNER_H}" fill="${C.teal}"/>` +
    `<text x="${PAD}" y="80" font-family=${JSON.stringify(F.mono)} font-size="36" font-weight="700" letter-spacing="3" fill="${C.white}">WELCOME TO GOZY</text>` +
    `<text x="${PAD}" y="186" font-family=${JSON.stringify(F.display)} font-size="${nameSize}" font-weight="800" letter-spacing="-2" fill="${C.white}">${esc(m.name)}</text>` +
    logoLockup(W - PAD, 48);

  const rows = [
    { icon: 'id', label: 'Gozy ID', value: m.gozyId },
    { icon: 'ticket', label: 'Company', value: m.company },
    { icon: 'balance', label: 'Role', value: m.role },
    { icon: 'pin', label: 'Base office', value: m.baseOffice },
  ];
  let body = '';
  let y = BANNER_H + 18;
  const ICON_CX = PAD + 24, TEXT_X = PAD + 82, STEP = 82;
  for (const r of rows) {
    const base = y + 54;
    body += lineIcon(r.icon, ICON_CX, base - 14, C.teal);
    body += `<text x="${TEXT_X}" y="${base}">`
      + `<tspan font-family=${JSON.stringify(F.sans)} font-size="41" font-weight="700" fill="${C.tealDeep}">${esc(r.label)}:</tspan>`
      + `<tspan dx="14" font-family=${JSON.stringify(F.sans)} font-size="40" font-weight="500" fill="${C.ink2}">${esc(r.value)}</tspan></text>`;
    body += `<rect x="${PAD}" y="${y + STEP - 2}" width="${W - 2 * PAD}" height="2" fill="${C.tealLine}"/>`;
    y += STEP;
  }

  const panelY = y + 14, PANEL_H = 168;
  const panel = `<rect x="${PAD}" y="${panelY}" width="${W - 2 * PAD}" height="${PANEL_H}" rx="28" fill="#EEF5F5" stroke="${C.tealLine}" stroke-width="2.5"/>`
    + `<text x="${PAD + 36}" y="${panelY + 52}" font-family=${JSON.stringify(F.mono)} font-size="22" font-weight="700" letter-spacing="3" fill="${C.tealDeep}">YOUR CARS:</text>`
    + `<text x="${PAD + 36}" y="${panelY + 106}" font-family=${JSON.stringify(F.display)} font-size="44" font-weight="800" letter-spacing="-0.9" fill="${C.ink}">${esc(m.cars)}</text>`
    + `<text x="${PAD + 36}" y="${panelY + 148}" font-family=${JSON.stringify(F.sans)} font-size="32" font-weight="500" fill="${C.dk}">${esc(m.dedicatedCar ? 'A car is always kept free for you.' : 'Day and night, from your company fleet.')}</text>`;

  const nY = panelY + PANEL_H + 52;
  const note = [`Just write what you need, like to your own driver:`, `"office tomorrow 8:30" · "come" · "airport Thursday".`]
    .map((ln, i) => `<text x="${PAD}" y="${nY + i * 44}" font-family=${JSON.stringify(F.sans)} font-size="34" font-weight="500" fill="${C.ink2}">${esc(ln)}</text>`).join('');

  const naturalH = nY + 44 + 36 + STRIP_H;
  const HH = Math.max(H, naturalH);
  return standardSvg(
    `<rect width="${W}" height="${HH}" fill="${C.white}"/>` + banner + body + panel + note +
    `<rect x="0" y="${HH - STRIP_H}" width="${W}" height="${STRIP_H}" fill="${C.tealLine}"/>`,
    W, HH,
  );
}

export function renderBusinessProfileCardPng(m: BusinessProfileCardModel): Buffer {
  return renderPng(buildBusinessProfileCardSvg(m));
}
