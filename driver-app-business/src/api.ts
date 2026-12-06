// Gozy Business driver app — every call goes to the Gozy Business server (no database keys in the app).
import AsyncStorage from '@react-native-async-storage/async-storage'
import Constants from 'expo-constants'

export const API_URL: string = (process.env.EXPO_PUBLIC_API_URL || (Constants.expoConfig?.extra as any)?.apiUrl || 'https://business-api-test.gozy.ai').replace(/\/+$/, '')
const KEY = 'gozy_business_driver_session'

let token: string | null = null
let onOut: (() => void) | null = null
export const onLoggedOut = (f: () => void) => { onOut = f }

export async function loadToken(): Promise<string | null> { token = await AsyncStorage.getItem(KEY); return token }
export async function saveToken(t: string | null) { token = t; t ? await AsyncStorage.setItem(KEY, t) : await AsyncStorage.removeItem(KEY) }

export class ApiError extends Error {}

export async function call<T = any>(method: 'GET' | 'POST', path: string, body?: any): Promise<T> {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20_000)
  try {
    const r = await fetch(API_URL + path, { method, signal: ctl.signal, body: body ? JSON.stringify(body) : method === 'POST' ? '{}' : undefined,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } })
    const data: any = await r.json().catch(() => null)
    if (r.status === 401 && token) { await saveToken(null); onOut?.() }
    if (!r.ok) throw new ApiError(data?.error ?? `Something went wrong (${r.status}). Please try again.`)
    return data as T
  } catch (e: any) {
    if (e instanceof ApiError) throw e
    throw new ApiError(e?.name === 'AbortError' ? 'No answer from Gozy. Check the internet and try again.' : 'No internet. Please try again.')
  } finally { clearTimeout(t) }
}

export interface Place { address: string; lat: number | null; lng: number | null; place_name: string; sequence?: number; arrivedAt?: string | null; departedAt?: string | null }
export interface Trip {
  id: string; ref: string; status: string; phase: 'new' | 'acknowledged' | 'to_pickup' | 'at_pickup' | 'driving' | 'completed' | 'cancelled' | 'no_show'
  scheduledFor: string; user: { name: string; phone: string | null }; company: string; vehicleType: string | null; note: string | null; flightNo: string | null
  airportPickup: boolean; arrivedAt: string | null; pickup: Place | null; destination: Place | null; stops: Place[]; tokensUsed: number | null; km: number | null
}
export interface Me { id: string; name: string; phone: string; car: { id: string; plate: string; vehicle_type: string; make_model: string | null; color: string | null; started_at: string } | null }

export const Driver = {
  askCode: (login: string) => call<{ sent: boolean; testCode?: string }>('POST', '/api/auth/code', { kind: 'driver', login }),
  verify: (login: string, code: string) => call<{ token: string; name: string }>('POST', '/api/auth/verify', { kind: 'driver', login, code }),
  me: () => call<Me>('GET', '/api/driver/me'),
  startShift: (qr: string) => call('POST', '/api/driver/shift/start', { qr }),
  endShift: () => call('POST', '/api/driver/shift/end'),
  trips: () => call<Trip[]>('GET', '/api/driver/trips'),
  trip: (id: string) => call<Trip>('GET', `/api/driver/trips/${id}`),
  step: (id: string, action: string, sequence?: number) => call<{ trip: Trip }>('POST', `/api/driver/trips/${id}/${action}`, sequence ? { sequence } : {}),
  location: (points: Array<{ lat: number; lng: number; heading?: number | null; speed?: number | null; at: string }>) => call('POST', '/api/driver/location', { points }),
}
