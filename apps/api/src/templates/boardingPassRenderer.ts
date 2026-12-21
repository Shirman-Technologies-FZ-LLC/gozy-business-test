// ============================================================
// GOZY — RIDE-COMPLETE "BOARDING PASS" CARD  (v3 — bolder)
// Green left panel with the REAL white gozy lockup; big BOLD type.
// Right stub = prepaid balance (big & bold) + expiry date + barcode.
// The expiry line is driven by subscribers.package_expiry, so it is
// correct for a 1-month OR a 12-month package.
// ============================================================

import { W, PAD, STRIP_H, C, F, esc, logoLockup, renderPng, idStripSvg, ID_STRIP_H } from './gozyCardKit';
import { gMark } from './gozyG';

/** AK, 1 Nov 2026: founding members get the gold FOUNDING MEMBER seal (the welcome card's, smaller) on this card only. */
function foundingSeal(cx: number, cy: number, r: number): string {
  const k = r / 86;
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${C.amber}"/>`
    + `<circle cx="${cx}" cy="${cy}" r="${r - 10 * k}" fill="none" stroke="${C.white}" stroke-width="${2.5 * k}" stroke-dasharray="${3 * k} ${6 * k}" stroke-linecap="round" opacity="0.9"/>`
    + gMark(cx, cy - 26 * k, 62 * k)
    + `<text x="${cx}" y="${cy + 30 * k}" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="${17 * k}" font-weight="700" letter-spacing="${2 * k}" fill="${C.white}">FOUNDING</text>`
    + `<text x="${cx}" y="${cy + 52 * k}" text-anchor="middle" font-family=${JSON.stringify(F.mono)} font-size="${17 * k}" font-weight="700" letter-spacing="${2 * k}" fill="${C.white}">MEMBER</text>`;
}

export interface BoardingPassModel {
  destination: string;
  arrivedLabel?: string;
  name?: string;
  tripRides: string;        // "1 token" · "1.5 tokens"  (B1: tokens, name kept)
  tripKm: string;           // "27 km"
  balanceRides: string;     // tokens left, e.g. "21" or "22.5"
  balanceKm: string;        // km left, e.g. "283"
  expiryLabel?: string;     // formatted subscribers.package_expiry, e.g. "1 Sep 2026"
  expiryWord?: string;      // "Valid until" (default) — caller may pass "Renews" / "Expires"
  bookingRef?: string;      // e.g. "A6914" — shown top-left, ticket-style
  gozyId?: string;          // Fix 1: the member's gozy ID next to REF
  lowBalance?: boolean;
  founding?: boolean;       // AK, 1 Nov 2026: gold FOUNDING MEMBER seal (founding members only)
  billedTo?: string;        // Gozy Business: company name → stub shows THIS TRIP tokens · km + COMPANY; no balance, expiry or seal (AK 21 Dec)
  totalTokens?: string;     // Gozy Business: tokens of this trip ("2.5")
  breakdown?: { label: string; value: string }[];   // Gozy Business: up to 3 lines, e.g. Waiting 1 h 10 min · 1.5 tokens / Trip · 1 token
}

const H = 660;
const SPLIT = 700;

function trunc(t: string, max: number): string {
  const s = t ?? '';
  return s.length <= max ? s : s.slice(0, Math.max(1, max - 1)).replace(/[\s,]+$/, '') + '…';
}
function destSize(t: string): number {
  const n = (t ?? '').length;
  if (n <= 5) return 112;
  if (n <= 8) return 88;
  if (n <= 11) return 68;
  return 54;
}

// Commute B1 (AK, 28 Oct 2026): the right stub shows ONE balance line
// "21 tokens + 283 km", the rule under it, then the validity date. The ride
// itself (tokens + km used) stays on the left under ARRIVED.
export const TOKEN_RULE = '1 ride = 1 token, each stop on the way = 0.5 token';   // B2.12 wording (AK 30 Oct)
export const TOKEN_RULE_LINES = ['1 ride = 1 token,', 'each stop on the way = 0.5 token'];   // right stub: 2 lines

export function buildBoardingPassSvg(m: BoardingPassModel): string {
  const dest = trunc(m.destination || '', 16);
  const dsz = destSize(dest);
  const arrLine1 = m.arrivedLabel ? `ARRIVED ${m.arrivedLabel}` : '';
  const arrLine2 = m.billedTo ? '' : `${m.tripRides} · ${m.tripKm}`.toUpperCase();

  // ---- LEFT green panel (brand colour + real white lockup) ----
  const cx = PAD + 24, cy = 84;
  const left = `<rect x="0" y="0" width="${SPLIT}" height="${H}" fill="${C.green}"/>`
    + `<circle cx="${cx}" cy="${cy}" r="26" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="4.5"/>`
    + `<path d="M ${cx - 12} ${cy} l 8 9 l 16 -18" fill="none" stroke="${C.white}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>`
    + `<text x="${PAD + 68}" y="100" font-family=${JSON.stringify(F.display)} font-size="46" font-weight="800" letter-spacing="0.5" fill="${C.white}">TRIP COMPLETE</text>`
    + `<text x="${PAD}" y="256" font-family=${JSON.stringify(F.display)} font-size="54" font-weight="800" letter-spacing="-1" fill="rgba(255,255,255,0.92)">You've arrived at</text>`
    + `<text x="${PAD}" y="${256 + dsz - 4}" font-family=${JSON.stringify(F.display)} font-size="${dsz}" font-weight="800" letter-spacing="-2" fill="${C.white}">${esc(dest)}</text>`
    + (arrLine1 ? `<text x="${PAD}" y="${256 + dsz + 46}" font-family=${JSON.stringify(F.mono)} font-size="30" font-weight="500" letter-spacing="2.5" fill="rgba(255,255,255,0.82)">${esc(arrLine1)}</text>` : '')
    + (arrLine2 ? `<text x="${PAD}" y="${256 + dsz + (arrLine1 ? 90 : 46)}" font-family=${JSON.stringify(F.mono)} font-size="30" font-weight="500" letter-spacing="2.5" fill="rgba(255,255,255,0.82)">${esc(arrLine2)}</text>` : '')
    + logoLockup(SPLIT - 40, H - 168)
    + (m.founding && !m.billedTo ? foundingSeal(600, 120, 62) : '');

  // ---- perforation + torn notches ----
  const perf = `<line x1="${SPLIT}" y1="26" x2="${SPLIT}" y2="${H - 26}" stroke="rgba(255,255,255,0.55)" stroke-width="3" stroke-dasharray="2 13" stroke-linecap="round"/>`
    + `<circle cx="${SPLIT}" cy="0" r="24" fill="${C.white}"/>`
    + `<circle cx="${SPLIT}" cy="${H}" r="24" fill="${C.white}"/>`;

  // ---- RIGHT stub : BALANCE "21 tokens + 283 km" · rule · valid until ----
  const sx = SPLIT + 52, right = W - 44;
  const label = (y: number, t: string, col: string) =>
    `<text x="${sx}" y="${y}" font-family=${JSON.stringify(F.sans)} font-size="22" font-weight="700" letter-spacing="2.5" fill="${col}">${esc(t)}</text>`;
  const biz = !!m.billedTo;
  const balColor = biz ? C.greenDeep : m.lowBalance ? C.amberDeep : C.greenDeep;
  const tok = biz ? '' : (m.balanceRides || '0')
  const km = biz ? String(m.tripKm || '0').replace(/\s*km$/i, '') : (m.balanceKm || '0');
  const n = (tok + km).length;                          // shrink so one line always fits
  const big = n <= 5 ? 76 : n <= 6 ? 68 : n <= 7 ? 62 : 56;
  const unit = Math.max(26, Math.round(big * 0.38));
  if (biz && (m.breakdown?.length || m.totalTokens)) {
    const tt = String(m.totalTokens ?? '')
    const rows = (m.breakdown ?? []).slice(0, 3)
    let st = `<rect x="${SPLIT}" y="0" width="${W - SPLIT}" height="${H}" fill="${C.white}"/>`
      + label(96, 'THIS TRIP', C.greenDeep)
      + `<text x="${sx}" y="${96 + 66}" font-family=${JSON.stringify(F.display)} font-weight="800" fill="${C.ink}">`
      + `<tspan font-size="60" letter-spacing="-2">${esc(tt)}</tspan>`
      + `<tspan font-family=${JSON.stringify(F.sans)} font-size="26" font-weight="700" dx="8" fill="${C.mut}">${Number(tt) <= 1 ? 'token' : 'tokens'}</tspan>`
      + `<tspan font-family=${JSON.stringify(F.sans)} font-size="26" font-weight="700" dx="12" fill="${C.mutSoft}">·</tspan>`
      + `<tspan font-size="60" dx="12" letter-spacing="-2">${esc(km)}</tspan>`
      + `<tspan font-family=${JSON.stringify(F.sans)} font-size="26" font-weight="700" dx="8" fill="${C.mut}">km</tspan></text>`
    rows.forEach((r, i) => {
      const y = 232 + i * 44
      st += `<text x="${sx}" y="${y}" font-family=${JSON.stringify(F.sans)} font-size="26" font-weight="500" fill="${C.mut}">${esc(r.label)}</text>`
        + `<text x="${right}" y="${y}" text-anchor="end" font-family=${JSON.stringify(F.sans)} font-size="26" font-weight="700" fill="${C.ink2}">${esc(r.value)}</text>`
    })
    const ly = rows.length ? 232 + rows.length * 44 - 14 : 220
    st += `<line x1="${sx}" y1="${ly}" x2="${right}" y2="${ly}" stroke="${C.greenLine}" stroke-width="2"/>`
      + label(436, 'COMPANY', C.mutSoft)
      + `<text x="${sx}" y="480" font-family=${JSON.stringify(F.sans)} font-size="32" font-weight="700" fill="${C.ink2}">${esc(trunc(m.billedTo!, 22))}</text>`
    let bars2 = ''; let bx2 = sx
    const bw2 = [3,7,2,8,4,3,6,2,5,3,7,4,2,8,3,5,2,6,3,7,4,2,5,3,8,2,6,3,4,7,2,5,3,6,2,7]
    for (const w of bw2) { bars2 += `<rect x="${bx2}" y="566" width="${w}" height="40" fill="#20302A"/>`; bx2 += w + 6; if (bx2 > right) break }
    return `<svg width="${W}" height="${H + ID_STRIP_H}" xmlns="http://www.w3.org/2000/svg">`
      + `<g transform="translate(0,${ID_STRIP_H})">`
      + `<rect width="${W}" height="${H}" fill="${C.white}"/>`
      + left + st + bars2 + perf
      + `<rect x="${SPLIT}" y="${H - STRIP_H}" width="${W - SPLIT}" height="${STRIP_H}" fill="${C.mint}"/>`
      + `</g>` + idStripSvg(W, C.greenDeep, m.bookingRef, m.gozyId) + `</svg>`
  }
  let stub = `<rect x="${SPLIT}" y="0" width="${W - SPLIT}" height="${H}" fill="${C.white}"/>`
    + label(118, biz ? 'THIS TRIP' : 'BALANCE', balColor)
    + `<text x="${sx}" y="${118 + 22 + big}" font-family=${JSON.stringify(F.display)} font-weight="800" fill="${C.ink}">`
      + (biz ? '' :
        `<tspan font-size="${big}" letter-spacing="-2">${esc(tok)}</tspan>`
      + `<tspan font-family=${JSON.stringify(F.sans)} font-size="${unit}" font-weight="700" dx="8" fill="${C.mut}">tokens</tspan>`
      + `<tspan font-family=${JSON.stringify(F.sans)} font-size="${unit}" font-weight="700" dx="12" fill="${C.mutSoft}">+</tspan>`)
      + `<tspan font-size="${big}" dx="${biz ? 0 : 12}" letter-spacing="-2">${esc(km)}</tspan>`
      + `<tspan font-family=${JSON.stringify(F.sans)} font-size="${unit}" font-weight="700" dx="8" fill="${C.mut}">km</tspan></text>`
    + (biz
        ? `<line x1="${sx}" y1="340" x2="${right}" y2="340" stroke="${C.greenLine}" stroke-width="2"/>`
          + label(404, 'COMPANY', C.mutSoft)
          + `<text x="${sx}" y="452" font-family=${JSON.stringify(F.sans)} font-size="34" font-weight="700" fill="${C.ink2}">${esc(trunc(m.billedTo!, 22))}</text>`
        : TOKEN_RULE_LINES.map((ln, i) => `<text x="${sx}" y="${280 + i * 30}" font-family=${JSON.stringify(F.sans)} font-size="25" font-weight="500" fill="${C.mut}">${esc(ln)}</text>`).join('')
          + `<line x1="${sx}" y1="340" x2="${right}" y2="340" stroke="${C.greenLine}" stroke-width="2"/>`)
    + (!biz && m.expiryLabel
        ? label(404, 'VALID UNTIL', C.mutSoft)
          + `<text x="${sx}" y="452" font-family=${JSON.stringify(F.sans)} font-size="34" font-weight="700" fill="${C.ink2}">${esc(m.expiryLabel)}</text>`
        : '');
  // faux barcode along the bottom of the stub
  let bars = ''; let bx = sx;
  const bw = [3,7,2,8,4,3,6,2,5,3,7,4,2,8,3,5,2,6,3,7,4,2,5,3,8,2,6,3,4,7,2,5,3,6,2,7];
  for (const w of bw) { bars += `<rect x="${bx}" y="566" width="${w}" height="40" fill="#20302A"/>`; bx += w + 6; if (bx > right) break; }
  stub += bars;

  // The REF / GOZY ID strip sits on top of the pass (AK, 19 Nov); the pass itself is unchanged below it.
  return `<svg width="${W}" height="${H + ID_STRIP_H}" xmlns="http://www.w3.org/2000/svg">`
    + `<g transform="translate(0,${ID_STRIP_H})">`
    + `<rect width="${W}" height="${H}" fill="${C.white}"/>`
    + left + stub + perf
    + `<rect x="${SPLIT}" y="${H - STRIP_H}" width="${W - SPLIT}" height="${STRIP_H}" fill="${C.mint}"/>`
    + `</g>`
    + idStripSvg(W, C.greenDeep, m.bookingRef, m.gozyId)
    + `</svg>`;
}

export function renderBoardingPassPng(m: BoardingPassModel): Buffer {
  return renderPng(buildBoardingPassSvg(m));
}
