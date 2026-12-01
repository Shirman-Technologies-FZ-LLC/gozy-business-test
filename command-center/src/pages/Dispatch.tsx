import { useState } from 'react'
import { CheckCircle, X, AlertTriangle, Clock, MapPin, Car, Phone } from 'lucide-react'
import { useDispatchData, DriverWithStatus } from '../hooks/useDispatchData'
import { DriverConflict } from '../types'
import { dubaiTimeShort, timeAgo, getRoute, shortAddress } from '../lib/utils'

const URGENCY = {
  urgent_same_day: { label:'SAME DAY', level:'L1', color:'#dc2626', bg:'#fef2f2', border:'#fecaca' },
  urgent_tomorrow: { label:'TOMORROW', level:'L2', color:'#d97706', bg:'#fffbeb', border:'#fde68a' },
  normal:          { label:'FUTURE',   level:'L3', color:'#ca8a04', bg:'#fefce8', border:'#fef08a' },
}
const AVAIL = {
  free:      { label:'FREE',      color:'#16a34a', bg:'#f0fdf4', border:'#bbf7d0' },
  finishing: { label:'FINISHING', color:'#2563eb', bg:'#eff6ff', border:'#bfdbfe' },
  busy:      { label:'BUSY',      color:'#94a3b8', bg:'#f8fafc', border:'#e2e8f0' },
}

function ConfirmDialog({ conflict, driver, onConfirm, onCancel, loading }: {
  conflict:DriverConflict; driver:DriverWithStatus; onConfirm:()=>void; onCancel:()=>void; loading:boolean
}) {
  const sub  = conflict.bookings?.subscribers?.name??'?'
  const time = conflict.bookings?.scheduled_for ? dubaiTimeShort(conflict.bookings.scheduled_for) : '?'
  return (
    <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center z-50">
      <div className="bg-white border border-gozy-border rounded-2xl p-6 w-[400px] shadow-xl">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 bg-teal-50 rounded-xl flex items-center justify-center"><Car size={18} className="text-gozy-teal"/></div>
          <div><div className="text-[14px] font-semibold text-gozy-text">Confirm Assignment</div><div className="text-[11px] text-gozy-muted">Updates the booking in Supabase</div></div>
        </div>
        <div className="bg-gozy-surface2 rounded-xl p-4 mb-4 space-y-2.5 text-[12px]">
          <div className="flex justify-between"><span className="text-gozy-muted">Subscriber</span><span className="text-gozy-text font-semibold">{sub}</span></div>
          <div className="flex justify-between"><span className="text-gozy-muted">Ride time</span><span className="text-gozy-text font-mono font-semibold">{time}</span></div>
          <div className="border-t border-gozy-border pt-2.5 flex justify-between"><span className="text-gozy-muted">New driver</span><span className="text-gozy-teal font-bold">{driver.name}</span></div>
          <div className="flex justify-between"><span className="text-gozy-muted">Vehicle</span><span className="text-gozy-text font-mono">{driver.vehicle_plate}</span></div>
        </div>
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 mb-4 flex items-start gap-2.5">
          <AlertTriangle size={14} className="text-amber-600 flex-shrink-0 mt-0.5"/>
          <span className="text-[11px] text-amber-700">Remember to send a WhatsApp to {sub} confirming the new driver details.</span>
        </div>
        <div className="flex gap-2">
          <button onClick={onConfirm} disabled={loading}
            className="flex-1 bg-gozy-teal text-white text-[12px] font-bold py-2.5 rounded-xl hover:opacity-90 disabled:opacity-50 transition-opacity flex items-center justify-center gap-2">
            {loading ? 'Assigning...' : <><CheckCircle size={14}/> Confirm Assignment</>}
          </button>
          <button onClick={onCancel} disabled={loading}
            className="px-5 bg-gozy-surface2 text-gozy-muted text-[12px] font-medium rounded-xl border border-gozy-border hover:bg-gozy-border transition-colors">
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}

function ConflictCard({ conflict, selected, onSelect, onDismiss }: {
  conflict:DriverConflict; selected:boolean; onSelect:()=>void; onDismiss:()=>void
}) {
  const urg   = URGENCY[conflict.urgency]??URGENCY.normal
  const route = getRoute(conflict.bookings?.waypoints)
  const time  = conflict.bookings?.scheduled_for ? dubaiTimeShort(conflict.bookings.scheduled_for) : '?'
  return (
    <div className={`border-b border-gozy-border transition-colors cursor-pointer ${selected?'bg-slate-50':'bg-white hover:bg-slate-50'}`}
      style={{ borderLeft:`3px solid ${selected?urg.color:urg.border}` }}>
      <div className="px-4 py-3" onClick={onSelect}>
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-1.5">
            <span className="text-[9px] font-bold px-2 py-0.5 rounded-md" style={{color:urg.color,background:urg.bg,border:`1px solid ${urg.border}`}}>{urg.level}</span>
            <span className="text-[9px] font-semibold tracking-wide" style={{color:urg.color}}>{urg.label}</span>
          </div>
          <span className="text-[10px] text-gozy-ghost">{timeAgo(conflict.flagged_at)}</span>
        </div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-[13px] text-gozy-text font-semibold">{conflict.bookings?.subscribers?.name??'—'}</span>
          <span className="font-mono text-[12px] font-bold" style={{color:urg.color}}>{time}</span>
        </div>
        <div className="text-[11px] text-gozy-muted mb-1">{conflict.drivers?.name??'—'} · <span className="font-mono">{conflict.drivers?.vehicle_plate??''}</span></div>
        <div className="text-[10px] text-gozy-ghost flex items-center gap-1 mb-2">
          <MapPin size={9} className="flex-shrink-0"/>
          <span className="truncate">{shortAddress(route.origin)} → {shortAddress(route.dest)}</span>
        </div>
        {conflict.reason && <div className="text-[10px] text-gozy-muted italic border-l-2 border-gozy-border pl-2 mb-1">"{conflict.reason}"</div>}
      </div>
      <div className="px-4 pb-3 flex gap-2">
        <button onClick={onSelect} className="flex-1 text-[11px] font-semibold py-1.5 rounded-lg transition-opacity hover:opacity-80"
          style={{background:urg.bg,color:urg.color,border:`1px solid ${urg.border}`}}>
          {selected?'▲ Hide drivers':'▼ Find replacement'}
        </button>
        <button onClick={e=>{e.stopPropagation();onDismiss()}}
          className="px-2.5 text-[11px] text-gozy-ghost border border-gozy-border rounded-lg hover:text-gozy-muted bg-white transition-colors" title="Dismiss">
          <X size={11}/>
        </button>
      </div>
    </div>
  )
}

function DriverCard({ driver, onAssign, disabled }: { driver:DriverWithStatus; onAssign:(d:DriverWithStatus)=>void; disabled?:boolean }) {
  const av  = AVAIL[driver.availability]
  const ini = driver.name.split(' ').map((n:string)=>n[0]).join('').slice(0,2)
  const can = driver.availability !== 'busy'
  return (
    <div className={`bg-white border rounded-xl p-3.5 shadow-sm transition-opacity ${can?'border-gozy-border':'border-gozy-border opacity-50'}`}>
      <div className="flex items-center gap-2.5 mb-2.5">
        <div className="w-9 h-9 rounded-full flex items-center justify-center text-[11px] font-bold flex-shrink-0"
          style={{background:av.bg,border:`1px solid ${av.border}`,color:av.color}}>{ini}</div>
        <div className="flex-1 min-w-0">
          <div className="text-[12px] text-gozy-text font-semibold truncate">{driver.name}</div>
          <div className="text-[10px] text-gozy-faint font-mono">{driver.vehicle_plate}</div>
        </div>
        <span className="text-[9px] font-bold px-2 py-0.5 rounded-full flex-shrink-0"
          style={{color:av.color,background:av.bg,border:`1px solid ${av.border}`}}>{av.label}</span>
      </div>
      <div className="text-[10px] text-gozy-muted mb-1">{driver.vehicle_model}</div>
      <div className="text-[10px] mb-2.5 flex items-center gap-1">
        <MapPin size={9} className={driver.sameZone?'text-gozy-teal':'text-gozy-ghost'}/>
        <span className={driver.sameZone?'text-gozy-teal font-medium':'text-gozy-ghost'}>
          {driver.sameZone?'Same zone':'Adjacent zone'}{driver.zone_id?` · ${driver.zone_id}`:''}
        </span>
      </div>
      {driver.availability==='finishing' && driver.currentRide && (
        <div className="text-[10px] text-blue-600 flex items-center gap-1 mb-2"><Clock size={9}/>Finishing with {driver.currentRide}</div>
      )}
      <button onClick={()=>can&&!disabled&&onAssign(driver)} disabled={!can||disabled}
        className={`w-full text-[11px] font-bold py-2 rounded-lg transition-opacity ${can?'hover:opacity-80':'cursor-not-allowed'}`}
        style={can?{background:av.color==='#16a34a'?'#00a589':av.bg,color:av.color==='#16a34a'?'white':av.color,border:`1px solid ${av.color==='#16a34a'?'#00a589':av.border}`}
                  :{background:'#f1f5f9',color:'#94a3b8',border:'1px solid #e2e8f0'}}>
        {can?'Assign this driver':'Not available'}
      </button>
      {driver.phone && can && (
        <a href={`tel:${driver.phone}`}
          className="w-full mt-1.5 text-[10px] text-gozy-muted border border-gozy-border rounded-lg py-1.5 flex items-center justify-center gap-1 hover:text-gozy-text transition-colors bg-white">
          <Phone size={9}/> {driver.phone}
        </a>
      )}
    </div>
  )
}

export default function Dispatch() {
  const { conflicts, loading, error, assignDriver, dismissConflict, getAvailableDrivers, reload } = useDispatchData()
  const [failMsg, setFailMsg] = useState<string|null>(null)
  const [selected,   setSelected]   = useState<DriverConflict|null>(null)
  const [confirming, setConfirming] = useState<{conflict:DriverConflict;driver:DriverWithStatus}|null>(null)
  const [assigning,  setAssigning]  = useState(false)
  const [successMsg, setSuccessMsg] = useState<string|null>(null)

  const available = selected ? getAvailableDrivers(selected.bookings?.scheduled_for??new Date().toISOString(), null) : []
  const l1 = conflicts.filter(c=>c.urgency==='urgent_same_day').length
  const l2 = conflicts.filter(c=>c.urgency==='urgent_tomorrow').length

  async function handleConfirm() {
    if (!confirming) return
    setAssigning(true)
    const problem = await assignDriver(confirming.conflict.id, confirming.conflict.booking_id, confirming.driver)
    setAssigning(false); setConfirming(null)
    if (problem) {
      // The write was refused — the trip stays in the queue and we say why.
      setFailMsg(`Could not assign ${confirming.driver.name} — ${problem}`)
      setTimeout(()=>setFailMsg(null), 8000)
      return
    }
    setSelected(null)
    setSuccessMsg(`${confirming.driver.name} assigned successfully`)
    setTimeout(()=>setSuccessMsg(null), 4000)
  }

  if (loading) return <div className="flex-1 flex items-center justify-center"><div className="flex items-center gap-3"><div className="w-2 h-2 bg-gozy-teal rounded-full animate-pulse2"/><span className="text-gozy-muted text-sm">Loading dispatch data...</span></div></div>

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-gozy-bg">
      {confirming && <ConfirmDialog conflict={confirming.conflict} driver={confirming.driver} onConfirm={handleConfirm} onCancel={()=>setConfirming(null)} loading={assigning}/>}
      {(failMsg || error) && (
        <div className="bg-red-50 border-b border-red-200 px-4 py-1.5 flex items-center justify-between gap-3 flex-shrink-0">
          <span className="text-[11px] text-red-700 font-semibold truncate">{failMsg ?? `Could not load dispatch — ${error}`}</span>
          <button onClick={()=>{ setFailMsg(null); reload() }} className="text-[10px] text-red-700 hover:text-red-800 font-semibold flex-shrink-0">Try again</button>
        </div>
      )}
      {successMsg && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50">
          <div className="bg-gozy-teal text-white text-[12px] font-semibold px-6 py-3 rounded-full flex items-center gap-2 shadow-lg">
            <CheckCircle size={14}/> {successMsg}
            <button onClick={()=>setSuccessMsg(null)} className="ml-2 hover:opacity-70"><X size={12}/></button>
          </div>
        </div>
      )}
      <div className="bg-white border-b border-gozy-border px-4 py-3 flex items-center justify-between flex-shrink-0 shadow-sm">
        <div className="flex items-center gap-3">
          <span className="text-[15px] font-semibold text-gozy-text">Dispatch</span>
          {l1>0 && <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-red-50 text-red-600 border border-red-200">{l1} same-day</span>}
          {l2>0 && <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-amber-50 text-amber-600 border border-amber-200">{l2} tomorrow</span>}
        </div>
        {error && <span className="text-[9px] text-red-700 bg-red-50 border border-red-200 px-2 py-0.5 rounded-full font-semibold">COULDN'T LOAD</span>}
      </div>
      <div className="flex-1 grid overflow-hidden" style={{gridTemplateColumns:'320px 1fr',gap:'1px',background:'#e2e8f0'}}>
        <div className="bg-white flex flex-col overflow-hidden">
          <div className="px-4 py-2.5 border-b border-gozy-border bg-gozy-surface2 flex-shrink-0">
            <div className="text-[10px] text-gozy-faint font-bold tracking-[0.12em]">CANCELLATION QUEUE</div>
            <div className="text-[11px] text-gozy-muted mt-0.5">{conflicts.length} pending · click to find replacement</div>
          </div>
          <div className="overflow-y-auto flex-1">
            {conflicts.length===0 ? (
              <div className="p-10 text-center"><CheckCircle size={28} className="text-gozy-teal mx-auto mb-2 opacity-40"/><div className="text-[12px] text-gozy-muted">All conflicts resolved</div></div>
            ) : conflicts.map(c=>(
              <ConflictCard key={c.id} conflict={c} selected={selected?.id===c.id}
                onSelect={()=>setSelected(prev=>prev?.id===c.id?null:c)} onDismiss={()=>dismissConflict(c.id)}/>
            ))}
          </div>
        </div>
        <div className="bg-gozy-bg flex flex-col overflow-hidden">
          <div className="px-4 py-2.5 border-b border-gozy-border bg-white flex-shrink-0">
            <div className="text-[10px] text-gozy-faint font-bold tracking-[0.12em]">AVAILABLE DRIVERS</div>
            <div className="text-[11px] text-gozy-muted mt-0.5">
              {selected?`For ${selected.bookings?.subscribers?.name??'booking'} · ${selected.bookings?.scheduled_for?dubaiTimeShort(selected.bookings.scheduled_for):'?'}`:'Select a conflict to see available drivers'}
            </div>
          </div>
          <div className="overflow-y-auto flex-1 p-4">
            {!selected ? (
              <div className="h-full flex flex-col items-center justify-center text-center">
                <Car size={40} className="text-gozy-ghost mb-3 opacity-30"/>
                <div className="text-gozy-muted text-sm mb-1">No conflict selected</div>
                <div className="text-gozy-ghost text-xs">Click a cancellation on the left</div>
              </div>
            ) : available.length===0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center">
                <AlertTriangle size={36} className="text-amber-400 mb-3 opacity-60"/>
                <div className="text-gozy-text text-sm mb-1 font-semibold">No drivers available</div>
                <div className="text-gozy-muted text-xs">Contact Moove for additional drivers</div>
              </div>
            ) : (
              <div className="grid gap-3" style={{gridTemplateColumns:'repeat(auto-fill,minmax(220px,1fr))'}}>
                {available.some(d=>d.availability==='free'&&d.sameZone) && <div className="col-span-full text-[9px] text-gozy-teal font-bold tracking-[0.12em]">SAME ZONE · FREE NOW</div>}
                {available.filter(d=>d.availability==='free'&&d.sameZone).map(d=><DriverCard key={d.id} driver={d} onAssign={d=>setConfirming({conflict:selected,driver:d})} disabled={assigning}/>)}
                {available.some(d=>d.availability==='free'&&!d.sameZone) && <div className="col-span-full text-[9px] text-gozy-faint font-bold tracking-[0.12em] mt-2">OTHER ZONES · FREE NOW</div>}
                {available.filter(d=>d.availability==='free'&&!d.sameZone).map(d=><DriverCard key={d.id} driver={d} onAssign={d=>setConfirming({conflict:selected,driver:d})} disabled={assigning}/>)}
                {available.some(d=>d.availability==='finishing') && <div className="col-span-full text-[9px] text-blue-500 font-bold tracking-[0.12em] mt-2">FINISHING SOON</div>}
                {available.filter(d=>d.availability==='finishing').map(d=><DriverCard key={d.id} driver={d} onAssign={d=>setConfirming({conflict:selected,driver:d})} disabled={assigning}/>)}
                {available.some(d=>d.availability==='busy') && <div className="col-span-full text-[9px] text-gozy-ghost font-bold tracking-[0.12em] mt-2">NOT AVAILABLE</div>}
                {available.filter(d=>d.availability==='busy').map(d=><DriverCard key={d.id} driver={d} onAssign={()=>{}} disabled={true}/>)}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
