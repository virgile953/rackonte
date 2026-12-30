import type { Hono } from 'hono'
import { requireAdmin } from '../../auth/middleware.ts'
import type { AppEnv } from '../../auth/types.ts'
import { getServerBuildInfo } from '../../build-info.ts'
import type { AppDependencies } from '../../http/types.ts'

export function registerSystemRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const { services, config } = deps

  app.get('/api/v1/system/mode', (c) =>
    c.json({
      operatingMode: config.operatingMode,
      managementEnabled: config.managementEnabled,
      demoMode: config.demoMode,
      simulatorEnabled: config.simulatorEnabled,
      speedtestEnabled: config.speedtestEnabled,
      provisioningEnabled: config.provisioningEnabled,
      features: {
        telemetry: true,
        alerts: true,
        remoteOperations: config.managementEnabled,
        sshManagement: config.managementEnabled,
        provisioning: config.provisioningEnabled,
        agentUpdates: config.managementEnabled,
        speedtests: config.speedtestEnabled,
        syntheticMonitors: true,
        mcp: config.mcp.enabled,
      },
    }),
  )

  app.get('/api/v1/system/build-info', (c) => c.json(getServerBuildInfo()))

  app.get('/api/v1/audit', requireAdmin(), (c) =>
    c.json(
      services.audit.list(
        Math.min(Number(c.req.query('limit') ?? 100), 500),
        c.req.query('before') ? Number(c.req.query('before')) : undefined,
        c.req.query('action') ?? undefined,
      ),
    ),
  )

  app.get('/api/v1/system/storage', requireAdmin(), (c) =>
    c.json(services.retention.storageStats()),
  )

  // Dashboard WebSocket sessions are authenticated by the server upgrade path.
  app.get('/ws/dashboard', (c) =>
    c.json({ error: { code: 'upgrade_required', message: 'WebSocket upgrade required' } }, 426),
  )
}
