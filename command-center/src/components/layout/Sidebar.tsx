import { NavLink, useLocation } from 'react-router-dom'
import { LayoutDashboard, Users, BarChart3, Settings, ListChecks, Route, CarFront } from 'lucide-react'

const NAV = [
  { to:'/',             icon:LayoutDashboard, label:'Command'     },
  { to:'/dcm',          icon:Route,           label:'DCM'         },
  { to:'/rides',        icon:ListChecks,      label:'Rides'       },
  { to:'/subscribers',  icon:Users,           label:'Subscribers' },
  { to:'/drivers',      icon:CarFront,        label:'Drivers'     },
  { to:'/performance',  icon:BarChart3,       label:'Performance' },
  { to:'/settings',     icon:Settings,        label:'Settings'    },
]

export default function Sidebar() {
  const location = useLocation()
  return (
    <aside style={{ background:'#f1f5f9', borderRight:'1px solid #e2e8f0' }}
      className="w-[52px] flex flex-col items-center py-3 gap-1 flex-shrink-0">
      {/* Logo */}
      <div className="w-8 h-8 rounded-lg flex items-center justify-center mb-3 flex-shrink-0"
        style={{ background:'#00a589' }}>
        <span className="font-mono font-bold text-white text-sm">G</span>
      </div>
      {/* Nav */}
      {NAV.map(({ to, icon: Icon, label }) => {
        const isActive = to === '/' ? location.pathname === '/' : location.pathname.startsWith(to)
        return (
          <NavLink key={to} to={to} title={label}
            className="w-9 h-9 rounded-lg flex items-center justify-center transition-all group relative"
            style={{
              background: isActive ? '#00a589' : 'transparent',
              color:      isActive ? '#ffffff' : '#64748b',
            }}>
            <Icon size={17} />
            <span style={{ background:'#0f172a', color:'white' }}
              className="absolute left-full ml-2 px-2 py-1 text-xs rounded whitespace-nowrap border border-slate-700 opacity-0 group-hover:opacity-100 pointer-events-none transition-opacity z-50">
              {label}
            </span>
          </NavLink>
        )
      })}
    </aside>
  )
}
