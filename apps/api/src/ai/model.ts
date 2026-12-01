// ============================================================
// GOZY — WHICH CLAUDE MODEL ANSWERS (AK, 7 Nov 2026: "change to Sonnet 5")
// File: apps/api/src/ai/model.ts   (NEW)
//
// Every gozy AI call is written for Claude Sonnet 4.6. This switch sits on the
// Anthropic client (ai/claude.ts, entranceChoice.ts, ai/readPlace.ts) and, when the
// database says so, sends the SAME call to Claude Sonnet 5 instead:
//   · thinking OFF (Sonnet 5 thinks by default; gozy's calls are written for no thinking)
//   · max_tokens × 1.3 (Sonnet 5 counts ~30% more tokens for the same text — no reply cut short)
//   · everything else unchanged (forced tool steps are accepted by Sonnet 5)
// Any error or refusal on Sonnet 5 → the same call again on Sonnet 4.6, untouched
// (trace: net model_fallback). With thinking off there are no thinking blocks, so a
// fallback inside one reply is safe.
//
// THE SWITCH (table gozy_settings, SQL 14 — read every 60 s, no deploy needed):
//   ai_model              'claude-sonnet-5'      (anything unknown → Sonnet 4.6)
//   ai_model_scope        'off' | 'test' | 'all'
//   ai_model_test_phones  '6580333615, 9715…'    (used when scope = 'test')
// Table missing / read fails → Sonnet 4.6 (exactly as before this file).
// ============================================================

import { db } from '@gozy/db'
import { sql } from 'drizzle-orm'
import { trace } from '../trace'

export const BASE_MODEL = 'claude-sonnet-4-6'
const KNOWN = new Set(['claude-sonnet-5'])     // models this switch knows how to call
const TTL_MS = 60_000
export const TOKEN_ROOM = 1.3

type Switch = { model: string; scope: 'off' | 'test' | 'all'; phones: Set<string>; at: number }
let cache: Switch | null = null

const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const digits = (p: unknown) => String(p ?? '').replace(/\D/g, '')

async function loadSwitch(): Promise<Switch> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache
  try {
    const rows = rowsOf(await db.execute(sql`
      select key, value from gozy_settings where key in ('ai_model', 'ai_model_scope', 'ai_model_test_phones')`))
    const m: Record<string, string> = {}
    for (const r of rows) m[String(r.key)] = String(r.value ?? '').trim().toLowerCase()   // 'All', ' test ' → all, test
    const model = KNOWN.has(m.ai_model) ? m.ai_model : BASE_MODEL
    const scope = m.ai_model_scope === 'all' || m.ai_model_scope === 'test' ? m.ai_model_scope : 'off'
    const phones = new Set((m.ai_model_test_phones ?? '').split(/[,;\s]+/).map(digits).filter(Boolean))
    cache = { model, scope, phones, at: Date.now() }
  } catch (e: any) {
    console.warn('[model] switch read failed, Sonnet 4.6:', e?.message)
    cache = { model: BASE_MODEL, scope: 'off', phones: new Set(), at: Date.now() }
  }
  return cache
}

/** The model for the current request (customer phone from the trace context). */
export async function modelNow(): Promise<string> {
  const s = await loadSwitch()
  if (s.scope === 'off' || s.model === BASE_MODEL) return BASE_MODEL
  if (s.scope === 'all') return s.model
  const phone = digits(trace.current()?.phone)
  return phone && s.phones.has(phone) ? s.model : BASE_MODEL
}

/** A Sonnet 4.6 call turned into the same call for the new model. */
export function paramsFor(model: string, params: any): any {
  if (model === BASE_MODEL) return params
  const out: any = { ...params, model, thinking: { type: 'disabled' } }
  if (typeof params?.max_tokens === 'number') out.max_tokens = Math.ceil(params.max_tokens * TOKEN_ROOM)
  return out
}

/** For tests only. */
export function _resetModelCache(): void { cache = null }

/** Put the switch on an Anthropic client (outside trace.wrapAnthropic, so the trace shows the model really used). */
export function withModelSwitch<T extends { messages: { create: (...a: any[]) => any } }>(client: T): T {
  try {
    if ((client.messages as any).__gozyModelSwitch) return client
    const orig = client.messages.create.bind(client.messages)
    ;(client.messages as any).create = async (params: any, ...rest: any[]) => {
      if (params?.model !== BASE_MODEL) return orig(params, ...rest)        // only the calls written for Sonnet 4.6
      let model = BASE_MODEL
      try { model = await modelNow() } catch { /* Sonnet 4.6 */ }
      if (model === BASE_MODEL) return orig(params, ...rest)
      try {
        const res = await orig(paramsFor(model, params), ...rest)
        if (res?.stop_reason === 'refusal') throw new Error('refusal')
        // thinking is off, so there should be none — never pass a thinking block on to gozy's code
        if (Array.isArray(res?.content)) res.content = res.content.filter((b: any) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking')
        return res
      } catch (e: any) {
        console.warn(`[model] ${model} failed, same call on ${BASE_MODEL}:`, e?.message ?? e)
        trace.event({ stage: 'net', name: 'model_fallback', ok: false, payload: { model, error: String(e?.message ?? e).slice(0, 200) } })
        return orig(params, ...rest)
      }
    }
    ;(client.messages as any).__gozyModelSwitch = true
  } catch { /* never throw — the client works as before */ }
  return client
}
