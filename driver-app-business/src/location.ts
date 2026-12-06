// GPS: every ~10 s while the app is open on shift; in the background only while a trip is going
// (the user follows the car on the tracking page, and the trip km come from these points).
import * as Location from 'expo-location'
import * as TaskManager from 'expo-task-manager'
import { Driver } from './api'

export const BG_TASK = 'gozy-business-trip-gps'

TaskManager.defineTask(BG_TASK, async ({ data, error }: any) => {
  if (error || !data?.locations?.length) return
  try {
    await Driver.location(data.locations.map((l: Location.LocationObject) => ({
      lat: l.coords.latitude, lng: l.coords.longitude, heading: l.coords.heading, speed: l.coords.speed, at: new Date(l.timestamp).toISOString() })))
  } catch { /* next batch */ }
})

let watch: Location.LocationSubscription | null = null

export async function startForegroundGps(): Promise<boolean> {
  const p = await Location.requestForegroundPermissionsAsync()
  if (p.status !== 'granted') return false
  if (watch) return true
  watch = await Location.watchPositionAsync({ accuracy: Location.Accuracy.High, timeInterval: 10_000, distanceInterval: 15 }, l => {
    Driver.location([{ lat: l.coords.latitude, lng: l.coords.longitude, heading: l.coords.heading, speed: l.coords.speed, at: new Date(l.timestamp).toISOString() }]).catch(() => {})
  })
  return true
}
export function stopForegroundGps() { watch?.remove(); watch = null }

/** While a trip is going: keep sending in the background (foreground service on Android). */
export async function setTripGps(on: boolean): Promise<void> {
  try {
    const running = await Location.hasStartedLocationUpdatesAsync(BG_TASK).catch(() => false)
    if (on && !running) {
      const bg = await Location.requestBackgroundPermissionsAsync()
      if (bg.status !== 'granted') return
      await Location.startLocationUpdatesAsync(BG_TASK, {
        accuracy: Location.Accuracy.High, timeInterval: 10_000, distanceInterval: 20, pausesUpdatesAutomatically: false,
        foregroundService: { notificationTitle: 'Gozy trip', notificationBody: 'Sharing the car location with the user during the trip.' },
      })
    } else if (!on && running) await Location.stopLocationUpdatesAsync(BG_TASK)
  } catch { /* GPS is best effort; the trip still works */ }
}
