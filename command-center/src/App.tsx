import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider, useAuth } from './hooks/useAuth'
import { StatsProvider, useStats } from './hooks/useStats'
import Sidebar from './components/layout/Sidebar'
import Header  from './components/layout/Header'

import Login       from './pages/Login'
import Command     from './pages/Command'
import Subscribers from './pages/Subscribers'
import Drivers     from './pages/Drivers'
import Performance from './pages/Performance'
import Settings    from './pages/Settings'
import Dcm         from './pages/Dcm'
import Rides       from './pages/Rides'

document.title = 'Gozy — Gozmander Center'

function AppLayout() {
  const { stats, health } = useStats()
  return (
    <div style={{ height:'100vh', display:'flex', background:'#f8fafc', overflow:'hidden' }}>
      <Sidebar />
      <div style={{ flex:1, display:'flex', flexDirection:'column', minWidth:0, background:'#f8fafc' }}>
        <Header stats={stats} health={health} />
        <main style={{ flex:1, overflow:'hidden', display:'flex', flexDirection:'column', background:'#f8fafc' }}>
          <Routes>
            <Route path="/"            element={<Command />}     />
            <Route path="/schedules"   element={<Navigate to="/dcm" replace />} />{/* page removed 14 Nov — old links open DCM */}
            <Route path="/dispatch"    element={<Navigate to="/dcm" replace />} />
            <Route path="/dcm"         element={<Dcm />}         />
            <Route path="/rides"       element={<Rides />}       />
            <Route path="/incidents"   element={<Navigate to="/" replace />} />{/* page removed from the menu 21 Nov (AK) — old links open Command */}
            <Route path="/subscribers" element={<Subscribers />} />
            <Route path="/drivers"     element={<Drivers />}     />
            <Route path="/performance" element={<Performance />} />
            <Route path="/settings"    element={<Settings />}    />
            <Route path="*"            element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  )
}

function AuthGate() {
  const { session, loading } = useAuth()
  if (loading) return (
    <div style={{ height:'100vh', background:'#f8fafc', display:'flex', alignItems:'center', justifyContent:'center' }}>
      <div style={{ display:'flex', alignItems:'center', gap:12 }}>
        <div style={{ width:8, height:8, borderRadius:'50%', background:'#00a589' }} className="animate-pulse2" />
        <span style={{ color:'#64748b', fontSize:14, fontFamily:'system-ui' }}>Loading...</span>
      </div>
    </div>
  )
  if (!session) return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="*"      element={<Navigate to="/login" replace />} />
    </Routes>
  )
  return (
    <Routes>
      <Route path="/login" element={<Navigate to="/" replace />} />
      <Route path="*"      element={<AppLayout />} />
    </Routes>
  )
}

export default function App() {
  return (
    <AuthProvider>
      <StatsProvider>
        <BrowserRouter>
          <AuthGate />
        </BrowserRouter>
      </StatsProvider>
    </AuthProvider>
  )
}
