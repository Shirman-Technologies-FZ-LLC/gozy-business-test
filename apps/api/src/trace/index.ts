// ============================================================
// GOZY — TRACE: request ID + customer on every step
// File: apps/api/src/trace/index.ts
//
// WHAT THIS IS
//   One row in `trace.system_events` (own schema) for every step the system takes for a customer:
//   inbound message → classifier → each AI call (tokens, cost) → each tool call
//   and result → deterministic nets → every outbound WhatsApp message → reminders
//   → driver pushes → activation attempts. All rows carry a request_id and the
//   customer (phone / subscriber_id), so one request or one customer's day can
//   be replayed in order. Every console line is also prefixed [rid=… sub=…] so
//   CloudWatch and the table line up.
//
// THE RULE THIS FILE OBEYS
//   Tracing is a convenience. The ride is the business. NOTHING in here can
//   ever throw into the caller, slow a reply, or hold a DB connection open:
//   rows go into a memory buffer and are written in one batched INSERT every
//   2 seconds (or at 50 rows). If the table is missing or the DB is down, the
//   rows are dropped and one warning is logged every 10 minutes.
//
// HOW CONTEXT TRAVELS
//   Node's AsyncLocalStorage. The WhatsApp webhook calls trace.begin() once per
//   inbound message; everything that runs for that message afterwards — the
//   background chain, the AI loop, tools, card senders — inherits the request
//   ID automatically, without passing it through every function.
//
// OFF SWITCH
//   TRACE_ENABLED=off disables buffering + writes (log prefix stays on).
// ============================================================

import { AsyncLocalStorage } from 'node:async_hooks'
import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'

// ─── CONTEXT ─────────────────────────────────────────────────

export interface TraceCtx {
  rid:           string          // short request id, e.g. r_k3j9x2m7q1
  wamid?:        string          // WhatsApp message id when this request is an inbound message
  phone?:        string          // customer phone (digits, no +)
  subscriber_id?: string | null
  kind?:         string          // inbound kind: text | button | location | voice | image | document | job | push | activation
}

const als = new AsyncLocalStorage<TraceCtx>()
// Enable Node's async hooks at boot, so the FIRST enterWith() binds to the
// request's own async resource rather than the process top-level resource.
try { als.run({ rid: 'boot' } as TraceCtx, () => {}) } catch { /* ignore */ }

const ENABLED = (process.env.TRACE_ENABLED ?? 'on').toLowerCase() !== 'off'

function shortId(): string {
  // 10 base-36 chars from time + random — unique enough per process lifetime,
  // short enough to read in a log line.
  const t = Date.now().toString(36).slice(-6)
  const r = Math.random().toString(36).slice(2, 6)
  return `r_${t}${r}`
}

/** The current request context, or null when running outside one (boot, cron). */
export function current(): TraceCtx | null {
  return als.getStore() ?? null
}

/**
 * Start a request context for the CURRENT async flow and everything spawned
 * from it (promise chains, timers, the per-user background chain). Call once
 * per inbound message / job / push. Returns the context so callers can log it.
 */
export function begin(init: Omit<TraceCtx, 'rid'> & { rid?: string }): TraceCtx {
  const ctx: TraceCtx = { rid: init.rid ?? shortId(), ...init } as TraceCtx
  if (!ctx.rid) ctx.rid = shortId()
  try { als.enterWith(ctx) } catch { /* never throw */ }
  return ctx
}

/** Run `fn` inside a fresh context (for jobs/pushes that start outside a webhook). */
export function run<T>(init: Omit<TraceCtx, 'rid'> & { rid?: string }, fn: () => Promise<T>): Promise<T> {
  const ctx: TraceCtx = { rid: init.rid ?? shortId(), ...init } as TraceCtx
  if (!ctx.rid) ctx.rid = shortId()
  return als.run(ctx, fn)
}

/** Attach the subscriber once known (the AI loop looks it up by phone). */
export function setSubscriber(subscriberId: string | null | undefined, phone?: string): void {
  const c = als.getStore()
  if (!c) return
  if (subscriberId) c.subscriber_id = subscriberId
  if (phone && !c.phone) c.phone = phone
}

// ─── EVENTS ──────────────────────────────────────────────────

export type Stage =
  | 'inbound' | 'classifier' | 'ai_call' | 'tool_call' | 'tool_result' | 'net'
  | 'outbound' | 'reminder_scheduled' | 'reminder_fired' | 'push' | 'activation' | 'error'

export interface TraceEvent {
  stage:        Stage
  name?:        string           // e.g. tool name, reminder type, push kind, 'main' | 'forced:search_place'
  duration_ms?: number
  tokens_in?:   number
  tokens_out?:  number
  cache_read?:  number
  cache_write?: number
  cost_usd?:    number
  payload?:     unknown          // trimmed to ~4 KB of JSON
  error?:       string | null
  ok?:          boolean
  /** Override the context (for events recorded outside a request). */
  rid?:         string
  phone?:       string
  subscriber_id?: string | null
}

interface Row {
  ts: Date; request_id: string; wamid: string | null; phone: string | null; subscriber_id: string | null
  kind: string | null; stage: string; name: string | null; ok: boolean | null; duration_ms: number | null
  tokens_in: number | null; tokens_out: number | null; cache_read: number | null; cache_write: number | null
  cost_usd: number | null; payload: string | null; error: string | null
}

const buffer: Row[] = []
const MAX_BUFFER = 2000          // hard cap — if the DB is down we drop, never grow
const FLUSH_EVERY_MS = 2000
const FLUSH_AT = 50
const PAYLOAD_MAX = 4000

/** Trim any value to a JSON string of at most PAYLOAD_MAX chars. Never throws. */
export function trim(v: unknown, max = PAYLOAD_MAX): string | null {
  if (v === undefined || v === null) return null
  try {
    let s = typeof v === 'string' ? v : JSON.stringify(v, (_k, val) => {
      // Never persist base64 media or huge blobs.
      if (typeof val === 'string' && val.length > 2000) return val.slice(0, 2000) + `…(+${val.length - 2000})`
      return val
    })
    if (typeof s !== 'string') return null   // functions/symbols — nothing sensible to store
    // Payload column is jsonb, so the result MUST stay valid JSON:
    //  - an object/array under the cap → its JSON as-is
    //  - anything over the cap → stored as a JSON *string* literal of the head
    //    (cutting an object's JSON in the middle would break the whole batch)
    //  - a plain string → a JSON string literal
    // Postgres jsonb rejects \u0000 — strip it so one odd character can never
    // fail a whole batch.
    const out = s.length > max ? JSON.stringify(s.slice(0, max) + `…(+${s.length - max})`) : (typeof v === 'string' ? JSON.stringify(s) : s)
    return out.replace(/\\u0000/g, '')
  } catch {
    return null
  }
}

/** Record one step. Fire-and-forget; never throws. */
export function event(e: TraceEvent): void {
  if (!ENABLED) return
  try {
    const c = als.getStore()
    const rid = e.rid ?? c?.rid
    if (!rid) return   // no request context and none given — nothing to attach to
    if (buffer.length >= MAX_BUFFER) { dropped++; return }
    buffer.push({
      ts:            new Date(),
      request_id:    rid,
      wamid:         c?.wamid ?? null,
      phone:         e.phone ?? c?.phone ?? null,
      subscriber_id: e.subscriber_id ?? c?.subscriber_id ?? null,
      kind:          c?.kind ?? null,
      stage:         e.stage,
      name:          e.name ?? null,
      ok:            e.ok ?? (e.error ? false : null),
      duration_ms:   e.duration_ms ?? null,
      tokens_in:     e.tokens_in ?? null,
      tokens_out:    e.tokens_out ?? null,
      cache_read:    e.cache_read ?? null,
      cache_write:   e.cache_write ?? null,
      cost_usd:      e.cost_usd ?? null,
      payload:       trim(e.payload),
      error:         e.error ? String(e.error).slice(0, 1000) : null,
    })
    if (buffer.length >= FLUSH_AT) void flush()
  } catch { /* never throw */ }
}

// ─── COST ────────────────────────────────────────────────────
// USD per million tokens. Update when the model or the price list changes.

const PRICES: Record<string, { in: number; out: number; cw: number; cr: number }> = {
  'claude-sonnet-4-6': { in: 3, out: 15, cw: 3.75, cr: 0.30 },
  'claude-sonnet-4-5': { in: 3, out: 15, cw: 3.75, cr: 0.30 },
  'claude-sonnet-5':   { in: 2, out: 10, cw: 2.50, cr: 0.20 },
  'claude-haiku-4-5':  { in: 1, out: 5,  cw: 1.25, cr: 0.10 },
}

export function costUsd(model: string, u: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | null | undefined): number | null {
  if (!u) return null
  const key = Object.keys(PRICES).find(k => (model || '').startsWith(k))
  const p = key ? PRICES[key] : PRICES['claude-sonnet-4-6']
  const c = ((u.input_tokens ?? 0) * p.in + (u.output_tokens ?? 0) * p.out
           + (u.cache_creation_input_tokens ?? 0) * p.cw + (u.cache_read_input_tokens ?? 0) * p.cr) / 1_000_000
  return Math.round(c * 1_000_000) / 1_000_000
}

// ─── ANTHROPIC WRAP ──────────────────────────────────────────
// Patches client.messages.create ONCE so every AI call is recorded with its
// usage, cost and duration. The call itself is untouched: same args, same
// result, same errors.

export function wrapAnthropic<T extends { messages: { create: (...a: any[]) => any } }>(client: T): T {
  try {
    const orig = client.messages.create.bind(client.messages)
    if ((client.messages as any).__gozyTraced) return client
    ;(client.messages as any).create = async (params: any, ...rest: any[]) => {
      const t0 = Date.now()
      const name = params?.tool_choice?.type === 'tool' ? `forced:${params.tool_choice.name}`
                 : params?.tool_choice?.type === 'any' ? 'forced:any' : 'main'
      try {
        const res = await orig(params, ...rest)
        try {
          const u = res?.usage ?? {}
          const toolsUsed = Array.isArray(res?.content) ? res.content.filter((b: any) => b?.type === 'tool_use').map((b: any) => b.name) : []
          const textPrev = Array.isArray(res?.content) ? res.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join(' ').slice(0, 300) : ''
          event({
            stage: 'ai_call', name, ok: true,
            duration_ms: Date.now() - t0,
            tokens_in:   u.input_tokens, tokens_out: u.output_tokens,
            cache_read:  u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens,
            cost_usd:    costUsd(params?.model, u) ?? undefined,
            payload: { model: params?.model, max_tokens: params?.max_tokens, stop_reason: res?.stop_reason, tools_used: toolsUsed, text: textPrev },
          })
        } catch { /* logging only */ }
        return res
      } catch (err: any) {
        event({ stage: 'ai_call', name, ok: false, duration_ms: Date.now() - t0, error: err?.message ?? String(err), payload: { model: params?.model } })
        throw err
      }
    }
    ;(client.messages as any).__gozyTraced = true
  } catch { /* never throw */ }
  return client
}

// ─── OUTBOUND WHATSAPP (360dialog) ───────────────────────────
// One hook covers every sender (text, cards, buttons, templates): we watch
// global fetch for POST <DIALOG360_BASE_URL>/messages and record what went out.
// The request itself passes through untouched; the response body is read from
// a clone so the caller still gets it.

let fetchPatched = false
export function patchOutbound(): void {
  if (fetchPatched || !ENABLED) return
  fetchPatched = true
  try {
    // Built EXACTLY like the senders do (`${baseUrl}/messages`), so a trailing
    // slash in the env var still matches.
    const base = process.env.DIALOG360_BASE_URL || ''
    if (!base) return
    const target = `${base}/messages`
    const origFetch = globalThis.fetch
    if (typeof origFetch !== 'function') return
    globalThis.fetch = (async (input: any, init?: any) => {
      let url = ''
      try { url = typeof input === 'string' ? input : input?.url ?? String(input) } catch { url = '' }
      const isOut = url === target && (init?.method ?? 'GET').toUpperCase() === 'POST'
      if (!isOut) return origFetch(input, init)
      const t0 = Date.now()
      // Sends outside a request (driver-assigned webhook, schedule engine, cron)
      // still get a row, filed under out_<phone>_<time>.
      const ridOut = als.getStore()?.rid ?? `out_${t0.toString(36)}`
      let summary: any = null
      try {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        if (body) {
          const type = body.type || 'unknown'
          let preview = ''
          if (type === 'text') preview = body.text?.body ?? ''
          else if (type === 'interactive') preview = body.interactive?.body?.text ?? body.interactive?.header?.text ?? ''
          else if (type === 'image') preview = body.image?.caption ?? '(image)'
          else if (type === 'template') preview = `template:${body.template?.name ?? ''}`
          summary = { type, to: body.to, preview: String(preview).slice(0, 300),
                      buttons: body.interactive?.action?.buttons?.map((b: any) => b?.reply?.title).filter(Boolean) }
        }
      } catch { summary = null }
      try {
        const res = await origFetch(input, init)
        try {
          const ok = res.ok
          res.clone().text().then((txt) => {
            let wamid: string | undefined
            try { wamid = JSON.parse(txt)?.messages?.[0]?.id } catch { /* not json */ }
            event({ stage: 'outbound', name: summary?.type ?? 'unknown', ok, duration_ms: Date.now() - t0, rid: ridOut,
                    phone: summary?.to, payload: { ...summary, wamid, ...(ok ? {} : { response: txt.slice(0, 300) }) },
                    error: ok ? null : `HTTP ${res.status}` })
          }).catch(() => {
            event({ stage: 'outbound', name: summary?.type ?? 'unknown', ok, duration_ms: Date.now() - t0, rid: ridOut, phone: summary?.to, payload: summary })
          })
        } catch { /* logging only */ }
        return res
      } catch (err: any) {
        event({ stage: 'outbound', name: summary?.type ?? 'unknown', ok: false, duration_ms: Date.now() - t0, rid: ridOut, phone: summary?.to, payload: summary, error: err?.message ?? String(err) })
        throw err
      }
    }) as typeof fetch
  } catch { /* never throw */ }
}

// ─── LOG PREFIX ──────────────────────────────────────────────
// console.log/warn/error get "[rid=r_… sub=…] " in front when a request
// context is active, so CloudWatch lines can be grouped by request/customer.

let consolePatched = false
export function patchConsole(): void {
  if (consolePatched) return
  consolePatched = true
  try {
    for (const m of ['log', 'warn', 'error', 'info'] as const) {
      const orig = (console as any)[m].bind(console)
      ;(console as any)[m] = (...args: any[]) => {
        try {
          const c = als.getStore()
          if (c?.rid) {
            const who = c.subscriber_id ? c.subscriber_id.slice(0, 8) : (c.phone ? `p${c.phone.slice(-6)}` : '-')
            return orig(`[rid=${c.rid} sub=${who}]`, ...args)
          }
        } catch { /* fall through */ }
        return orig(...args)
      }
    }
  } catch { /* never throw */ }
}

// ─── WRITER ──────────────────────────────────────────────────

let dropped = 0
let lastWarnAt = 0
let flushing = false
let timer: NodeJS.Timeout | null = null

async function flush(): Promise<void> {
  if (flushing || buffer.length === 0) return
  flushing = true
  const rows = buffer.splice(0, 200)
  try {
    // NOTE: the drizzle postgres-js driver passes Date objects through
    // unserialised, so timestamps go over as ISO strings with an explicit cast.
    const values = rows.map(r => sql`(
      ${r.ts.toISOString()}::timestamptz, ${r.request_id}, ${r.wamid}, ${r.phone}, ${r.subscriber_id}, ${r.kind}, ${r.stage}, ${r.name}, ${r.ok},
      ${r.duration_ms}, ${r.tokens_in}, ${r.tokens_out}, ${r.cache_read}, ${r.cache_write}, ${r.cost_usd},
      ${r.payload}::jsonb, ${r.error}
    )`)
    await db.execute(sql`
      insert into trace.system_events
        (ts, request_id, wamid, phone, subscriber_id, kind, stage, name, ok,
         duration_ms, tokens_in, tokens_out, cache_read, cache_write, cost_usd, payload, error)
      values ${sql.join(values, sql`, `)}`)
  } catch (err: any) {
    dropped += rows.length
    const now = Date.now()
    if (now - lastWarnAt > 10 * 60 * 1000) {
      lastWarnAt = now
      console.warn(`[trace] could not write ${rows.length} event(s) (dropped so far: ${dropped}):`, err?.message ?? err)
    }
  } finally {
    flushing = false
    if (buffer.length >= FLUSH_AT) void flush()
  }
}

/** Start the periodic writer + retention job. Call once at boot. */
export function start(): void {
  if (!ENABLED) { console.log('[trace] off (TRACE_ENABLED=off)'); return }
  if (timer) return
  timer = setInterval(() => { void flush() }, FLUSH_EVERY_MS)
  timer.unref?.()
  // Retention: delete rows older than TRACE_RETENTION_DAYS (default 90), every 6 h.
  const days = Math.max(1, parseInt(process.env.TRACE_RETENTION_DAYS || '90', 10) || 90)
  const ret = setInterval(async () => {
    try { await db.execute(sql`delete from trace.system_events where ts < now() - make_interval(days => ${days})`) }
    catch (err: any) { console.warn('[trace] retention delete failed:', err?.message ?? err) }
  }, 6 * 60 * 60 * 1000)
  ret.unref?.()
  console.log(`[trace] on — batched writes every ${FLUSH_EVERY_MS / 1000}s, retention ${days} days`)
}

/** Best-effort flush on shutdown. */
export async function stop(): Promise<void> {
  try { if (timer) clearInterval(timer); timer = null; await flush() } catch { /* ignore */ }
}

export const trace = { begin, run, current, setSubscriber, event, trim, costUsd, wrapAnthropic, patchOutbound, patchConsole, start, stop }
export default trace
