import { createConfig } from './config.ts'
import { createServices } from './context.ts'
import { initDatabase } from './database.ts'
import { createLogger } from './logger.ts'
import { ProvisioningWorker } from './services/provisioning.ts'

/**
 * Isolated privileged provisioner.
 *
 * This process is the only component allowed to execute SSH. It shares the
 * SQLite database with the web application but opens no network listener and
 * reads commands exclusively from validated provisioning jobs.
 */
const config = createConfig({}, { role: 'provisioner' })
const logger = createLogger(config.logLevel)

if (!config.managementEnabled) {
  logger.error('provisioner.disabled', {
    message:
      'Remote management is disabled. Set OPERATING_MODE=managed or OPERATING_MODE=provisioning before starting the provisioner',
  })
  process.exit(1)
}

if (config.demoMode) {
  logger.error('provisioner.demo_mode', {
    message: 'The privileged provisioner cannot run in demonstration mode',
  })
  process.exit(1)
}

const runtime = initDatabase(config, logger)
// Telemetry batches can hold the single SQLite writer briefly on slow disks.
// Queue job updates instead of failing them with "database is locked".
runtime.sqlite.exec('PRAGMA busy_timeout = 30000')
const services = createServices({
  config,
  db: runtime.db,
  sqlite: runtime.sqlite,
  logger,
  role: 'provisioner',
})
await services.releases.syncFromArtifacts()

const worker = new ProvisioningWorker(
  runtime.db,
  config,
  services.enrollment,
  services.provisioning,
  services.bus,
  logger,
)
worker.start()

logger.info('provisioner.started', {
  operatingMode: config.operatingMode,
  allowedHosts: config.provisioningAllowedHosts.length,
  tailscaleDiscovery: config.provisioningTailscaleDiscovery,
  keyDir: config.provisioningKeyDir,
})

let stopping = false
function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  logger.info('provisioner.shutting_down', { signal })
  worker.stop()
  try {
    runtime.close()
  } catch (error) {
    logger.error('provisioner.database_close_failed', { error: String(error) })
  }
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('uncaughtException', (error) => {
  logger.error('provisioner.uncaught_exception', { error: error.message, stack: error.stack })
})
process.on('unhandledRejection', (reason) => {
  logger.error('provisioner.unhandled_rejection', { error: String(reason) })
})
