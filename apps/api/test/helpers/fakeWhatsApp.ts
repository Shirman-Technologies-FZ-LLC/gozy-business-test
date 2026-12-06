// A fake 360dialog: records every message Gozy sends. Tests read them back over HTTP (/_log, /_clear).
import http from 'http'

export interface Sent { to: string; kind: string; text: string; buttons: string[]; rows: string[]; raw: any }
const log: Sent[] = []

function parse(j: any): Sent {
  const it = j.interactive
  return {
    to: String(j.to ?? ''),
    kind: j.type === 'interactive' ? `interactive:${it?.type}` : String(j.type),
    text: j.text?.body ?? it?.body?.text ?? j.image?.caption ?? '',
    buttons: it?.action?.buttons?.map((b: any) => b.reply?.title) ?? [],
    rows: it?.action?.sections?.flatMap((s: any) => s.rows.map((r: any) => r.title)) ?? [],
    raw: j,
  }
}

export function startFakeWhatsApp(port: number): Promise<http.Server> {
  const srv = http.createServer((req, res) => {
    let b = ''
    req.on('data', d => (b += d))
    req.on('end', () => {
      if (req.url === '/_log') { res.end(JSON.stringify(log)); return }
      if (req.url === '/_clear') { log.length = 0; res.end('{}'); return }
      if (req.url?.endsWith('/media')) { res.end(JSON.stringify({ id: 'media-test-1' })); return }
      try { log.push(parse(JSON.parse(b))) } catch { /* ignore */ }
      res.end(JSON.stringify({ messages: [{ id: `wamid.test.${log.length}` }] }))
    })
  })
  return new Promise(r => srv.listen(port, () => r(srv)))
}

/** Used by tests (in the worker) to read what Gozy sent. */
export async function sentTo(phone: string, base = process.env.DIALOG360_BASE_URL!): Promise<Sent[]> {
  const all: Sent[] = await (await fetch(`${base}/_log`)).json()
  return all.filter(m => m.to.replace(/\D/g, '') === phone.replace(/\D/g, ''))
}
export async function clearSent(base = process.env.DIALOG360_BASE_URL!) { await fetch(`${base}/_clear`) }
