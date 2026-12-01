// ============================================================
// GOZY — DRIVER PUSH (Firebase Cloud Messaging)
// File: apps/api/src/dispatch/driver-push.ts   (NEW)
//
// Sends a notification to a driver's phone. Used for live trip offers
// (loud, with a countdown) and the daily "confirm tomorrow's trips".
//
// SETUP (one env var, when the driver app is ready)
//   FCM_SERVICE_ACCOUNT_JSON = the whole service-account JSON from
//   Firebase Console -> Project settings -> Service accounts ->
//   Generate new private key. Paste the file contents as one line.
//
// Until that variable is set, pushConfigured() returns false and the
// engine refuses to run anything that depends on reaching a driver.
// That is deliberate: without push, no driver can confirm anything,
// and a confirmation deadline with no way to confirm would strip the
// driver off every trip in the system.
//
// The driver app must write its token into driver_devices
// (driver_id, token, platform) on login and on token refresh.
//
// No new npm packages — the Google token exchange uses node crypto.
// ============================================================

import { createSign } from 'crypto'
import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

function rowsOf(res: any): any[] {
  return res?.rows ?? (Array.isArray(res) ? res : [])
}

export type DriverPushPayload =
  | {
      kind: 'offer_main' | 'offer_backup'
      bookingId: string
      offerId: string
      bookingRef: string
      pickupAt: string          // MUST be ISO-8601
      expiresInMinutes: number
    }
  | {
      kind: 'confirm_tomorrow'
      count: number
      firstPickupAt: string     // MUST be ISO-8601
      isNudge: boolean
    }

// ─── IS PUSH USABLE AT ALL? ──────────────────────────────────
// The engine calls this before doing anything that depends on a
// driver being able to answer.

export function pushConfigured(): boolean {
  return !!serviceAccount()
}

// ─── GOOGLE ACCESS TOKEN (cached until it expires) ───────────

let cachedToken: { value: string; expiresAt: number } | null = null

function serviceAccount(): { client_email: string; private_key: string; project_id: string } | null {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON
  if (!raw) return null
  try {
    const sa = JSON.parse(raw)
    if (!sa.client_email || !sa.private_key || !sa.project_id) return null
    return sa
  } catch {
    console.error('[DriverPush] FCM_SERVICE_ACCOUNT_JSON is not valid JSON')
    return null
  }
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function accessToken(): Promise<string | null> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value

  const sa = serviceAccount()
  if (!sa) return null

  const now = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }))

  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${claims}`)
  const signature = b64url(signer.sign(sa.private_key.replace(/\\n/g, '\n')))
  const jwt = `${header}.${claims}.${signature}`

  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
      // Never let a hung socket block the engine's 10-second tick.
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      console.error('[DriverPush] Google token exchange failed:', res.status, await res.text())
      return null
    }
    const data = await res.json() as { access_token: string; expires_in: number }
    cachedToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 }
    return cachedToken.value
  } catch (e: any) {
    console.error('[DriverPush] token exchange error:', e?.message)
    return null
  }
}

// ─── MESSAGE TEXT ────────────────────────────────────────────

function dubaiTime(d: string): string {
  return new Date(d).toLocaleString('en-GB', {
    timeZone: 'Asia/Dubai', day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit',
  })
}

function compose(p: DriverPushPayload): { title: string; body: string } {
  if (p.kind === 'confirm_tomorrow') {
    return p.isNudge
      ? {
          title: `${p.count} trip${p.count === 1 ? '' : 's'} still unconfirmed`,
          body: 'Confirm before 5 PM or they go to another driver.',
        }
      : {
          title: `Tomorrow — ${p.count} trip${p.count === 1 ? '' : 's'}`,
          body: `First pickup ${dubaiTime(p.firstPickupAt)}. Confirm all before 5 PM.`,
        }
  }
  return {
    title: p.kind === 'offer_main' ? 'New trip for you' : 'Trip needs a driver',
    body: `${p.bookingRef} — ${dubaiTime(p.pickupAt)}. Tap to accept, ${p.expiresInMinutes} min.`,
  }
}

// Is this FCM error about THIS TOKEN being dead, or about our request
// being wrong? Deleting on the wrong one would wipe the whole fleet's
// tokens the first time we send a malformed payload.
function tokenIsDead(status: number, bodyText: string): boolean {
  try {
    const parsed = JSON.parse(bodyText)
    const code = parsed?.error?.status ?? ''
    const details: any[] = parsed?.error?.details ?? []
    const fcmCode = details.find((d) => d?.errorCode)?.errorCode ?? ''
    if (fcmCode === 'UNREGISTERED') return true
    if (code === 'NOT_FOUND' && status === 404) return true
    return false
  } catch {
    return false   // couldn't parse it -> assume our fault, keep the token
  }
}

// ─── SEND ────────────────────────────────────────────────────
// Returns true only if at least one of the driver's devices accepted
// the message. false means "we could not reach him" — the engine uses
// that to move to the next driver immediately instead of waiting out
// the whole countdown.

export async function pushDriver(driverId: string, payload: DriverPushPayload): Promise<boolean> {
  const sa = serviceAccount()
  if (!sa) {
    console.warn('[DriverPush] FCM not configured — cannot reach drivers')
    return false
  }

  const devices = rowsOf(await db.execute(sql`
    select token from driver_devices where driver_id = ${driverId}::uuid
  `))

  if (!devices.length) {
    console.warn(`[DriverPush] driver ${driverId} has no registered device`)
    return false
  }

  const token = await accessToken()
  if (!token) return false

  const { title, body } = compose(payload)

  // FCM data values must all be strings.
  const data: Record<string, string> = {}
  for (const [k, v] of Object.entries(payload)) data[k] = String(v)

  let delivered = false

  for (const d of devices) {
    try {
      const res = await fetch(
        `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: {
              token: d.token,
              notification: { title, body },
              data,
              android: { priority: 'HIGH', notification: { sound: 'default', channel_id: 'gozy_offers' } },
              apns: { headers: { 'apns-priority': '10' }, payload: { aps: { sound: 'default', badge: 1 } } },
            },
          }),
          signal: AbortSignal.timeout(8000),
        },
      )

      if (res.ok) { delivered = true; continue }

      const text = await res.text()
      if (tokenIsDead(res.status, text)) {
        await db.execute(sql`
          delete from driver_devices where driver_id = ${driverId}::uuid and token = ${d.token}
        `)
        console.warn(`[DriverPush] removed dead token for driver ${driverId}`)
      } else {
        // Our fault, or FCM having a bad day. Keep the token.
        console.error('[DriverPush] send failed:', res.status, text.slice(0, 300))
      }
    } catch (e: any) {
      console.error('[DriverPush] send error:', e?.message)
    }
  }

  return delivered
}
