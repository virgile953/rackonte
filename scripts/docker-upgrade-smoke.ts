#!/usr/bin/env bun
import { spawn, spawnSync } from 'node:child_process'
/**
 * Isolated two-version Docker upgrade verification. Builds locally versioned
 * previous/current images from this repository, runs the previous image with
 * persistent data/artifact-cache volumes and a read-only operator artifact
 * directory, enrolls a real locally compiled Go agent, stores telemetry,
 * configuration, release inventory and backup, then replaces the container
 * with the current version and verifies persistence, migration handling,
 * readiness, authentication, worker files, graceful shutdown and rollback
 * documentation semantics. No real machines or external services are used.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

const suffix = `${Date.now().toString(36)}-${process.pid}`
const previousTag = `monitoring-upgrade-${suffix}:0.1.0`
const currentTag = `monitoring-upgrade-${suffix}:0.1.1`
const previousContainer = `monitoring-upgrade-prev-${suffix}`
const currentContainer = `monitoring-upgrade-curr-${suffix}`
const dataVolume = `monitoring-upgrade-data-${suffix}`
const cacheVolume = `monitoring-upgrade-cache-${suffix}`
const backupsVolume = `monitoring-upgrade-backups-${suffix}`
const adminEmail = `upgrade-admin-${suffix}@example.invalid`
const adminPassword = `upgrade-${randomBytes(18).toString('base64url')}`
const secret = () => randomBytes(48).toString('base64url')

const workDir = mkdtempSync(path.join(tmpdir(), 'monitoring-docker-upgrade-'))
const artifactsDir = path.join(workDir, 'artifacts')
const keysDir = path.join(workDir, 'keys')
const agentDir = path.join(workDir, 'agent-data')
const agentBinary = path.join(workDir, 'monitoring-agent')
const agentConfig = path.join(workDir, 'agent.json')
let agentProcess: ReturnType<typeof spawn> | null = null
let agentLog = ''
let previousStarted = false
let currentStarted = false

function run(command: string[], env?: Record<string, string>): string {
  const result = spawnSync(command[0]!, command.slice(1), {
    env: env ? { ...process.env, ...env } : process.env,
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error(
      `${command.join(' ')} failed (${result.status})\n${result.stderr ?? ''}\n${result.stdout ?? ''}`,
    )
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

function runAllow(command: string[]): string {
  const result = spawnSync(command[0]!, command.slice(1), { encoding: 'utf8' })
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await Bun.sleep(250)
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${last}` : ''}`)
}

const envBase: Record<string, string> = {
  NODE_ENV: 'production',
  ALLOW_INSECURE_HTTP: 'true',
  DASHBOARD_PUBLIC: 'false',
  APP_BIND_HOST: '0.0.0.0',
  AGENT_BIND_HOST: '0.0.0.0',
  APP_URL: 'http://127.0.0.1:3000',
  AGENT_PUBLIC_URL: 'http://127.0.0.1:3001',
  LOG_LEVEL: 'info',
  ADMIN_EMAIL: adminEmail,
  ADMIN_PASSWORD: adminPassword,
  BETTER_AUTH_SECRET: secret(),
  MACHINE_TOKEN_PEPPER: secret(),
  ENCRYPTION_KEY: secret(),
  OPERATING_MODE: 'provisioning',
  SIMULATOR_ENABLED: 'false',
  SPEEDTEST_ENABLED: 'false',
  LATENCY_ENABLED: 'false',
  DATA_DIR: '/var/lib/monitoring',
  DATABASE_PATH: '/var/lib/monitoring/monitoring.sqlite',
  BACKUP_DIR: '/var/lib/monitoring/backups',
  ARTIFACT_CACHE_DIR: '/var/lib/monitoring/artifact-cache',
  AGENT_ARTIFACTS_DIR: '/opt/monitoring/artifacts/agent',
  STATIC_DIR: '/app/apps/web/dist',
  AGENT_SIGNING_PUBLIC_KEY: '/run/test-keys/public.pem',
  RELEASE_CATALOG_PUBLIC_KEY: '/run/test-keys/public.pem',
  INSTALLATION_METHOD: 'docker-compose',
}

class UpgradeClient {
  private cookies = new Map<string, string>()
  constructor(readonly base: string) {}
  private remember(response: Response): void {
    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const pair = raw.split(';')[0] ?? ''
      const index = pair.indexOf('=')
      if (index > 0) this.cookies.set(pair.slice(0, index), pair.slice(index + 1))
    }
  }
  async request<T = unknown>(method: string, urlPath: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { origin: this.base, accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.cookies.size) {
      headers.cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    }
    const response = await fetch(`${this.base}${urlPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    this.remember(response)
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${urlPath} failed ${response.status}: ${text}`)
    return (text ? JSON.parse(text) : undefined) as T
  }
  login(): Promise<unknown> {
    return this.request('POST', '/api/auth/sign-in/email', {
      email: adminEmail,
      password: adminPassword,
      rememberMe: true,
    })
  }
  get<T>(p: string): Promise<T> {
    return this.request<T>('GET', p)
  }
  post<T>(p: string, body: unknown = {}): Promise<T> {
    return this.request<T>('POST', p, body)
  }
  patch<T>(p: string, body: unknown): Promise<T> {
    return this.request<T>('PATCH', p, body)
  }
}

const recreate = process.argv.includes('--recreate')
const trees: string[] = []
function buildImage(tag: string, version: string): void {
  if (!recreate) {
    const previous = tag === previousTag
    const flag = previous ? '--previous' : '--current'
    const ref = process.argv.includes(flag)
      ? process.argv[process.argv.indexOf(flag) + 1]
      : previous
        ? '976b442'
        : 'HEAD'
    if (!ref || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(ref)) throw new Error('Invalid revision')
    const commit = run(['git', 'rev-parse', '--verify', `${ref}^{commit}`]).trim()
    const tree = path.join(workDir, previous ? 'previous' : 'current')
    run(['git', 'worktree', 'add', '--detach', tree, commit])
    trees.push(tree)
    console.log('Building source', commit)
    run(['docker', 'build', '-f', path.join(tree, 'deploy/docker/Dockerfile'), '-t', tag, tree])
    return
  }
  console.log(`upgrade: building ${tag}`)
  run([
    'docker',
    'build',
    '-f',
    'deploy/docker/Dockerfile',
    '--build-arg',
    `MONITORING_VERSION=${version}`,
    '--build-arg',
    `MONITORING_REVISION=upgrade${version}`,
    '-t',
    tag,
    '.',
  ])
}

function containerEnv(version: string): Record<string, string> {
  return recreate ? { ...envBase, MONITORING_VERSION: version } : envBase
}

function startContainer(
  name: string,
  image: string,
  version: string,
  appPort: number,
  agentPort: number,
): void {
  run([
    'docker',
    'run',
    '-d',
    '--name',
    name,
    '--init',
    '-p',
    `127.0.0.1:${appPort}:3000`,
    '-p',
    `127.0.0.1:${agentPort}:3001`,
    '-v',
    `${dataVolume}:/var/lib/monitoring`,
    '-v',
    `${cacheVolume}:/var/lib/monitoring/artifact-cache`,
    '-v',
    `${backupsVolume}:/var/lib/monitoring/backups`,
    '-v',
    `${artifactsDir}:/opt/monitoring/artifacts/agent:ro`,
    '-v',
    `${keysDir}:/run/test-keys:ro`,
    ...Object.entries(containerEnv(version)).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    image,
  ])
}

async function waitHealthy(base: string, name: string): Promise<void> {
  await waitFor('container readiness', 90_000, async () => {
    const state = runAllow(['docker', 'inspect', '--format', '{{.State.Status}}', name]).trim()
    if (state === 'exited' || state === 'dead') {
      throw new Error(`container ${name} exited:\n${runAllow(['docker', 'logs', name])}`)
    }
    const health = await fetch(`${base}/api/v1/health`).catch(() => null)
    const ready = await fetch(`${base}/api/v1/ready`).catch(() => null)
    return Boolean(health?.ok && ready?.ok)
  })
}

function stopGracefully(name: string): void {
  run(['docker', 'stop', '--time', '30', name])
  const exit = run(['docker', 'inspect', '--format', '{{.State.ExitCode}}', name]).trim()
  if (exit !== '0') throw new Error(`container ${name} did not exit gracefully (exit ${exit})`)
  const logs = runAllow(['docker', 'logs', name])
  if (!logs.includes('server.stopped'))
    throw new Error(`container ${name} did not log server.stopped`)
}

function dbRows(container: string, sql: string): Array<Record<string, unknown>> {
  const script = `
    import { Database } from 'bun:sqlite';
    const db = new Database(process.env.DB_PATH, { readonly: true });
    const rows = db.query(process.env.SQL).all();
    console.log(JSON.stringify(rows));
  `
  const output = run([
    'docker',
    'exec',
    '-e',
    'DB_PATH=/var/lib/monitoring/monitoring.sqlite',
    '-e',
    `SQL=${sql}`,
    container,
    'bun',
    '-e',
    script,
  ])
  const line = output.trim().split('\n').filter(Boolean).pop() ?? '[]'
  return JSON.parse(line) as Array<Record<string, unknown>>
}

function buildLocalAgent(): void {
  const result = spawnSync(
    'go',
    ['build', '-trimpath', '-o', agentBinary, './cmd/monitoring-agent'],
    {
      cwd: path.join(process.cwd(), 'apps/agent'),
      encoding: 'utf8',
      env: { ...process.env, CGO_ENABLED: '0' },
    },
  )
  if (result.status !== 0) {
    throw new Error(`go build agent failed:\n${result.stderr ?? ''}`)
  }
}

function startAgent(agentUrl: string, token: string): void {
  writeFileSync(
    agentConfig,
    JSON.stringify(
      {
        serverUrl: agentUrl,
        enrollmentToken: token,
        dataDir: agentDir,
        intervals: { cpu: 1000, memory: 1000, network: 1000, heartbeat: 1000 },
        enabledCollectors: ['cpu', 'memory', 'network'],
        monitoredServices: [],
        accountingInterfaces: [],
        dockerEnabled: false,
        updatesEnabled: false,
        allowInsecureTls: false,
        bufferLimit: 720,
        logLevel: 'error',
      },
      null,
      2,
    ),
  )
  agentProcess = spawn(agentBinary, ['--config', agentConfig], {
    cwd: workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  agentProcess.stdout?.on('data', (chunk) => {
    agentLog += String(chunk)
  })
  agentProcess.stderr?.on('data', (chunk) => {
    agentLog += String(chunk)
  })
}

async function waitAgentEnrolled(): Promise<{ machineId: string; credential: string }> {
  return waitFor('real agent enrollment', 30_000, () => {
    if (agentProcess?.exitCode !== null && agentProcess?.exitCode !== undefined) {
      throw new Error(`agent exited early:\n${agentLog}`)
    }
    try {
      const parsed = JSON.parse(readFileSync(agentConfig, 'utf8')) as {
        machineId?: string
        credential?: string
      }
      return parsed.machineId && parsed.credential
        ? { machineId: parsed.machineId, credential: parsed.credential }
        : null
    } catch {
      return null
    }
  })
}

async function waitTelemetry(
  container: string,
  machineId: string,
  minimum: number,
): Promise<number> {
  return waitFor('telemetry continuity', 30_000, () => {
    const rows = dbRows(
      container,
      `SELECT COUNT(*) AS count FROM telemetry_snapshots WHERE machine_id = '${machineId.replaceAll("'", "''")}'`,
    )
    const count = Number(rows[0]?.count ?? 0)
    return count >= minimum ? count : null
  })
}

async function main(): Promise<void> {
  mkdirSync(artifactsDir, { recursive: true })
  mkdirSync(keysDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const pair = generateKeyPairSync('ed25519')
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  writeFileSync(path.join(keysDir, 'public.pem'), publicKey, { mode: 0o644 })

  // Signed operator-supplied release inventory for preservation checks.
  const artifactBytes = Buffer.from('upgrade-smoke-synthetic-agent-artifact')
  const artifactName = 'monitoring-agent-0.2.0-linux-amd64'
  writeFileSync(path.join(artifactsDir, artifactName), artifactBytes)
  const releases = [
    {
      version: '0.2.0',
      arch: 'amd64',
      checksum: createHash('sha256').update(artifactBytes).digest('hex'),
      sizeBytes: artifactBytes.byteLength,
      protocolVersion: 1,
      buildTimestamp: Date.parse('2026-01-01T00:00:00.000Z'),
      notes: 'Docker upgrade smoke operator release',
      channel: 'stable',
      artifactFile: artifactName,
    },
  ]
  writeFileSync(
    path.join(artifactsDir, 'manifest.json'),
    JSON.stringify({
      releases,
      signature: sign(null, Buffer.from(JSON.stringify(releases)), privateKey).toString('base64'),
    }),
  )

  buildImage(previousTag, '0.1.0')
  // Current image is deliberately built separately with distinct OCI labels,
  // representing the compatible next release image.
  buildImage(currentTag, '0.1.1')
  buildLocalAgent()
  for (const volume of [dataVolume, cacheVolume, backupsVolume])
    run(['docker', 'volume', 'create', volume])

  // Seed ownership of nested volumes absent from the historical image.
  run([
    'docker',
    'run',
    '--rm',
    '--entrypoint',
    'true',
    '-v',
    `${backupsVolume}:/var/lib/monitoring/backups`,
    '-v',
    `${cacheVolume}:/var/lib/monitoring/artifact-cache`,
    currentTag,
  ])
  const appPort = await freePort()
  let agentPort = await freePort()
  while (agentPort === appPort) agentPort = await freePort()
  const base = `http://127.0.0.1:${appPort}`
  const agentUrl = `ws://127.0.0.1:${agentPort}`
  envBase.APP_URL = base
  envBase.AGENT_PUBLIC_URL = `http://127.0.0.1:${agentPort}`

  console.log('upgrade: starting previous image 0.1.0')
  startContainer(previousContainer, previousTag, '0.1.0', appPort, agentPort)
  previousStarted = true
  await waitHealthy(base, previousContainer)
  const client = new UpgradeClient(base)
  await client.login()
  const buildInfoBefore = await client.get<{ version: string }>('/api/v1/health')
  if (buildInfoBefore.version !== '0.1.0') {
    throw new Error(`previous image build info version mismatch: ${buildInfoBefore.version}`)
  }
  console.log('upgrade: initial installation, administrator initialization and readiness ok')

  const token = await client.post<{ token: string }>('/api/v1/enrollment-tokens', {
    label: 'upgrade smoke agent',
    ttlSeconds: 3600,
    autoApprove: true,
    kind: 'enroll',
  })
  startAgent(agentUrl, token.token)
  const enrolled = await waitAgentEnrolled()
  const telemetryBefore = await waitTelemetry(previousContainer, enrolled.machineId, 1)
  const profile = await client.post<{ id: string }>('/api/v1/agent-configuration/profiles', {
    name: 'Upgrade smoke profile',
    settings: { intervals: { cpu: 5000 } },
  })
  const machineConfig = await client.get<{ version: number }>(
    `/api/v1/machines/${enrolled.machineId}/configuration`,
  )
  const preview = await client.post<{ fingerprint: string }>(
    `/api/v1/machines/${enrolled.machineId}/configuration/preview`,
    { mode: 'managed', profileId: profile.id },
  )
  await client.patch(`/api/v1/machines/${enrolled.machineId}/configuration`, {
    mode: 'managed',
    profileId: profile.id,
    expectedVersion: machineConfig.version,
    previewFingerprint: preview.fingerprint,
    reason: 'Upgrade smoke configuration revision',
  })
  const configurationBefore = await client.get<{
    desiredRevision: number
    appliedRevision: number
    deliveryStatus: string
    profileId: string
  }>(`/api/v1/machines/${enrolled.machineId}/configuration`)
  await waitFor('configuration acknowledgement before upgrade', 15_000, async () => {
    const value = await client.get<{
      deliveryStatus: string
      appliedRevision: number | null
      profileId: string | null
    }>(`/api/v1/machines/${enrolled.machineId}/configuration`)
    return value.deliveryStatus === 'synchronized' &&
      value.appliedRevision === configurationBefore.desiredRevision
      ? value
      : null
  })
  const backup = await client.post<{ id: string }>('/api/v1/backups', {})
  const releasesBefore = await client.get<Array<{ version: string }>>('/api/v1/agent-releases')
  if (!releasesBefore.some((release) => release.version === '0.2.0')) {
    throw new Error('operator-supplied release inventory was not synchronized')
  }
  const before = Number(
    dbRows(previousContainer, 'SELECT COUNT(*) AS count FROM __drizzle_migrations')[0]?.count,
  )
  // Verify cache persistence across container recreation with a marker inside
  // the dedicated artifact-cache volume.
  if (recreate)
    run([
      'docker',
      'exec',
      previousContainer,
      'sh',
      '-c',
      'echo cache-persistence-marker > /var/lib/monitoring/artifact-cache/persistence.txt',
    ])
  console.log(
    `upgrade: enrolled real agent ${enrolled.machineId}, telemetry=${telemetryBefore}, configuration revision=${configurationBefore.desiredRevision}, backup=${backup.id}`,
  )

  console.log('upgrade: gracefully stopping previous container')
  stopGracefully(previousContainer)
  previousStarted = false
  run(['docker', 'rm', previousContainer])

  console.log('upgrade: starting current image 0.1.1 with the same volumes')
  startContainer(currentContainer, currentTag, '0.1.1', appPort, agentPort)
  currentStarted = true
  await waitHealthy(base, currentContainer)
  const currentClient = new UpgradeClient(base)
  await currentClient.login()
  const buildInfoAfter = await currentClient.get<{ version: string }>('/api/v1/system/build-info')
  if (buildInfoAfter.version !== '0.1.1') {
    throw new Error(`current image build info version mismatch: ${buildInfoAfter.version}`)
  }
  const migrations = dbRows(currentContainer, 'SELECT COUNT(*) AS count FROM __drizzle_migrations')
  const migrationCount = Number(migrations[0]?.count ?? 0)
  if (!recreate && !(before < migrationCount))
    throw new Error('Historical test requires a pending migration')
  if (dbRows(currentContainer, 'PRAGMA integrity_check')[0]?.integrity_check !== 'ok')
    throw new Error('Database integrity failed')
  if (migrationCount !== 13) {
    throw new Error(`expected 13 applied migrations after upgrade, got ${migrationCount}`)
  }
  const integrity = dbRows(currentContainer, 'PRAGMA integrity_check')
  if (integrity[0]?.integrity_check !== 'ok') throw new Error('database integrity check failed')
  const configurationAfter = await currentClient.get<{
    desiredRevision: number
    appliedRevision: number
    deliveryStatus: string
    profileId: string
  }>(`/api/v1/machines/${enrolled.machineId}/configuration`)
  if (
    configurationAfter.desiredRevision !== configurationBefore.desiredRevision ||
    configurationAfter.appliedRevision !== configurationBefore.appliedRevision ||
    configurationAfter.profileId !== profile.id
  ) {
    throw new Error('configuration revision or profile assignment was not preserved')
  }
  await waitTelemetry(currentContainer, enrolled.machineId, telemetryBefore + 1)
  console.log('Verified telemetry continuity after container replacement')
  const machineIdStillSame = JSON.parse(readFileSync(agentConfig, 'utf8')) as {
    machineId?: string
    credential?: string
  }
  if (
    machineIdStillSame.machineId !== enrolled.machineId ||
    machineIdStillSame.credential !== enrolled.credential
  ) {
    throw new Error('machine identity or enrollment credential changed during upgrade')
  }
  const backupsAfter = await currentClient.get<Array<{ id: string }>>('/api/v1/backups')
  if (!backupsAfter.some((item) => item.id === backup.id)) {
    throw new Error('backup did not survive container replacement')
  }
  const releasesAfter =
    await currentClient.get<Array<{ version: string }>>('/api/v1/agent-releases')
  if (!releasesAfter.some((release) => release.version === '0.2.0')) {
    throw new Error('operator release inventory did not survive upgrade')
  }
  if (recreate)
    run([
      'docker',
      'exec',
      currentContainer,
      'sh',
      '-c',
      'grep -q cache-persistence-marker /var/lib/monitoring/artifact-cache/persistence.txt',
    ])
  // Shared versioned image must contain both worker entrypoints.
  run([
    'docker',
    'run',
    '--rm',
    '--entrypoint',
    'sh',
    currentTag,
    '-c',
    'test -f /app/apps/server/dist/provisioner.js && test -f /app/apps/server/dist/backup-worker.js',
  ])
  console.log(
    'upgrade: readiness, auth, migrations, telemetry, configuration, backup, release inventory and artifact cache preserved',
  )
  console.log('upgrade: graceful shutdown ok')
  stopGracefully(currentContainer)
  currentStarted = false
  console.log(
    'upgrade: SUCCESS — Docker upgrade verification completed; rollback requires restoring the pre-upgrade database backup when a migration ran',
  )
}

try {
  await main()
} catch (error) {
  console.error(`upgrade: FAILED — ${error instanceof Error ? error.message : String(error)}`)
  if (previousStarted) console.error(runAllow(['docker', 'logs', previousContainer]).slice(-3000))
  if (currentStarted) console.error(runAllow(['docker', 'logs', currentContainer]).slice(-3000))
  process.exitCode = 1
} finally {
  if (agentProcess && agentProcess.exitCode === null) {
    agentProcess.kill('SIGTERM')
    await Bun.sleep(500)
    if (agentProcess.exitCode === null) agentProcess.kill('SIGKILL')
  }
  for (const name of [previousContainer, currentContainer]) {
    runAllow(['docker', 'rm', '-f', name])
  }
  for (const volume of [dataVolume, cacheVolume, backupsVolume]) {
    runAllow(['docker', 'volume', 'rm', '-f', volume])
  }
  for (const tag of [previousTag, currentTag]) runAllow(['docker', 'image', 'rm', tag])
  for (const tree of trees) runAllow(['git', 'worktree', 'remove', '--force', tree])
  rmSync(workDir, { recursive: true, force: true })
}
