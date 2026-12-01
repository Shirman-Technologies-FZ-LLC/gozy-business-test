import { useState, FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'

export default function Login() {
  const navigate = useNavigate()
  const [email,    setEmail]    = useState('ops@gozy.ai')
  const [password, setPassword] = useState('')
  const [loading,  setLoading]  = useState(false)
  const [error,    setError]    = useState<string | null>(null)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setLoading(true); setError(null)
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) { setError(error.message); setLoading(false); return }
    navigate('/')
  }

  return (
    <div className="min-h-screen bg-gozy-bg flex items-center justify-center">
      <div className="w-[320px]">
        {/* Logo */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center gap-2.5 mb-3">
            <div className="w-10 h-10 bg-gozy-teal rounded-xl flex items-center justify-center shadow-md">
              <span className="font-mono font-bold text-white text-lg">G</span>
            </div>
            <span className="font-mono font-bold text-gozy-text text-2xl tracking-wide">GOZY</span>
          </div>
          <p className="text-gozy-muted text-sm">Gozmander Center</p>
          <p className="text-gozy-ghost text-xs mt-1 font-mono">ops.gozy.ai</p>
        </div>

        {/* Card */}
        <div className="bg-white border border-gozy-border rounded-2xl p-6 shadow-lg">
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-xs text-gozy-muted font-semibold mb-1.5 tracking-wide">EMAIL</label>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)} required
                className="w-full border border-gozy-border rounded-lg px-3 py-2.5 text-sm text-gozy-text bg-gozy-surface2 focus:outline-none focus:border-gozy-teal transition-colors" />
            </div>
            <div>
              <label className="block text-xs text-gozy-muted font-semibold mb-1.5 tracking-wide">PASSWORD</label>
              <input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="Enter password" required
                className="w-full border border-gozy-border rounded-lg px-3 py-2.5 text-sm text-gozy-text bg-white focus:outline-none focus:border-gozy-teal transition-colors" />
            </div>
            {error && <p className="text-red-600 text-xs bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>}
            <button type="submit" disabled={loading}
              className="w-full bg-gozy-teal text-white font-semibold text-sm py-2.5 rounded-lg mt-1 hover:opacity-90 active:opacity-70 transition-opacity disabled:opacity-50">
              {loading ? 'Signing in...' : 'Sign in →'}
            </button>
          </form>
        </div>
        <p className="text-center text-gozy-ghost text-xs mt-5">Internal use only · Shirman Technologies FZ LLC</p>
      </div>
    </div>
  )
}
