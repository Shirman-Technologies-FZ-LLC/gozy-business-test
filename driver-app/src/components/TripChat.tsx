// TripChat — driver ↔ passenger messages via Gozy WhatsApp (Build 25 / Build 24).
//
//  useTripChat()  polls my_trip_messages() while the chat is open, sends via
//                 send_trip_message(), uploads photos to bucket trip-photos/<booking>/.
//  <ChatBox>      small box on the trip page: DISPLAY ONLY (last messages) + ✎ Write
//                 + ⤢ zoom with unread badge. Grey when the chat is closed.
//  <ChatSheet>    full-screen chat: messages, photos, 4 quick messages (1 tap sends),
//                 📷, typing, ⤡ back.
//
// Rules: driver is always "🚗 Me"; customer = first name only; no phone numbers.
// Server decides if the chat is open (returns no rows when closed) — the app only draws.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, FlatList, Image, KeyboardAvoidingView, Modal, Platform,
  StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { supabase } from '../lib/supabase';
import { Colors } from '../theme/tokens';

export interface ChatMsg {
  id: string;
  sender: 'driver' | 'customer' | 'note';   // note = local, driver-only (e.g. "I've arrived")
  body: string | null;
  photo_path: string | null;
  created_at: string;
}

// Build 33 (AK, 15 Oct): 4 quick messages, 1 tap sends.
export const QUICK_MESSAGES = [
  'Ok boss)',
  'Traffic, 5-10 mins more pls',
  'Which entrance pls?',
  'Pls send photo of your location',
];

// Chat box B (Build 25b): fixed height = header 28 + 2 lines 34 + padding 16 + 6
export const CHAT_BOX_H = 84;
const BUCKET = 'trip-photos';

// A picked photo: base64 when the picker gave it (preferred — works on every Android),
// else the file uri (fallback). `onSend` accepts either.
export type PhotoIn = { base64?: string | null; uri?: string | null } | string | null | undefined;
function assetPhoto(a: { base64?: string | null; uri: string }): PhotoIn {
  return { base64: a.base64 ?? null, uri: a.uri };
}
const B64_LUT: Uint8Array = (() => {
  const t = new Uint8Array(256).fill(255);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) t[chars.charCodeAt(i)] = i;
  t['-'.charCodeAt(0)] = 62; t['_'.charCodeAt(0)] = 63;   // url-safe variants, just in case
  return t;
})();
export function b64ToBytes(b64: string): Uint8Array {   // Build 32: shared with the vehicle-issue upload
  // Fast base64 → bytes with a lookup table (a camera photo is 1–3 MB of base64;
  // a per-char indexOf would freeze the UI). Ignores whitespace/line breaks.
  const n = b64.length;
  let pad = 0;
  if (n >= 1 && b64.charCodeAt(n - 1) === 61) pad++;
  if (n >= 2 && b64.charCodeAt(n - 2) === 61) pad++;
  let valid = 0;
  for (let i = 0; i < n; i++) if (B64_LUT[b64.charCodeAt(i) & 255] !== 255) valid++;
  const out = new Uint8Array(Math.floor((valid * 3) / 4));
  let acc = 0, bits = 0, o = 0;
  for (let i = 0; i < n; i++) {
    const v = B64_LUT[b64.charCodeAt(i) & 255];
    if (v === 255) continue;
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; if (o < out.length) out[o++] = (acc >> bits) & 255; }
  }
  void pad;
  return o === out.length ? out : out.subarray(0, o);
}
const POLL_MS = 5000;

// ─────────────────────────────────────────────────────────────────────────────
// Data hook
// ─────────────────────────────────────────────────────────────────────────────
export function useTripChat(opts: {
  bookingId: string | null | undefined;
  getDriverId: () => Promise<string | null>;
  enabled: boolean;                 // chat window open per app state (server re-checks)
  localNotes?: ChatMsg[];           // e.g. arrived note, merged in time order
}) {
  const { bookingId, getDriverId, enabled, localNotes } = opts;
  const [serverMsgs, setServerMsgs] = useState<ChatMsg[]>([]);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [seenCount, setSeenCount] = useState(0);     // customer msgs seen in the big chat
  useEffect(() => { setSeenCount(0); }, [bookingId]);
  const signedCache = useRef<Map<string, string>>(new Map());
  const aliveRef = useRef(true);

  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);

  const fetchMsgs = useCallback(async () => {
    if (!bookingId || !enabled) return;
    const driverId = await getDriverId();
    if (!driverId) return;
    const { data, error } = await supabase.rpc('my_trip_messages', { p_booking_id: bookingId, p_driver_id: driverId });
    if (!aliveRef.current) return;
    if (error) {
      if ((error as any)?.code === '42501') { try { await supabase.auth.signOut(); } catch (_) {} }  // forbidden → re-login, like callAction
      return;                                            // else keep what we have; next poll retries
    }
    const rows: any[] = Array.isArray(data) ? data : [];
    setServerMsgs(rows.map(r => ({
      id: String(r.id), sender: r.sender === 'driver' ? 'driver' : 'customer',
      body: r.body ?? null, photo_path: r.photo_path ?? null, created_at: r.created_at,
    })));
  }, [bookingId, enabled, getDriverId]);

  useEffect(() => {
    if (!enabled) { setServerMsgs([]); return; }
    fetchMsgs();
    const iv = setInterval(fetchMsgs, POLL_MS);
    return () => clearInterval(iv);
  }, [enabled, fetchMsgs]);

  const messages = useMemo(() => {
    const all = [...serverMsgs, ...(localNotes ?? [])];
    all.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    return all;
  }, [serverMsgs, localNotes]);

  const customerCount = useMemo(() => serverMsgs.filter(m => m.sender === 'customer').length, [serverMsgs]);
  const unread = Math.max(0, customerCount - seenCount);
  const markSeen = useCallback(() => setSeenCount(customerCount), [customerCount]);

  const lastPhotoError = useRef<string | null>(null);
  const signedUrl = useCallback(async (path: string): Promise<string | null> => {
    const hit = signedCache.current.get(path);
    if (hit) return hit;
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, 3600);
    if (error || !data?.signedUrl) return null;
    signedCache.current.set(path, data.signedUrl);
    return data.signedUrl;
  }, []);

  const send = useCallback(async (text: string | null, photo?: PhotoIn): Promise<'sent' | string> => {
    if (!bookingId) return 'bad_trip';
    if (sendingRef.current) return 'busy';             // double-tap guard (sync)
    sendingRef.current = true;
    setSending(true);
    try {
      const driverId = await getDriverId();
      if (!driverId) return 'forbidden';
      let photoPath: string | null = null;
      if (photo) {
        // Turn the picked photo into raw bytes. base64 from the picker is the reliable
        // path on Android (fetch(file://)→blob fails on many devices and uploads 0 bytes).
        let bytes: Uint8Array | ArrayBuffer | null = null;
        const b64 = typeof photo === 'object' ? photo.base64 : null;
        const uri = typeof photo === 'string' ? photo : photo.uri ?? null;
        if (b64 && b64.length > 0) {
          bytes = b64ToBytes(b64);
        } else if (uri) {
          const res = await fetch(uri);
          bytes = await res.arrayBuffer();
        }
        const size = bytes ? (bytes as any).byteLength ?? (bytes as any).length ?? 0 : 0;
        if (!bytes || size < 100) { lastPhotoError.current = 'empty file'; return 'photo_failed'; }
        photoPath = `${bookingId}/${Date.now()}.jpg`;
        const { error: upErr } = await supabase.storage.from(BUCKET).upload(photoPath, bytes as any, {
          contentType: 'image/jpeg', upsert: false,
        });
        if (upErr) {
          const m = String((upErr as any)?.message ?? upErr).toLowerCase();
          lastPhotoError.current = String((upErr as any)?.message ?? upErr);
          // RLS denies the upload once the window closed → say so, not "photo failed"
          return m.includes('policy') || m.includes('row-level') || m.includes('403') || m.includes('unauthorized') ? 'chat_closed' : 'photo_failed';
        }
      }
      const { data, error } = await supabase.rpc('send_trip_message', {
        p_booking_id: bookingId, p_driver_id: driverId,
        p_text: text && text.trim() ? text.trim() : null, p_photo_path: photoPath,
      });
      if (error) return 'failed';
      const r = (typeof data === 'string' ? data : Array.isArray(data) ? data[0] : data) ?? 'failed';
      if (r === 'forbidden') { try { await supabase.auth.signOut(); } catch (_) {} }
      if (r === 'sent') await fetchMsgs();
      return r;
    } catch (e) {
      lastPhotoError.current = String((e as any)?.message ?? e);
      return photo ? 'photo_failed' : 'failed';
    } finally {
      sendingRef.current = false;
      if (aliveRef.current) setSending(false);
    }
  }, [bookingId, getDriverId, fetchMsgs]);

  return { messages, unread, markSeen, send, sending, signedUrl, open: enabled, refresh: fetchMsgs, lastPhotoError: () => lastPhotoError.current };
}

// ─────────────────────────────────────────────────────────────────────────────
// Message bubble (shared by box + sheet)
// ─────────────────────────────────────────────────────────────────────────────
function Bubble({ m, signedUrl, small }: { m: ChatMsg; signedUrl: (p: string) => Promise<string | null>; small?: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    if (m.photo_path) signedUrl(m.photo_path).then(u => { if (on) setUrl(u); });
    return () => { on = false; };
  }, [m.photo_path, signedUrl]);

  const mine = m.sender !== 'customer';
  const note = m.sender === 'note';
  // Build 32 (AK, 15 Oct): tap a photo → full screen (the customer's photo of the
  // door / gate must be readable). Tap anywhere on the dark screen to close.
  const [full, setFull] = useState(false);
  return (
    <View style={[st.bubble, mine ? st.mine : st.theirs, note && st.note, small && st.bubbleSmall]}>
      {m.photo_path ? (
        url ? (
          <>
            <TouchableOpacity activeOpacity={0.9} onPress={() => setFull(true)} accessibilityRole="imagebutton" accessibilityLabel="Open photo">
              <Image source={{ uri: url }} style={[st.photo, small && st.photoSmall]} resizeMode="cover" />
            </TouchableOpacity>
            <Modal visible={full} transparent animationType="fade" onRequestClose={() => setFull(false)}>
              <TouchableOpacity style={st.fullWrap} activeOpacity={1} onPress={() => setFull(false)}>
                <Image source={{ uri: url }} style={st.fullImg} resizeMode="contain" />
                <Text style={st.fullHint}>Tap to close</Text>
              </TouchableOpacity>
            </Modal>
          </>
        ) : <View style={[st.photo, small && st.photoSmall, st.photoLoading]}><ActivityIndicator color={Colors.tealSoft} /></View>
      ) : null}
      {m.body ? (
        <Text style={[st.bubbleTxt, mine && { color: '#FFFFFF' }, note && { color: Colors.tealSoft }, small && { fontSize: 12 }]}>
          {mine ? `🚗 Me: ${m.body}` : m.body}
        </Text>
      ) : null}
    </View>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Small box — display only
// ─────────────────────────────────────────────────────────────────────────────
export function ChatBox({ name, open, closedText, messages, unread, signedUrl, onOpen }: {
  name: string;
  open: boolean;
  closedText: string;             // "Chat opens after Go to pickup" / "Passenger is in the car" / …
  messages: ChatMsg[];
  unread: number;
  signedUrl: (p: string) => Promise<string | null>;
  onOpen: () => void;
}) {
  // Build 25b "chat box B": FIXED height so the page never scrolls. Header row holds
  // ✎ Write + ⤢ (with unread badge); body shows the last 2 messages as one line each.
  // Tapping anywhere on the box opens the big chat (same ChatSheet as before).
  const last = messages.slice(-2);
  const line = (m: ChatMsg) => {
    const mine = m.sender !== 'customer';
    const body = m.photo_path ? (m.body ? `📷 ${m.body}` : '📷 Photo') : (m.body ?? '');
    return (
      <Text key={m.id} style={[st.pvLine, mine ? st.pvMine : st.pvTheirs]} numberOfLines={1} allowFontScaling={false}>
        {mine ? `🚗 Me: ${body}` : body}
      </Text>
    );
  };
  void signedUrl; // photos are shown in the big chat; the small box shows "📷 Photo"
  return (
    <TouchableOpacity
      style={[st.box, !open && { opacity: 0.75 }]}
      onPress={open ? onOpen : undefined}
      activeOpacity={open ? 0.85 : 1}
      disabled={!open}
      accessibilityRole={open ? 'button' : undefined}
      accessibilityLabel={open ? `Open chat with ${name}` : `Chat closed. ${closedText}`}
    >
      <View style={st.boxHead}>
        <Text style={st.boxName} numberOfLines={1}>💬 {name}</Text>
        {open ? (
          <View style={st.headRight}>
            <TouchableOpacity style={st.write} onPress={onOpen} disabled={!open} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }} accessibilityRole="button" accessibilityLabel="Write a message">
              <Text style={st.writeTxt}>✎ Write</Text>
            </TouchableOpacity>
            <TouchableOpacity style={st.zoom} onPress={onOpen} disabled={!open} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} accessibilityRole="button" accessibilityLabel="Open chat">
              <Text style={st.zoomTxt}>⤢</Text>
              {unread > 0 && <View style={st.badge}><Text style={st.badgeTxt}>{unread > 9 ? '9+' : unread}</Text></View>}
            </TouchableOpacity>
          </View>
        ) : <Text style={st.boxVia}>chat closed</Text>}
      </View>

      <View style={st.boxBody}>
        {!open ? (
          <Text style={st.emptyTxt} numberOfLines={2} allowFontScaling={false}>{closedText}</Text>
        ) : last.length === 0 ? (
          <Text style={st.emptyTxt} numberOfLines={2} allowFontScaling={false}>No messages yet. The passenger's messages appear here.</Text>
        ) : (
          last.map(line)
        )}
      </View>
    </TouchableOpacity>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Full-screen chat
// ─────────────────────────────────────────────────────────────────────────────
export function ChatSheet({ visible, name, messages, sending, signedUrl, onSend, onClose, bottomInset = 0, topInset = 0, photoError }: {
  visible: boolean;
  name: string;
  messages: ChatMsg[];
  sending: boolean;
  signedUrl: (p: string) => Promise<string | null>;
  onSend: (text: string | null, photo?: PhotoIn) => Promise<string>;
  onClose: () => void;
  bottomInset?: number;
  topInset?: number;
  photoError?: () => string | null;
}) {
  const [text, setText] = useState('');
  const listRef = useRef<FlatList<ChatMsg>>(null);

  useEffect(() => {
    if (visible && messages.length) setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50);
  }, [visible, messages.length]);

  const report = (r: string) => {
    if (r === 'sent' || r === 'busy') return;
    const photoErr = r === 'photo_failed' ? (photoError?.() ?? null)?.slice(0, 120) : null;
    const msg = r === 'chat_closed' ? 'The chat is closed for this trip.'
              : r === 'photo_failed' ? `The photo could not be uploaded. Please try again.${photoErr ? `\n\n(${photoErr})` : ''}`
              : r === 'too_long' ? 'Message is too long (max 500 characters).'
              : 'Please try again.';
    Alert.alert('Not sent', msg);
  };

  const sendText = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setText('');
    const r = await onSend(t, null);
    if (r !== 'sent') { setText(t); report(r); }
  };

  const sendQuick = async (q: string) => { if (sending) return; report(await onSend(q, null)); };

  const pickPhoto = () => {
    if (sending) return;
    Alert.alert('Send a photo', '', [
      { text: 'Take photo', onPress: async () => {
          const { status } = await ImagePicker.requestCameraPermissionsAsync();
          if (status !== 'granted') { Alert.alert('Camera', 'Please allow camera access in Settings.'); return; }
          const res = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.5, base64: true, exif: false });
          if (!res.canceled && res.assets?.[0]) report(await onSend(null, assetPhoto(res.assets[0])));
        } },
      { text: 'Choose from gallery', onPress: async () => {
          const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.5, base64: true, exif: false });
          if (!res.canceled && res.assets?.[0]) report(await onSend(null, assetPhoto(res.assets[0])));
        } },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  return (
    // Build 33 (AK, 15 Oct): the keyboard used to cover the composer on Android.
    // Cause: SDK 54 Android is edge-to-edge, so a Modal's window never resizes for
    // the keyboard (adjustResize has no effect) and keyboard-avoiding was iOS-only.
    // Now 'padding' on both platforms: the view moves itself above the keyboard.
    // (`statusBarTranslucent` dropped: edge-to-edge makes it implicit anyway.)
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={st.full} behavior="padding" keyboardVerticalOffset={0}>
        <View style={[st.fullHead, { paddingTop: Math.max(topInset, Platform.OS === 'ios' ? 20 : 12) + 8 }]}>
          <Text style={st.fullName}>💬 {name}</Text>
          <Text style={st.fullVia}>via Gozy WhatsApp</Text>
          <TouchableOpacity style={st.zoom} onPress={onClose} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} accessibilityRole="button" accessibilityLabel="Back to trip">
            <Text style={st.zoomTxt}>⤡</Text>
          </TouchableOpacity>
        </View>

        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={m => m.id}
          renderItem={({ item }) => <Bubble m={item} signedUrl={signedUrl} />}
          contentContainerStyle={st.list}
          ListEmptyComponent={<View style={st.empty}><Text style={st.emptyTxt}>No messages yet.</Text></View>}
          keyboardShouldPersistTaps="handled"
        />

        <View style={[st.composer, { paddingBottom: Math.max(bottomInset, 10) + 4 }]}>
          <Text style={st.quickLbl}>QUICK MESSAGES · 1 TAP SENDS</Text>
          <View style={st.quickGrid}>
            {QUICK_MESSAGES.map(q => (
              <TouchableOpacity key={q} style={[st.quick, sending && { opacity: 0.5 }]} onPress={() => sendQuick(q)} disabled={sending} activeOpacity={0.8}>
                <Text style={st.quickTxt}>{q}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={st.inputRow}>
            <TouchableOpacity style={st.round} onPress={pickPhoto} disabled={sending} accessibilityRole="button" accessibilityLabel="Send a photo">
              <Text style={{ fontSize: 18 }}>📷</Text>
            </TouchableOpacity>
            <TextInput
              style={st.input}
              placeholder="Type a message…"
              placeholderTextColor={Colors.muted}
              value={text}
              onChangeText={setText}
              maxLength={500}
              multiline
              editable={!sending}
            />
            <TouchableOpacity style={[st.round, st.send, (!text.trim() || sending) && { opacity: 0.4 }]} onPress={sendText} disabled={!text.trim() || sending} accessibilityRole="button" accessibilityLabel="Send">
              {sending ? <ActivityIndicator color="#fff" /> : <Text style={{ color: '#fff', fontSize: 16, fontWeight: '800' }}>➤</Text>}
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const st = StyleSheet.create({
  // box
  box:       { height: CHAT_BOX_H, backgroundColor: Colors.card, borderWidth: 1, borderColor: Colors.border, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 8, marginBottom: 10, overflow: 'hidden' },
  headRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  pvLine:    { fontSize: 12, lineHeight: 17 },
  pvMine:    { color: Colors.tealSoft },
  pvTheirs:  { color: Colors.surface },
  boxHead:   { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', height: 28, gap: 8 },
  boxName:   { color: Colors.surface, fontSize: 12, fontWeight: '800', flexShrink: 1 },
  boxVia:    { color: '#93A6A6', fontSize: 10 },
  boxBody:   { flex: 1, minHeight: 0, overflow: 'hidden', paddingTop: 4, justifyContent: 'flex-end' },
  write:     { borderWidth: 1.5, borderColor: Colors.teal, borderRadius: 14, paddingVertical: 3, paddingHorizontal: 10, alignItems: 'center' },
  writeTxt:  { color: Colors.tealSoft, fontSize: 12, fontWeight: '800' },
  zoom:      { width: 28, height: 28, borderRadius: 8, backgroundColor: Colors.tealDeep, borderWidth: 1, borderColor: Colors.teal, alignItems: 'center', justifyContent: 'center' },
  zoomTxt:   { color: Colors.tealSoft, fontSize: 14, fontWeight: '800' },
  badge:     { position: 'absolute', top: -7, right: -7, minWidth: 18, height: 18, borderRadius: 9, backgroundColor: '#E04848', borderWidth: 2, borderColor: Colors.ink, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 3 },
  badgeTxt:  { color: '#fff', fontSize: 9, fontWeight: '800' },
  empty:     { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 8 },
  emptyTxt:  { color: Colors.muted, fontSize: 12, lineHeight: 17 },
  // bubbles
  bubble:      { maxWidth: '82%', borderRadius: 12, paddingVertical: 7, paddingHorizontal: 10, marginBottom: 6 },
  bubbleSmall: { paddingVertical: 5, paddingHorizontal: 8, marginBottom: 4 },
  theirs:      { alignSelf: 'flex-start', backgroundColor: '#1D3439' },
  mine:        { alignSelf: 'flex-end', backgroundColor: Colors.teal },
  note:        { backgroundColor: Colors.tealDeep, borderWidth: 1, borderColor: Colors.teal, borderStyle: 'dashed' },
  bubbleTxt:   { color: Colors.surface, fontSize: 14, lineHeight: 19 },
  photo:       { width: 200, height: 150, borderRadius: 8, marginBottom: 4, backgroundColor: '#0F2024' },
  photoSmall:  { width: 120, height: 80 },
  photoLoading:{ alignItems: 'center', justifyContent: 'center' },
  fullWrap:    { flex: 1, backgroundColor: 'rgba(0,0,0,0.96)', alignItems: 'center', justifyContent: 'center' },   // Build 32
  fullImg:     { width: '100%', height: '85%' },
  fullHint:    { color: '#9FB3B3', fontSize: 13, marginTop: 10 },
  // full
  full:      { flex: 1, backgroundColor: Colors.ink },
  fullHead:  { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: Colors.border },
  fullName:  { color: Colors.surface, fontSize: 16, fontWeight: '800' },
  fullVia:   { color: '#93A6A6', fontSize: 11, flex: 1 },
  list:      { padding: 12, flexGrow: 1, justifyContent: 'flex-end' },
  composer:  { borderTopWidth: 1, borderTopColor: Colors.border, paddingHorizontal: 12, paddingTop: 8, backgroundColor: '#0C1A1D' },
  quickLbl:  { color: '#93A6A6', fontSize: 9, fontWeight: '800', letterSpacing: 1, marginBottom: 6 },
  quickGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 8 },
  quick:     { width: '48.5%', backgroundColor: Colors.tealDeep, borderWidth: 1.5, borderColor: Colors.teal, borderRadius: 12, paddingVertical: 12, paddingHorizontal: 8, alignItems: 'center' },
  quickTxt:  { color: Colors.surface, fontSize: 13, fontWeight: '800', textAlign: 'center' },
  inputRow:  { flexDirection: 'row', alignItems: 'flex-end', gap: 6 },
  round:     { width: 40, height: 40, borderRadius: 20, backgroundColor: Colors.tealDeep, alignItems: 'center', justifyContent: 'center' },
  send:      { backgroundColor: Colors.teal },
  input:     { flex: 1, minHeight: 40, maxHeight: 110, backgroundColor: Colors.card, borderWidth: 1, borderColor: Colors.border, borderRadius: 20, paddingHorizontal: 14, paddingVertical: 9, color: Colors.surface, fontSize: 14 },
});
