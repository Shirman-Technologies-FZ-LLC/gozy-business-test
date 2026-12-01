// ============================================================
// GOZY — FLIGHT LOOKUP
// File: apps/api/src/flight.ts
//
// Looks up flight details using AviationStack API.
// Called when subscriber types a flight number.
// Returns departure/arrival times and airport info.
// ============================================================

export interface FlightInfo {
  flight_number:    string
  airline:          string
  departure_airport: string
  departure_iata:   string
  departure_time:   string  // local time HH:MM
  arrival_airport:  string
  arrival_iata:     string
  arrival_time:     string  // local time HH:MM
  flight_date:      string  // YYYY-MM-DD
  status:           string  // scheduled / active / landed / cancelled / delayed
}

export async function lookupFlight(
  flightNumber: string,
  date?: string, // YYYY-MM-DD — defaults to today
): Promise<FlightInfo | null> {
  const apiKey = process.env.AVIATIONSTACK_API_KEY
  if (!apiKey) {
    console.error('[Flight] AVIATIONSTACK_API_KEY not set')
    return null
  }

  try {
    // Clean flight number — remove spaces, uppercase
    const cleanFlight = flightNumber.replace(/\s+/g, '').toUpperCase()

    // Build query — use date if provided
    const params = new URLSearchParams({
      access_key: apiKey,
      flight_iata: cleanFlight,
      ...(date ? { flight_date: date } : {}),
    })

    console.log(`[Flight] Looking up ${cleanFlight}${date ? ` on ${date}` : ''}`)

    const res = await fetch(
      `http://api.aviationstack.com/v1/flights?${params.toString()}`
    )

    if (!res.ok) {
      console.error(`[Flight] API error: ${res.status}`)
      return null
    }

    const data = await res.json() as {
      data?: Array<{
        flight_date:  string
        flight_status: string
        departure: {
          airport:   string
          iata:      string
          scheduled: string
          estimated: string
          actual:    string
        }
        arrival: {
          airport:   string
          iata:      string
          scheduled: string
          estimated: string
          actual:    string
        }
        flight: { iata: string }
        airline: { name: string }
      }>
    }

    if (!data.data || data.data.length === 0) {
      console.log(`[Flight] No results for ${cleanFlight}`)
      return null
    }

    const f = data.data[0]

    // Use actual time if available, otherwise estimated, otherwise scheduled
    const depTime = f.departure.actual ?? f.departure.estimated ?? f.departure.scheduled
    const arrTime = f.arrival.actual ?? f.arrival.estimated ?? f.arrival.scheduled

    return {
      flight_number:     f.flight.iata,
      airline:           f.airline.name,
      departure_airport: f.departure.airport,
      departure_iata:    f.departure.iata,
      departure_time:    formatTime(depTime),
      arrival_airport:   f.arrival.airport,
      arrival_iata:      f.arrival.iata,
      arrival_time:      formatTime(arrTime),
      flight_date:       f.flight_date,
      status:            f.flight_status,
    }

  } catch (err: any) {
    console.error('[Flight] Lookup failed:', err.message)
    return null
  }
}

// ─── FLIGHT NUMBER DETECTION ─────────────────────────────────
// Detects if a message contains a flight number.
// Examples: EK505, FZ123, QR007, EK 505, ek505

const FLIGHT_PATTERN = /\b([A-Za-z]{2})\s*(\d{1,4})\b/

export function extractFlightNumber(text: string): string | null {
  const match = text.match(FLIGHT_PATTERN)
  if (!match) return null

  const code = match[1].toUpperCase()
  const num  = match[2]

  // Common airline codes to validate against
  const KNOWN_AIRLINES = [
    'EK', 'FZ', 'QR', 'EY', 'SV', 'GF', 'WY', 'LH', 'BA', 'AF',
    'TK', 'MS', 'RJ', 'KL', 'AA', 'UA', 'DL', 'SQ', 'CX', 'JL',
    'NH', 'AI', 'IX', 'G8', '6E', 'WB', 'PC', 'XY', 'J9', 'OD'
  ]

  if (KNOWN_AIRLINES.includes(code)) {
    return `${code}${num}`
  }

  return null
}

// ─── DATE EXTRACTION ─────────────────────────────────────────
// Extracts a date from text if present.
// Examples: "26 May", "May 26", "tomorrow", "today"

export function extractFlightDate(text: string): string | null {
  const today = new Date()

  if (/tomorrow/i.test(text)) {
    const d = new Date(today)
    d.setDate(d.getDate() + 1)
    return d.toISOString().split('T')[0]
  }

  if (/today/i.test(text)) {
    return today.toISOString().split('T')[0]
  }

  // Match "26 May" or "May 26" patterns
  const months: Record<string, number> = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
  }

  const match = text.match(/(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i)
    ?? text.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})/i)

  if (match) {
    const day   = parseInt(match[1]) || parseInt(match[2])
    const month = months[(match[2] || match[1]).toLowerCase()]
    const year  = today.getFullYear()
    const d     = new Date(year, month, day)
    // If date is in the past, try next year
    if (d < today) d.setFullYear(year + 1)
    return d.toISOString().split('T')[0]
  }

  return null
}

// ─── UTILITY ─────────────────────────────────────────────────

function formatTime(isoString: string): string {
  if (!isoString) return 'TBD'
  try {
    const d = new Date(isoString)
    return d.toLocaleTimeString('en-GB', {
      hour:   '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Dubai',
    })
  } catch {
    return isoString.substring(11, 16) // fallback: extract HH:MM from ISO
  }
}
