// ============================================================
// GOZY — TRIP CHAT — photos both ways (Build 24a, 9 Oct 2026)
// File: apps/api/src/tripChat/media.ts
//
//   customer photo:  360dialog media → Supabase Storage bucket trip-photos
//                    (<booking_id>/<uuid>.jpg) → trip_messages.photo_path
//   driver photo:    trip-photos object → 360dialog /media upload → send by id
//
// Every function throws on failure; callers decide what the customer sees.
// ============================================================

import { randomUUID } from 'node:crypto'

const MAX_BYTES = 5 * 1024 * 1024   // WhatsApp image limit
/** Every network call gets a hard 15 s cap — a slow host must never hang the customer's chain. */
const T = () => AbortSignal.timeout(15_000)
const BUCKET = 'trip-photos'

function d360() {
  const apiKey = process.env.DIALOG360_API_KEY, baseUrl = process.env.DIALOG360_BASE_URL
  if (!apiKey || !baseUrl) throw new Error('tripChat/media: 360dialog env not set')
  return { apiKey, baseUrl }
}
function storage() {
  const baseUrl = process.env.SUPABASE_URL
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!baseUrl || !key) throw new Error('tripChat/media: Supabase storage env not set')
  return { baseUrl, key }
}

/** Download a WhatsApp media object (same steps as the Vision image path in index.ts). */
export async function downloadWhatsAppMedia(mediaId: string, directUrl?: string): Promise<{ buf: Buffer; mime: string }> {
  const { apiKey } = d360()
  let downloadUrl: string
  if (directUrl) {
    downloadUrl = directUrl.replace('lookaside.fbsbx.com', 'waba-v2.360dialog.io')
  } else {
    const metaRes = await fetch(`https://waba-v2.360dialog.io/${mediaId}`, { headers: { 'D360-API-KEY': apiKey }, signal: T() })
    if (!metaRes.ok) throw new Error(`media url ${metaRes.status}`)
    const meta = await metaRes.json() as { url?: string; mime_type?: string }
    if (!meta.url) throw new Error('no media url')
    downloadUrl = meta.url.replace('lookaside.fbsbx.com', 'waba-v2.360dialog.io')
  }
  const res = await fetch(downloadUrl, { headers: { 'D360-API-KEY': apiKey }, signal: T() })
  if (!res.ok) throw new Error(`media download ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.byteLength > MAX_BYTES) throw new Error('photo too large')
  const mime = res.headers.get('content-type') || 'image/jpeg'
  return { buf, mime }
}

/** Put a customer photo into trip-photos. Returns the object path stored in trip_messages.photo_path. */
export async function uploadTripPhoto(bookingId: string, buf: Buffer, mime: string): Promise<string> {
  const { baseUrl, key } = storage()
  const ext = mime.includes('png') ? 'png' : 'jpg'
  const path = `${bookingId}/${randomUUID()}.${ext}`
  const res = await fetch(`${baseUrl}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': mime, 'x-upsert': 'false' },
    body: new Uint8Array(buf),
    signal: T(),
  })
  if (!res.ok) throw new Error(`storage upload ${res.status} — ${await res.text()}`)
  return path
}

/** Read a driver photo from trip-photos. */
export async function downloadTripPhoto(path: string): Promise<{ buf: Buffer; mime: string }> {
  const { baseUrl, key } = storage()
  const encPath = String(path).split('/').map(encodeURIComponent).join('/')
  const res = await fetch(`${baseUrl}/storage/v1/object/${BUCKET}/${encPath}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    signal: T(),
  })
  if (!res.ok) throw new Error(`storage download ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.byteLength > MAX_BYTES) throw new Error('photo too large')
  const mime = res.headers.get('content-type') || 'image/jpeg'
  if (!/^image\/(jpeg|jpg|png)$/i.test(mime)) throw new Error(`unsupported photo type ${mime}`)
  return { buf, mime }
}

/** Upload bytes to 360dialog and get a media id (same as the card senders). */
export async function uploadWhatsAppMedia(buf: Buffer, mime: string): Promise<string> {
  const { apiKey, baseUrl } = d360()
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(buf)], { type: mime }), mime.includes('png') ? 'photo.png' : 'photo.jpg')
  form.append('messaging_product', 'whatsapp')
  const res = await fetch(`${baseUrl}/media`, { method: 'POST', headers: { 'D360-API-KEY': apiKey }, body: form, signal: T() })
  if (!res.ok) throw new Error(`360 media upload ${res.status} — ${await res.text()}`)
  const data = await res.json() as { id?: string }
  if (!data.id) throw new Error('no media id')
  return data.id
}
