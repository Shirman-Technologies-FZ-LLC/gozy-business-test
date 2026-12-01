// ============================================================
// GOZY — WHISPER TRANSCRIPTION
// File: apps/api/src/whisper.ts
//
// Downloads voice notes from WhatsApp and transcribes them
// using OpenAI Whisper API.
// Uses native Node.js fetch (Node 18+) — no extra dependencies.
// ============================================================

// ─── DOWNLOAD AUDIO FROM WHATSAPP ────────────────────────────

async function downloadAudio(mediaId: string): Promise<ArrayBuffer> {
  const apiKey = process.env.DIALOG360_API_KEY

  // Step 1 — Get the Meta CDN URL for this media_id
  const metaRes = await fetch(
    `https://waba-v2.360dialog.io/${mediaId}`,
    { headers: { 'D360-API-KEY': apiKey ?? '' } }
  )

  if (!metaRes.ok) {
    const body = await metaRes.text()
    throw new Error(`Failed to get media URL: ${metaRes.status} — ${body}`)
  }

  const metaData = await metaRes.json() as { url?: string }
  if (!metaData.url) throw new Error(`No URL in media response: ${JSON.stringify(metaData)}`)

  // Step 2 — Replace Meta CDN host with 360dialog host and download
  const downloadUrl = metaData.url.replace(
    'lookaside.fbsbx.com',
    'waba-v2.360dialog.io'
  )

  console.log(`[Whisper] Downloading audio from: ${downloadUrl.substring(0, 80)}...`)

  const audioRes = await fetch(downloadUrl, {
    headers: { 'D360-API-KEY': apiKey ?? '' }
  })

  if (!audioRes.ok) {
    const body = await audioRes.text()
    throw new Error(`Failed to download audio: ${audioRes.status} — ${body}`)
  }

  return audioRes.arrayBuffer()
}

// ─── TRANSCRIBE WITH WHISPER ─────────────────────────────────

async function transcribeWithWhisper(
  audioBuffer: ArrayBuffer,
  mimeType: string = 'audio/ogg',
): Promise<string> {
  const openAiKey = process.env.OPENAI_API_KEY
  if (!openAiKey) throw new Error('OPENAI_API_KEY not set')

  const ext = mimeType.includes('ogg') ? 'ogg'
    : mimeType.includes('mp4') ? 'mp4'
    : mimeType.includes('mpeg') ? 'mp3'
    : mimeType.includes('wav') ? 'wav'
    : 'ogg'

  // Build multipart form data manually using Blob
  const audioBlob = new Blob([audioBuffer], { type: mimeType })
  const formData  = new FormData()
  formData.append('file', audioBlob, `voice.${ext}`)
  formData.append('model', 'whisper-1')
  // No language — Whisper auto-detects Arabic, English, Hindi, Urdu etc.

  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${openAiKey}` },
    body:    formData,
  })

  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Whisper API error: ${res.status} — ${err}`)
  }

  const data = await res.json() as { text?: string }
  if (!data.text) throw new Error('No transcription in Whisper response')

  return data.text.trim()
}

// ─── MAIN EXPORT ─────────────────────────────────────────────

export async function transcribeVoiceNote(
  mediaId:  string,
  mimeType: string = 'audio/ogg',
): Promise<string | null> {
  try {
    console.log(`[Whisper] Transcribing voice note — mediaId: ${mediaId}`)
    const audioBuffer = await downloadAudio(mediaId)
    const text        = await transcribeWithWhisper(audioBuffer, mimeType)
    console.log(`[Whisper] Transcription: "${text}"`)
    return text
  } catch (err: any) {
    console.error('[Whisper] Transcription failed:', err.message)
    return null
  }
}
