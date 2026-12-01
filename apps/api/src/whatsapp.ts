// 360dialog v2 API — send a text message
export async function sendWhatsAppMessage(to: string, message: string): Promise<void> {
  const apiKey = process.env.DIALOG360_API_KEY
  const baseUrl = process.env.DIALOG360_BASE_URL

  if (!apiKey || !baseUrl) {
    throw new Error('360dialog credentials not set in environment')
  }

  const phone = to.replace(/\+/g, '').replace(/\s/g, '')

  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'text',
    text: { body: message },
  }

  const response = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: {
      'D360-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`360dialog API error: ${response.status} — ${error}`)
  }

  console.log(`✅ Message sent to ${to}`)
}
