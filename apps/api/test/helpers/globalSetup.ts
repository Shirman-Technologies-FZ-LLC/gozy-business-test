// One fresh Business test database (all migrations + TEST data) and one fake WhatsApp for the whole run.
import { freshDatabase } from './db'
import { startFakeWhatsApp } from './fakeWhatsApp'

export default async function setup() {
  const url = await freshDatabase('gozy_test', { testdata: true })
  process.env.DATABASE_URL = url
  process.env.TEST_DATABASE_URL = url
  const port = 5600 + Math.floor(Math.random() * 300)
  const srv = await startFakeWhatsApp(port)
  process.env.DIALOG360_BASE_URL = `http://localhost:${port}`
  process.env.DIALOG360_API_KEY = 'test'
  process.env.GOZY_ENV = 'test'
  process.env.TRACE_OFF = '1'
  process.env.TZ = 'UTC'
  process.env.BUSINESS_TICK = 'off'
  process.env.BUSINESS_GPS_KM = 'off'
  return async () => { srv.close() }
}
