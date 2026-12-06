// Gozy Business web apps — small shared UI kit (Tailwind, Gozy colours).
import { ReactNode, useEffect, useState } from 'react'
import { PHASE } from './format'

export const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ')

export function Card({ title, right, children, className }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx('rounded-xl border border-gozy-border bg-white', className)}>
      {(title || right) && <header className="flex items-center justify-between gap-3 border-b border-gozy-border px-4 py-3">
        <h2 className="text-sm font-semibold text-gozy-text">{title}</h2>{right}</header>}
      <div className="p-4">{children}</div>
    </section>
  )
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'teal' | 'amber' | 'red' }) {
  return (
    <div className="rounded-xl border border-gozy-border bg-white px-4 py-3">
      <div className="text-xs font-medium uppercase tracking-wide text-gozy-faint">{label}</div>
      <div className={cx('mt-1 text-2xl font-semibold tabular-nums', tone === 'teal' ? 'text-gozy-teal' : tone === 'amber' ? 'text-gozy-amber' : tone === 'red' ? 'text-gozy-red' : 'text-gozy-text')}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-gozy-faint">{sub}</div>}
    </div>
  )
}

const TONES = { grey: 'bg-slate-100 text-slate-700', amber: 'bg-amber-50 text-amber-700', blue: 'bg-blue-50 text-blue-700',
                teal: 'bg-teal-50 text-teal-700', green: 'bg-green-50 text-green-700', red: 'bg-red-50 text-red-700' }
export function Pill({ tone = 'grey', children }: { tone?: keyof typeof TONES; children: ReactNode }) {
  return <span className={cx('inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', TONES[tone])}>{children}</span>
}
export function PhasePill({ phase }: { phase: string }) { const p = PHASE[phase] ?? { label: phase, tone: 'grey' as const }; return <Pill tone={p.tone}>{p.label}</Pill> }

export function Button({ children, onClick, kind = 'primary', disabled, type = 'button', small }: {
  children: ReactNode; onClick?: () => void; kind?: 'primary' | 'secondary' | 'danger' | 'ghost'; disabled?: boolean; type?: 'button' | 'submit'; small?: boolean
}) {
  const k = { primary: 'bg-gozy-teal text-white hover:bg-gozy-tealdark', secondary: 'border border-gozy-border2 bg-white text-gozy-text hover:bg-gozy-surface2',
              danger: 'border border-red-200 bg-white text-gozy-red hover:bg-red-50', ghost: 'text-gozy-muted hover:bg-gozy-surface2' }[kind]
  return <button type={type} disabled={disabled} onClick={onClick}
    className={cx('inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition disabled:cursor-not-allowed disabled:opacity-50', small ? 'px-2.5 py-1 text-xs' : 'px-3.5 py-2 text-sm', k)}>{children}</button>
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return <label className="block"><span className="mb-1 block text-xs font-medium text-gozy-muted">{label}</span>{children}{hint && <span className="mt-1 block text-xs text-gozy-faint">{hint}</span>}</label>
}
export const inputCls = 'w-full rounded-lg border border-gozy-border2 bg-white px-3 py-2 text-sm text-gozy-text outline-none focus:border-gozy-teal focus:ring-2 focus:ring-teal-100'
export function Input(p: React.InputHTMLAttributes<HTMLInputElement>) { return <input {...p} className={cx(inputCls, p.className)} /> }
export function Select({ value, onChange, options, className }: { value: string; onChange: (v: string) => void; options: Array<[string, string]>; className?: string }) {
  return <select value={value} onChange={e => onChange(e.target.value)} className={cx(inputCls, className)}>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
}
export function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return <label className="flex items-center gap-2 text-sm text-gozy-text"><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="h-4 w-4 accent-gozy-teal" />{label}</label>
}

export function Table({ head, rows, empty = 'Nothing here yet.' }: { head: ReactNode[]; rows: ReactNode[][]; empty?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr className="border-b border-gozy-border text-left text-xs uppercase tracking-wide text-gozy-faint">{head.map((h, i) => <th key={i} className="whitespace-nowrap px-3 py-2 font-medium">{h}</th>)}</tr></thead>
        <tbody>{rows.length ? rows.map((r, i) => <tr key={i} className="border-b border-gozy-border last:border-0 hover:bg-gozy-bg">{r.map((c, j) => <td key={j} className="px-3 py-2.5 align-top">{c}</td>)}</tr>)
          : <tr><td colSpan={head.length} className="px-3 py-8 text-center text-gozy-faint">{empty}</td></tr>}</tbody>
      </table>
    </div>
  )
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); return () => removeEventListener('keydown', k) }, [onClose])
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/40 p-4 pt-16" onMouseDown={onClose}>
      <div className={cx('w-full rounded-xl bg-white shadow-xl', wide ? 'max-w-3xl' : 'max-w-lg')} onMouseDown={e => e.stopPropagation()}>
        <header className="flex items-center justify-between border-b border-gozy-border px-5 py-3"><h3 className="font-semibold">{title}</h3>
          <button onClick={onClose} className="text-xl leading-none text-gozy-faint hover:text-gozy-text">×</button></header>
        <div className="p-5">{children}</div>
      </div>
    </div>
  )
}

export function Notice({ tone = 'red', children }: { tone?: 'red' | 'green' | 'amber'; children: ReactNode }) {
  if (!children) return null
  const c = { red: 'border-red-200 bg-red-50 text-red-800', green: 'border-green-200 bg-green-50 text-green-800', amber: 'border-amber-200 bg-amber-50 text-amber-800' }[tone]
  return <div className={cx('rounded-lg border px-3 py-2 text-sm', c)}>{children}</div>
}

export function Spinner() { return <div className="flex justify-center py-10"><div className="h-6 w-6 animate-spin rounded-full border-2 border-gozy-border border-t-gozy-teal" /></div> }

/** load data; reload() after changes */
export function useData<T>(load: () => Promise<T>, deps: any[] = []): { data: T | null; error: string | null; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [n, setN] = useState(0)
  useEffect(() => {
    let live = true; setLoading(true)
    load().then(d => { if (live) { setData(d); setError(null) } }).catch(e => live && setError(e?.message ?? String(e))).finally(() => live && setLoading(false))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n])
  return { data, error, loading, reload: () => setN(x => x + 1) }
}

/** #/page?x=1 routing */
export function useHash(): [string, URLSearchParams, (to: string) => void] {
  const read = () => { const h = location.hash.replace(/^#\/?/, ''); const [p, q] = h.split('?'); return [p || '', new URLSearchParams(q ?? '')] as const }
  const [s, set] = useState(read())
  useEffect(() => { const f = () => set(read()); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f) }, [])
  return [s[0], s[1], (to: string) => { location.hash = '#/' + to }]
}

export function Logo({ sub }: { sub: string }) {
  return <div className="flex items-center gap-2"><div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gozy-teal text-lg font-bold text-white">G</div>
    <div className="leading-tight"><div className="font-semibold text-gozy-text">Gozy Business</div><div className="text-xs text-gozy-faint">{sub}</div></div></div>
}
