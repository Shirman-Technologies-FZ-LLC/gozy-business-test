// Login by code — the same for Admins (portal) and the Gozy team (Command Center). No passwords.
import { useState } from 'react'
import { api, setToken, Kind } from './api'
import { Button, Input, Field, Notice, Logo } from './ui'

export function Login({ kind, sub, hint, onDone }: { kind: Kind; sub: string; hint: string; onDone: (name: string) => void }) {
  const [login, setLogin] = useState('')
  const [code, setCode] = useState('')
  const [step, setStep] = useState<'login' | 'code'>('login')
  const [testCode, setTestCode] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const a = api(kind)

  async function ask(e?: React.FormEvent) {
    e?.preventDefault(); setBusy(true); setError(null)
    try { const r = await a.post('/api/auth/code', { kind, login }); setTestCode(r.testCode ?? null); setStep('code'); setCode('') }
    catch (x: any) { setError(x.message) } finally { setBusy(false) }
  }
  async function verify(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(null)
    try { const r = await a.post('/api/auth/verify', { kind, login, code }); setToken(kind, r.token); onDone(r.name) }
    catch (x: any) { setError(x.message) } finally { setBusy(false) }
  }
  return (
    <div className="flex min-h-full items-center justify-center bg-gozy-bg p-4">
      <div className="w-full max-w-sm rounded-2xl border border-gozy-border bg-white p-6 shadow-sm">
        <Logo sub={sub} />
        {step === 'login' ? (
          <form onSubmit={ask} className="mt-6 space-y-4">
            <Field label={hint}><Input autoFocus value={login} onChange={e => setLogin(e.target.value)} placeholder="name@company.com" /></Field>
            <Notice>{error}</Notice>
            <Button type="submit" disabled={busy || !login.trim()}>Send me a code</Button>
          </form>
        ) : (
          <form onSubmit={verify} className="mt-6 space-y-4">
            <p className="text-sm text-gozy-muted">If <b>{login}</b> is registered, a 6-digit code is on its way (email or WhatsApp).</p>
            {testCode && <Notice tone="amber">TEST server — your code is <b className="font-mono">{testCode}</b></Notice>}
            <Field label="6-digit code"><Input autoFocus inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} className="font-mono tracking-widest" /></Field>
            <Notice>{error}</Notice>
            <div className="flex gap-2"><Button type="submit" disabled={busy || code.length !== 6}>Log in</Button>
              <Button kind="ghost" onClick={() => { setStep('login'); setError(null) }}>Back</Button>
              <Button kind="ghost" onClick={() => ask()} disabled={busy}>New code</Button></div>
          </form>
        )}
      </div>
    </div>
  )
}
