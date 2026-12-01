// ============================================================
// GOZY — WEBSITE CHECKOUT · mount point
// File: apps/api/src/web/index.ts
//
// The ONLY line the main server needs: registerWebRoutes(app).
// With WEB_CHECKOUT unset or anything but "on", nothing is mounted and
// the server behaves exactly as before. With it on, the routes live
// under /api/web and answer only to the website origins (CORS).
// ============================================================

import type { Hono } from 'hono'
import { cors } from 'hono/cors'
import { webEnv, stripeConfigured, twilioConfigured } from './env'
import { trace } from '../trace'   // request tracing (Build 1b)

export function registerWebRoutes(app: Hono): void {
  if (!webEnv.enabled) {
    console.log('🌐 Website checkout: off (WEB_CHECKOUT is not "on")')
    return
  }
  // Loaded lazily and inside try/catch: a missing DATABASE_URL or a bug in
  // the web code logs an error and leaves the routes unmounted — it can never
  // stop the WhatsApp server from starting.
  try {
    const { web } = require('./routes') as typeof import('./routes')
    const { registerPlanJob } = require('./jobs') as typeof import('./jobs')

    app.use('/api/web/*', cors({
      origin: (origin) => (webEnv.allowedOrigins.includes(origin) ? origin : ''),
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type'],
      maxAge: 600,
    }))
    app.route('/api/web', web)
    registerPlanJob()
  } catch (err: any) {
    console.error('🌐 Website checkout: NOT mounted —', err?.message ?? err)
    return
  }

  console.log('🌐 Website checkout: on')
  console.log(`   Stripe:      ${stripeConfigured() ? '✅' : '❌ (STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET)'}`)
  console.log(`   Activation:  ${webEnv.activationMode === 'whatsapp' ? '✅ whatsapp (customer says hi from their number)' : 'otp'}`)
  console.log(`   Twilio OTP:  ${twilioConfigured() ? '✅ ' + webEnv.otpChannel : '❌ (TWILIO_ACCOUNT_SID / AUTH_TOKEN / VERIFY_SID)'}`)
  console.log(`   Origins:     ${webEnv.allowedOrigins.join(', ')}`)
}

// ── WhatsApp activation hook (see ./activation.ts) ───────────
// Called by the WhatsApp inbound handler for every text message. Inert unless
// WEB_CHECKOUT=on and ACTIVATION_MODE=whatsapp; a strict pattern match only.
// Never throws: any problem is logged and the message is treated as ordinary.
let warnedOnce = false
export function isWebActivation(text: string): boolean {
  if (!webEnv.enabled || webEnv.activationMode !== 'whatsapp' || !text) return false
  try { return (require('./activation') as typeof import('./activation')).isActivationMessage(text) }
  catch (err: any) { if (!warnedOnce) { warnedOnce = true; console.error('[web] activation module failed to load:', err?.message ?? err) } return false }
}
// The activation code is one-time and phone-bound, but never persist it in clear.
export const maskCode = (t: string) => t.slice(0, 200).replace(/(\bactivate\s+D[RCT]\d{5}-\d{1,2}\s*[·.\-–—:]?\s*)[A-Z0-9]{5}\b/i, '$1•••••')
export async function handleWebActivation(from: string, text: string): Promise<void> {
  const t0 = Date.now()
  try {
    await (require('./activation') as typeof import('./activation')).handleActivation(from, text)
    trace.event({ stage: 'activation', name: 'whatsapp', ok: true, duration_ms: Date.now() - t0, payload: { from, text: maskCode(text) } })
  } catch (err: any) {
    console.error('[web] activation failed:', err?.message ?? err)
    trace.event({ stage: 'activation', name: 'whatsapp', ok: false, duration_ms: Date.now() - t0, error: err?.message ?? String(err), payload: { from, text: maskCode(text) } })
  }
}
