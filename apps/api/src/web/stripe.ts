// ============================================================
// GOZY — WEBSITE CHECKOUT · Stripe (REST, no SDK)
// File: apps/api/src/web/stripe.ts
//
// Three calls only, made with fetch against api.stripe.com so no new
// dependency (and no lockfile change) is needed:
//   createCheckoutSession  — one-off payment, Elements mode
//   retrieveCheckoutSession — used by the webhook / status fallback
//   verifyWebhookSignature — Stripe-Signature header, HMAC-SHA256
// ============================================================

import { createHmac, timingSafeEqual } from 'node:crypto'
import { webEnv } from './env'

const API = 'https://api.stripe.com/v1'
const API_VERSION = '2026-08-26.dahlia'   // ui_mode 'elements' exists from 2026-03-25.dahlia; keep the Dashboard webhook on the same version

export interface StripeSession {
  id: string
  client_secret: string | null
  status: 'open' | 'complete' | 'expired'
  payment_status: 'paid' | 'unpaid' | 'no_payment_required'
  customer: string | null
  payment_intent: string | null
  invoice: string | null
  amount_total: number | null
  currency: string | null
  customer_details?: { email?: string | null; name?: string | null; phone?: string | null } | null
  metadata?: Record<string, string>
}

/** Flatten a nested object into Stripe's form encoding: a[b][0][c]=v */
function encode(obj: Record<string, unknown>, prefix = '', out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue
    const key = prefix ? `${prefix}[${k}]` : k
    if (Array.isArray(v)) v.forEach((item, i) => typeof item === 'object' ? encode(item as Record<string, unknown>, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(item)))
    else if (typeof v === 'object') encode(v as Record<string, unknown>, key, out)
    else out.append(key, String(v))
  }
  return out
}

async function stripeRequest<T>(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${webEnv.stripeSecretKey}`,
    'Stripe-Version': API_VERSION,
  }
  let payload: string | undefined
  if (body) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
    payload = encode(body).toString()
  }
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey

  const res = await fetch(`${API}${path}`, { method, headers, body: payload })
  const json = await res.json().catch(() => ({})) as { error?: { message?: string; type?: string } } & T
  if (!res.ok) {
    const msg = json?.error?.message ?? `Stripe ${res.status}`
    throw new Error(`stripe: ${msg}`)
  }
  return json as T
}

export interface CreateSessionInput {
  sessionRowId: string          // our checkout_sessions.id — goes into metadata and the idempotency key
  productName: string           // shown on the Stripe receipt, e.g. "gozy Signature · 40 trips · 800 km · 30 days"
  amountAed: number             // whole dirhams, e.g. 2287
  description: string           // receipt line, e.g. "Valid 9 Sep – 9 Oct 2026 · no auto-renewal"
  metadata: Record<string, string>
  returnPath?: string           // B4: '/topup/' for a top-up; default '/welcome'
}

export async function createCheckoutSession(input: CreateSessionInput): Promise<StripeSession> {
  return stripeRequest<StripeSession>('POST', '/checkout/sessions', {
    ui_mode: 'elements',
    mode: 'payment',
    currency: 'aed',
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'aed',
        unit_amount: input.amountAed * 100,             // fils
        product_data: { name: input.productName, description: input.description },
      },
    }],
    customer_creation: 'always',                         // Stripe collects the email; we get a customer id
    invoice_creation: { enabled: true, invoice_data: { description: input.description, metadata: input.metadata } },
    // Stripe appends nothing: our /welcome reads our own session id from the query
    return_url: `${webEnv.siteUrl}${input.returnPath ?? '/welcome'}?session=${input.sessionRowId}`,
    metadata: input.metadata,
    payment_intent_data: { metadata: input.metadata },
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60, // 1 hour to pay (Stripe minimum is 30 min)
  }, `checkout-${input.sessionRowId}`)
}

/** Put the gozy ID on the Stripe customer: shows in the dashboard, receipts and invoices. */
export async function updateCustomer(customerId: string, fields: { name?: string; metadata?: Record<string, string> }): Promise<void> {
  await stripeRequest<unknown>('POST', `/customers/${encodeURIComponent(customerId)}`, fields)
}

export async function retrieveCheckoutSession(id: string): Promise<StripeSession> {
  return stripeRequest<StripeSession>('GET', `/checkout/sessions/${encodeURIComponent(id)}`)
}

/**
 * Verify Stripe's webhook signature.
 * Header: t=<unix>,v1=<hex>[,v1=<hex>…]. Signed payload = `${t}.${rawBody}`.
 * Rejects if older than 5 minutes (replay protection).
 */
export function verifyWebhookSignature(rawBody: string, header: string | undefined, secret: string): boolean {
  if (!header || !secret) return false
  const parts = Object.fromEntries(header.split(',').map(p => p.split('=') as [string, string]).filter(p => p.length === 2)
    .map(([k, v]) => [k.trim(), v.trim()]))
  const t = parts['t']
  if (!t) return false
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(t))
  if (!Number.isFinite(age) || age > 300) return false
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest('hex')
  // there may be several v1 entries during a secret roll-over
  const sigs = header.split(',').map(p => p.trim()).filter(p => p.startsWith('v1=')).map(p => p.slice(3))
    .filter(s => /^[0-9a-f]{64}$/i.test(s))
  return sigs.some(s => timingSafeEqual(Buffer.from(s, 'hex'), Buffer.from(expected, 'hex')))
}
