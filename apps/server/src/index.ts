import { provisioningJobs } from '@monitoring/database'
import { serverConfig } from '@monitoring/protocol'
import { PROTOCOL_VERSION } from '@monitoring/shared'
import type { Server } from 'bun'
import { and, gt, gte } from 'drizzle-orm'
import { createApp, getDashboardSession } from './app.ts'
import { bootstrapAdministrator } from './auth/bootstrap.ts'
import { createAuth } from './auth/config.ts'
import { createConfig } from './config.ts'
import { createServices } from './context.ts'
import { initDatabase } from './database.ts'
import { createLogger } from './logger.ts'
import { handleAgentUpdateListenerRequest } from './modules/agent-updates/listener.ts'
import type { DashboardSocketData, SocketData } from './realtime.ts'
import { RealtimeHub } from './realtime.ts'
import { createSpeedtestTransferHandler } from './speedtest-transfer.ts'

const config = createConfig()
const logger = createLogger(config.logLevel)
const runtime = initDatabase(config, logger)
const services = createServices({ config, db: runtime.db, sqlite: runtime.sqlite, logger })
const auth = createAuth(config, runtime.db, logger)

await bootstrapAdministrator(config, runtime.db, logger)
await services.releases.syncFromArtifacts()

const hub = new RealtimeHub(
  runtime.db,
  services.machines,
  services.agentConfiguration,
  services.telemetry,
  services.incidents,
  services.provisioning,
  services.commands,
  services.latency,
  services.speedtests,
  services.bus,
  logger,
  services.agentUpdates,
)
services.commands.attach((machineId, message) => hub.sendToAgent(machineId, message))
services.agentConfiguration.setPublisher((machineId, snapshot) =>
  hub.sendToAgent(machineId, serverConfig({}, snapshot)),
)
const wsHandlers = hub.handlers()
const speedtestTransfer = createSpeedtestTransferHandler(services.speedtests, logger)
const app = createApp({ config, services, auth, logger })

function remoteAddressOf(server: Server<SocketData>, request: Request): string | null {
  return server.requestIP(request)?.address ?? null
}

function originAllowed(request: Request): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return false
  return config.trustedOrigins.includes(origin) || origin === config.appUrl
}

const appServer = Bun.serve<SocketData>({
  hostname: config.appHost,
  port: config.appPort,
  maxRequestBodySize: 4 * 1024 * 1024,
  websocket: wsHandlers,
  async fetch(request, server) {
    const url = new URL(request.url)
    if (url.pathname === '/ws/dashboard') {
      if (!originAllowed(request)) {
        return new Response('Origin not allowed', { status: 403 })
      }
      const session = await getDashboardSession(auth, request)
      if (!session) return new Response('Authentication required', { status: 401 })
      const data: DashboardSocketData = {
        kind: 'dashboard',
        userId: session.user.id,
        sessionId: session.session.id,
        role: session.user.role ?? 'viewer',
        subscriptions: null,
        connectedAt: Date.now(),
        windowStart: Date.now(),
        windowCount: 0,
      }
      if (server.upgrade(request, { data })) return undefined
      return new Response('WebSocket upgrade failed', { status: 400 })
    }
    return app.fetch(request, { remoteAddress: remoteAddressOf(server, request) })
  },
  error(error) {
    logger.error('http.server_error', { error: error.message, stack: error.stack })
    return new Response('Internal server error', { status: 500 })
  },
})

const agentServer = Bun.serve<SocketData>({
  hostname: config.agentHost,
  port: config.agentPort,
  // Enrollment bodies are small. The only large body accepted on this listener
  // is the ticket-gated speedtest upload, capped by the agent and the handler.
  maxRequestBodySize: Math.max(64 * 1024, config.speedtestMaxUploadBytes + 1024 * 1024),
  websocket: {
    ...wsHandlers,
    maxPayloadLength: 1024 * 1024,
    idleTimeout: 120,
    perMessageDeflate: false,
  },
  fetch(request, server) {
    const url = new URL(request.url)
    if (
      config.demoMode &&
      (url.pathname.startsWith('/speedtest/') || url.pathname === '/ws/agent')
    ) {
      return Response.json(
        {
          error: {
            code: 'demo_mode',
            message:
              'This action is disabled in demonstration mode because it could contact real infrastructure.',
          },
        },
        { status: 403 },
      )
    }
    if (url.pathname.startsWith('/speedtest/')) {
      return speedtestTransfer(request)
    }
    if (url.pathname === '/api/v1/health' || url.pathname === '/health') {
      return Response.json({
        status: 'ok',
        role: 'agent-ingress',
        protocolVersion: PROTOCOL_VERSION,
      })
    }
    // Enrollment shares the agent ingress host so agents only need one public
    // URL. The route is token-gated and rate-limited by the application.
    if (url.pathname === '/api/v1/agents/enroll') {
      return app.fetch(request, { remoteAddress: remoteAddressOf(server, request) })
    }
    // Public installer/download entry points are served on the agent ingress
    // too so split app/agent origins work out of the box. Only exact GET paths
    // are forwarded; all middleware, token checks and rate limits stay in app.
    if (
      request.method === 'GET' &&
      (url.pathname === '/install.ps1' ||
        url.pathname === '/install.sh' ||
        url.pathname === '/api/v1/agents/download' ||
        url.pathname === '/api/v1/agents/release-manifest')
    ) {
      return app.fetch(request, { remoteAddress: remoteAddressOf(server, request) })
    }
    if (url.pathname.startsWith('/api/v1/agent-updates/')) {
      return handleAgentUpdateListenerRequest(request, url, { config, services, logger })
    }
    if (url.pathname !== '/ws/agent') {
      return new Response('Not found', { status: 404 })
    }
    const authorization = request.headers.get('authorization') ?? ''
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
    const credential = token ? services.enrollment.authenticate(token) : null
    if (!credential) {
      return new Response('Unauthorized', { status: 401 })
    }
    const data: SocketData = {
      kind: 'agent',
      machineId: credential.machineId,
      credentialId: credential.credentialId,
      connectedAt: Date.now(),
      announced: false,
      capabilities: [],
      bootId: null,
      sessionId: null,
      lastSeq: 0,
      windowStart: Date.now(),
      windowCount: 0,
      lastPersistedAt: 0,
      shutdown: false,
    }
    if (server.upgrade(request, { data })) {
      logger.info('agent.upgrade_accepted', {
        machineId: credential.machineId,
        remoteAddress: remoteAddressOf(server, request),
      })
      return undefined
    }
    return new Response('WebSocket upgrade failed', { status: 400 })
  },
  error(error) {
    logger.error('agent.server_error', { error: error.message, stack: error.stack })
    return new Response('Internal server error', { status: 500 })
  },
})

// Background workers. The privileged SSH provisioner is intentionally a
// separate process and is not started here.
services.availability.start()
services.aggregation.start()
services.retention.start()
services.alerts.start()
services.notifications.start()
services.monitors.start()
services.commands.start()
services.agentConfiguration.start()
services.softwareUpdates.start()
services.agentUpdates.start()
services.latency.start()
services.speedtests.startWorker()
services.backups.start()
services.notifications.recoverInterrupted()
services.rollouts.reconcileTerminal()
void services.alerts.evaluate()

// Provisioning jobs execute in another process, so their progress is mirrored
// into the dashboard using a small poll on updated_at.
let lastProvisioningPoll = Date.now() - 10_000
const provisioningPoll = setInterval(() => {
  const since = lastProvisioningPoll
  lastProvisioningPoll = Date.now()
  try {
    const rows = runtime.db
      .select({ id: provisioningJobs.id })
      .from(provisioningJobs)
      .where(and(gte(provisioningJobs.updatedAt, since), gt(provisioningJobs.updatedAt, 0)))
      .limit(50)
      .all()
    for (const row of rows) services.bus.emit('provisioning.changed', { jobId: row.id })
    services.rollouts.reconcileTerminal()
  } catch (error) {
    logger.warn('provisioning.poll_failed', { error: String(error) })
  }
}, 3_000)
provisioningPoll.unref?.()
let provisioningDiscoveryPoll: ReturnType<typeof setInterval> | null = null
if (config.provisioningTailscaleDiscovery && !config.demoMode) {
  void services.provisioning.refreshDiscoveredHosts(true)
  provisioningDiscoveryPoll = setInterval(
    () => void services.provisioning.refreshDiscoveredHosts(),
    15_000,
  )
  provisioningDiscoveryPoll.unref?.()
}
const sessionRevalidation = setInterval(() => hub.revalidateDashboardSessions(), 5_000)
sessionRevalidation.unref?.()

logger.info('server.started', {
  environment: config.env,
  appUrl: config.appUrl,
  app: `http://${config.appHost}:${config.appPort}`,
  agent: `http://${config.agentHost}:${config.agentPort}`,
  operatingMode: config.operatingMode,
  managementEnabled: config.managementEnabled,
  provisioningEnabled: config.provisioningEnabled,
  protocolVersion: PROTOCOL_VERSION,
})

let shuttingDown = false
async function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  logger.info('server.shutting_down', { signal })
  clearInterval(provisioningPoll)
  if (provisioningDiscoveryPoll) clearInterval(provisioningDiscoveryPoll)
  clearInterval(sessionRevalidation)
  services.availability.stop()
  services.aggregation.stop()
  services.retention.stop()
  services.alerts.stop()
  services.notifications.stop()
  services.monitors.stop()
  services.commands.stop()
  services.agentConfiguration.stop()
  services.softwareUpdates.stop()
  services.agentUpdates.stop()
  services.latency.stop()
  services.speedtests.stopWorker()
  services.backups.stop()
  hub.stop()
  appServer.stop(true)
  agentServer.stop(true)
  try {
    runtime.close()
  } catch (error) {
    logger.error('database.close_failed', { error: String(error) })
  }
  logger.info('server.stopped')
  process.exit(0)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('uncaughtException', (error) => {
  logger.error('process.uncaught_exception', { error: error.message, stack: error.stack })
})
process.on('unhandledRejection', (reason) => {
  logger.error('process.unhandled_rejection', { error: String(reason) })
})
