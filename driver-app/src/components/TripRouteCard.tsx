// TripRouteCard — the route card in the trip page's card slot (Build 25).
//
// Keeps today's look: coloured rail, PICKUP / STOP / DROP-OFF labels,
// place line → address line → copy button. New:
//   • door first in gold:  "Cinema parking P5, Dubai Mall"  (access_point_name)
//   • legs already done dim with ✓
//   • the leg the driver drives to next gets a small NEXT tag (ride phase only)
//
// The card does NOT decide anything: done/next come from backend fields
// (phase, stop.departure_at). It only draws.

import React, { useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Colors } from '../theme/tokens';

export interface RouteWaypoint {
  type: string;                       // 'pickup' | 'origin' | 'destination' | ...
  address: string;
  address_full?: string | null;
  place_name?: string | null;
  access_point_name?: string | null;  // door / entrance (from booking payload)
  area?: string | null;
}
export interface RouteStop {
  sequence: number;
  address: string;
  place_name?: string | null;
  access_point_name?: string | null;
  stop_confirmed_at: string | null;
  departure_at: string | null;
}

interface TripRouteCardProps {
  bookingRef?: string | null;
  customerFirstName: string;
  tripTypeLabel?: string | null;      // e.g. "Routine Mon–Fri" / "On demand"
  waypoints: RouteWaypoint[] | null | undefined;
  stops: RouteStop[] | null | undefined;
  phase: string | null | undefined;
  onNavigate?: () => void;            // Build 25b: tap the NEXT/HERE place line → Maps/Waze pop-up
}

const GOLD = '#E6B36A';
const DIM  = 0.45;

// Place line + address line for one point. Door first, in gold.
// Build 29: exported so the Offer card (offers.tsx) renders its route with the
// exact same door · place · address rule as the trip page.
export function nameAndAddress(p: { address: string; address_full?: string | null; place_name?: string | null; access_point_name?: string | null }) {
  // Build 33: String() — a non-text value in the booking data must never crash a card.
  const door  = String(p.access_point_name ?? '').trim();
  const place = String(p.place_name ?? '').trim();
  const full  = String(p.address_full ?? p.address ?? '').trim();
  if (place) {
    // Don't repeat the place name at the start of the address line.
    const addr = full === place ? '' : full.startsWith(place) ? full.slice(place.length).replace(/^\s*[,،–-]\s*/, '').trim() : full;
    return { door, place, addr };
  }
  // No saved place name: use the first part of the address as the "place".
  // Build 32: same split as the schedule card — comma, Arabic comma, or " - ".
  const first = full.split(/,|،| - /)[0]?.trim() ?? '';
  const rest  = full.slice(first.length).replace(/^\s*[,،–-]\s*/, '').trim();
  return { door, place: first || full || '—', addr: rest };
}

function CopyBtn({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const onCopy = async () => {
    try { await Clipboard.setStringAsync(text); } catch (_) { /* clipboard unavailable — ignore */ }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  };
  return (
    <TouchableOpacity
      style={[st.copy, { borderColor: copied ? Colors.success : Colors.teal, backgroundColor: copied ? '#0A2010' : Colors.tealDeep }]}
      onPress={onCopy}
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      accessibilityRole="button"
      accessibilityLabel="Copy address"
    >
      <Text style={{ color: copied ? Colors.success : Colors.tealSoft, fontSize: 15 }}>{copied ? '✓' : '⧉'}</Text>
    </TouchableOpacity>
  );
}

function Leg({ kind, color, point, done, tag, last, onNavigate }: {
  kind: string; color: string;
  point: { address: string; address_full?: string | null; place_name?: string | null; access_point_name?: string | null };
  done: boolean; tag: 'NEXT' | 'HERE' | null; last: boolean; onNavigate?: () => void;
}) {
  const { door, place, addr } = nameAndAddress(point);
  const copyText = [door, place, addr].filter(Boolean).join(', ');
  return (
    <View style={st.row}>
      <View style={st.rail}>
        <View style={[st.dot, { backgroundColor: color, opacity: done ? DIM : 1 }]} />
        {!last && <View style={st.line} />}
      </View>
      <View style={[st.content, last && { paddingBottom: 0 }, done && { opacity: DIM }]}>
        <View style={st.kindRow}>
          <Text style={[st.kind, { color }]}>{done ? `✓ ${kind}` : kind}</Text>
          {tag && <Text style={st.next}>{tag}</Text>}
        </View>
        {onNavigate && tag === 'NEXT' ? (
          <TouchableOpacity onPress={onNavigate} activeOpacity={0.7} accessibilityRole="button" accessibilityLabel={`Navigate to ${place}`}
                            hitSlop={{ top: 4, bottom: 4, left: 0, right: 0 }}>
            <Text style={[st.place, st.placeTap]} numberOfLines={2}>
              {door ? <Text style={{ color: GOLD }}>{door}, </Text> : null}
              {place}
            </Text>
          </TouchableOpacity>
        ) : (
          <Text style={st.place} numberOfLines={2}>
            {door ? <Text style={{ color: GOLD }}>{door}, </Text> : null}
            {place}
          </Text>
        )}
        <View style={st.addrRow}>
          <Text style={st.addr} numberOfLines={2}>{addr || ' '}</Text>
          <CopyBtn text={copyText} />
        </View>
      </View>
    </View>
  );
}

export default function TripRouteCard({ bookingRef, customerFirstName, tripTypeLabel, waypoints, stops, phase, onNavigate }: TripRouteCardProps) {
  const wps = Array.isArray(waypoints) ? waypoints.filter(Boolean) : [];
  const sts = Array.isArray(stops) ? stops.filter(Boolean) : [];

  const pickup = wps.find(w => w.type === 'pickup' || w.type === 'origin') ?? wps[0];
  let drop: RouteWaypoint | undefined = wps.length > 1
    ? ([...wps].reverse().find(w => w.type === 'destination') ?? wps[wps.length - 1])
    : undefined;
  if (drop === pickup) drop = undefined;             // never draw the same point twice
  const orderedStops = [...sts].sort((a, b) => a.sequence - b.sequence);

  const finished   = phase === 'finished';
  const inRide     = phase === 'driving' || phase === 'at_stop' || finished;
  const pickupDone = inRide;
  const firstOpenStop = orderedStops.find(s => !s.departure_at);
  const allStopsDone  = orderedStops.length > 0 && !firstOpenStop;

  const topLine = [bookingRef, `👤 ${customerFirstName || 'Passenger'}`, tripTypeLabel].filter(Boolean).join(' · ');

  return (
    <View style={st.card}>
      <Text style={st.top} numberOfLines={1}>{topLine}</Text>
      <View>
        {pickup && (
          <Leg kind="PICKUP" color="#5DCAA5" point={pickup} done={pickupDone} tag={!inRide && phase === 'on_the_way' ? 'NEXT' : null}
               last={!orderedStops.length && !drop} onNavigate={onNavigate} />
        )}
        {orderedStops.map((s, i) => {
          const isOpen = firstOpenStop === s;
          const here   = isOpen && phase === 'at_stop' && !!s.stop_confirmed_at;
          const tag: 'NEXT' | 'HERE' | null = !inRide || finished ? null : here ? 'HERE' : isOpen ? 'NEXT' : null;
          // Build 32 (AK, 15 Oct — address rule on every card): the stops table
          // carries only a cleaned place name and the address. The entrance
          // (access_point_name), the real place name and the full address live
          // on the matching booking waypoint (stop sequence N = waypoints[N],
          // same rule as my_trip_detail). Merge them so a stop reads
          // "Cinema Parking P5, Dubai Mall" / "Burj Khalifa - Downtown…".
          // Match by CONTENT first (same address, or same spot), then by index
          // (stop sequence N = waypoints[N]); a stop added or removed mid-ride can
          // shift the index, so the index alone is only the last resort.
          const norm = (v: any) => String(v ?? '').trim().toLowerCase();
          const stopWps = (Array.isArray(waypoints) ? waypoints : []).filter((w: any) => w && String(w.type ?? '') === 'stop');
          const byAddr  = stopWps.find((w: any) => norm(w.address) && (norm(w.address) === norm(s.address) || norm(w.address_full) === norm(s.address)));
          const bySpot  = (s as any).lat != null && (s as any).lng != null
            ? stopWps.find((w: any) => w.lat != null && w.lng != null && Math.abs(Number(w.lat) - Number((s as any).lat)) < 1e-4 && Math.abs(Number(w.lng) - Number((s as any).lng)) < 1e-4)
            : undefined;
          const raw = Array.isArray(waypoints) && typeof s.sequence === 'number' ? waypoints[s.sequence] : undefined;
          const byIdx = raw && String(raw.type ?? '') === 'stop' ? raw : undefined;
          // The single-waypoint shortcut only when the trip also has a single stop
          // (a stop added mid-ride must never borrow the booked stop's address).
          const wp = byAddr ?? bySpot ?? (stopWps.length === 1 && orderedStops.length === 1 ? stopWps[0] : byIdx);
          // Matched by address → the waypoint's text is the same place. Matched by
          // spot / index → keep the STOP's own address (it is what Maps gets).
          const addrText = byAddr ? (wp?.address || s.address) : s.address;
          const point: RouteWaypoint = {
            type: 'stop',
            address:           addrText,
            address_full:      byAddr ? (wp?.address_full || wp?.address || s.address) : s.address,
            place_name:        wp?.place_name || s.place_name || null,
            access_point_name: wp?.access_point_name || s.access_point_name || null,
          };
          return (
            <Leg
              key={`${s.sequence}-${i}`}
              kind={orderedStops.length > 1 ? `STOP ${i + 1}` : 'STOP'}
              color={Colors.warning}
              point={point}
              done={!!s.departure_at || finished}
              tag={tag}
              last={!drop && i === orderedStops.length - 1}
              onNavigate={onNavigate}
            />
          );
        })}
        {drop && (
          <Leg kind="DROP-OFF" color="#E07070" point={drop} done={finished}
               tag={inRide && !finished && (orderedStops.length === 0 || allStopsDone) ? 'NEXT' : null} last onNavigate={onNavigate} />
        )}
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  card: {
    backgroundColor: Colors.card,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 14,
    padding: 12,
  },
  top: {
    color: '#93A6A6',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    marginBottom: 8,
  },
  row:     { flexDirection: 'row', alignItems: 'stretch' },
  rail:    { width: 22, alignItems: 'center' },
  dot:     { width: 12, height: 12, borderRadius: 6, marginTop: 3 },
  line:    { width: 2, flex: 1, backgroundColor: '#26383D', borderRadius: 2, marginVertical: 3, minHeight: 12 },
  content: { flex: 1, paddingBottom: 12, paddingLeft: 4 },
  kindRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 2 },
  kind:    { fontSize: 10, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontWeight: '800', letterSpacing: 1 },
  next:    { backgroundColor: Colors.tealDeep, color: Colors.tealSoft, fontSize: 8, fontWeight: '800', letterSpacing: 0.5, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1, overflow: 'hidden' },
  place:   { color: Colors.surface, fontSize: 15, fontWeight: '800', lineHeight: 19 },
  placeTap:{ textDecorationLine: 'underline', textDecorationColor: Colors.teal },
  addrRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8, marginTop: 1 },
  addr:    { color: '#93A6A6', fontSize: 12, lineHeight: 16, flex: 1 },
  copy:    { width: 26, height: 26, borderRadius: 7, borderWidth: 1, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
});
