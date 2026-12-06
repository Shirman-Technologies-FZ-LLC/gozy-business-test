// Local preview of the Business apps (portal, Command Center, driver API) without Redis / WhatsApp.
// DATABASE_URL=… WEB_ROOT=/path/to/web GOZY_ENV=test npx tsx scripts/dev-business.ts
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { registerAuthRoutes } from '../src/business/auth'
import { registerPortalPeopleRoutes } from '../src/business/portalPeople'
import { registerPortalDataRoutes } from '../src/business/portalData'
import { registerDriverRoutes } from '../src/business/driverApi'
import { registerOpsRoutes } from '../src/business/opsApi'
import { registerWebApps } from '../src/business/webApps'
const app = new Hono()
registerAuthRoutes(app); registerPortalPeopleRoutes(app); registerPortalDataRoutes(app); registerDriverRoutes(app); registerOpsRoutes(app); registerWebApps(app)
serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3100) }, () => console.log('dev business on', process.env.PORT ?? 3100))
