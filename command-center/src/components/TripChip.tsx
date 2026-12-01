import { Booking } from '../types'

// ─── Trip reference & type ────────────────────────────────────────────────
// One shared label for every trip, so ops can tell at a glance what kind it is:
//   • On-demand ride   → grey   A####          (e.g. A5662)
//   • Routine trip     → teal   RS####-NN       (e.g. RS3190-05, part of routine RS3190)
//   • Schedule trip    → purple S####-NN        (e.g. S6145-02, part of one-day plan S6145)
//
// The kind is decided by the group reference prefix (authoritative): "RS" = routine,
// "S" = schedule, none = on-demand. The text shown is the trip's own booking_ref
// (the child ref for group trips), falling back to the group ref if a child ref
// isn't set yet. Pure display — reads nothing, writes nothing.

export type TripKind = 'routine' | 'schedule' | 'on_demand'

export interface TripMeta {
  kind:     TripKind
  ref:      string   // what to show on the chip (child/booking ref, or group ref)
  groupRef: string   // "" for on-demand
}

export function tripMeta(b: Pick<Booking, 'booking_ref' | 'group_ref'>): TripMeta {
  const group = (b.group_ref ?? '').trim()
  const ref   = (b.booking_ref ?? '').trim()
  // Decide the kind from the group ref when present, else from the booking ref
  // (RS3190-05 / S6145-02 / A5662) — so the chip's colour always matches its text
  // even if group_ref is somehow blank on a group trip.
  const basis = group || ref
  const kind: TripKind =
    basis.startsWith('RS') ? 'routine' :
    basis.startsWith('S')  ? 'schedule' :
    'on_demand'
  return { kind, ref: ref || group, groupRef: group }
}

const STYLE: Record<TripKind, { color: string; bg: string; border: string; word: string }> = {
  routine:   { color: '#00786a', bg: '#e6f7f3', border: '#b6e6dd', word: 'Routine'   },
  schedule:  { color: '#7e22ce', bg: '#f3e8ff', border: '#e3ccff', word: 'Schedule'  },
  on_demand: { color: '#475569', bg: '#f1f5f9', border: '#e2e8f0', word: 'On-demand' },
}

// The small inline chip. `size` = 'sm' for list rows, 'md' for the ride drawer.
export function TripChip({ booking, size = 'sm' }: {
  booking: Pick<Booking, 'booking_ref' | 'group_ref'>
  size?: 'sm' | 'md'
}) {
  const { ref, kind } = tripMeta(booking)
  if (!ref) return null   // nothing to show if the trip has no reference at all
  const s = STYLE[kind]
  const pad = size === 'md' ? 'px-2 py-0.5 text-[10px]' : 'px-1.5 py-0.5 text-[9px]'
  return (
    <span
      className={`font-mono font-bold rounded-md ${pad}`}
      style={{ color: s.color, background: s.bg, border: `1px solid ${s.border}` }}
      title={`${s.word} trip`}
    >
      {ref}
    </span>
  )
}
