export const C = {
  bg: '#0E1F22', card: '#15292D', card2: '#1C3439', line: '#27454B', text: '#F1F5F4', muted: '#9DB4B2', faint: '#6E8A88',
  teal: '#00A589', tealDark: '#00806A', amber: '#F2A93B', red: '#EF5350', green: '#3DBE7A', blue: '#5AA9E6',
}
export const DUBAI = 'Asia/Dubai'
export const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { timeZone: DUBAI, hour: 'numeric', minute: '2-digit' })
export const dayClock = (iso: string) => new Date(iso).toLocaleString('en-US', { timeZone: DUBAI, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
export const PHASE: Record<string, string> = {
  new: 'New — tap Got it', acknowledged: 'Confirmed', to_pickup: 'On the way to pickup', at_pickup: 'At pickup', driving: 'On trip',
  completed: 'Completed', cancelled: 'Cancelled', no_show: 'No-show',
}
