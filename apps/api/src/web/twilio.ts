// ============================================================
// GOZY — WEBSITE CHECKOUT · Twilio Verify (REST, no SDK)
// File: apps/api/src/web/twilio.ts
//
// sendOtp  → Verify sends a 6-digit code on WhatsApp (or SMS)
// checkOtp → Verify checks it; codes expire after 10 minutes on Twilio's side
// Phone numbers go to Twilio in E.164 with '+': +971501234567
// ============================================================

import { webEnv } from './env'

function auth(): string {
  return 'Basic ' + Buffer.from(`${webEnv.twilioAccountSid}:${webEnv.twilioAuthToken}`).toString('base64')
}

async function verifyRequest(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(`https://verify.twilio.com/v2/Services/${webEnv.twilioVerifySid}${path}`, {
    method: 'POST',
    headers: { Authorization: auth(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  })
  const json = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok) throw new Error(`twilio ${res.status}: ${(json as { message?: string }).message ?? 'error'}`)
  return json
}

export async function sendOtp(e164: string): Promise<void> {
  await verifyRequest('/Verifications', { To: e164, Channel: webEnv.otpChannel })
}

/** true when the code is correct. Wrong code → false. Expired/unknown → false. */
export async function checkOtp(e164: string, code: string): Promise<boolean> {
  try {
    const r = await verifyRequest('/VerificationCheck', { To: e164, Code: code })
    return r.status === 'approved'
  } catch (err: any) {
    // 404 = no pending verification (expired or never sent) — treat as wrong
    if (String(err?.message ?? '').includes('404')) return false
    throw err
  }
}
