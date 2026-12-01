// ============================================================
// GOZY — Tracking page v2 (15 Oct 2026, step 5)
// File: apps/api/src/trackingPage.ts   (NEW — the page moved out of tracking.ts)
//
// Served at GET /track/:token. One file, no build step on the page side.
//
// What the page does (AK's mockups, approved 15 Oct):
//   • asks /api/track/:token/live every second → the car, its heading, how old the fix is
//   • asks /api/track/:token/position every 10 s → status, route, ETA per point, driver
//     (and at once when /live says the status or the route changed)
//   • top line follows the journey leg by leg:
//       Driver assigned → Driver is on the way (~ETA) → Your driver has arrived →
//       Heading to stop 1 (~ETA) → Arrived at stop 1 (waiting m:ss) → Heading to drop-off (~ETA) →
//       Journey complete  |  Ride cancelled
//   • route list closed by default (one line), tap to open; rebuilt the second the route changes
//   • car: the Gozy car icon (unchanged) drawn as a DOM overlay — rotates smoothly, logo stays upright,
//     soft shadow; glides between fixes; greyed when the signal is lost
//   • pins: pickup = AK's waving customer on a yellow square; stops = green square with the number;
//     drop-off = green square with a flag (D3)
//   • badge: LIVE · RECONNECTING (> 10 s) · SIGNAL LOST (> 30 s) · REF before the car shows · DONE
//   • no call button (AK, 15 Oct); fonts = General Sans, as on the WhatsApp cards
// ============================================================

import { GOZY_LOGO_B64, FONT_GENERAL_SANS_400_B64, FONT_GENERAL_SANS_600_B64 } from './trackingAssets'

// AK's pickup figure (traced from his image, 15 Oct) — potrace path in a 310×474 box, y flipped.
const PICKUP_FIGURE_D = `M1198 4730 c-241 -43 -433 -216 -499 -450 -22 -79 -16 -233 14 -323 119 -366 544 -526 871 -329 226 136 336 425 260 683 -79 269 -383 466 -646 419z M2765 4251 c-48 -23 -108 -84 -165 -171 -175 -265 -415 -484 -646 -591 -188 -87 -359 -108 -867 -108 -275 0 -318 -6 -442 -66 -378 -183 -590 -665 -635 -1442 -13 -239 -5 -284 66 -363 98 -108 289 -85 368 44 29 46 30 54 38 210 14 310 48 525 111 714 l32 97 5 -1180 c5 -1172 5 -1180 26 -1225 85 -183 333 -219 469 -68 71 79 69 54 73 743 2 470 6 621 15 627 17 11 81 10 111 -2 l26 -10 1 -277 c1 -153 4 -435 8 -628 7 -400 6 -392 99 -477 143 -128 362 -76 443 107 25 56 27 256 13 1820 -7 735 -2 844 34 871 9 7 65 38 125 69 216 113 376 231 561 413 169 167 325 367 427 547 115 204 -89 442 -296 346z`

export function getTrackingHTML(token: string, mapsKey: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, user-scalable=no">
  <meta name="theme-color" content="#ffffff">
  <title>Gozy — Track your ride</title>
  <style>
    @font-face { font-family: 'General Sans'; font-weight: 400; font-display: swap; src: url(data:font/ttf;base64,${FONT_GENERAL_SANS_400_B64}) format('truetype'); }
    @font-face { font-family: 'General Sans'; font-weight: 600; font-display: swap; src: url(data:font/ttf;base64,${FONT_GENERAL_SANS_600_B64}) format('truetype'); }
    :root {
      --ink: #15201C; --muted: #6B7A76; --faint: #A8B2AE; --line: #EFEFEF; --card: #FFFFFF;
      --green: #0F6E56; --green-soft: #E1F5EE; --amber: #B4540A; --amber-soft: #FDEBD9; --red: #A33A2E; --red-soft: #FBE4E0;
      --yellow: #FFC400;
    }
    * { margin: 0; padding: 0; box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body { height: 100%; }
    body { font-family: 'General Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, sans-serif; background: #fff; color: var(--ink); overflow: hidden; }
    #map { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; height: 100dvh; }

    /* Top bar */
    #status-bar { position: fixed; top: 0; left: 0; right: 0; z-index: 200; background: var(--card);
      padding: calc(10px + env(safe-area-inset-top, 0px)) 16px 10px; box-shadow: 0 1px 12px rgba(0,0,0,0.08);
      display: flex; align-items: center; gap: 12px; }
    #gozy-logo { height: 26px; width: 26px; flex-shrink: 0; object-fit: contain; }
    #status-content { flex: 1; min-width: 0; }
    #status-text { font-size: 16px; font-weight: 600; line-height: 1.2; display: flex; align-items: center; gap: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #eta-text { font-size: 12.5px; color: var(--muted); margin-top: 2px; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-variant-numeric: tabular-nums; }
    .pulse-dot { display: inline-block; width: 8px; height: 8px; background: var(--green); border-radius: 50%; flex-shrink: 0; animation: pulse 1.8s ease-in-out infinite; }
    .pulse-dot.off { background: var(--faint); animation: none; }
    .pulse-dot.lost { background: var(--red); animation: none; }
    @keyframes pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:0.4;transform:scale(0.8)} }
    @media (prefers-reduced-motion: reduce) { .pulse-dot { animation: none; } }
    #badge { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 10.5px; font-weight: 600; letter-spacing: 0.06em; padding: 4px 8px; border-radius: 999px;
      background: var(--green-soft); color: var(--green); white-space: nowrap; flex-shrink: 0; }
    #badge.ref { background: #F3F6F4; color: #8FA8A8; }
    #badge.wait { background: var(--amber-soft); color: var(--amber); }
    #badge.lost { background: var(--red-soft); color: var(--red); }
    #badge.done { background: #F3F6F4; color: var(--muted); }

    /* Recentre */
    #recenter { position: fixed; right: 14px; z-index: 150; width: 42px; height: 42px; border-radius: 50%; border: 0; background: var(--card);
      box-shadow: 0 2px 10px rgba(0,0,0,0.18); display: none; align-items: center; justify-content: center; cursor: pointer; }
    #recenter.show { display: flex; }
    #recenter svg { width: 22px; height: 22px; fill: none; stroke: var(--green); stroke-width: 2; }

    /* Toast */
    #toast { position: fixed; left: 16px; right: 16px; z-index: 210; top: calc(74px + env(safe-area-inset-top, 0px)); background: var(--ink); color: #fff; font-size: 13px;
      padding: 10px 14px; border-radius: 12px; box-shadow: 0 4px 16px rgba(0,0,0,0.2); opacity: 0; transform: translateY(-6px); transition: opacity .25s, transform .25s; pointer-events: none; }
    #toast.show { opacity: 1; transform: translateY(0); }

    /* Bottom sheet */
    #sheet { position: fixed; bottom: 0; left: 0; right: 0; z-index: 200; background: var(--card); padding: 18px 20px calc(26px + env(safe-area-inset-bottom, 0px));
      border-radius: 20px 20px 0 0; box-shadow: 0 -2px 20px rgba(0,0,0,0.08); }
    #driver-row { display: flex; align-items: center; gap: 14px; }
    #driver-avatar { width: 46px; height: 46px; border-radius: 50%; background: var(--green-soft); display: flex; align-items: center; justify-content: center;
      font-size: 19px; font-weight: 600; color: var(--green); flex-shrink: 0; }
    #driver-info { flex: 1; min-width: 0; }
    #driver-name { font-size: 16px; font-weight: 600; }
    #vehicle-info { font-size: 13px; color: var(--muted); margin-top: 2px; }

    /* Route list — closed by default, one line; tap to open */
    #addr { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--line); display: none; }
    #addr.show { display: block; }
    #addr-summary { display: flex; align-items: center; gap: 12px; cursor: pointer; }
    .sumtext { flex: 1; min-width: 0; }
    .leglabel { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--faint); }
    .sumaddr { font-size: 14px; line-height: 1.4; margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .chev { width: 28px; height: 28px; border-radius: 50%; background: #F3F6F4; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
    .chev svg { width: 14px; height: 14px; fill: var(--muted); transition: transform .2s; }
    #addr.open .chev svg { transform: rotate(180deg); }
    #addr.open .sumaddr, #addr.open #addr-summary .legdot { display: none; }
    #addr-legs { display: none; margin-top: 14px; flex-direction: column; gap: 12px; }
    #addr.open #addr-legs { display: flex; }
    .leg { display: flex; gap: 12px; align-items: flex-start; }
    .legbody { flex: 1; min-width: 0; display: flex; justify-content: space-between; gap: 10px; align-items: baseline; }
    .legdot { width: 10px; height: 10px; border-radius: 50%; margin-top: 5px; flex-shrink: 0; background: var(--card); border: 2px solid var(--green); }
    .legdot.to { background: var(--green); }
    .legdot.stop { background: var(--green); border-radius: 2px; transform: rotate(45deg); }
    .legaddr { font-size: 14px; line-height: 1.4; margin-top: 1px; }
    .legeta { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11.5px; color: var(--faint); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .leg.done .legaddr { color: var(--faint); text-decoration: line-through; }
    .leg.done .legdot { background: #C9D3D0; border-color: #C9D3D0; }
    .leg.current .leglabel, .leg.current .legeta { color: var(--green); font-weight: 600; }
    .leg.current .legdot { box-shadow: 0 0 0 3px var(--green-soft); background: var(--green); }

    /* Finished block (completed / cancelled) */
    #done { display: none; text-align: center; padding: 6px 0 2px; }
    #done.show { display: block; }
    #done .big { font-size: 18px; font-weight: 600; }
    #done .sub { font-size: 13.5px; color: var(--muted); margin-top: 6px; }
    #done .ref { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11.5px; color: var(--faint); margin-top: 12px; letter-spacing: 0.04em; }

    /* Loading */
    #loading { position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index: 300; text-align: center; }
    #loading p { font-size: 14px; color: var(--muted); margin-top: 8px; }
    .spinner { width: 32px; height: 32px; border: 3px solid var(--green-soft); border-top-color: var(--green); border-radius: 50%; animation: spin 0.8s linear infinite; margin: 0 auto; }
    @keyframes spin { to { transform: rotate(360deg); } }

    /* The car (DOM overlay): body rotates, logo stays upright */
    .gcar { position: absolute; width: 56px; height: 56px; margin-left: -28px; margin-top: -28px; will-change: transform; transition: opacity .4s, filter .4s; pointer-events: none; }
    .gcar .body { position: absolute; left: 0; top: 0; width: 100%; height: 100%; transform-origin: 50% 50%; filter: drop-shadow(0 2px 2px rgba(0,0,0,0.35)); }
    .gcar .logo { position: absolute; left: 50%; top: 50%; width: 20px; height: 20px; margin: -10px 0 0 -10px; }
    .gcar.lost { opacity: .5; filter: grayscale(1); }
    body.done .gcar { display: none; }
  </style>
</head>
<body>

  <div id="loading"><div class="spinner"></div><p>Getting your driver's location...</p></div>

  <div id="status-bar">
    <img id="gozy-logo" src="data:image/png;base64,${GOZY_LOGO_B64}" alt="Gozy" />
    <div id="status-content">
      <div id="status-text"><span class="pulse-dot off" id="dot"></span><span id="status-label">Finding your ride…</span></div>
      <div id="eta-text">One moment</div>
    </div>
    <div id="badge" class="ref"></div>
  </div>

  <div id="map"></div>
  <button id="recenter" aria-label="Centre on the car"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2" fill="#0F6E56" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg></button>
  <div id="toast"></div>

  <div id="sheet">
    <div id="driver-row">
      <div id="driver-avatar">G</div>
      <div id="driver-info">
        <div id="driver-name">Your driver</div>
        <div id="vehicle-info">&nbsp;</div>
      </div>
    </div>
    <div id="addr">
      <div id="addr-summary" onclick="toggleAddr()">
        <div class="legdot to"></div>
        <div class="sumtext">
          <div class="leglabel" id="addr-sumlabel">Drop-off</div>
          <div class="sumaddr" id="addr-sumaddr"></div>
        </div>
        <div class="chev"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.4 8.6 12 13.2l4.6-4.6L18 10l-6 6-6-6z"/></svg></div>
      </div>
      <div id="addr-legs"></div>
    </div>
    <div id="done"><div class="big" id="done-big"></div><div class="sub" id="done-sub"></div><div class="ref" id="done-ref"></div></div>
  </div>

  <script>
    var TOKEN = ${JSON.stringify(token).replace(/</g, '\\u003c')};
    var LOGO_SRC = document.getElementById('gozy-logo').getAttribute('src');   // the same image, not embedded twice
    var PICKUP_D = ${JSON.stringify(PICKUP_FIGURE_D)};
    var LIVE_MS = 1000, STATE_MS = 10000, ANIM_MS = 1000, PREDICT_MAX_MS = 4000;
    var RECONNECT_S = 10, LOST_S = 30;

    var map = null, mapReady = false, car = null, pickupMarker = null, destMarker = null, stopMarkers = [], routeLine = null, lastRoute = null, connectors = [];
    var live = null, pos = null, lastLiveStatus = null, lastRouteV = null, addrBuilt = false, addrRouteV = null, following = true, fitted = false, ended = false;
    var liveTimer = null, stateTimer = null, liveBusy = false, stateBusy = false, statePending = false, stateSeq = 0, stateApplied = 0, endedKind = null;
    // glide + dead reckoning (unchanged from v1)
    var animFrom = null, animTo = null, animStart = 0, animHeadingFrom = 0, animHeadingTo = 0, glideMs = ANIM_MS;
    var predSpeedMs = 0, predHeading = 0, predFrom = null, predStart = 0, lastFix = null, returnedToFix = false, lastFixAt = 0;

    function $(id) { return document.getElementById(id); }
    function esc(s) { return String(s || '').replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function hhmm(iso) { try { return new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Dubai' }); } catch (e) { return ''; } }   // AM/PM (AK 20 Nov)
    function mmss(iso) { var s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000)); var m = Math.floor(s / 60); return m + ':' + (s % 60 < 10 ? '0' : '') + (s % 60); }
    function firstName(s) { return String(s || 'Your driver').trim().split(/\\s+/)[0]; }
    function minsText(m) { return (m === null || m === undefined) ? '' : (m <= 1 ? 'arriving now' : '~' + m + ' min'); }

    // ── Icons ────────────────────────────────────────────────
    function squarePin(fill, inner) {
      return '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="46" viewBox="0 0 40 46">' +
        '<defs><filter id="sh" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="1.2" stdDeviation="1.1" flood-color="#000" flood-opacity=".35"/></filter></defs>' +
        '<g filter="url(#sh)"><rect x="3" y="3" width="34" height="34" rx="8" fill="' + fill + '"/><path d="M20 37 L16 37 L20 43 L24 37 Z" fill="' + fill + '"/></g>' + inner + '</svg>';
    }
    function pinIcon(svg, w, h) { return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg), scaledSize: new google.maps.Size(w, h), anchor: new google.maps.Point(w / 2, h - 2) }; }
    function pickupIcon() {
      return pinIcon(squarePin('#FFC400', '<g transform="translate(10.2 5) scale(0.0633)"><g transform="translate(0,474) scale(0.1,-0.1)" fill="#111"><path d="' + PICKUP_D + '"/></g></g>'), 44, 50);
    }
    function dropIcon() {
      return pinIcon(squarePin('#0F6E56', '<g fill="#fff"><rect x="13" y="10" width="2.4" height="20" rx="1"/><path d="M15.4 10 L28 10 L25.2 15.2 L28 20.4 L15.4 20.4 Z"/></g>'), 44, 50);
    }
    function stopIcon(n, done) {
      return pinIcon(squarePin(done ? '#C9D3D0' : '#0F6E56', '<text x="20" y="26.5" text-anchor="middle" font-family="General Sans, -apple-system, Segoe UI, sans-serif" font-size="17" font-weight="700" fill="#fff">' + n + '</text>'), 40, 46);
    }

    // ── The car: a DOM overlay so it turns smoothly and the logo stays upright ──
    function CarOverlay() {
      this.latlng = null; this.heading = 0; this.div = null;
    }
    function makeCar() {
      CarOverlay.prototype = new google.maps.OverlayView();
      CarOverlay.prototype.onAdd = function () {
        var d = document.createElement('div');
        d.className = 'gcar';
        d.innerHTML =
          '<svg class="body" viewBox="-15 -15 30 30" xmlns="http://www.w3.org/2000/svg">' +
            '<g stroke="#ffffff" stroke-width="0.6" stroke-linejoin="round">' +
              '<rect x="-6" y="-13.5" width="12" height="27" rx="4.5" fill="#0F6E56"/>' +
              '<path d="M-3.8,-8.5 C-1.3,-9.7 1.3,-9.7 3.8,-8.5 L3.3,-6 L-3.3,-6 Z" fill="#dcefe9"/>' +
              '<path d="M-6,-5 L-7.3,-4.4 L-7.1,-3.1 L-5.8,-3.4 Z" fill="#0F6E56"/>' +
              '<path d="M6,-5 L7.3,-4.4 L7.1,-3.1 L5.8,-3.4 Z" fill="#0F6E56"/>' +
            '</g></svg>' +
          '<img class="logo" src="' + LOGO_SRC + '" alt="">';
        this.div = d;
        this.getPanes().overlayMouseTarget.appendChild(d);
      };
      CarOverlay.prototype.draw = function () {
        if (!this.div || !this.latlng) return;
        var p = this.getProjection(); if (!p) return;
        var px = p.fromLatLngToDivPixel(this.latlng);
        if (!px) return;
        this.div.style.transform = 'translate(' + px.x + 'px,' + px.y + 'px)';
        this.div.firstChild.style.transform = 'rotate(' + this.heading + 'deg)';
      };
      CarOverlay.prototype.onRemove = function () { if (this.div && this.div.parentNode) this.div.parentNode.removeChild(this.div); this.div = null; };
      CarOverlay.prototype.setPos = function (lat, lng, heading) { this.latlng = new google.maps.LatLng(lat, lng); if (heading !== null && heading !== undefined) this.heading = heading; this.draw(); };
      CarOverlay.prototype.getPos = function () { return this.latlng; };
      CarOverlay.prototype.setLost = function (lost) { if (this.div) this.div.classList.toggle('lost', !!lost); };
      var c = new CarOverlay(); c.setMap(map); return c;
    }

    // ── Glide (every frame) ───────────────────────────────────
    function animateCar(now) {
      if (car && animFrom && animTo && animStart) {
        var t = Math.min(1, (now - animStart) / glideMs);
        var e = 1 - Math.pow(1 - t, 2);
        var lat = animFrom.lat + (animTo.lat - animFrom.lat) * e;
        var lng = animFrom.lng + (animTo.lng - animFrom.lng) * e;
        var dh = ((animHeadingTo - animHeadingFrom + 540) % 360) - 180;
        var h = (animHeadingFrom + dh * e + 360) % 360;
        if (t >= 1 && predSpeedMs > 1.4 && predFrom) {
          var ahead = Math.min(Math.max(0, now - predStart), PREDICT_MAX_MS) / 1000;
          var metres = predSpeedMs * ahead, rad = predHeading * Math.PI / 180;
          lat = predFrom.lat + (metres * Math.cos(rad)) / 111320;
          lng = predFrom.lng + (metres * Math.sin(rad)) / (111320 * Math.cos(predFrom.lat * Math.PI / 180) || 1);
        }
        car.setPos(lat, lng, h);
        if (following && map && !inMiddle(lat, lng)) map.panTo({ lat: lat, lng: lng });
      }
      requestAnimationFrame(animateCar);
    }

    // Is the point inside the middle 60 % of the screen? (The map is only panned when the car leaves it,
    // so the customer can pinch and look around without the page fighting back every frame.)
    function inMiddle(lat, lng) {
      var pr = car && car.getProjection && car.getProjection(); if (!pr || !pr.fromLatLngToContainerPixel) return false;
      var px = pr.fromLatLngToContainerPixel(new google.maps.LatLng(lat, lng)); if (!px) return false;
      var el = $('map');
      // just inside the first-view padding (top bar 110, sheet ~220), so a fitted view is never undone
      return px.x > 30 && px.x < el.offsetWidth - 30 && px.y > 100 && px.y < el.offsetHeight - 210;
    }

    function moveCar(lat, lng, heading, speedKmh, stale) {
      var p = { lat: lat, lng: lng };
      var newHeading = (heading !== null && heading !== undefined) ? Number(heading) : animHeadingTo;
      var sameFix = lastFix && lastFix.lat === p.lat && lastFix.lng === p.lng;
      if (!sameFix) {
        returnedToFix = false;
        var nowMs = performance.now();
        glideMs = lastFixAt ? Math.min(4000, Math.max(ANIM_MS, nowMs - lastFixAt)) : ANIM_MS;
        lastFixAt = nowMs;
      }
      lastFix = p;
      if (!car) {
        car = makeCar();
        car.setPos(p.lat, p.lng, newHeading);
        animFrom = p; animTo = p; animHeadingFrom = newHeading; animHeadingTo = newHeading; animStart = performance.now();
        // first view: the car and the pickup together before the ride, the car alone once it has started
        var inRideNow = pos && pos.status === 'active';
        if (pickupMarker && !inRideNow) { var bb = new google.maps.LatLngBounds(); bb.extend(p); bb.extend(pickupMarker.getPosition()); map.fitBounds(bb, { top: 120, bottom: 230, left: 40, right: 40 }); }
        else { map.setCenter(p); map.setZoom(16); }
        fitted = true;
      } else if (!sameFix) {
        var cur = car.getPos();
        animFrom = cur ? { lat: cur.lat(), lng: cur.lng() } : p;
        animTo = p; animHeadingFrom = animHeadingTo; animHeadingTo = newHeading; animStart = performance.now();
      }
      var spd = (speedKmh !== null && speedKmh !== undefined) ? Number(speedKmh) : 0;
      if (stale || spd <= 3) {
        predSpeedMs = 0; predFrom = null;
        if (stale && car && sameFix && !returnedToFix) { var here = car.getPos(); if (here) { animFrom = { lat: here.lat(), lng: here.lng() }; animTo = p; animStart = performance.now(); } returnedToFix = true; }
      } else if (!sameFix) {
        predSpeedMs = spd / 3.6; predHeading = newHeading; predFrom = p; predStart = animStart + glideMs;
      }
      car.setLost(!!stale);
    }

    // ── Status line + badge ───────────────────────────────────
    function setTop(label, sub, dotState) {
      $('status-label').textContent = label;
      $('eta-text').textContent = sub || '';
      var d = $('dot'); d.className = 'pulse-dot' + (dotState === 'live' ? '' : dotState === 'lost' ? ' lost' : ' off');
    }
    function setBadge(text, cls) { var b = $('badge'); b.textContent = text; b.className = cls || ''; }

    function renderStatus() {
      if (ended) return;
      var st = live ? live.status : (pos ? pos.status : null);
      var p = pos || {};
      var age = live && live.age_s !== null && live.age_s !== undefined ? live.age_s : null;
      var showCar = live ? live.show_car : !!p.show_car;
      var sig = !showCar ? 'none' : age === null ? 'waiting' : age > LOST_S ? 'lost' : age > RECONNECT_S ? 'reconnecting' : 'live';

      if (st === 'completed') return finish('completed');
      if (st === 'cancelled' || st === 'no_show' || st === 'reset' || st === 'expired') return finish('cancelled');

      var stops = p.stops || [], cur = p.current_stop, legs = p.legs_eta || [];
      var label, sub, dot = sig === 'live' ? 'live' : sig === 'lost' ? 'lost' : 'off';
      if (st === 'active') {
        if (stops.length && cur !== null && cur !== undefined) {
          var name = stops[cur] && stops[cur].address ? stops[cur].address : 'Stop ' + (cur + 1);
          if (p.waiting_at_stop) {
            label = 'Arrived at stop ' + (cur + 1);
            sub = name + (p.stop_waiting_since ? ' · waiting ' + mmss(p.stop_waiting_since) : '');
          } else {
            label = 'Heading to stop ' + (cur + 1);
            sub = name + (legs[0] ? ' · ' + minsText(legs[0]) : '');
          }
        } else {
          label = 'Heading to drop-off';
          var last = legs.length ? legs[legs.length - 1] : p.eta_minutes;
          sub = (p.dest_address || '') + (last ? ' · ' + minsText(last) : '');
        }
      } else if (st === 'arrived') {
        label = 'Your driver has arrived';
        sub = (p.vehicle_model || 'Your car') + ' is outside' + (p.pickup_address ? ' · ' + p.pickup_address : '');
      } else if (showCar) {
        label = 'Driver is on the way';
        var eta = legs.length ? legs[0] : p.eta_minutes;
        sub = (eta !== null && eta !== undefined) ? (eta <= 1 ? 'Arriving now' : 'Arriving in ~' + eta + ' min') : 'Pickup ' + (p.scheduled_for ? hhmm(p.scheduled_for) : '') + (p.pickup_address ? ' · ' + p.pickup_address : '');
      } else {
        label = 'Driver assigned';
        sub = 'Pickup ' + (p.scheduled_for ? hhmm(p.scheduled_for) : '') + (p.pickup_address ? ' · ' + p.pickup_address : '');
      }
      if (sig === 'lost') sub = 'Last position ' + (age < 120 ? age + ' s' : Math.round(age / 60) + ' min') + ' ago';
      setTop(label, sub, dot);

      if (sig === 'none' || sig === 'waiting') setBadge(p.booking_ref ? 'REF ' + p.booking_ref : '', 'ref');
      else if (sig === 'lost') setBadge('SIGNAL LOST', 'lost');
      else if (sig === 'reconnecting') setBadge('RECONNECTING', 'wait');
      else if (st === 'arrived' || (st === 'active' && p.waiting_at_stop)) setBadge(st === 'arrived' ? 'WAITING' : 'AT STOP', 'wait');
      else setBadge('LIVE', '');
      document.body.classList.toggle('lost', sig === 'lost');
    }

    function notFound() {
      ended = true;
      if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
      if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
      $('loading').style.display = 'none';
      $('sheet').style.display = 'none';
      setTop('Tracking link not found', 'Please open the link from your Gozy WhatsApp message.', 'off'); setBadge('', 'ref');
    }

    function finish(kind) {
      ended = true; endedKind = kind;          // re-run when /position lands after /live (the usual order in production)
      if (!pos && !stateBusy) setTimeout(fetchState, 1500);   // its first call failed → one more try for the times and the address
      if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
      if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
      document.body.classList.add('done');
      $('recenter').classList.remove('show');
      $('addr').classList.remove('show');
      $('driver-row').style.display = 'none';
      var p = pos || {};
      var ref = p.booking_ref ? 'REF ' + p.booking_ref : '';
      if (kind === 'completed') {
        setTop('Journey complete', (p.completed_at ? 'Arrived ' + hhmm(p.completed_at) : '') + (p.dest_address ? (p.completed_at ? ' · ' : '') + p.dest_address : ''), 'off');
        setBadge('DONE', 'done');
        $('done-big').textContent = 'Thanks for riding with Gozy 🙌';
        $('done-sub').textContent = 'Go easy, habibi. See you next time.';
        $('done-ref').textContent = ref + (p.started_at && p.completed_at ? ' · ' + hhmm(p.started_at) + ' → ' + hhmm(p.completed_at) : '');
      } else {
        setTop('Ride cancelled', (p.scheduled_for ? 'Pickup was ' + hhmm(p.scheduled_for) : '') + (p.pickup_address ? (p.scheduled_for ? ' · ' : '') + p.pickup_address : ''), 'off');
        setBadge('CANCELLED', 'lost');
        $('done-big').textContent = 'This ride was cancelled';
        $('done-sub').textContent = 'Need a car? Message Gozy on WhatsApp and we\\u2019ll sort it out.';
        $('done-ref').textContent = ref;
      }
      $('done').classList.add('show');
      if (routeLine) routeLine.setOptions({ strokeOpacity: 0.35 });
      for (var ci = 0; ci < connectors.length; ci++) connectors[ci].setMap(null);   // the dotted links go with the ride
      connectors = [];
    }

    // ── Route list (closed by default) ────────────────────────
    var addrClosedLabel = 'Drop-off', addrOpenLabel = 'Your route';
    function toggleAddr() {
      var a = $('addr'); if (!a) return;
      a.classList.toggle('open');
      $('addr-sumlabel').textContent = a.classList.contains('open') ? addrOpenLabel : addrClosedLabel;
    }
    function renderAddresses(p) {
      var block = $('addr');
      if (!(p.pickup_address || p.dest_address)) return;
      block.classList.add('show');
      var stops = p.stops || [], stopsDone = p.stops_done || [], doneAt = p.stops_done_at || [], cur = p.current_stop, legs = p.legs_eta || [];
      var inRide = p.status === 'active';
      if (!addrBuilt || addrRouteV !== p.route_v) {
        var note = stops.length === 0 ? '' : ' · ' + stops.length + (stops.length === 1 ? ' stop' : ' stops') + ' on the way';
        addrClosedLabel = 'Drop-off' + note; addrOpenLabel = 'Your route' + note;
        $('addr-sumlabel').textContent = block.classList.contains('open') ? addrOpenLabel : addrClosedLabel;
        $('addr-sumaddr').textContent = p.dest_address || '';
        var html = '<div class="leg" id="leg-pickup"><div class="legdot"></div><div class="legbody"><div><div class="leglabel">Pickup</div><div class="legaddr">' + esc(p.pickup_address) + '</div></div><span class="legeta" id="eta-pickup"></span></div></div>';
        for (var i = 0; i < stops.length; i++) {
          html += '<div class="leg" id="leg-stop-' + i + '"><div class="legdot stop"></div><div class="legbody"><div><div class="leglabel">Stop ' + (i + 1) + '</div><div class="legaddr">' + esc(stops[i].address || ('Stop ' + (i + 1))) + '</div></div><span class="legeta" id="eta-stop-' + i + '"></span></div></div>';
        }
        html += '<div class="leg" id="leg-dest"><div class="legdot to"></div><div class="legbody"><div><div class="leglabel">Drop-off</div><div class="legaddr">' + esc(p.dest_address) + '</div></div><span class="legeta" id="eta-dest"></span></div></div>';
        $('addr-legs').innerHTML = html;
        addrBuilt = true; addrRouteV = p.route_v;
      }
      // marks + times
      var lp = $('leg-pickup');
      lp.classList.toggle('done', inRide);
      lp.classList.toggle('current', p.status === 'arrived' || (!inRide && !!p.show_car));
      $('eta-pickup').textContent = inRide ? (p.started_at ? hhmm(p.started_at) : '') : (p.status === 'arrived' ? 'here' : (legs.length && p.show_car ? minsText(legs[0]) : (p.scheduled_for ? hhmm(p.scheduled_for) : '')));
      var k = 0;   // index into legs_eta for the remaining points
      for (var j = 0; j < stops.length; j++) {
        var el = $('leg-stop-' + j), et = $('eta-stop-' + j);
        var done = !!stopsDone[j];
        el.classList.toggle('done', done);
        el.classList.toggle('current', inRide && cur === j);
        if (done) et.textContent = doneAt[j] ? hhmm(doneAt[j]) : '';
        else if (inRide && cur === j && p.waiting_at_stop) { et.textContent = 'here'; k++; }
        else if (inRide) { et.textContent = legs[k] ? minsText(legs[k]) : ''; k++; }
        else et.textContent = '';
      }
      var ld = $('leg-dest');
      ld.classList.toggle('current', inRide && (cur === null || cur === undefined));
      $('eta-dest').textContent = inRide ? (legs[k] ? minsText(legs[k]) : (legs.length ? minsText(legs[legs.length - 1]) : '')) : '';
    }

    // ── Map pins + route line ─────────────────────────────────
    function renderMap(p) {
      if (!mapReady) return;
      var routeChanged = lastRouteV !== null && lastRouteV !== p.route_v;
      if (p.pickup_lat && p.pickup_lng && !pickupMarker) {
        pickupMarker = new google.maps.Marker({ position: { lat: +p.pickup_lat, lng: +p.pickup_lng }, map: map, title: 'Pickup', icon: pickupIcon(), zIndex: 1 });
      }
      if (p.dest_lat && p.dest_lng) {
        var dpos = { lat: +p.dest_lat, lng: +p.dest_lng };
        if (!destMarker) destMarker = new google.maps.Marker({ position: dpos, map: map, title: 'Drop-off', icon: dropIcon(), zIndex: 1 });
        else if (routeChanged) destMarker.setPosition(dpos);
      }
      var stops = p.stops || [], done = p.stops_done || [];
      if (routeChanged || stopMarkers.length !== stops.length) {
        for (var i = 0; i < stopMarkers.length; i++) stopMarkers[i].setMap(null);
        stopMarkers = [];
        for (var si = 0; si < stops.length; si++) {
          stopMarkers.push(new google.maps.Marker({ position: { lat: +stops[si].lat, lng: +stops[si].lng }, map: map, title: 'Stop ' + (si + 1), icon: stopIcon(si + 1, !!done[si]), zIndex: 1 }));
        }
        stopMarkers.doneKey = '';
      }
      var doneKey = done.join(',');
      if (stopMarkers.doneKey !== doneKey) { for (var m = 0; m < stopMarkers.length; m++) stopMarkers[m].setIcon(stopIcon(m + 1, !!done[m])); stopMarkers.doneKey = doneKey; }
      if (p.route && p.route !== lastRoute && google.maps.geometry) {
        lastRoute = p.route;
        if (routeLine) routeLine.setMap(null);
        var path = google.maps.geometry.encoding.decodePath(p.route);
        routeLine = new google.maps.Polyline({ path: path, map: map, strokeColor: '#0F6E56', strokeOpacity: ended ? 0.35 : 0.85, strokeWeight: 5 });
        // Google draws the road route and snaps each stop to the nearest road, so a mall entrance can sit a
        // few hundred metres off the line. A short dotted link joins each remaining pin to the route.
        for (var c = 0; c < connectors.length; c++) connectors[c].setMap(null);
        connectors = [];
        var targets = [];
        // only in the ride: before Start the route is driver → pickup and does not visit the stops / drop-off
        if (p.status === 'active' && !ended) {
          for (var t = 0; t < stops.length; t++) if (!done[t]) targets.push({ lat: +stops[t].lat, lng: +stops[t].lng });
          if (p.dest_lat && p.dest_lng) targets.push({ lat: +p.dest_lat, lng: +p.dest_lng });
        }
        for (var q = 0; q < targets.length; q++) {
          var near = nearestOnPath(path, targets[q]);
          if (near && near.m > 25) connectors.push(new google.maps.Polyline({ path: [new google.maps.LatLng(near.pt.lat, near.pt.lng), new google.maps.LatLng(targets[q].lat, targets[q].lng)], map: map, strokeOpacity: 0, zIndex: 0,
            icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.8, strokeColor: '#0F6E56', strokeWeight: 3, scale: 2.5 }, offset: '0', repeat: '11px' }] }));
        }
      }
      if (routeChanged) toast('Route updated · ' + (p.stops && p.stops.length ? p.stops.length + (p.stops.length === 1 ? ' stop, ' : ' stops, ') : '') + 'drop-off: ' + (p.dest_address || ''));
      lastRouteV = p.route_v;
      // first view: the car (or the pickup) and the pickup together
      if (!fitted && pickupMarker) {
        var b = new google.maps.LatLngBounds();
        b.extend(pickupMarker.getPosition());
        if (car && car.getPos()) b.extend(car.getPos());
        else if (destMarker) b.extend(destMarker.getPosition());
        map.fitBounds(b, { top: 120, bottom: 230, left: 40, right: 40 });
        fitted = true;
      }
    }

    // the closest point ON the route (projected onto each segment) to a pin, in metres — flat-earth maths, fine at city scale
    function nearestOnPath(path, pt) {
      if (!path.length) return null;
      var cosLat = Math.cos(pt.lat * Math.PI / 180), kx = 111320 * cosLat, ky = 111320;
      var px = pt.lng * kx, py = pt.lat * ky, best = null, bestM = Infinity;
      var ax = path[0].lng() * kx, ay = path[0].lat() * ky;
      for (var i = 0; i < path.length; i++) {
        var bx = path[i].lng() * kx, by = path[i].lat() * ky;
        var dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
        var u = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
        var cx = ax + u * dx, cy = ay + u * dy;
        var m = Math.sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy));
        if (m < bestM) { bestM = m; best = { lat: cy / ky, lng: cx / kx }; }
        ax = bx; ay = by;
      }
      return best ? { pt: best, m: bestM } : null;
    }

    var toastTimer = null;
    function toast(text) { var t = $('toast'); t.textContent = text; t.classList.add('show'); if (toastTimer) clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove('show'); }, 4000); }

    // ── Polling ───────────────────────────────────────────────
    async function tickLive() {
      if (liveBusy || ended) return;
      liveBusy = true;
      try {
        var res = await fetch('/api/track/' + TOKEN + '/live', { cache: 'no-store' });
        var d = await res.json();
        if (!res.ok && !d) return;
        if (d.error === 'not_found') { notFound(); return; }
        if (d.expired) { $('loading').style.display = 'none'; if (!pos) await fetchState(); live = { status: d.status, show_car: false }; renderStatus(); return; }
        if (!d.ok) return;
        $('loading').style.display = 'none';
        var key = d.status + (d.at_stop ? '+stop' : '');
        var statusChanged = key !== lastLiveStatus, routeChanged = lastRouteV !== null && d.route_v !== lastRouteV;
        live = d; lastLiveStatus = key;
        if (d.show_car && d.lat !== null && d.lng !== null && mapReady && !ended) {
          moveCar(+d.lat, +d.lng, d.heading, d.speed_kmh, d.stale);
          $('recenter').classList.toggle('show', !following);
        }
        if (statusChanged || routeChanged || !pos) fetchState();
        renderStatus();
      } catch (e) { /* next second */ }
      finally { liveBusy = false; }
    }

    async function fetchState() {
      if (ended && pos) return;                        // after the end only the one missing /position answer is still fetched
      if (stateBusy) { if (pos) statePending = true; return; }   // a change arrived while /position is in flight → ask again right after (not on the very first load)
      stateBusy = true;
      var seq = ++stateSeq;
      try {
        var res = await fetch('/api/track/' + TOKEN + '/position', { cache: 'no-store' });
        var d = await res.json();
        if (seq < stateApplied) return;
        if (!res.ok || d.error === 'server_error') return;
        stateApplied = seq;
        $('loading').style.display = 'none';
        if (d.error === 'not_found') { notFound(); return; }
        pos = d;
        if (endedKind) { if (!d.expired) renderMap(d); finish(endedKind); return; }   // the finished screen, now with the times, the address and the faded route
        if (!d.expired) {
          $('driver-avatar').textContent = (d.driver_name || 'G')[0].toUpperCase();
          $('driver-name').textContent = d.driver_name || 'Your driver';
          $('vehicle-info').textContent = (d.vehicle_model || 'Comfort vehicle') + (d.vehicle_plate ? ' \\u00b7 ' + d.vehicle_plate : '');
          renderAddresses(d);
          renderMap(d);
        }
        if (!live) live = { status: d.status, show_car: d.show_car, age_s: d.position_age_s, route_v: d.route_v };
        if (d.expired) live = { status: d.status, show_car: false };
        renderStatus();
      } catch (e) { /* keep what is on screen */ }
      finally { stateBusy = false; if (statePending) { statePending = false; fetchState(); } }
    }

    // the waiting clock at a stop ticks every second without a new fetch
    setInterval(function () { if (!ended && pos && pos.status === 'active' && pos.waiting_at_stop) renderStatus(); }, 1000);

    $('recenter').addEventListener('click', function () { following = true; $('recenter').classList.remove('show'); if (car && car.getPos()) map.panTo(car.getPos()); });

    window.initMap = function () {
      map = new google.maps.Map($('map'), {
        zoom: 14, center: { lat: 25.2048, lng: 55.2708 }, disableDefaultUI: true, zoomControl: false, gestureHandling: 'greedy', clickableIcons: false,
        styles: [
          { featureType: 'poi', elementType: 'labels', stylers: [{ visibility: 'off' }] },
          { featureType: 'transit', stylers: [{ visibility: 'off' }] },
          { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#f5f5f5' }] },
          { featureType: 'road.arterial', elementType: 'geometry', stylers: [{ color: '#ffffff' }] },
          { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#e8e8e8' }] },
          { featureType: 'water', stylers: [{ color: '#c9e8f0' }] },
          { featureType: 'landscape', stylers: [{ color: '#f2f2f2' }] },
        ]
      });
      map.addListener('dragstart', function () { following = false; $('recenter').classList.add('show'); });
      mapReady = true;
      requestAnimationFrame(animateCar);
      // position the recentre button above the sheet
      var fix = function () { $('recenter').style.bottom = ($('sheet').offsetHeight + 14) + 'px'; };
      fix(); if (window.ResizeObserver) new ResizeObserver(fix).observe($('sheet'));
      if (pos) renderMap(pos);
      tickLive();
    };

    // Polling starts BEFORE Google Maps is loaded: the status line is ready the moment the page opens.
    fetchState();
    tickLive();
    liveTimer = setInterval(tickLive, LIVE_MS);
    stateTimer = setInterval(fetchState, STATE_MS);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { tickLive(); fetchState(); } });
  </script>

  <script async defer src="https://maps.googleapis.com/maps/api/js?key=${mapsKey}&libraries=geometry&callback=initMap"></script>
</body>
</html>`
}
