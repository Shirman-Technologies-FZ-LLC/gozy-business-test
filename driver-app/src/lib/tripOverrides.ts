/**
 * tripOverrides.ts — tiny optimistic layer for driver actions.
 *
 * Right after a driver confirms a trip, the backend write is done but a read of
 * my_trips / my_trip_detail can briefly still return the OLD phase (read-replica
 * lag). To avoid the trip flashing back to "Scheduled", we remember the ids the
 * driver just confirmed and treat them as confirmed in the UI until a later
 * refresh shows the backend has caught up (phase no longer needs_confirmation).
 *
 * This is display-only. It never changes the real booking — the backend stays the
 * single source of truth; this only smooths over the few seconds of read lag.
 */

const confirmed = new Set<string>();
const listeners = new Set<() => void>();

function emit() { listeners.forEach(l => l()); }

/** Mark a trip as just-confirmed by this driver (optimistic). */
export function markConfirmed(id: string) {
  if (!id) return;
  confirmed.add(id);
  emit();
}

/** Is this trip in the optimistic "confirmed" set? */
export function isConfirmedOverride(id: string): boolean {
  return confirmed.has(id);
}

/** Drop the override once the backend reflects the change. */
export function clearConfirmed(id: string) {
  if (confirmed.delete(id)) emit();
}

/** Subscribe to override changes (returns an unsubscribe fn). */
export function subscribeOverrides(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}
