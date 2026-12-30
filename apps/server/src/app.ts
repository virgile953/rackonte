import { Hono } from 'hono'
import type { Auth } from './auth/config.ts'
import { authContext, requireAuth } from './auth/middleware.ts'
import {
  csrfProtection,
  privateNetworkGate,
  requestContext,
  securityHeaders,
} from './auth/security.ts'
import type { AppEnv } from './auth/types.ts'
import type { AppConfig } from './config.ts'
import type { ServiceContainer } from './context.ts'
import { demoModeGuard } from './http/demo-mode.ts'
import { registerErrorHandler } from './http/errors.ts'
import { registerStaticRoutes } from './http/static-routes.ts'
import type { AppDependencies } from './http/types.ts'
import type { Logger } from './logger.ts'
import { registerAgentConfigurationRoutes } from './modules/agent-configuration/routes.ts'
import { registerAgentUpdateRoutes } from './modules/agent-updates/routes.ts'
import { registerAuthenticationRoutes } from './modules/authentication/routes.ts'
import { registerEnrollmentRoutes } from './modules/enrollment/routes.ts'
import { registerEnrollmentTokenRoutes } from './modules/enrollment/token-routes.ts'
import { registerHealthRoutes } from './modules/health/routes.ts'
import { registerIncidentRoutes } from './modules/incidents/routes.ts'
import { registerLatencyRoutes } from './modules/latency/routes.ts'
import { registerMachineManagementRoutes } from './modules/machines/management-routes.ts'
import { registerMachineRoutes } from './modules/machines/routes.ts'
import { registerMcpRoutes } from './modules/mcp/routes.ts'
import { registerMonitoringRoutes } from './modules/monitoring/routes.ts'
import { registerMonitorRoutes } from './modules/monitors/routes.ts'
import { registerNotificationRoutes } from './modules/notifications/routes.ts'
import { registerProvisioningRoutes } from './modules/provisioning/routes.ts'
import { registerQuotaRoutes } from './modules/quotas/routes.ts'
import { registerReleaseRoutes } from './modules/releases/routes.ts'
import { registerSettingsRoutes } from './modules/settings/routes.ts'
import { registerSoftwareUpdateRoutes } from './modules/software-updates/routes.ts'
import { registerSpeedtestRoutes } from './modules/speedtests/routes.ts'
import { registerSystemRoutes } from './modules/system/routes.ts'
import { RateLimiter } from './rate-limit.ts'
import { getSettings } from './settings.ts'

export { ApiError } from './http/errors.ts'
export { installScript } from './modules/enrollment/install-script.ts'

/**
 * Compose the dashboard API.
 *
 * Route modules are registered in a deliberate order:
 * 1. global middleware and public routes (health, authentication, enrollment);
 * 2. the authenticated API boundary;
 * 3. domain routes;
 * 4. the static dashboard fallback and the error handler.
 *
 * The public enrollment routes must stay above the authenticated boundary,
 * and `/api/v1/speedtest/servers/reorder` must stay inside its module before
 * the `:serverId` route.
 */
export function createApp(input: {
  config: AppConfig
  services: ServiceContainer
  auth: Auth
  logger: Logger
}) {
  const { config, services, auth, logger } = input
  const app = new Hono<AppEnv>()
  const deps: AppDependencies = {
    config,
    services,
    auth,
    logger,
    enrollmentLimiter: new RateLimiter(),
    downloadLimiter: new RateLimiter(),
    speedtestLimiter: new RateLimiter(),
  }

  app.use('*', requestContext(config, logger))
  app.use('*', securityHeaders(config))
  app.use('*', privateNetworkGate(config))
  app.use('/api/v1/*', csrfProtection(config))
  app.use(
    '/api/v1/*',
    authContext(auth, () => getSettings(services.db).authentication.twoFactorRequiredForAdmins),
  )

  registerHealthRoutes(app, deps)
  registerAuthenticationRoutes(app, deps)
  registerMcpRoutes(app, deps)
  registerEnrollmentRoutes(app, deps)

  app.use('/api/v1/*', requireAuth())
  app.use('/api/v1/*', demoModeGuard(config))

  registerMonitoringRoutes(app, deps)
  registerAgentConfigurationRoutes(app, deps)
  registerMachineRoutes(app, deps)
  registerMachineManagementRoutes(app, deps)
  registerIncidentRoutes(app, deps)
  registerNotificationRoutes(app, deps)
  registerMonitorRoutes(app, deps)
  registerQuotaRoutes(app, deps)
  registerReleaseRoutes(app, deps)
  registerSoftwareUpdateRoutes(app, deps)
  registerAgentUpdateRoutes(app, deps)
  registerEnrollmentTokenRoutes(app, deps)
  registerProvisioningRoutes(app, deps)
  registerLatencyRoutes(app, deps)
  registerSpeedtestRoutes(app, deps)
  registerSettingsRoutes(app, deps)
  registerSystemRoutes(app, deps)

  registerStaticRoutes(app, deps)
  registerErrorHandler(app, logger)

  return app
}

export async function getDashboardSession(auth: Auth, request: Request) {
  try {
    return await auth.api.getSession({ headers: request.headers })
  } catch {
    return null
  }
}
