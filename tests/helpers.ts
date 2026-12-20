import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AppConfig } from '../apps/server/src/config.ts'
import { createConfig } from '../apps/server/src/config.ts'
import { createServices, type ServiceContainer } from '../apps/server/src/context.ts'
import type { DatabaseRuntime } from '../apps/server/src/database.ts'
import { initDatabase } from '../apps/server/src/database.ts'
import { createLogger } from '../apps/server/src/logger.ts'

export interface TestContext {
  dir: string
  runtime: DatabaseRuntime
  services: ServiceContainer
  close: () => void
}

export function createTestContext(overrides: Partial<AppConfig> = {}): TestContext {
  const dir = mkdtempSync(path.join(tmpdir(), 'monitoring-test-'))
  const config = createConfig({
    env: 'test',
    isProduction: false,
    databasePath: path.join(dir, 'monitoring.sqlite'),
    dataDir: dir,
    provisioningKeyDir: path.join(dir, 'ssh-keys'),
    provisioningKeyInboxDir: path.join(dir, 'key-inbox'),
    backupsDir: path.join(dir, 'backups'),
    artifactsDir: path.join(dir, 'artifacts'),
    artifactCacheDir: path.join(dir, 'artifact-cache'),
    staticDir: path.join(dir, 'public'),
    authSecret: 'test-secret-value-at-least-32-characters-long',
    machineTokenPepper: 'test-machine-token-pepper-value',
    encryptionKey: 'test-encryption-key-value-32-bytes!!',
    logLevel: 'error',
    ...overrides,
  })
  const logger = createLogger('error')
  const runtime = initDatabase(config, logger)
  const services = createServices({ config, db: runtime.db, sqlite: runtime.sqlite, logger })
  return {
    dir,
    runtime,
    services,
    close: () => {
      runtime.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export { snapshot } from '../scripts/demo-fixtures.ts'

export function enrollMachine(context: TestContext, autoApprove = true) {
  const token = context.services.enrollment.createToken({
    label: 'test',
    ttlSeconds: 3600,
    autoApprove,
    createdBy: null,
  })
  return context.services.enrollment.enroll({
    token: token.token,
    machineId: crypto.randomUUID(),
    hostname: 'test-host',
    arch: 'x86_64',
    os: 'Ubuntu',
    osVersion: '24.04',
    kernel: '6.8.0',
    agentVersion: '0.1.0',
    protocolVersion: 1,
  })
}
