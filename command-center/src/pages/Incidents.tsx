import { useState } from 'react'
import { CheckCircle, X, MessageSquare, Phone, ChevronDown, ChevronUp, AlertTriangle, Users, Cpu, Map } from 'lucide-react'
import { useIncidentsData } from '../hooks/useIncidentsData'
import { Incident, IncidentLevel, IncidentType } from '../types'
import { timeAgo, dubaiTimeShort } from '../lib/utils'
import { useNavigate } from 'react-router-dom'

const LEVEL: Record<number, { label:string; color:string; bg:string; border:string; leftBorder:string }> = {
  1: { label:'L1 CRITICAL', color:'#dc2626', bg:'#fef2f2', border:'#fecaca', leftBorder:'#dc2626' },
  2: { label:'L2 URGENT',   color:'#d97706', bg:'#fffbeb', border:'#fde68a', leftBorder:'#d97706' },
  3: { label:'L3 WARNING',  color:'#ca8a04', bg:'#fefce8', border:'#fef08a', leftBorder:'#ca8a04' },
  4: { label:'L4 MONITOR',  color:'#0d9488', bg:'#f0fdfa', border:'#99f6e4', leftBorder:'#e2e8f0' },
}
const TYPE_CONFIG: Record<IncidentType, { label:string; Icon: React.ElementType }> = {
  driver:     { label:'Driver',     Icon:Users         },
  subscriber: { label:'Subscriber', Icon:MessageSquare },
  system:     { label:'System',     Icon:Cpu           },
  capacity:   { label:'Capacity',   Icon:Map           },
}
const STATUS_STYLE: Record<string,{ label:string; color:string; bg:string; border:string }> = {
  open:        { label:'OPEN',        color:'#dc2626', bg:'#fef2f2', border:'#fecaca' },
  in_progress: { label:'IN PROGRESS', color:'#d97706', bg:'#fffbeb', border:'#fde68a' },
  resolved:    { label:'RESOLVED',    color:'#16a34a', bg:'#f0fdf4', border:'#bbf7d0' },
}

function IncidentCard({ incident, onResolve, onUpdateNotes }: {
  incident: Incident
  onResolve:     (id:string, notes:string)=>Promise<string|null>
  onUpdateNotes: (id:string, notes:string)=>Promise<string|null>
}) {
  const [expanded,  setExpanded]  = useState(false)
  const [notes,     setNotes]     = useState(incident.ops_notes??'')
  const [resolving, setResolving] = useState(false)
  const [saveErr, setSaveErr] = useState<string|null>(null)
  const [saving,    setSaving]    = useState(false)
  const navigate = useNavigate()
  const lv = LEVEL[incident.level]
  const tp = TYPE_CONFIG[incident.type]
  const ss = STATUS_STYLE[incident.status]
  const TypeIcon = tp.Icon

  return (
    <div className="border-b border-gozy-border transition-all bg-white" style={{ borderLeft:`3px solid ${lv.leftBorder}` }}>
      <div className="px-4 py-3 cursor-pointer hover:bg-slate-50 transition-colors" onClick={()=>setExpanded(e=>!e)}>
        <div className="flex items-start justify-between gap-2 mb-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[9px] font-bold px-2 py-0.5 rounded-md" style={{color:lv.color,background:lv.bg,border:`1px solid ${lv.border}`}}>{lv.label}</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-500 border border-slate-200 flex items-center gap-1"><TypeIcon size={8}/> {tp.label}</span>
            <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-md" style={{color:ss.color,background:ss.bg,border:`1px solid ${ss.border}`}}>{ss.label}</span>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <span className="text-[9px] text-gozy-ghost">{timeAgo(incident.created_at)}</span>
            {expanded ? <ChevronUp size={13} className="text-gozy-ghost"/> : <ChevronDown size={13} className="text-gozy-ghost"/>}
          </div>
        </div>
        <div className="text-[13px] font-semibold mb-1" style={{color:"#0f172a"}}>{incident.title}</div>
        <div className="flex items-center gap-3 text-[10px] text-gozy-muted flex-wrap">
          {incident.subscribers && <span className="flex items-center gap-1"><Users size={9}/> {incident.subscribers.name}</span>}
          {incident.drivers && <span>· {incident.drivers.name} · <span className="font-mono">{incident.drivers.vehicle_plate}</span></span>}
          {incident.bookings?.scheduled_for && <span className="text-gozy-ghost">· {dubaiTimeShort(incident.bookings.scheduled_for)}</span>}
        </div>
      </div>
      {expanded && (
        <div className="px-4 pb-4 bg-slate-50 border-t border-gozy-border">
          <div className="flex flex-wrap gap-2 mb-3 pt-3">
            {incident.type==='driver' && (
              <button onClick={()=>navigate('/dispatch')} className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-md border border-gozy-border bg-white text-gozy-muted hover:text-gozy-text hover:border-gozy-border2 transition-colors">
                <AlertTriangle size={11}/> Go to Dispatch
              </button>
            )}
            {incident.subscribers?.phone && (
              <>
                <a href={`tel:${incident.subscribers.phone}`} className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-md border border-gozy-border bg-white text-gozy-muted hover:text-gozy-text transition-colors">
                  <Phone size={11}/> Call subscriber
                </a>
                <a href={`https://wa.me/${incident.subscribers.phone.replace(/\D/g,'')}`} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-md bg-teal-50 text-teal-700 border border-teal-200 hover:opacity-80 transition-opacity">
                  <MessageSquare size={11}/> WhatsApp
                </a>
              </>
            )}
            {incident.drivers && (
              <a href={`tel:${(incident.drivers as { phone?: string } | undefined)?.phone ?? ''}`}
                className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-md border border-gozy-border bg-white text-gozy-muted hover:text-gozy-text transition-colors">
                <Phone size={11}/> Call driver
              </a>
            )}
          </div>
          <div className="mb-3">
            <div className="text-[9px] text-gozy-faint font-semibold tracking-[0.1em] mb-1.5">OPS NOTES</div>
            <textarea value={notes} onChange={e=>setNotes(e.target.value)} placeholder="Add case notes here..." rows={2}
              className="w-full bg-white border border-gozy-border rounded-md px-3 py-2 text-[11px] text-gozy-text placeholder-gozy-ghost resize-none focus:outline-none focus:border-gozy-teal transition-colors"/>
            {notes!==(incident.ops_notes??'') && (
              <button onClick={async()=>{setSaving(true);setSaveErr(await onUpdateNotes(incident.id,notes));setSaving(false)}} disabled={saving}
                className="mt-1 text-[10px] text-gozy-teal hover:opacity-80 disabled:opacity-50 font-semibold">
                {saving?'Saving...':'Save note →'}
              </button>
            )}
          </div>
          {saveErr && (
            <div className="mb-2 text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2 font-semibold">
              Not saved — {saveErr}
            </div>
          )}
          <button onClick={async()=>{setResolving(true);setSaveErr(await onResolve(incident.id,notes));setResolving(false)}} disabled={resolving}
            className="w-full flex items-center justify-center gap-1.5 text-[11px] font-semibold py-2 rounded-md transition-opacity hover:opacity-80 disabled:opacity-50"
            style={{background:lv.bg,color:lv.color,border:`1px solid ${lv.border}`}}>
            <CheckCircle size={12}/>{resolving?'Resolving...':'Mark as resolved'}
          </button>
        </div>
      )}
    </div>
  )
}

export default function Incidents() {
  const { incidents, loading, usingMock, resolveIncident, updateNotes } = useIncidentsData()
  const [filter, setFilter] = useState<'all'|number|string>('all')
  const l1=incidents.filter(i=>i.level===1).length, l2=incidents.filter(i=>i.level===2).length
  const l3=incidents.filter(i=>i.level===3).length, l4=incidents.filter(i=>i.level===4).length
  const filtered = filter==='all' ? incidents : typeof filter==='number' ? incidents.filter(i=>i.level===filter) : incidents.filter(i=>i.type===filter)

  if (loading) return <div className="flex-1 flex items-center justify-center"><div className="flex items-center gap-3"><div className="w-2 h-2 bg-gozy-teal rounded-full animate-pulse2"/><span className="text-gozy-muted text-sm">Loading incidents...</span></div></div>

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-gozy-bg">
      <div className="bg-white border-b border-gozy-border px-4 py-3 flex-shrink-0 shadow-sm">
        <div className="flex items-center justify-between mb-2.5">
          <div className="flex items-center gap-3">
            <span className="text-[15px] font-semibold text-gozy-text">Incidents</span>
            {usingMock && <span className="text-[9px] text-green-700 bg-green-50 border border-green-200 px-2 py-0.5 rounded-full font-semibold">DEMO</span>}
          </div>
          <span className="text-[10px] text-gozy-ghost">{incidents.length} open</span>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          {[{k:'all',l:`All (${incidents.length})`},{k:1,l:`L1 (${l1})`},{k:2,l:`L2 (${l2})`},{k:3,l:`L3 (${l3})`},{k:4,l:`L4 (${l4})`}].map(f=>(
            <button key={String(f.k)} onClick={()=>setFilter(f.k)}
              className={`text-[10px] font-semibold px-2.5 py-1 rounded-md transition-colors ${filter===f.k?'bg-gozy-teal text-white':'bg-gozy-surface2 text-gozy-muted hover:text-gozy-text border border-gozy-border'}`}>
              {f.l}
            </button>
          ))}
          <div className="w-px h-4 bg-gozy-border mx-1"/>
          {(['driver','subscriber','system','capacity'] as IncidentType[]).map(t=>(
            <button key={t} onClick={()=>setFilter(t)}
              className={`text-[10px] px-2.5 py-1 rounded-md capitalize transition-colors ${filter===t?'bg-gozy-teal text-white':'bg-gozy-surface2 text-gozy-muted hover:text-gozy-text border border-gozy-border'}`}>
              {t}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto">
        {filtered.length===0 ? (
          <div className="p-12 text-center"><CheckCircle size={32} className="text-gozy-teal mx-auto mb-3 opacity-40"/><div className="text-gozy-muted text-sm">No incidents</div></div>
        ) : filtered.map(i=>(
          <IncidentCard key={i.id} incident={i} onResolve={resolveIncident} onUpdateNotes={updateNotes}/>
        ))}
      </div>
    </div>
  )
}
