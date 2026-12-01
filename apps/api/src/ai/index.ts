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
  return getAdapter().handleMessage(phone, text, image, document)
}
