import { ReactNode } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View, ViewStyle } from 'react-native'
import { C } from './theme'

export function Btn({ title, onPress, kind = 'primary', disabled, busy, style }: {
  title: string; onPress: () => void; kind?: 'primary' | 'secondary' | 'danger'; disabled?: boolean; busy?: boolean; style?: ViewStyle
}) {
  const bg = kind === 'primary' ? C.teal : kind === 'danger' ? 'transparent' : C.card2
  return (
    <Pressable onPress={onPress} disabled={disabled || busy}
      style={({ pressed }) => [s.btn, { backgroundColor: bg, borderColor: kind === 'danger' ? C.red : bg, opacity: disabled ? 0.45 : pressed ? 0.8 : 1 }, style]}>
      {busy ? <ActivityIndicator color="#fff" /> : <Text style={[s.btnText, { color: kind === 'danger' ? C.red : '#fff' }]}>{title}</Text>}
    </Pressable>
  )
}
export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) { return <View style={[s.card, style]}>{children}</View> }
export function Label({ children }: { children: ReactNode }) { return <Text style={s.label}>{children}</Text> }
export function Err({ text }: { text: string | null }) { return text ? <Text style={s.err}>{text}</Text> : null }

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.bg },
  pad: { padding: 16, gap: 12 },
  h1: { color: C.text, fontSize: 22, fontWeight: '700' },
  h2: { color: C.text, fontSize: 17, fontWeight: '600' },
  text: { color: C.text, fontSize: 15 },
  muted: { color: C.muted, fontSize: 14 },
  faint: { color: C.faint, fontSize: 12 },
  card: { backgroundColor: C.card, borderRadius: 14, padding: 14, gap: 6, borderWidth: 1, borderColor: C.line },
  btn: { borderRadius: 12, paddingVertical: 15, paddingHorizontal: 16, alignItems: 'center', borderWidth: 1 },
  btnText: { fontSize: 16, fontWeight: '700' },
  label: { color: C.faint, fontSize: 11, fontWeight: '700', letterSpacing: 0.8, textTransform: 'uppercase' },
  input: { backgroundColor: C.card2, color: C.text, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 13, fontSize: 17, borderWidth: 1, borderColor: C.line },
  err: { color: C.red, fontSize: 14 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
})
