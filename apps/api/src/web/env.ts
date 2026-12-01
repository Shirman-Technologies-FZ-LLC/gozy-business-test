// ============================================================
// GOZY — WEBSITE CHECKOUT · configuration
// File: apps/api/src/web/env.ts
//
// Everything the website routes need from the environment, read once.
// The routes are mounted ONLY when WEB_CHECKOUT=on (see ./index.ts).
// Missing keys never crash the server: a route that needs a key that
// is absent answers 503 "not configured" and logs it.
// ============================================================

function flag(name: string): boolean {
  return (process.env[name] ?? '').trim().toLowerCase() === 'on'
}

export const webEnv = {
  enabled:        flag('WEB_CHECKOUT'),
  siteUrl:        (process.env.SITE_URL ?? 'https://gozy.ai').replace(/\/+$/, ''),
  allowedOrigins: (process.env.WEB_ALLOWED_ORIGINS ?? 'https://gozy.ai,https://www.gozy.ai')
                    .split(',').map(s => s.trim()).filter(Boolean),

  stripeSecretKey:     process.env.STRIPE_SECRET_KEY ?? '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? '',

  // Twilio Verify. OTP_CHANNEL = 'whatsapp' (needs an approved WhatsApp sender
  // on the Verify service) or 'sms'.
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID ?? '',
  twilioAuthToken:  process.env.TWILIO_AUTH_TOKEN ?? '',
  twilioVerifySid:  process.env.TWILIO_VERIFY_SID ?? '',
  otpChannel:       (process.env.OTP_CHANNEL ?? 'whatsapp') as 'whatsapp' | 'sms',
  // Test only: when set, sessions paid with a 'reusable' invite code (TEST1) accept this fixed OTP
  // and no SMS/WhatsApp is sent. Leave UNSET in production.
  otpTestCode:      (process.env.OTP_TEST_CODE ?? '').trim(),

  // How a paid customer connects their WhatsApp (AK, 11 Sep 2026):
  //   'whatsapp' (default) — the customer sends "Hi gozy, activate DRxxxxx-1 · CODE" from their own number
  //   'otp'                — the earlier flow: Twilio Verify code typed on the site (kept as is; switch back any time)
  activationMode:   ((process.env.ACTIVATION_MODE ?? 'whatsapp').trim().toLowerCase() === 'otp' ? 'otp' : 'whatsapp') as 'whatsapp' | 'otp',
  // gozy's WhatsApp number for the wa.me link (digits only, no '+')
  gozyWaNumber:     (process.env.GOZY_WA_NUMBER ?? '971556520110').replace(/\D/g, ''),

  // Ops alerts (WhatsApp, digits only, no '+'). Empty = no alert.
  opsWhatsApp:      (process.env.OPS_WHATSAPP ?? '').replace(/\D/g, ''),

  planDays: 30,
}

export function stripeConfigured(): boolean { return !!(webEnv.stripeSecretKey && webEnv.stripeWebhookSecret) }
export function twilioConfigured(): boolean {
  return !!(webEnv.twilioAccountSid && webEnv.twilioAuthToken && webEnv.twilioVerifySid)
}
/** true when OTP_TEST_CODE is set and the session was paid with a reusable (test) invite code */
export async function otpTestBypass(inviteCode: string | null, lookupNotes: (code: string) => Promise<string | null>): Promise<boolean> {
  if (!webEnv.otpTestCode || !inviteCode) return false
  const notes = await lookupNotes(inviteCode)
  return (notes ?? '').trim().toLowerCase() === 'reusable'
}
