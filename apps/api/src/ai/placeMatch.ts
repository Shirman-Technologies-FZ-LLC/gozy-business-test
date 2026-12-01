// ============================================================
// GOZY — IS THIS PLACE NAMED IN THE CUSTOMER'S WORDS? (moved from ai/claude.ts, 14 Oct 2026)
// File: apps/api/src/ai/placeMatch.ts   (NEW)
// Used by the #10 rule (card places must be written by the customer) and by the
// booking-conversation logic. Pure functions, no database.
// ============================================================
import { placeWords, canonicalLabel } from '../tools'

// Detects actual NON-LATIN SCRIPT letters (Arabic, Hebrew, Cyrillic, Devanagari,
// Thai, Japanese kana, CJK, Hangul, fullwidth forms). Deliberately does NOT match
// emoji, curly quotes, dashes, or accented Latin — so it never fires on an English
// message/reply (which routinely carry 📍 ✅ ’ – ). This is the language signal
// used to decide whether a non-English booking needs the classifier-driven card.
export const NON_LATIN_SCRIPT = /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0A80-\u0AFF\u0B00-\u0B7F\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F\u0D80-\u0DFF\u0E00-\u0E7F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uFB50-\uFDFF\uFE70-\uFEFF\uFF00-\uFFEF]/

// ── FIX 2 (AK, 13 Oct 2026) — "IS THIS PLACE IN THE CUSTOMER'S MESSAGE?" ──
// #10: the card safety net may use ONLY places the customer wrote in the
// message being answered — never one the AI took from older chat ("office").
// #7: the places checked before the AI answers are found the same way.
// A place counts when its words are in the message, when a saved label is said
// there, when its map numbers are there (a pin / link line), or — for a message
// in another script — always (the AI translated the name; Confirm still decides).
// Words that never identify a place on their own (a short stop-list — area names DO count).
const _PLACE_GENERIC = new Set(['dubai','uae','the','and','near','from','road','street','st','rd','mall','city','area','to','at','in','of'])
// Only KIND-of-place words may be missing — never an area name ("Carrefour Jumeirah" must not pass for "carrefour").
const _PLACE_DESCRIPTOR = new Set(['international','airport','terminal','hotel','resort','residence','residences','tower','towers','building','plaza','the','dxb','dwc'])
export const _pnorm = (v: string) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim()
/** One letter wrong / missing / extra (words of 5+ letters): "carefour" = "carrefour". */
function _near1(a: string, b: string): boolean {
  if (a === b) return true
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false
  let i = 0, j = 0, edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++edits > 1) return false
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++ }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}
export function placeNamedIn(place: string, msg: string, savedLabels: Set<string>, savedAddr?: Map<string, string>): boolean {
  const raw = String(place ?? '')
  const n = _pnorm(placeWords(raw)).replace(/^(my|the|our) /, '')
  const mNorm = _pnorm(msg)
  const m = ' ' + mNorm + ' '
  if (!n) return false
  if (m.includes(' ' + n + ' ')) return true
  // a saved label in other words: "my house" said → "home" (A20 synonyms)
  if (savedLabels.has(canonicalLabel(n)) && mNorm.split(' ').some(w => canonicalLabel(w) === canonicalLabel(n))) return true
  // a saved label whose ADDRESS is written (Gozy's own "Pickup: Eleganz 5 …" line)
  const addr = savedAddr?.get(canonicalLabel(n))
  if (addr) { const a0 = _pnorm(String(addr).split(/,| - /)[0]); if (a0.length >= 4 && m.includes(' ' + a0 + ' ')) return true }
  // a pin / link line: its exact numbers are in the message
  const nums = raw.match(/-?\d{1,3}\.\d{3,}/g)
  if (nums && nums.length >= 2 && nums.every(x => String(msg).includes(x))) return true
  if (NON_LATIN_SCRIPT.test(msg) && !NON_LATIN_SCRIPT.test(n)) return true
  // EVERY distinctive word of the place must be there (one typo allowed) — so an
  // invented "Carrefour Dubai Hills Mall" never passes for "carrefour".
  const toks = n.split(' ').filter(w => w.length >= (/\d/.test(w) ? 1 : 3) && !_PLACE_GENERIC.has(w))
  if (!toks.length) return false
  const words = mNorm.split(' ')
  const has = (t: string) => words.some(w => _near1(w, t))
  // Describing words the AI adds to a real name ("Atlantis THE PALM", "DXB … INTERNATIONAL
  // AIRPORT Terminal 3") may be missing — as long as a real distinctive word matches.
  const core = toks.filter(t => !_PLACE_DESCRIPTOR.has(t))
  if (!core.length) return toks.every(has)
  return core.every(has)
}
