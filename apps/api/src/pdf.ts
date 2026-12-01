// ============================================================
// GOZY — PDF TEXT EXTRACTION
// File: apps/api/src/pdf.ts
//
// Downloads PDF from WhatsApp and extracts text content.
// Text is passed to Claude for event/location extraction.
// Uses pure fetch — no external PDF libraries needed.
// Claude reads the raw text and extracts what's relevant.
// ============================================================

export async function extractPdfText(mediaId: string, directUrl?: string): Promise<string | null> {
  const apiKey = process.env.DIALOG360_API_KEY ?? ''

  try {
    console.log(`[PDF] Downloading PDF — mediaId: ${mediaId}`)

    // Step 1 — Get Meta CDN URL
    const metaRes = await fetch(
      `https://waba-v2.360dialog.io/${mediaId}`,
      { headers: { 'D360-API-KEY': apiKey } }
    )

    if (!metaRes.ok) throw new Error(`Media URL fetch failed: ${metaRes.status}`)

    const metaData = await metaRes.json() as { url?: string }
    if (!metaData.url) throw new Error('No URL in media response')

    // Step 2 — Download PDF (use direct URL if available)
    const downloadUrl = directUrl
      ? directUrl.replace('lookaside.fbsbx.com', 'waba-v2.360dialog.io')
      : metaData.url.replace('lookaside.fbsbx.com', 'waba-v2.360dialog.io')

    const pdfRes = await fetch(downloadUrl, {
      headers: { 'D360-API-KEY': apiKey }
    })

    if (!pdfRes.ok) throw new Error(`PDF download failed: ${pdfRes.status}`)

    const pdfBuffer = await pdfRes.arrayBuffer()
    const base64    = Buffer.from(pdfBuffer).toString('base64')

    console.log(`[PDF] Downloaded — ${Math.round(pdfBuffer.byteLength / 1024)}KB`)

    // Return base64 — Claude will read it as a document
    return base64

  } catch (err: any) {
    console.error('[PDF] Extraction failed:', err.message)
    return null
  }
}
