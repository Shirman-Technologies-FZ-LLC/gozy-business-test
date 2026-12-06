// ============================================================
// GOZY BUSINESS — THE TWO WEB APPS, SERVED BY THIS SERVER
// File: apps/api/src/business/webApps.ts
//   /portal/*  customer portal (company Admins)       built from portal/
//   /ops/*     Business Command Center (Gozy team)    built from business-command-center/
// Same address as the API → no extra hosting, no CORS, no keys in the browser.
// Built files live in /app/web/<app>/ (Dockerfile). Unknown paths → index.html (single-page app).
// ============================================================

import type { Hono } from 'hono'
import { readFile } from 'fs/promises'
import { join, normalize, extname } from 'path'

const ROOT = process.env.WEB_ROOT ?? join(process.cwd(), 'web')
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
}

export function registerWebApps(app: Hono): void {
  for (const name of ['portal', 'ops']) {
    const base = join(ROOT, name)
    app.get(`/${name}`, c => c.redirect(`/${name}/`))
    app.get(`/${name}/*`, async c => {
      const rel = normalize(decodeURIComponent(c.req.path.slice(name.length + 2))).replace(/^(\.\.[/\\])+/, '')
      const file = join(base, rel)
      if (!file.startsWith(base)) return c.text('Not found', 404)
      const ext = extname(file)
      try {
        const body = await readFile(ext ? file : join(base, 'index.html'))
        const type = TYPES[ext || '.html'] ?? 'application/octet-stream'
        const cache = ext && ext !== '.html' ? 'public, max-age=31536000, immutable' : 'no-cache'
        return c.body(body, 200, { 'Content-Type': type, 'Cache-Control': cache })
      } catch {
        if (ext && ext !== '.html') return c.text('Not found', 404)
        try { return c.body(await readFile(join(base, 'index.html')), 200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-cache' }) }
        catch { return c.text(`${name} is not built on this server yet.`, 404) }
      }
    })
  }
}
