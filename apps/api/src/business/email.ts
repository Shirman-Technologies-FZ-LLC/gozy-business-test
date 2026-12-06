// ============================================================
// GOZY BUSINESS — OUTGOING EMAIL (activation codes)   (Build plan 1.3)
// File: apps/api/src/business/email.ts
//
// AWS SES (v2). Needs BUSINESS_EMAIL_FROM (e.g. "Gozy <hello@gozy.ai>") and SES
// permission on the server. Without BUSINESS_EMAIL_FROM the server is in TEST mode:
// no email is sent and sendEmail() returns false — the caller keeps the code for testing.
// ============================================================

import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2'

const FROM = process.env.BUSINESS_EMAIL_FROM?.trim() || ''
let client: SESv2Client | null = null

export function emailIsSetUp(): boolean { return !!FROM }

/** Sends one email. true = handed to SES; false = no sender set up (TEST mode) or SES refused. */
export async function sendEmail(to: string, subject: string, text: string, html?: string): Promise<boolean> {
  if (!FROM) {
    console.log(`[business] email TEST mode — not sent to ${to}: ${subject}`)
    return false
  }
  try {
    client ??= new SESv2Client({ region: process.env.SES_REGION || process.env.AWS_REGION || 'eu-central-1' })
    await client.send(new SendEmailCommand({
      FromEmailAddress: FROM,
      Destination: { ToAddresses: [to] },
      Content: { Simple: {
        Subject: { Data: subject, Charset: 'UTF-8' },
        Body: { Text: { Data: text, Charset: 'UTF-8' }, ...(html ? { Html: { Data: html, Charset: 'UTF-8' } } : {}) },
      } },
    }))
    return true
  } catch (e: any) {
    console.warn(`[business] email to ${to} failed:`, e?.message ?? e)
    return false
  }
}
