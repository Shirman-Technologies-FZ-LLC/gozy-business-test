// Gozy Business — Command Center (Gozy team). Pages: Live · Trips · Drivers · Cars · Hubs & sites · Companies · Tokens.
import { useEffect, useState } from 'react'
import { getToken, setToken, whenLoggedOut } from '@shared/api'
import { Login } from '@shared/Login'
import { Logo, cx, useHash } from '@shared/ui'
import { Live } from './pages/Live'
import { Trips } from './pages/Trips'
import { Drivers } from './pages/Drivers'
import { Cars } from './pages/Cars'
import { Hubs } from './pages/Hubs'
import { Companies, CompanyPage } from './pages/Companies'
import { Ledger } from './pages/Ledger'

const PAGES: Array<[string, string]> = [['', 'Live'], ['trips', 'Trips'], ['drivers', 'Drivers'], ['cars', 'Cars'], ['hubs', 'Hubs & sites'], ['companies', 'Companies'], ['tokens', 'Tokens']]

export function App() {
  const [logged, setLogged] = useState(!!getToken('ops'))
  const [name, setName] = useState(() => { try { return localStorage.getItem('gozy_business_ops_name') ?? '' } catch { return '' } })
  const [page, q, go] = useHash()
  useEffect(() => { whenLoggedOut(() => setLogged(false)) }, [])
  if (!logged) return <Login kind="ops" sub="Command Center · Gozy team" hint="Your Gozy team email" onDone={n => { setName(n); try { localStorage.setItem('gozy_business_ops_name', n) } catch { /* */ } setLogged(true) }} />
  const top = page.split('/')[0]
  const body = top === 'trips' ? <Trips q={q} /> : top === 'drivers' ? <Drivers /> : top === 'cars' ? <Cars /> : top === 'hubs' ? <Hubs />
    : top === 'companies' ? (page.split('/')[1] ? <CompanyPage id={page.split('/')[1]} /> : <Companies go={go} />) : top === 'tokens' ? <Ledger /> : <Live go={go} />
  return (
    <div className="flex min-h-full">
      <aside className="sticky top-0 hidden h-screen w-56 shrink-0 flex-col border-r border-gozy-border bg-white p-4 md:flex">
        <Logo sub="Command Center" />
        <nav className="mt-6 flex flex-col gap-1">{PAGES.map(([k, l]) => <a key={k} href={`#/${k}`}
          className={cx('rounded-lg px-3 py-2 text-sm font-medium', top === k ? 'bg-teal-50 text-gozy-teal' : 'text-gozy-muted hover:bg-gozy-surface2')}>{l}</a>)}</nav>
        <div className="mt-auto text-xs text-gozy-faint">{name}<button className="mt-1 block text-gozy-muted hover:text-gozy-text" onClick={() => { setToken('ops', null); setLogged(false) }}>Log out</button></div>
      </aside>
      <div className="flex-1">
        <nav className="flex gap-1 overflow-x-auto border-b border-gozy-border bg-white px-3 py-2 md:hidden">{PAGES.map(([k, l]) =>
          <a key={k} href={`#/${k}`} className={cx('whitespace-nowrap rounded-lg px-3 py-1.5 text-sm', top === k ? 'bg-teal-50 text-gozy-teal' : 'text-gozy-muted')}>{l}</a>)}</nav>
        <main className="mx-auto max-w-7xl px-4 py-6">{body}</main>
      </div>
    </div>
  )
}
