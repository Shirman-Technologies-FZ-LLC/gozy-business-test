// Gozy Business — customer portal (company Admin). Pages: Home · Trips · People · Tokens · Invoices · Places · Settings.
import { useEffect, useState } from 'react'
import { getToken, setToken, whenLoggedOut } from '@shared/api'
import { Login } from '@shared/Login'
import { Logo, cx, useHash } from '@shared/ui'
import { P } from './lib'
import { Home } from './pages/Home'
import { Trips } from './pages/Trips'
import { People } from './pages/People'
import { Tokens } from './pages/Tokens'
import { Invoices } from './pages/Invoices'
import { Places } from './pages/Places'
import { Settings } from './pages/Settings'

const PAGES: Array<[string, string]> = [['', 'Home'], ['trips', 'Trips'], ['people', 'People'], ['tokens', 'Tokens'], ['invoices', 'Invoices'], ['places', 'Places'], ['settings', 'Settings']]

export function App() {
  const [logged, setLogged] = useState(!!getToken('admin'))
  const [me, setMe] = useState<{ name: string; company: { name: string; accountId: string } } | null>(null)
  const [page, q, go] = useHash()
  const [menu, setMenu] = useState(false)
  useEffect(() => { whenLoggedOut(() => setLogged(false)) }, [])
  useEffect(() => { if (logged) P.get('/api/portal/me').then(setMe).catch(() => {}) }, [logged])
  if (!logged) return <Login kind="admin" sub="Company portal" hint="Your work email or WhatsApp number" onDone={() => setLogged(true)} />

  const body = page === 'trips' ? <Trips q={q} /> : page === 'people' ? <People /> : page === 'tokens' ? <Tokens /> : page === 'invoices' ? <Invoices />
    : page === 'places' ? <Places /> : page === 'settings' ? <Settings /> : <Home go={go} />
  return (
    <div className="min-h-full">
      <header className="sticky top-0 z-40 border-b border-gozy-border bg-white">
        <div className="mx-auto flex max-w-7xl items-center gap-6 px-4 py-2.5">
          <Logo sub={me ? `${me.company.name} · ${me.company.accountId}` : 'Company portal'} />
          <nav className="hidden flex-1 gap-1 md:flex">
            {PAGES.map(([k, l]) => <a key={k} href={`#/${k}`} className={cx('rounded-lg px-3 py-1.5 text-sm font-medium', page === k ? 'bg-teal-50 text-gozy-teal' : 'text-gozy-muted hover:bg-gozy-surface2')}>{l}</a>)}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden text-sm text-gozy-muted sm:block">{me?.name}</span>
            <button className="text-sm text-gozy-faint hover:text-gozy-text" onClick={() => { setToken('admin', null); setLogged(false) }}>Log out</button>
            <button className="md:hidden rounded-lg border border-gozy-border px-2 py-1 text-sm" onClick={() => setMenu(!menu)}>☰</button>
          </div>
        </div>
        {menu && <nav className="flex flex-col border-t border-gozy-border md:hidden">{PAGES.map(([k, l]) =>
          <a key={k} href={`#/${k}`} onClick={() => setMenu(false)} className={cx('px-4 py-2 text-sm', page === k ? 'text-gozy-teal' : 'text-gozy-muted')}>{l}</a>)}</nav>}
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">{body}</main>
    </div>
  )
}
