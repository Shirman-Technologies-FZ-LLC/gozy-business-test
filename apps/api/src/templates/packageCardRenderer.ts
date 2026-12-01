// ============================================================
// GOZY — PACKAGE CARD (Card 2: "About Commute Flex package")
// File: apps/api/src/templates/packageCardRenderer.ts   (NEW, B2)
//
// Confirmed by AK 29–30 Oct 2026 (mockup on the "Commute Flex Onboarding"
// page). 1200 × 1686. Sent once, right after the welcome card, to Commute
// Flex members. The numbers (tokens, km) come from the package.
// ============================================================

import { PAD, STRIP_H, C, F, esc, logoLockup, renderPng } from './gozyCardKit';

export interface PackageCardModel {
  packageName: string;   // "Commute Flex"
  km: number;            // 880
}

const W = 1200, H = 1712;
const TILE_FILL = '#EAF3F3', WKND_FILL = '#FBF1E2', WKND_LINE = '#EBD6B5', BROWN = '#9A6A2A';

const mono = (x: number, y: number, size: number, fill: string, t: string, anchor = 'start', ls = 3) =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family=${JSON.stringify(F.mono)} font-size="${size}" font-weight="700" letter-spacing="${ls}" fill="${fill}">${esc(t)}</text>`;
const sans = (x: number, y: number, size: number, fill: string, t: string, weight = 500, anchor = 'start') =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family=${JSON.stringify(F.sans)} font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(t)}</text>`;

function coin(cx: number, cy: number, label: string, r = 20): string {
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${C.amber}"/>`
    + `<circle cx="${cx}" cy="${cy}" r="${r - 5}" fill="none" stroke="${C.white}" stroke-width="2" opacity="0.85"/>`
    + `<text x="${cx}" y="${cy + (label.length > 1 ? 5 : 7)}" text-anchor="middle" font-family=${JSON.stringify(F.sans)} font-size="${label.length > 1 ? 14 : 20}" font-weight="800" fill="${C.white}">${esc(label)}</text>`;
}
function sun(cx: number, cy: number): string {
  let rays = '';
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4, x1 = cx + Math.cos(a) * 17, y1 = cy + Math.sin(a) * 17, x2 = cx + Math.cos(a) * 25, y2 = cy + Math.sin(a) * 25;
    rays += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${C.amber}" stroke-width="4" stroke-linecap="round"/>`;
  }
  return `<circle cx="${cx}" cy="${cy}" r="11" fill="${C.amber}"/>` + rays;
}
function moon(cx: number, cy: number): string {
  return `<path d="M${cx + 6},${cy - 18} a19,19 0 1 0 12,30 a15,15 0 1 1 -12,-30 z" fill="${C.tealDeep}"/>`;
}
function car(cx: number, cy: number, color = C.amber): string {
  return `<path d="M${cx - 34},${cy + 6} v-10 q0,-6 6,-8 l10,-3 l8,-12 q3,-4 8,-4 h20 q5,0 8,4 l8,12 l10,3 q6,2 6,8 v10 z" fill="${color}"/>`
    + `<circle cx="${cx - 18}" cy="${cy + 8}" r="7" fill="${C.ink}"/><circle cx="${cx + 18}" cy="${cy + 8}" r="7" fill="${C.ink}"/>`;
}

type Icon = 'pin' | 'check' | 'bell' | 'x' | 'clock' | 'car' | 'plus' | 'renew';
function icon(kind: Icon, cx: number, cy: number): string {
  const s = C.teal;
  switch (kind) {
    case 'pin': return `<path d="M${cx},${cy + 17} C${cx - 14},${cy} ${cx - 14},${cy - 12} ${cx},${cy - 15} C${cx + 14},${cy - 12} ${cx + 14},${cy} ${cx},${cy + 17} z" fill="${s}"/><circle cx="${cx}" cy="${cy - 4}" r="5" fill="${C.white}"/>`;
    case 'check': return `<rect x="${cx - 16}" y="${cy - 14}" width="32" height="30" rx="4" fill="none" stroke="${s}" stroke-width="4"/><rect x="${cx - 16}" y="${cy - 14}" width="32" height="8" fill="${s}"/><path d="M${cx - 8},${cy + 4} l6,6 l11,-11" fill="none" stroke="${s}" stroke-width="4" stroke-linecap="round"/>`;
    case 'bell': return `<path d="M${cx - 13},${cy + 8} v-9 a13,13 0 0 1 26,0 v9 l4,4 h-34 z" fill="none" stroke="${s}" stroke-width="4" stroke-linejoin="round"/><circle cx="${cx}" cy="${cy + 15}" r="3.5" fill="${s}"/>`;
    case 'x': return `<circle cx="${cx}" cy="${cy}" r="16" fill="none" stroke="${s}" stroke-width="4"/><path d="M${cx - 6},${cy - 6} l12,12 M${cx + 6},${cy - 6} l-12,12" stroke="${s}" stroke-width="4" stroke-linecap="round"/>`;
    case 'clock': return `<circle cx="${cx}" cy="${cy}" r="16" fill="none" stroke="${s}" stroke-width="4"/><path d="M${cx},${cy - 9} v9 l6,5" fill="none" stroke="${s}" stroke-width="4" stroke-linecap="round"/>`;
    case 'car': return `<g transform="translate(${cx} ${cy}) scale(0.5) translate(${-cx} ${-cy + 8})">${car(cx, cy, C.amber)}</g>`;
    case 'plus': return `<circle cx="${cx}" cy="${cy}" r="16" fill="${C.green}"/><path d="M${cx - 8},${cy} h16 M${cx},${cy - 8} v16" stroke="${C.white}" stroke-width="4" stroke-linecap="round"/>`;
    default: return `<path d="M${cx + 13},${cy - 6} a15,15 0 1 0 2,10" fill="none" stroke="${s}" stroke-width="4" stroke-linecap="round"/><path d="M${cx + 16},${cy - 16} v11 h-11" fill="none" stroke="${s}" stroke-width="4" stroke-linecap="round"/>`;
  }
}

export function buildPackageCardSvg(m: PackageCardModel): string {
  let s = `<rect width="${W}" height="${H}" fill="${C.white}"/>`;
  // banner
  const titleSize = m.packageName.length > 16 ? 46 : 54;
  s += `<rect width="${W}" height="182" fill="${C.teal}"/>`
    + `<text x="${PAD}" y="112" font-family=${JSON.stringify(F.display)} font-size="${titleSize}" font-weight="800" letter-spacing="-1.2" fill="${C.white}">About ${esc(m.packageName)} package</text>`
    + logoLockup(W - PAD, 18);

  // labels
  s += mono(PAD, 222, 30, C.tealDeep, 'WEEKDAYS') + sans(PAD, 260, 30, C.tealDeep, 'your commute', 700);
  const tileW = 142, gap = 14, tY = 285, tH = 300;
  const tx = (i: number) => PAD + i * (tileW + gap);
  s += mono(tx(5), 222, 30, BROWN, 'WEEKEND') + sans(tx(5), 260, 30, BROWN, 'your personal driver', 700);

  const days = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
  days.forEach((d, i) => {
    const x = tx(i), cx = x + tileW / 2;
    if (i === 2) {   // Wed: skipped
      s += `<rect x="${x}" y="${tY}" width="${tileW}" height="${tH}" rx="20" fill="#F4F6F6" stroke="#B9C4C5" stroke-width="3" stroke-dasharray="10 8"/>`
        + mono(cx, tY + 50, 30, C.mutSoft, d, 'middle', 1)
        + sans(cx, tY + 148, 34, C.mutSoft, 'SKIP', 800, 'middle')
        + sans(cx, tY + 190, 26, C.mutSoft, 'tokens', 500, 'middle')
        + sans(cx, tY + 222, 26, C.mutSoft, 'stay', 500, 'middle');
    } else if (i < 5) {
      s += `<rect x="${x}" y="${tY}" width="${tileW}" height="${tH}" rx="20" fill="${TILE_FILL}" stroke="${C.tealLine}" stroke-width="2.5"/>`
        + mono(cx, tY + 50, 30, C.tealDeep, d, 'middle', 1)
        + sun(cx, tY + 92) + sans(cx, tY + 142, 26, C.ink, 'To work', 700, 'middle')
        + moon(cx, tY + 180) + sans(cx, tY + 228, 26, C.ink, 'Home', 700, 'middle')
        + coin(cx - 22, tY + 266, '1') + coin(cx + 22, tY + 266, '1');
    } else {
      s += `<rect x="${x}" y="${tY}" width="${tileW}" height="${tH}" rx="20" fill="${WKND_FILL}" stroke="${WKND_LINE}" stroke-width="2.5"/>`
        + mono(cx, tY + 50, 30, BROWN, d, 'middle', 1)
        + car(cx, tY + 112)
        + sans(cx, tY + 172, 28, C.ink, 'Any ride', 800, 'middle')
        + sans(cx, tY + 206, 24, C.mut, 'any time', 500, 'middle')
        + coin(cx, tY + 248, '1', 16)
        + sans(cx, tY + 288, 20, BROWN, 'per ride', 700, 'middle');
    }
  });
  // dashed arrow Wed → Sat
  const ax1 = tx(2) + tileW / 2, ax2 = tx(5) + tileW / 2 + 10, ay = tY + tH + 14;
  s += `<path d="M${ax1},${ay} Q${(ax1 + ax2) / 2},${ay + 70} ${ax2},${ay + 4}" fill="none" stroke="${C.amber}" stroke-width="4" stroke-dasharray="12 9" stroke-linecap="round"/>`
    + `<path d="M${ax2 - 14},${ay + 18} L${ax2},${ay + 2} L${ax2 + 10},${ay + 22}" fill="none" stroke="${C.amber}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`
    + sans(W / 2, ay + 118, 31, BROWN, 'Tokens from skipped days can be used for weekend on-demand rides', 700, 'middle');

  // stop box
  const sY = 760, sH = 175;
  s += `<rect x="${PAD}" y="${sY}" width="${W - 2 * PAD}" height="${sH}" rx="24" fill="#FBF4E7" stroke="${C.amberLine}" stroke-width="2.5"/>`
    + mono(PAD + 32, sY + 50, 24, BROWN, 'NEED A STOP ON YOUR COMMUTE? JUST ADD IT', 'start', 2.5);
  const lY = sY + 115, hx = PAD + 70, scx = PAD + 330, ox = PAD + 590;
  s += `<line x1="${hx}" y1="${lY}" x2="${ox}" y2="${lY}" stroke="${C.amber}" stroke-width="3.5" stroke-dasharray="10 8"/>`
    + `<circle cx="${hx}" cy="${lY}" r="14" fill="${C.teal}"/><circle cx="${scx}" cy="${lY}" r="14" fill="${C.amber}"/><circle cx="${ox}" cy="${lY}" r="14" fill="${C.teal}"/>`
    + mono(scx, lY - 30, 20, BROWN, '+ stop', 'middle', 1)
    + sans(hx, lY + 50, 28, C.ink, 'Home', 700, 'middle') + sans(scx, lY + 50, 28, C.ink, 'School', 700, 'middle') + sans(ox, lY + 50, 28, C.ink, 'Office', 700, 'middle')
    + coin(PAD + 730, lY + 4, '1', 22) + sans(PAD + 772, lY + 14, 32, BROWN, '+', 700, 'middle') + coin(PAD + 814, lY + 4, '0.5', 22)
    + sans(PAD + 850, lY + 15, 34, BROWN, '= 1.5 tokens', 800);

  // two boxes
  const bY = 965, bH = 128, bW = (W - 2 * PAD - 24) / 2;
  s += `<rect x="${PAD}" y="${bY}" width="${bW}" height="${bH}" rx="22" fill="${C.white}" stroke="${C.tealLine}" stroke-width="2.5"/>`
    + coin(PAD + 50, bY + bH / 2, '1', 26)
    + sans(PAD + 96, bY + 58, 32, C.ink, '1 ride = 1 token', 800)
    + sans(PAD + 96, bY + 96, 24, C.mut, 'each stop on the way = 0.5 token', 500);
  const rx = PAD + bW + 24;
  s += `<rect x="${rx}" y="${bY}" width="${bW}" height="${bH}" rx="22" fill="${C.white}" stroke="${C.tealLine}" stroke-width="2.5"/>`
    + `<path d="M${rx + 36},${bY + 92} L${rx + 46},${bY + 36} M${rx + 64},${bY + 92} L${rx + 54},${bY + 36}" stroke="${C.tealDeep}" stroke-width="5" stroke-linecap="round"/>`
    + `<path d="M${rx + 50},${bY + 44} v8 M${rx + 50},${bY + 62} v8 M${rx + 50},${bY + 80} v8" stroke="${C.amber}" stroke-width="4" stroke-linecap="round"/>`
    + sans(rx + 90, bY + 58, 32, C.ink, 'No km limit per ride', 800)
    + sans(rx + 88, bY + 96, 21, C.mut, `Ride any distance you need within ${m.km.toLocaleString('en-US')} km`, 500);

  // good to know
  const gY = 1150;
  s += mono(PAD, gY, 30, C.teal, 'GOOD TO KNOW');
  const items: Array<[Icon, string]> = [
    ['pin', 'For now, gozy rides are available within Dubai only'],
    ['check', 'Kindly confirm your commute once a week, every Saturday'],
    ['bell', "Before each ride, we'll send you a friendly reminder card"],
    ['x', "You're welcome to cancel a commute ride, but its time and place stay fixed"],
    ['clock', 'Your driver will happily wait 10 minutes for you, free of charge'],
    ['car', 'On weekends, enjoy on-demand rides (book 1 hour before)'],   // AK 8 Nov (T9)
    ['plus', 'You can top up extra tokens and km anytime at gozy.ai'],
    ['renew', 'All tokens, including top-ups, are for this month only'],   // AK 8 Nov (T9)
  ];
  const lTop = gY + 26, rowH = 61;
  s += `<rect x="${PAD}" y="${lTop}" width="${W - 2 * PAD}" height="${items.length * rowH + 12}" rx="22" fill="#F5F8F8" stroke="${C.tealLine}" stroke-width="2.5"/>`;
  items.forEach(([ic, t], i) => {
    const cy = lTop + 6 + rowH * i + rowH / 2;
    s += icon(ic, PAD + 46, cy) + sans(PAD + 84, cy + 9, 25, C.ink2, t, 500);
    if (i < items.length - 1) s += `<rect x="${PAD + 24}" y="${lTop + 6 + rowH * (i + 1)}" width="${W - 2 * PAD - 48}" height="1.5" fill="${C.tealLine}"/>`;
  });

  s += `<rect x="0" y="${H - STRIP_H}" width="${W}" height="${STRIP_H}" fill="${C.tealLine}"/>`;
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">${s}</svg>`;
}

export function renderPackageCardPng(m: PackageCardModel): Buffer {
  return renderPng(buildPackageCardSvg(m));
}
