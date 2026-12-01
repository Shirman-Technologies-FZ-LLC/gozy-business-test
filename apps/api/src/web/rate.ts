// ============================================================
// GOZY — WEBSITE CHECKOUT · rate limiting
// File: apps/api/src/web/rate.ts
//
// In-memory sliding window per key (IP + route). Enough for one API
// instance at launch; if we scale to several instances, move to Redis.
// Never throws; a full bucket answers 429.
// ============================================================

import type { Context, Next } from 'hono'

const buckets = new Map<string, number[]>()

// Sweep old entries every 5 minutes so the map cannot grow forever.
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000
  for (const [k, hits] of buckets) {
    const kept = hits.filter(t => t > cutoff)
    if (kept.length) buckets.set(k, kept); else buckets.delete(k)
  }
}, 5 * 60 * 1000).unref()

// Behind the AWS load balancer the LAST address in X-Forwarded-For is the one
// the balancer itself appended (the real client); earlier ones are whatever the
// client sent and can be forged.
export function clientIp(c: Context): string {
  const xf = c.req.header('x-forwarded-for')
  if (xf) { const parts = xf.split(',').map(s => s.trim()).filter(Boolean); if (parts.length) return parts[parts.length - 1] }
  return c.req.header('x-real-ip') ?? 'unknown'
}

const MAX_KEYS = 50_000   // hard memory cap: beyond this, new visitors are refused rather than growing the map

/** Allow `limit` hits per `windowSec` for (ip + name). */
export function rateLimit(name: string, limit: number, windowSec: number) {
  return async (c: Context, next: Next) => {
    const key = `${name}:${clientIp(c)}`
    const now = Date.now()
    const hits = (buckets.get(key) ?? []).filter(t => t > now - windowSec * 1000)
    if (hits.length >= limit || (!buckets.has(key) && buckets.size >= MAX_KEYS)) {
      return c.json({ error: 'Too many attempts. Please wait a few minutes and try again.' }, 429)
    }
    hits.push(now)
    buckets.set(key, hits)
    await next()
  }
}

/** B4: the same sliding window, called from inside a route (a shared bucket for member look-ups). */
export function allowHit(name: string, limit: number, windowSec: number, c: Context): boolean {
  const key = `${name}:${clientIp(c)}`
  const now = Date.now()
  const hits = (buckets.get(key) ?? []).filter(t => t > now - windowSec * 1000)
  if (hits.length >= limit || (!buckets.has(key) && buckets.size >= MAX_KEYS)) return false
  hits.push(now)
  buckets.set(key, hits)
  return true
}
