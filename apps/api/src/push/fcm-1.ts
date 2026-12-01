// ============================================================
// GOZY - PUSH SENDER
// File: apps/api/src/push/fcm.ts
//
// Sends a notification to a driver's phone through Firebase (FCM HTTP v1).
//
// WHY THERE IS NO NEW PACKAGE
//   firebase-admin pulls in ~40 MB and a long dependency tree. All we need is
//   a signed token and one HTTPS call, which Node can do on its own. Nothing
//   to install, nothing new to keep up to date, a small deploy.
//
// THE RULE THIS FILE OBEYS
//   A push is a convenience. A trip is the business. So nothing in here can
//   ever throw into the caller: every failure is caught, logged, and returned
//   as a count. A booking must never fail because a phone was unreachable.
//
// SET UP
//   FCM_SERVICE_ACCOUNT_JSON - the whole service-account JSON on one line.
//   Without it this file does nothing at all and says so once at boot.
// ============================================================

import crypto from 'node:crypto';
import { db } from './db';
import { and, eq, sql } from 'drizzle-orm';
import { driver_devices } from './tables';
import { trace } from '../trace';   // request tracing (Build 1b)

// ─── THE MESSAGE WE SEND ─────────────────────────────────────

export interface PushMessage {
  title: string;
  body:  string;
  /** Every value must be a string - FCM refuses anything else. */
  data:  Record<string, string>;
  /** 'gozy_offers' is the loud Android channel. Leave empty for quiet ones.
   *  Build 28: 'gozy_offers_v2' is the alarm channel for live offers - custom
   *  ring (gozy_offer.wav) so a live offer (5 min, Build 31) cannot be mistaken for chat.
   *  17 Oct: 'gozy_route_v1' = "Route updated" during the ride (gozy_route.wav: chime +
   *  Layla's voice; created by driver app Build 36+). 'gozy_chat' was already used by
   *  messages.ts (type only, nothing changes for it). */
  channel?: 'gozy_offers' | 'gozy_offers_v2' | 'gozy_offer_remind_v1' | 'ride-alarms' | 'gozy_chat' | 'gozy_route_v1';
  /**
   * Build 28: Android notification tag. A later push with the same tag REPLACES
   * the earlier one, so the repeat rings for one offer (6 over 5 min, Build 31) stack into a
   * single notification instead of six.
   */
  tag?: string;
  /**
   * How long this is still worth saying, in seconds. After it, Google throws
   * the message away rather than delivering it late. Default 15 minutes.
   * An offer should use the seconds left on its countdown.
   */
  ttlSeconds?: number;
  /**
   * Build 32: a SILENT data-only push. No notification is shown; the app is
   * woken in the background (Android: the high-priority FCM window lets it
   * restart the GPS foreground service behind Google Maps). title/body ignored.
   */
  silent?: boolean;
}

export interface PushResult {
  sent:    number;
  failed:  number;
  dropped: number;   // dead tokens removed
  reason?: string;   // set when nothing could be sent at all
}

// ─── THE SERVICE ACCOUNT ─────────────────────────────────────

interface ServiceAccount {
  client_email: string;
  private_key:  string;
  project_id:   string;
}

let saCache: ServiceAccount | null | undefined;   // undefined = not looked at yet

function serviceAccount(): ServiceAccount | null {
  if (saCache !== undefined) return saCache;
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!raw || raw.trim() === '') {
    console.warn('[push] FCM_SERVICE_ACCOUNT_JSON is not set - push is off.');
    saCache = null;
    return null;
  }
  try {
    const p = JSON.parse(raw);
    if (!p.client_email || !p.private_key || !p.project_id) {
      console.error('[push] FCM_SERVICE_ACCOUNT_JSON is missing client_email, private_key or project_id - push is off.');
      saCache = null;
      return null;
    }
    // A key pasted through a shell often arrives with literal \n instead of newlines.
    const private_key = String(p.private_key).replace(/\\n/g, '\n');
    saCache = { client_email: p.client_email, private_key, project_id: p.project_id };
    return saCache;
  } catch (e) {
    console.error('[push] FCM_SERVICE_ACCOUNT_JSON is not valid JSON - push is off.');
    saCache = null;
    return null;
  }
}

/**
 * True when push will actually work.
 *
 * It signs a throwaway token rather than only checking the three fields are
 * present. A key that survives a copy-paste with its newlines mangled parses
 * as perfectly good JSON and then fails at the first signature - which would
 * print a green tick at boot and silently deliver nothing.
 */
export function pushIsConfigured(): boolean {
  const sa = serviceAccount();
  if (!sa) return false;
  try {
    crypto.createSign('RSA-SHA256').update('gozy').sign(sa.private_key);
    return true;
  } catch (e) {
    console.error('[push] the Firebase key is present but unusable:', (e as Error).message);
    return false;
  }
}

// ─── GOOGLE ACCESS TOKEN ─────────────────────────────────────
// Signed here rather than fetched, so there is no library and no extra hop.
// Cached until a minute before it expires.

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
let tokenValue: string | null = null;
let tokenExpiresMs = 0;

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function accessToken(): Promise<string | null> {
  const sa = serviceAccount();
  if (!sa) return null;
  if (tokenValue && Date.now() < tokenExpiresMs) return tokenValue;

  const now    = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim  = b64url(JSON.stringify({
    iss:   sa.client_email,
    scope: SCOPE,
    aud:   'https://oauth2.googleapis.com/token',
    iat:   now,
    exp:   now + 3600,
  }));

  let assertion: string;
  try {
    const signature = crypto
      .createSign('RSA-SHA256')
      .update(`${header}.${claim}`)
      .sign(sa.private_key);
    assertion = `${header}.${claim}.${b64url(signature)}`;
  } catch (e) {
    console.error('[push] could not sign with the Firebase key:', (e as Error).message);
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method:  'POST',
      signal:  controller.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(`[push] Google refused the Firebase key (HTTP ${res.status}): ${text.slice(0, 200)}`);
      return null;
    }
    const json = JSON.parse(text);
    tokenValue     = json.access_token;
    tokenExpiresMs = Date.now() + Math.max(60, (json.expires_in ?? 3600) - 60) * 1000;
    return tokenValue;
  } catch (e) {
    console.error('[push] could not reach Google for a token:', (e as Error).message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─── SEND ────────────────────────────────────────────────────

/** FCM only accepts strings in `data`. Anything else is silently dropped by
 *  Google, so we make it explicit here instead. */
function stringifyData(data: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === null || v === undefined) continue;
    out[k] = typeof v === 'string' ? v : String(v);
  }
  return out;
}

// Build 31: which bundled sound each loud channel plays (file name without .wav).
// gozy_offers_v2 = gozy_offer.wav (chime + voice since Build 31; the old ring on
// phones not yet updated) - first ring and the 3:00 ring. gozy_offer_remind_v1 =
// single chime - the other rings (older phones fall back to the default sound).
const OFFER_SOUND: Record<string, string> = {
  gozy_offers_v2:       'gozy_offer',
  gozy_offer_remind_v1: 'gozy_offer_remind',
  gozy_route_v1:        'gozy_route',          // 17 Oct: "Route updated" (driver app Build 36+)
};

function buildBody(token: string, m: PushMessage, ttlSeconds: number) {
  const channel = m.channel ?? 'ride-alarms';
  // Silent wakes may be short-lived (a late wake is useless); visible ones ≥ 60 s.
  const ttl = Math.max(m.silent ? 15 : 60, Math.min(ttlSeconds, 24 * 3600));
  if (m.silent) {
    // Build 32: data only. Android `priority: HIGH` is what grants the app a few
    // seconds of foreground-service rights; the message must carry NO
    // `notification` block or Android would show it instead of waking the app.
    return {
      message: {
        token,
        data: stringifyData(m.data),
        android: { priority: 'HIGH', ttl: `${ttl}s`, collapse_key: 'gps_wake' },   // offline phone: at most one queued wake
        apns: {
          headers: { 'apns-priority': '5', 'apns-push-type': 'background', 'apns-expiration': String(Math.floor(Date.now() / 1000) + ttl) },
          payload: { aps: { 'content-available': 1 } },
        },
      },
    };
  }
  return {
    message: {
      token,
      notification: { title: m.title, body: m.body },
      data: stringifyData(m.data),
      android: {
        priority: 'HIGH',
        // Without this, Google keeps the message for FOUR WEEKS. A driver whose
        // phone was off at 08:45 would switch it on at 14:00 and be told to
        // leave now for a trip that finished five hours ago - and could drive
        // to it. Every message we send is only true for a short while.
        ttl: `${ttl}s`,
        // Build 28: the offer channel plays our own ring, everything else stays
        // on the system default. The tag is only set when the caller gives one.
        notification: {
          channel_id: channel,
          sound: OFFER_SOUND[channel] ?? 'default',                    // Build 31: per-channel sound
          ...(m.tag ? { tag: m.tag } : {}),
        },
      },
      apns: {
        headers: {
          'apns-priority':   '10',
          'apns-expiration': String(Math.floor(Date.now() / 1000) + ttl),
          // Build 28: same idea as the Android tag - repeat rings collapse into one
          ...(m.tag ? { 'apns-collapse-id': m.tag } : {}),
        },
        payload: { aps: {
          sound: OFFER_SOUND[channel] ? `${OFFER_SOUND[channel]}.wav` : 'default',   // Build 31
          'content-available': 1,
        } },
      },
    },
  };
}

/**
 * A token Google tells us is dead - and ONLY that.
 *
 * Deleting a token is permanent: the driver then gets no offers and no
 * departure alarms until he reinstalls, and nobody finds out. FCM answers 400
 * INVALID_ARGUMENT for a bad MESSAGE just as readily as for a bad token, so
 * matching on that alone would wipe every phone a driver owns the first time
 * we sent a payload Google did not like. We match only on wording that is
 * about the registration token itself.
 */
function tokenIsDead(status: number, body: string): boolean {
  if (status === 404) return true;
  if (status === 403 && /SENDER_ID_MISMATCH/i.test(body)) return true;
  if (status === 400 && /registration token|not a valid FCM/i.test(body)) return true;
  if (/"UNREGISTERED"|UNREGISTERED/.test(body) && status < 500) return true;
  return false;
}

/**
 * Send one message to every phone this driver has registered.
 * Never throws. Returns what happened.
 */
export async function sendToDriver(driverId: string, m: PushMessage): Promise<PushResult> {
  const t0 = Date.now();
  const result = await sendToDriverInner(driverId, m);
  // TRACE — one row per push attempt. Filed under the current request when there
  // is one (e.g. an ops offer from WhatsApp), else under the booking/offer id.
  try {
    const key = m.data?.bookingId ?? m.data?.offerId ?? driverId;
    trace.event({
      stage: 'push', name: m.data?.kind ?? 'unknown', rid: trace.current()?.rid ?? `bk_${key}`,
      ok: result.sent > 0, duration_ms: Date.now() - t0,
      error: result.sent === 0 ? (result.reason ?? (result.failed ? 'send failed' : null)) : null,
      payload: { driverId, title: m.title, body: m.body, data: m.data, sent: result.sent, failed: result.failed, dropped: result.dropped, reason: result.reason },
    });
  } catch { /* logging only */ }
  return result;
}

async function sendToDriverInner(driverId: string, m: PushMessage): Promise<PushResult> {
  const result: PushResult = { sent: 0, failed: 0, dropped: 0 };
  try {
    const sa = serviceAccount();
    if (!sa) { result.reason = 'push not configured'; return result; }

    // Wrapped in a transaction with a hard statement_timeout so a stuck read can
    // never hold one of the push pool's 3 connections (same guard as notifier.q).
    const devices = await db.transaction(async (tx) => {
      await tx.execute(sql`set local statement_timeout = 8000`);
      return tx
        .select({ token: driver_devices.token })
        .from(driver_devices)
        .where(eq(driver_devices.driver_id, driverId));
    });

    if (devices.length === 0) { result.reason = 'driver has no phone registered'; return result; }

    const bearer = await accessToken();
    if (!bearer) { result.reason = 'could not get a Google token'; return result; }

    const url = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;

    let auth = bearer;
    const ttl = m.ttlSeconds ?? 900;

    for (const d of devices) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        let res = await fetch(url, {
          method:  'POST',
          signal:  controller.signal,
          headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
          body:    JSON.stringify(buildBody(d.token, m, ttl)),
        });

        // A token we cached can stop working before it expires - a rotated
        // key, a service account switched off and on. Without this we would
        // go quiet for the rest of the hour and never know why.
        if (res.status === 401) {
          await res.text().catch(() => undefined);   // let the socket go
          tokenExpiresMs = 0;
          const fresh = await accessToken();
          if (fresh) {
            auth = fresh;
            // Its own clock. Sharing the first attempt's ten seconds meant a
            // slow first try left the retry no time and it was aborted - so
            // the one message that mattered was lost to a timeout rather than
            // to the failure it was recovering from.
            const retryCtl   = new AbortController();
            const retryTimer = setTimeout(() => retryCtl.abort(), 10_000);
            try {
              res = await fetch(url, {
                method:  'POST',
                signal:  retryCtl.signal,
                headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
                body:    JSON.stringify(buildBody(d.token, m, ttl)),
              });
            } finally {
              clearTimeout(retryTimer);
            }
          }
        }

        if (res.ok) { result.sent++; continue; }

        const text = await res.text();
        if (tokenIsDead(res.status, text)) {
          await db.transaction(async (tx) => {
            await tx.execute(sql`set local statement_timeout = 8000`);
            await tx.delete(driver_devices)
              .where(and(
                eq(driver_devices.driver_id, driverId),
                eq(driver_devices.token, d.token),
              ));
          });
          result.dropped++;
          console.warn(`[push] removed a dead phone for driver ${driverId}`);
        } else {
          result.failed++;
          console.error(`[push] FCM said HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
      } catch (e) {
        result.failed++;
        console.error('[push] send failed:', (e as Error).message);
      } finally {
        clearTimeout(timer);
      }
    }
    return result;
  } catch (e) {
    // Absolutely nothing escapes this function.
    console.error('[push] unexpected:', (e as Error).message);
    result.failed++;
    result.reason = 'unexpected error';
    return result;
  }
}

/** Only for the test day: prove a real phone can be reached. */
export async function sendTestPush(driverId: string): Promise<PushResult> {
  return sendToDriver(driverId, {
    title: 'Gozy test',
    body:  'If you can see this, notifications are working.',
    data:  { kind: 'test' },
    channel: 'gozy_offers',
  });
}
