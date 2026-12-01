// ============================================================
// GOZY — PRE-BOOKING CARD TEMPLATE (File 1 of the build)
// File: apps/api/src/templates/preBookingCard.ts
//
// PURE FUNCTION. No database, no network, no side effects.
// Takes resolved trip data and returns a fixed structure the
// renderer will paint. Claude never calls this — it only calls
// the preview_booking tool with variables; the backend calls this.
//
// The card structure NEVER changes. Only the variable values do.
// That is what guarantees "same design every time".
// ============================================================

// This matches your real bookings.waypoints JSONB shape:
// [{ seq, address, lat, lng, type: 'origin' | 'stop' | 'destination' }]
export interface Waypoint {
  seq: number;
  address: string;
  lat: number;
  lng: number;
  type: 'origin' | 'stop' | 'destination';
  v?: number;                  // 6 = Build 6 shape. Older waypoints carried the TAG in place_name.
  place_name?: string;         // Google place name ("Dubai Marina Mall"). Never the customer's tag.
  tag?: string;                // the customer's saved label ("Home", "Mymall") — bold line 1 when present
  access_point_name?: string;  // chosen door ("Lower Ground near du") — printed first on both lines
}

// The four (well, three groups of) variables the AI resolves.
export interface PreBookingCardInput {
  when_label: string;      // precomputed display string, e.g. "Tonight, 19:00"
  waypoints: Waypoint[];   // ordered: exactly one origin, zero+ stops, one destination
}

// The fixed layout the renderer consumes. Locked structure.
export interface PreBookingCardModel {
  header: {
    label: string;         // always "Confirm your ride"
    timeEmoji: string;     // always ⏰
    timeText: string;      // the when_label
  };
  gozyId?: string;         // Fix 1: the member's gozy ID (DR83721-1), printed top-left; filled by the sender
  bodyHint?: string;       // fix 2 #9: extra line under the buttons' text ("Other entrance? …")
  rows: Array<{
    emoji: string;         // 🚗 pickup · ↪️ stop · 📍 drop-off
    label: string;         // "Pickup" · "Stop" · "Drop-off"
    address: string;
    place_name?: string;   // Google place name (line 2 starts with it)
    tag?: string;          // customer's tag (line 1), never on line 2
    access_point?: string; // door, printed first on both lines
  }>;
  buttons: Array<{ id: string; title: string }>;
}

// Locked emoji mapping — the single source of truth.
const EMOJI = {
  time:    '⏰',
  pickup:  '🚗',
  stop:    '↪️',
  dropoff: '📍',
} as const;

// Locked button set — WhatsApp allows max 3 reply buttons.
// Build 6: "Edit" is now "Change" (same id — the tap handler is unchanged).
const BUTTONS = [
  { id: 'confirm_booking', title: '✅ Confirm' },   // AK 20 Nov (review 5.1)
  { id: 'edit_booking',    title: '✏️ Change' },
  { id: 'cancel_booking',  title: '❌ Cancel' },
] as const;

export function renderPreBookingCard(input: PreBookingCardInput): PreBookingCardModel {
  // --- Validate the waypoints are well-formed. Fail loud, never render junk. ---
  const origins = input.waypoints.filter(w => w.type === 'origin');
  const destinations = input.waypoints.filter(w => w.type === 'destination');

  if (origins.length !== 1) {
    throw new Error(`renderPreBookingCard: expected exactly 1 origin, got ${origins.length}`);
  }
  if (destinations.length !== 1) {
    throw new Error(`renderPreBookingCard: expected exactly 1 destination, got ${destinations.length}`);
  }
  if (!input.when_label || !input.when_label.trim()) {
    throw new Error('renderPreBookingCard: when_label is required');
  }

  // --- Build rows in fixed order: origin, then stops (by seq), then destination. ---
  const sorted = [...input.waypoints].sort((a, b) => a.seq - b.seq);
  const clean = (v?: string) => (v && v.trim() ? v.trim() : undefined);
  const rows = sorted.map(wp => {
    // Before Build 6, place_name held the customer's tag ("Home"). Such a
    // waypoint (no v:6) is shown with that word bold and the address alone
    // on line 2 — the tag must never start the address line.
    const legacy = (wp.v ?? 0) < 6;
    const extra = legacy
      ? { place_name: undefined, tag: clean(wp.place_name), access_point: undefined }
      : { place_name: clean(wp.place_name), tag: clean(wp.tag), access_point: clean(wp.access_point_name) };
    if (wp.type === 'origin') {
      return { emoji: EMOJI.pickup, label: 'Pickup', address: wp.address, ...extra };
    }
    if (wp.type === 'stop') {
      return { emoji: EMOJI.stop, label: 'Stop', address: wp.address, ...extra };
    }
    return { emoji: EMOJI.dropoff, label: 'Drop-off', address: wp.address, ...extra };
  });

  return {
    header: {
      label: 'Confirm your ride',
      timeEmoji: EMOJI.time,
      timeText: input.when_label,
    },
    rows,
    buttons: BUTTONS.map(b => ({ id: b.id, title: b.title })),
  };
}
