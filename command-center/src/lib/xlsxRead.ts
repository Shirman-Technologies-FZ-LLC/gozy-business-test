// ============================================================
// GOZY — read the first sheet of an .xlsx file in the browser (no library)
// File: gozy-ops/src/lib/xlsxRead.ts   (NEW, 21 Nov 2026 — Drivers page, Excel upload)
//
// An .xlsx file is a zip of small XML files. This reads only what the driver
// register needs: the cell values of the first sheet, as text or number.
// Styles, formulas, pictures and other sheets are ignored.
// ============================================================

export type Cell = string | number
/** rows[r][c] — r and c start at 0 (A1 = rows[0][0]). Empty cells are undefined. */
export type Sheet = (Cell | undefined)[][]

const td = new TextDecoder('utf-8')
const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8)
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw')
  const copy = new Uint8Array(data.byteLength); copy.set(data)
  const out = new Response(new Blob([copy.buffer as ArrayBuffer]).stream().pipeThrough(ds))
  return new Uint8Array(await out.arrayBuffer())
}

/** The files inside the zip: name → bytes (read lazily). */
async function unzip(buf: ArrayBuffer, want: (name: string) => boolean): Promise<Map<string, Uint8Array>> {
  const b = new Uint8Array(buf)
  let end = -1
  for (let i = b.length - 22; i >= 0 && i >= b.length - 22 - 65535; i--) if (u32(b, i) === 0x06054b50) { end = i; break }
  if (end < 0) throw new Error('This is not an Excel (.xlsx) file.')
  const count = u16(b, end + 10)
  let p = u32(b, end + 16)
  const files = new Map<string, Uint8Array>()
  for (let n = 0; n < count; n++) {
    if (u32(b, p) !== 0x02014b50) throw new Error('This Excel file cannot be read.')
    const method = u16(b, p + 10), csize = u32(b, p + 20), nameLen = u16(b, p + 28), extraLen = u16(b, p + 30), commentLen = u16(b, p + 32), local = u32(b, p + 42)
    const name = td.decode(b.subarray(p + 46, p + 46 + nameLen))
    p += 46 + nameLen + extraLen + commentLen
    if (!want(name)) continue
    const dataStart = local + 30 + u16(b, local + 26) + u16(b, local + 28)
    const raw = b.subarray(dataStart, dataStart + csize)
    if (method === 0) files.set(name, raw)
    else if (method === 8) files.set(name, await inflateRaw(raw))
    else throw new Error('This Excel file cannot be read.')
  }
  return files
}

const unesc = (s: string): string => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
  const k = e.toLowerCase()
  if (k === 'amp') return '&'; if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'quot') return '"'; if (k === 'apos') return "'"
  return String.fromCodePoint(k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10))
})
/** All <t>…</t> pieces of a string item, joined (rich text has several); phonetic helpers (<rPh>) are dropped. */
const textOf = (xml: string): string => {
  const noPh = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
  let out = ''
  for (const m of noPh.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) out += unesc(m[1] ?? '')
  return out
}
const colIndex = (ref: string): number => { let n = 0; for (const ch of ref.replace(/[^A-Z]/gi, '').toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1 }

export async function readFirstSheet(buf: ArrayBuffer): Promise<Sheet> {
  const files = await unzip(buf, n => n === 'xl/workbook.xml' || n === 'xl/_rels/workbook.xml.rels' || n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/[^/]+\.xml$/.test(n))
  const text = (name: string): string | null => { const f = files.get(name); return f ? td.decode(f) : null }
  const wb = text('xl/workbook.xml')
  if (!wb) throw new Error('This is not an Excel (.xlsx) file.')
  // first sheet → its file (through the relations), else sheet1.xml
  let path = 'xl/worksheets/sheet1.xml'
  const first = /<sheet\b[^>]*>/.exec(wb)?.[0] ?? ''
  const rid = /\br:id="([^"]+)"/.exec(first)?.[1]
  const rels = text('xl/_rels/workbook.xml.rels')
  if (rid && rels) {
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
      if (new RegExp(`\\bId="${rid}"`).test(m[0])) {
        const t = /\bTarget="([^"]+)"/.exec(m[0])?.[1]
        if (t) path = t.startsWith('/') ? t.slice(1) : `xl/${t.replace(/^\.\//, '')}`
      }
    }
  }
  const sheet = text(path) ?? text('xl/worksheets/sheet1.xml')
  if (!sheet) throw new Error('The Excel file has no sheet.')
  const shared: string[] = []
  const ss = text('xl/sharedStrings.xml')
  if (ss) for (const m of ss.matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)) shared.push(textOf(m[1] ?? ''))

  const rows: Sheet = []
  let auto = 0
  for (const rm of sheet.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rAttr = /\br="(\d+)"/.exec(rm[1])?.[1]
    const r = rAttr ? Number(rAttr) - 1 : auto
    auto = r + 1
    const row: (Cell | undefined)[] = rows[r] ?? (rows[r] = [])
    let c = 0
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /\br="([A-Z]+)\d+"/i.exec(cm[1])?.[1]
      if (ref) c = colIndex(ref)
      const t = /\bt="([^"]+)"/.exec(cm[1])?.[1] ?? 'n'
      const body = cm[2] ?? ''
      const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1]
      let val: Cell | undefined
      if (t === 's') val = v != null ? shared[Number(v)] : undefined
      else if (t === 'inlineStr') val = textOf(body)
      else if (t === 'str') val = v != null ? unesc(v) : undefined
      else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE'
      else if (t === 'e') val = undefined
      else if (v != null && v.trim() !== '') { const num = Number(v); val = isFinite(num) ? num : unesc(v) }
      if (val !== undefined && val !== '') row[c] = val
      c++
    }
  }
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = []
  return rows
}
