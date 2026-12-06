// Gozy Business web apps — one small API client. The apps are served by the API server itself,
// so calls go to the same address (no keys in the browser). Session token in localStorage.
export type Kind = 'admin' | 'ops'

export class ApiError extends Error { constructor(public status: number, message: string, public errors?: string[]) { super(message) } }

const key = (kind: Kind) => `gozy_business_${kind}_session`
export function getToken(kind: Kind): string | null { try { return localStorage.getItem(key(kind)) } catch { return null } }
export function setToken(kind: Kind, t: string | null) { try { t ? localStorage.setItem(key(kind), t) : localStorage.removeItem(key(kind)) } catch { /* private mode */ } }

let onLoggedOut: (() => void) | null = null
export function whenLoggedOut(f: () => void) { onLoggedOut = f }

export function api(kind: Kind) {
  async function req<T = any>(method: string, url: string, body?: any): Promise<T> {
    const token = getToken(kind)
    const isForm = body instanceof FormData
    const r = await fetch(url, {
      method, body: body == null ? undefined : isForm ? body : JSON.stringify(body),
      headers: { ...(isForm ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    })
    if (r.status === 401 && token) { setToken(kind, null); onLoggedOut?.() }
    const ct = r.headers.get('content-type') ?? ''
    const data: any = ct.includes('json') ? await r.json().catch(() => null) : null
    if (!r.ok) throw new ApiError(r.status, data?.error ?? data?.errors?.join(' · ') ?? `Request failed (${r.status})`, data?.errors)
    return data as T
  }
  return {
    get: <T = any>(u: string) => req<T>('GET', u),
    post: <T = any>(u: string, b?: any) => req<T>('POST', u, b ?? {}),
    patch: <T = any>(u: string, b?: any) => req<T>('PATCH', u, b ?? {}),
    del: <T = any>(u: string) => req<T>('DELETE', u),
    /** download a file that needs the login (Excel, QR) */
    async download(u: string, name: string) {
      const r = await fetch(u, { headers: { Authorization: `Bearer ${getToken(kind)}` } })
      if (!r.ok) throw new ApiError(r.status, 'Download failed')
      const blob = await r.blob(); const a = document.createElement('a')
      a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    },
    async blobUrl(u: string) {
      const r = await fetch(u, { headers: { Authorization: `Bearer ${getToken(kind)}` } })
      return r.ok ? URL.createObjectURL(await r.blob()) : null
    },
  }
}
