// ============================================================
// GOZY — WEBSITE CHECKOUT · WhatsApp activation
// File: apps/api/src/web/activation.ts
//
// After paying, the customer opens the gozy WhatsApp chat with a pre-filled
// message:   "Hi gozy, activate DR83721-1 · K7Q2M"
// The message arriving FROM their number is the proof that the number is
// theirs — no OTP, no third party, and the customer has opened the
// conversation (so gozy may reply straight away). The sending number must
// equal the number registered on the page; otherwise gozy asks to correct.
//
// Wired in by ONE hook at the top of the WhatsApp inbound handler:
//   if (isWebActivation(text)) { …handleWebActivation(from, text)…; return }
// Every message that does not match the strict pattern flows exactly as
// before. Active only with WEB_CHECKOUT=on and ACTIVATION_MODE=whatsapp
// (see ./index.ts); ACTIVATION_MODE=otp brings the earlier OTP flow back.
// ============================================================

import { and, eq, desc } from 'drizzle-orm'
import { checkout_sessions } from '@gozy/db/schema'
import { db } from './db'
import { sendWhatsAppMessage } from '../whatsapp'
import { activateMember } from './routes'

// "activate DR83721-1 · K7Q2M" — tolerant of case, spacing and the separator
// (people delete the dot, autocorrect adds a dash). Anything else: no match.
const ACTIVATION_RE = /\bactivate\s+(D[RCT]\d{5}-\d{1,2})\s*[·.\-–—:]?\s*([A-Z0-9]{5})\b/i

export function isActivationMessage(text: string): boolean {
  return ACTIVATION_RE.test(text)
}

// Fixed texts — AK, 27 Sep 2026 (Gozy_Build2_Activation_Replies_LOCKED_27Sep2026.md)
const INVALID = "Sorry, we couldn't read that activation message 🙏 Please tap the button on your gozy welcome page and send it again."

export async function handleActivation(from: string, text: string): Promise<void> {
  const m = ACTIVATION_RE.exec(text)
  if (!m) return
  const memberRef = m[1].toUpperCase()
  const code = m[2].toUpperCase()
  const phone = from.replace(/\D/g, '')

  const [row] = await db.select().from(checkout_sessions)
    .where(and(eq(checkout_sessions.member_ref, memberRef), eq(checkout_sessions.activation_code, code)))
    .orderBy(desc(checkout_sessions.created_at)).limit(1)

  if (!row) {
    console.warn(`[web] activation: no session for ${memberRef} · ${code} (from ${phone})`)
    await sendWhatsAppMessage(from, INVALID)
    return
  }
  if (row.status === 'verified') {
    await sendWhatsAppMessage(from, `Good news — you're already connected 🎉 Your gozy ID is ${row.member_ref}. Where would you like to go? 🚗`)
    return
  }
  if (row.status !== 'paid') {
    await sendWhatsAppMessage(from, INVALID)
    return
  }
  if (row.otp_phone !== phone) {
    // AK, 11 Sep: the registered number and the WhatsApp that sends the message must be the same. Ask to correct, activate nothing.
    console.warn(`[web] activation: session ${row.id} registered ${row.otp_phone ?? 'none'} but message came from ${phone} — asked to correct`)
    await sendWhatsAppMessage(from, "Sorry, this number doesn't match the one on your gozy welcome page 🙏 Please tap Change there, enter this number, and send the message again.")
    return
  }

  const name = (row.contact_name ?? row.name_from_stripe ?? '').trim() || 'there'
  console.log(`[web] activation: ${memberRef} from ${phone}`)
  const done = await activateMember({ row, phone, name, title: null, marketing: !!row.marketing_email })
  // activateMember sends the welcome message itself (or says nothing when a
  // concurrent activation already did the work)
  if (done) {
    await db.update(checkout_sessions).set({ activated_at: new Date(), otp_phone: phone })
      .where(eq(checkout_sessions.id, row.id))
  }
}
