// ============================================================
// GOZY BUSINESS — ACTIVATION ON WHATSAPP   (Build plan 1.3, AK 6 Dec 2026)
// File: apps/api/src/business/activation.ts
//
// ONE process for every scenario (list uploaded or not, invited through a trip):
//   1  Company QR (same for everyone) → WhatsApp "Hi Gozy, activate · DC950"
//   2  Gozy asks for the work email
//   3  Email must be on the company's list, or use the company's email domain
//   4  6-digit code to that email → typed in WhatsApp → Verified ✅
//   5  Questions ONLY for what Gozy doesn't know yet: full name, gender, base office
//   6  Profile card + tips
// State per phone in public.business_activations (sql/business/10_activation.sql).
// Every text here is fixed (code, not AI). AK: "make it for now, we improve later".
// ============================================================

import { createHash, randomInt } from 'crypto'
import { sql } from 'drizzle-orm'
import { db } from '@gozy/db'
import { sendText, sendReplyButtons, sendList, sendImage } from '../tripChat/send'
import { uploadWhatsAppImage } from '../sendPreBookingCard'
import { renderBusinessProfileCardPng } from '../templates/businessProfileCardRenderer'
import { trace } from '../trace'
import { normalisePhone } from './whoIsWriting'
import { sendEmail, emailIsSetUp } from './email'

const ACT_RE = /\bactivate\s*[·.\-–—:]?\s*([A-Z]C\d{3})\b/i
const EMAIL_RE = /[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}/i
const CODE_MINUTES = 10
const LOCK_MINUTES = 10
const MAX_WRONG = 3
const SESSION_HOURS = 24              // an unfinished activation stays open this long

type Step = 'email' | 'code' | 'name' | 'gender' | 'office' | 'done' | 'stopped'
interface Session {
  id: string; phone: string; company_id: string; user_id: string | null; step: Step
  email: string | null; code_hash: string | null; code_expires_at: Date | null
  wrong_tries: number; locked_until: Date | null
}
interface Company { id: string; name: string; account_id: string; status: string; email_domains: string[] }

// ── fixed texts ──────────────────────────────────────────────
const T = {
  unknownCompany: "Sorry, we couldn't find this company code. Please scan the QR code again.",
  welcomeAskEmail: (company: string) => `Welcome to Gozy for ${company} 👋 Please share your work email.`,
  askEmailAgain: 'Please type your work email, like name@company.com.',
  notCompanyEmail: (company: string) => `This email is not ${company}'s. Please ask your HR team to add you.`,
  onHold: 'Your access is on hold. Please check with your company.',
  numberInUse: 'This WhatsApp number is already used by another Gozy account. Please ask your HR team.',
  codeSent: (masked: string) => `We sent a 6-digit code to ${masked}. Please type it here.`,
  codeExpired: (masked: string) => `That code has expired. We sent a new one to ${masked}.`,
  askCode: 'Please type the 6-digit code from your email.',
  wrongCode: 'That code is not right. Please try again.',
  tooManyTries: `That code is not right. Please write to me again in ${LOCK_MINUTES} minutes and I'll send you a new code.`,
  stillLocked: "Please wait a few minutes, then write to me again and I'll send you a new code.",
  verified: (given: string | null) => `Verified ✅ Welcome to Gozy${given ? `, ${given}` : ''}.`,
  alreadyActive: (given: string | null) => `You're already set up ✅${given ? ` Hi ${given}!` : ''}`,
  askName: "What's your full name?",
  askNameAgain: 'Please type your first and last name.',
  askGender: (given: string) => `Thanks, ${given}. Please choose:`,
  askOffice: 'Which is your base office?',
  allSet: "You're all set ✅",
}

// ── small helpers ────────────────────────────────────────────
const rowsOf = (r: any): any[] => (r?.rows ?? (Array.isArray(r) ? r : [])) as any[]
const one = async (q: any): Promise<any | null> => rowsOf(await db.execute(q))[0] ?? null
const hashCode = (sessionId: string, code: string) => createHash('sha256').update(`${sessionId}:${code}`).digest('hex')
const mask = (email: string) => { const [u, d] = email.split('@'); return `${u.slice(0, 1)}***@${d}` }
const titleCase = (s: string) => s.replace(/\S+/g, w => w.charAt(0).toUpperCase() + w.slice(1))

function textOf(message: any): string { return String(message?.text?.body ?? '').trim() }
function buttonOf(message: any): string | null {
  return message?.interactive?.button_reply?.id ?? message?.interactive?.list_reply?.id ?? message?.button?.payload ?? null
}

async function openSession(phone: string): Promise<Session | null> {
  return one(sql`
    select id, phone, company_id, user_id, step, email, code_hash, code_expires_at, wrong_tries, locked_until
    from public.business_activations
    where phone = ${phone} and step not in ('done','stopped')
      and updated_at > now() - make_interval(hours => ${SESSION_HOURS})
    order by created_at desc limit 1`)
}
async function setStep(id: string, step: Step, extra = sql``) {
  await db.execute(sql`update public.business_activations set step = ${step}, updated_at = now() ${extra} where id = ${id}`)
}
async function companyById(id: string): Promise<Company | null> {
  return one(sql`select id, name, account_id, status, email_domains from public.companies where id = ${id}`)
}

// ── is this message part of a Business activation? ──────────
/** True for "activate · DC950", or any message while this phone has an open activation. */
export async function isBusinessActivation(from: string, message: any): Promise<boolean> {
  if (ACT_RE.test(textOf(message))) return true
  if (!textOf(message) && !buttonOf(message)) return false
  try { return !!(await openSession(normalisePhone(from))) } catch { return false }
}

// ── main entry ───────────────────────────────────────────────
export async function handleBusinessActivation(from: string, message: any): Promise<void> {
  const phone = normalisePhone(from)
  const text = textOf(message)
  const button = buttonOf(message)
  const m = ACT_RE.exec(text)
  if (m) { await start(phone, m[1].toUpperCase()); return }
  const s = await openSession(phone)
  if (!s) return
  trace.event({ stage: 'net', name: 'business_activation', payload: { step: s.step, text: text.slice(0, 40), button } })
  switch (s.step) {
    case 'email':  return onEmail(s, text)
    case 'code':   return onCode(s, text)
    case 'name':   return onName(s, text)
    case 'gender': return onGender(s, text, button)
    case 'office': return onOffice(s, text, button)
  }
}

// 1 · "activate · DC950"
async function start(phone: string, accountId: string) {
  const c: Company | null = await one(sql`
    select id, name, account_id, status, email_domains from public.companies where upper(account_id) = ${accountId}`)
  trace.event({ stage: 'net', name: 'business_activation_start', payload: { company: accountId, found: !!c } })
  if (!c || c.status !== 'active') { await sendText(phone, T.unknownCompany); return }

  // Already a user with this number?
  const u = await one(sql`
    select id, given_name, status, company_id from public.users
    where status <> 'archived' and regexp_replace(coalesce(whatsapp, ''), '\\D', '', 'g') = ${phone} limit 1`)
  if (u?.status === 'blocked') { await sendText(phone, T.onHold); return }
  if (u?.status === 'active' && u.company_id === c.id) {
    await sendText(phone, T.alreadyActive(u.given_name))
    await sendProfileCard(phone, u.id)
    return
  }

  await db.execute(sql`update public.business_activations set step = 'stopped', updated_at = now()
                       where phone = ${phone} and step not in ('done','stopped')`)
  await db.execute(sql`insert into public.business_activations (phone, company_id) values (${phone}, ${c.id})`)
  await sendText(phone, T.welcomeAskEmail(c.name))
}

// 2–3 · work email
async function onEmail(s: Session, text: string) {
  const em = EMAIL_RE.exec(text)?.[0]?.toLowerCase()
  if (!em) { await sendText(s.phone, T.askEmailAgain); return }
  const c = await companyById(s.company_id)
  if (!c) return
  const u = await one(sql`
    select id, status from public.users
    where company_id = ${c.id} and status <> 'archived' and lower(work_email) = ${em} limit 1`)
  if (u?.status === 'blocked') { await sendText(s.phone, T.onHold); await setStep(s.id, 'stopped'); return }
  const domain = em.split('@')[1]
  const domainOk = (c.email_domains ?? []).map(d => String(d).toLowerCase().replace(/^@/, '')).includes(domain)
  if (!u && !domainOk) { await sendText(s.phone, T.notCompanyEmail(c.name)); return }   // stays on the email step
  await db.execute(sql`update public.business_activations set email = ${em}, user_id = ${u?.id ?? null}, updated_at = now() where id = ${s.id}`)
  await sendNewCode({ ...s, email: em }, T.codeSent)
}

async function sendNewCode(s: Session, say: (masked: string) => string) {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
  const sent = await sendEmail(s.email!, `Your Gozy code: ${code}`,
    `Your Gozy activation code is ${code}.\nIt is valid for ${CODE_MINUTES} minutes.\n\nIf you did not ask for it, you can ignore this email.`)
  await db.execute(sql`
    update public.business_activations
       set step = 'code', code_hash = ${hashCode(s.id, code)},
           code_expires_at = now() + make_interval(mins => ${CODE_MINUTES}),
           wrong_tries = 0, locked_until = null,
           test_code = ${sent ? null : code}, updated_at = now()
     where id = ${s.id}`)
  if (!sent && emailIsSetUp()) console.warn(`[business] activation code email failed for ${s.email}`)
  // TEST server without an email sender: show the code in WhatsApp so the whole flow can be tested (AK, 6 Dec).
  const testLine = !sent && process.env.GOZY_ENV === 'test' ? `\n\nTest code: ${code}` : ''
  await sendText(s.phone, say(mask(s.email!)) + testLine)
}

// 4 · the code
async function onCode(s: Session, text: string) {
  if (s.locked_until && new Date(s.locked_until) > new Date()) { await sendText(s.phone, T.stillLocked); return }
  if (s.locked_until) { await sendNewCode(s, T.codeSent); return }               // lock over → fresh code
  const digits = text.replace(/\D/g, '')
  if (digits.length !== 6) { await sendText(s.phone, T.askCode); return }
  if (!s.code_expires_at || new Date(s.code_expires_at) < new Date()) { await sendNewCode(s, T.codeExpired); return }
  if (hashCode(s.id, digits) !== s.code_hash) {
    const tries = s.wrong_tries + 1
    if (tries >= MAX_WRONG) {
      await db.execute(sql`update public.business_activations set wrong_tries = ${tries},
        locked_until = now() + make_interval(mins => ${LOCK_MINUTES}), updated_at = now() where id = ${s.id}`)
      await sendText(s.phone, T.tooManyTries)
    } else {
      await db.execute(sql`update public.business_activations set wrong_tries = ${tries}, updated_at = now() where id = ${s.id}`)
      await sendText(s.phone, T.wrongCode)
    }
    return
  }

  // Verified: this number may not belong to another live account
  const other = await one(sql`
    select id from public.users where status <> 'archived'
      and regexp_replace(coalesce(whatsapp, ''), '\\D', '', 'g') = ${s.phone}
      and id is distinct from ${s.user_id}::uuid limit 1`)
  if (other) { await sendText(s.phone, T.numberInUse); await setStep(s.id, 'stopped'); return }

  let userId = s.user_id
  if (userId) {
    await db.execute(sql`update public.users set whatsapp = ${'+' + s.phone}, status = 'active',
                         activated_at = coalesce(activated_at, now()) where id = ${userId}`)
  } else {
    const created = await one(sql`
      insert into public.users (company_id, role, work_email, whatsapp, status, invited_via, activated_at)
      values (${s.company_id}, 'user', ${s.email}, ${'+' + s.phone}, 'active', 'qr', now())
      returning id`)
    userId = created.id
  }
  await db.execute(sql`update public.business_activations set user_id = ${userId}, code_hash = null,
                       test_code = null, updated_at = now() where id = ${s.id}`)
  const u = await one(sql`select given_name from public.users where id = ${userId}`)
  trace.event({ stage: 'net', name: 'business_activation_verified', payload: { user: userId, new: !s.user_id } })
  await sendText(s.phone, T.verified(u?.given_name ?? null))
  await nextQuestion({ ...s, user_id: userId })
}

// 5 · only what is missing
async function nextQuestion(s: Session) {
  const u = await one(sql`select id, given_name, gender, base_office_id, company_id from public.users where id = ${s.user_id}`)
  if (!u) return
  if (!u.given_name) { await setStep(s.id, 'name'); await sendText(s.phone, T.askName); return }
  if (!u.gender) {
    await setStep(s.id, 'gender')
    await sendReplyButtons(s.phone, T.askGender(u.given_name), [
      { id: 'bact_gender_male', title: 'Male' }, { id: 'bact_gender_female', title: 'Female' }])
    return
  }
  if (!u.base_office_id) {
    const offices = rowsOf(await db.execute(sql`
      select id, label, code from public.company_places
      where company_id = ${u.company_id} and kind = 'office' and status = 'active' order by code nulls last, label`))
    if (offices.length === 1) {
      await db.execute(sql`update public.users set base_office_id = ${offices[0].id} where id = ${u.id}`)
    } else if (offices.length > 1) {
      await setStep(s.id, 'office')
      await sendList(s.phone, T.askOffice, 'Choose office',
        offices.slice(0, 10).map((o: any) => ({ id: `bact_office_${o.id}`, title: String(o.label).slice(0, 24) })))
      return
    }
  }
  await finish(s)
}

async function onName(s: Session, text: string) {
  const clean = text.replace(/[^\p{L}\p{M}' .-]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (clean.length < 2) { await sendText(s.phone, T.askNameAgain); return }
  const parts = titleCase(clean).split(' ')
  const given = parts[0], family = parts.slice(1).join(' ') || null
  await db.execute(sql`update public.users set given_name = ${given}, family_name = ${family} where id = ${s.user_id}`)
  await nextQuestion(s)
}

async function onGender(s: Session, text: string, button: string | null) {
  const t = text.toLowerCase()
  const g = button === 'bact_gender_female' || /\bfemale\b|\bwoman\b/.test(t) ? 'female'
          : button === 'bact_gender_male' || /\bmale\b|\bman\b/.test(t) ? 'male' : null
  if (!g) {
    const u = await one(sql`select given_name from public.users where id = ${s.user_id}`)
    await sendReplyButtons(s.phone, T.askGender(u?.given_name ?? ''), [
      { id: 'bact_gender_male', title: 'Male' }, { id: 'bact_gender_female', title: 'Female' }])
    return
  }
  await db.execute(sql`update public.users set gender = ${g} where id = ${s.user_id}`)
  await nextQuestion(s)
}

async function onOffice(s: Session, text: string, button: string | null) {
  const offices = rowsOf(await db.execute(sql`
    select id, label, code from public.company_places
    where company_id = ${s.company_id} and kind = 'office' and status = 'active' order by code nulls last, label`))
  let pick: any = null
  if (button?.startsWith('bact_office_')) pick = offices.find((o: any) => `bact_office_${o.id}` === button)
  if (!pick && text) {
    const n = Number(text.replace(/\D/g, ''))
    pick = (n >= 1 && n <= offices.length && /^\s*\d+\s*$/.test(text)) ? offices[n - 1]
         : offices.find((o: any) => String(o.label).toLowerCase().includes(text.toLowerCase()) || text.toLowerCase().includes(String(o.label).toLowerCase()))
  }
  if (!pick) {
    await sendList(s.phone, T.askOffice, 'Choose office',
      offices.slice(0, 10).map((o: any) => ({ id: `bact_office_${o.id}`, title: String(o.label).slice(0, 24) })))
    return
  }
  await db.execute(sql`update public.users set base_office_id = ${pick.id} where id = ${s.user_id}`)
  await nextQuestion(s)
}

// 6 · profile card + tips
async function finish(s: Session) {
  await setStep(s.id, 'done', sql`, done_at = now()`)
  trace.event({ stage: 'net', name: 'business_activation_done', payload: { user: s.user_id } })
  await sendProfileCard(s.phone, s.user_id!, T.allSet)
  await sendText(s.phone, await tipsFor(s.user_id!))
}

const CARS: Record<string, string> = {
  executive_only: 'Executive cars', executive_first: 'Executive first', team_only: 'Team cars', any: 'Any car',
}
const ROLE: Record<string, string> = { admin: 'Admin', executive: 'Executive', user: 'User', guest: 'Guest' }

async function profileOf(userId: string) {
  return one(sql`
    select u.full_name, u.given_name, u.gozy_id, u.role, c.name as company,
           coalesce(cp.label, '—') as office, a.vehicle_type, a.dedicated_car, a.book_for_others, a.routines
    from public.users u
    join public.companies c on c.id = u.company_id
    left join public.company_places cp on cp.id = u.base_office_id
    left join public.access_profiles a on a.user_id = u.id
    where u.id = ${userId}`)
}

async function sendProfileCard(phone: string, userId: string, caption = '') {
  const p = await profileOf(userId)
  if (!p) return
  try {
    const png = renderBusinessProfileCardPng({
      name: p.full_name || p.given_name || 'Welcome', gozyId: p.gozy_id, company: p.company,
      role: ROLE[p.role] ?? p.role, baseOffice: p.office, cars: CARS[p.vehicle_type] ?? 'Any car', dedicatedCar: !!p.dedicated_car,
    })
    await sendImage(phone, await uploadWhatsAppImage(png), caption)
  } catch (e: any) {
    console.warn('[business] profile card failed:', e?.message ?? e)
    await sendText(phone, `${caption ? caption + '\n' : ''}Gozy ID: ${p.gozy_id} · ${p.company} · ${ROLE[p.role] ?? p.role}`)
  }
}

async function tipsFor(userId: string): Promise<string> {
  const p = await profileOf(userId)
  const lines = [
    'Just write what you need, like to your own driver:',
    '• "office tomorrow 8:30"',
    '• "come"',
    '• "airport Thursday, flight EK 202"',
    '• "change my trip to 9:00"',
  ]
  if (p?.routines) lines.push('• "every day to office 8:00"')
  if (p?.book_for_others) lines.push('• "book a car for Sara at 3 PM"')
  if (p?.office && p.office !== '—') lines.push('', `Your base office: ${p.office}.`)
  if (p?.vehicle_type === 'executive_only') lines.push('Your trips are in executive cars.')
  if (p?.dedicated_car) lines.push('A car is always kept free for you.')
  return lines.join('\n')
}
