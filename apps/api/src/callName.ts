// ============================================================
// GOZY — how Gozy calls the customer (AK, 11 Oct 2026)
// File: apps/api/src/callName.ts   (NEW)
//
// Rule: title + first name ("Mr Alishir"); no title → first name ("Saad").
// Customers are stored two ways: the title blended into subscribers.name
// ("Mr Alishir", from the website) and/or in subscribers.title ("Mr").
// Taking the first word of the name gave "Mr" alone — this fixes that.
// Safe to call on a name that is already "Mr Alishir" (gives the same).
// ============================================================

const TITLES: Record<string, string> = {
  mr: 'Mr', 'mr.': 'Mr', mrs: 'Mrs', 'mrs.': 'Mrs', ms: 'Ms', 'ms.': 'Ms', miss: 'Miss', mx: 'Mx', 'mx.': 'Mx',
  dr: 'Dr', 'dr.': 'Dr', prof: 'Prof', 'prof.': 'Prof', eng: 'Eng', 'eng.': 'Eng',
  sir: 'Sir', madam: 'Madam', sheikh: 'Sheikh', sheikha: 'Sheikha',
}

/**
 * callName('Mr Alishir')            → 'Mr Alishir'
 * callName('Alishir Khan', 'Mr')    → 'Mr Alishir'
 * callName('Mr Alishir Khan', 'Mr') → 'Mr Alishir'
 * callName('Saad')                  → 'Saad'
 * callName('Mr')                    → fallback ('there')
 * callName('Miss Lina')             → 'Miss Lina'
 */
// Placeholders the system itself may have saved as a name — never said to a customer.
const PLACEHOLDERS = new Set(['there', 'gozy member', 'gozy', 'customer', 'member', 'subscriber', 'unknown', 'null', 'undefined'])

/** "ALISHIR" (card-holder names) → "Alishir"; "alishir" → "Alishir"; "McDonald" stays. */
function properCase(w: string): string {
  if (/[A-Z]/.test(w) && w === w.toUpperCase() && w.length > 1) w = w.toLowerCase()
  return w.charAt(0).toUpperCase() + w.slice(1)
}

export function callName(name: unknown, title?: unknown, fallback = 'there'): string {
  const clean = String(name ?? '').trim()
  if (PLACEHOLDERS.has(clean.toLowerCase())) return fallback
  const words = clean.split(/\s+/).filter(Boolean)
  let fromName: string | null = null
  while (words.length && TITLES[words[0].toLowerCase()]) {
    fromName = fromName ?? TITLES[words[0].toLowerCase()]
    words.shift()
  }
  const raw = words[0] ?? ''
  const first = raw ? properCase(raw) : ''
  if (!first) return fallback
  const t = TITLES[String(title ?? '').trim().toLowerCase()] ?? fromName
  return t ? `${t} ${first}` : first
}
