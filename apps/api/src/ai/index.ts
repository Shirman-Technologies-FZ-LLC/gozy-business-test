// ============================================================
// GOZY — AI ROUTER
// File: apps/api/src/ai/index.ts
//
// Reads AI_PROVIDER env var and returns correct adapter.
// Default: claude
// Switch to openai by setting AI_PROVIDER=openai
// ============================================================

import { AIAdapter } from './types'
import { ClaudeAdapter } from './claude'
import { OpenAIAdapter } from './openai'
import { dropBranchList } from '../addressCheck'
import { findBusinessUser, describe, notServedReply } from '../business/whoIsWriting'
import { trace } from '../trace'

let adapter: AIAdapter | null = null

function getAdapter(): AIAdapter {
  if (adapter) return adapter

  const provider = process.env.AI_PROVIDER ?? 'claude'

  if (provider === 'openai') {
    console.log('🤖 AI provider: OpenAI')
    adapter = new OpenAIAdapter()
  } else {
    console.log('🤖 AI provider: Claude (Anthropic)')
    adapter = new ClaudeAdapter()
  }

  return adapter
}

export async function handleMessage(phone: string, text: string, image?: { base64: string; mimeType: string }, document?: { base64: string; mimeType: string }): Promise<string> {
  // #7 (fix 2, AK 13 Oct 2026): no "Which X?" WhatsApp list any more — the AI asks
  // in its own reply with Google's real branches. Any list left in memory is dropped.
  dropBranchList(phone)
  // Gozy Business 1.1 (6 Dec 2026): recognise who is writing (number → user, company, role, access).
  // Recorded only — nothing new is sent to the person yet.
  const who = await findBusinessUser(phone)
  trace.event({
    stage: 'net', name: who ? 'business_user' : 'business_unknown',
    payload: who ? { user: who.gozyId, name: who.fullName, company: who.company.accountId, company_name: who.company.name,
                     role: who.role, status: who.status, access: who.access } : null,
  })
  console.log(`[business] who is writing: ${describe(who)}`)
  // Gozy Business 1.4 (6 Dec 2026): people Gozy can't serve yet get one fixed reply (code, not AI).
  const notYet = notServedReply(who)
  if (notYet) {
    trace.event({ stage: 'net', name: 'business_not_served', payload: { status: who?.status ?? 'unknown', company: who?.company.status } })
    return notYet
  }
  return getAdapter().handleMessage(phone, text, image, document)
}
