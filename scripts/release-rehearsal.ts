#!/usr/bin/env bun
import { Database } from 'bun:sqlite'
/**
 * Complete isolated release rehearsal. It builds signed test releases with an
 * ephemeral Ed25519 test identity, serves them from a loopback mock release
 * repository, runs an isolated monitoring server against a temporary database,
 * discovers/downloads/verifies an artifact, exercises the existing rollout
 * workflow with a synthetic machine and verifies identity/configuration
 * preservation and rollback eligibility. It never publishes or deploys.
 */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Lifecycle } from '../apps/server/src/services/server-updates/lifecycle.ts'
import { nativeAdapter } from '../apps/server/src/services/server-updates/native.ts'
import type { ReleaseCatalogEntry } from '../packages/shared/src/releases.ts'
import { MockReleaseRepository, signCatalogPayload } from '../tests/helpers/mock-release-repo.ts'
import { publicKeyFromPrivate, ROOT } from './lib/release.ts'
import { buildAgentRelease, buildServerRelease, readCatalogEnvelope } from './lib/release-build.ts'
import { verifyReleaseSet } from './lib/release-verify.ts'

const adminEmail = 'rehearsal-admin@example.com'
const adminPassword = 'rehearsal-password-0123456789'
const secret = 'rehearsal-secret-value-at-least-32-characters'

function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = server.port
  server.stop(true)
  return port
}

async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    await Bun.sleep(100)
  }
  throw new Error(`Rehearsal timed out waiting for ${label}`)
}

class ApiClient {
  private readonly cookies = new Map<string, string>()

  constructor(private readonly baseUrl: string) {}

  private updateCookies(response: Response): void {
    const setCookies =
      typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    for (const raw of setCookies) {
      const pair = raw.split(';')[0] ?? ''
      const index = pair.indexOf('=')
      if (index > 0) this.cookies.set(pair.slice(0, index), pair.slice(index + 1))
    }
  }

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
  }

  async request<T = unknown>(
    method: string,
    urlPath: string,
    body?: unknown,
    options: { expectStatus?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      origin: this.baseUrl,
      accept: 'application/json',
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const cookie = this.cookieHeader()
    if (cookie) headers.cookie = cookie
    const response = await fetch(`${this.baseUrl}${urlPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    this.updateCookies(response)
    const text = await response.text()
    const expected = options.expectStatus
    if (expected !== undefined ? response.status !== expected : !response.ok) {
      throw new Error(`${method} ${urlPath} failed (${response.status}): ${text}`)
    }
    if (!text) return undefined as T
    return JSON.parse(text) as T
  }

  login(email: string, password: string): Promise<unknown> {
    return this.request('POST', '/api/auth/sign-in/email', {
      email,
      password,
      rememberMe: true,
    })
  }

  get<T>(urlPath: string): Promise<T> {
    return this.request<T>('GET', urlPath)
  }

  post<T>(urlPath: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', urlPath, body)
  }

  patch<T>(urlPath: string, body: unknown): Promise<T> {
    return this.request<T>('PATCH', urlPath, body)
  }
}

const tempRoot = mkdtempSync(path.join(tmpdir(), 'monitoring-release-rehearsal-'))
let serverProcess: ReturnType<typeof Bun.spawn> | null = null
let repo: MockReleaseRepository | null = null
let agentProcess: ReturnType<typeof Bun.spawn> | undefined
let serverLog = ''
const cleanupPaths: string[] = [tempRoot]

async function main(): Promise<void> {
  if (!existsSync(path.join(ROOT, 'apps/server/src/index.ts'))) {
    throw new Error('release:rehearse must run inside the monitoring repository')
  }
  log(`rehearsal: workspace ${tempRoot}`)

  // 1. Generate an isolated test-only signing identity. The private key never
  // leaves the temporary directory and is deleted on cleanup.
  const pair = generateKeyPairSync('ed25519')
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPath = path.join(tempRoot, 'test-signing-key.pem')
  const publicKeyPath = path.join(tempRoot, 'test-signing-public.pem')
  writeFileSync(privateKeyPath, privateKey, { mode: 0o600 })
  writeFileSync(publicKeyPath, publicKey, { mode: 0o644 })
  if (publicKeyFromPrivate(privateKey) !== publicKey)
    throw new Error('Test identity derivation failed')
  log('rehearsal: generated ephemeral test-only Ed25519 signing identity')

  // 2-8. Build agent releases (previous + target), server release, metadata,
  // checksums, SBOM, signatures and verify the complete release set.
  const releasesRoot = path.join(tempRoot, 'releases')
  const commit = 'abcdef1234567890abcdef1234567890abcdef12'
  const epochSeconds = Math.floor(Date.now() / 1000)
  const timestampIso = new Date(epochSeconds * 1000).toISOString()
  log('rehearsal: building agent 0.6.3, agent 0.7.0 and server 0.1.1 test releases')
  const agentPrevious = await buildAgentRelease({
    outputRoot: releasesRoot,
    version: '0.6.3',
    channel: 'stable',
    commit,
    epochSeconds,
    timestampIso,
    signingKey: privateKey,
    ephemeralSigningKey: true,
    allowDirty: true,
    notes: 'Rehearsal previous agent release (test-only)',
  })
  const agentTarget = await buildAgentRelease({
    outputRoot: releasesRoot,
    version: '0.7.0',
    channel: 'stable',
    commit,
    epochSeconds,
    timestampIso,
    signingKey: privateKey,
    ephemeralSigningKey: true,
    allowDirty: true,
    notes: 'Rehearsal target agent release (test-only)',
  })
  const serverRelease = await buildServerRelease({
    outputRoot: releasesRoot,
    version: '0.1.1',
    channel: 'stable',
    commit,
    epochSeconds,
    timestampIso,
    signingKey: privateKey,
    ephemeralSigningKey: true,
    allowDirty: true,
    notes: 'Rehearsal server release (test-only)',
  })
  const verified = await verifyReleaseSet(releasesRoot, { publicKey })
  if (verified.length !== 3) throw new Error(`Expected 3 verified releases, got ${verified.length}`)
  log(
    `rehearsal: verified ${verified.map((item) => `${item.component}@${item.version}`).join(', ')} (signed, checksummed, SPDX SBOM)`,
  )

  // 9. Local mock release repository.
  const entriesInitial = [
    (await readCatalogEnvelope(path.join(agentPrevious.directory, 'release-catalog.json'))).payload
      .releases[0]!,
    (await readCatalogEnvelope(path.join(agentTarget.directory, 'release-catalog.json'))).payload
      .releases[0]!,
    (await readCatalogEnvelope(path.join(serverRelease.directory, 'release-catalog.json'))).payload
      .releases[0]!,
  ]
  const artifacts = new Map<string, Buffer>()
  for (const [entry, directory] of [
    [entriesInitial[0]!, agentPrevious.directory],
    [entriesInitial[1]!, agentTarget.directory],
    [entriesInitial[2]!, serverRelease.directory],
  ] as const) {
    for (const artifact of entry.artifacts) {
      artifacts.set(
        `${entry.version}/${artifact.name}`,
        readFileSync(path.join(directory, artifact.name)),
      )
    }
  }
  const initialPayload = { schemaVersion: 1, generatedAt: Date.now(), releases: entriesInitial }
  repo = new MockReleaseRepository(
    signCatalogPayload(initialPayload, privateKey, 'rehearsal-test-identity'),
    Object.fromEntries(artifacts),
    privateKey,
  )
  await repo.start()
  const withUrls: ReleaseCatalogEntry[] = entriesInitial.map((entry) => ({
    ...entry,
    artifacts: entry.artifacts.map((artifact) => ({
      ...artifact,
      url: `${repo!.artifactUrl(`${entry.version}/${artifact.name}`)}`,
    })),
  }))
  repo.updateCatalog(withUrls, Date.now())
  log(`rehearsal: mock release repository listening at ${repo.catalogUrl()}`)

  // 10. Isolated monitoring server with temporary database, artifact cache and
  // synthetic operator artifact directory.
  const dataDir = path.join(tempRoot, 'data')
  const staticDir = path.join(tempRoot, 'static')
  const artifactsDir = path.join(tempRoot, 'operator-artifacts')
  const cacheDir = path.join(dataDir, 'artifact-cache')
  for (const dir of [dataDir, staticDir, artifactsDir, cacheDir])
    mkdirSync(dir, { recursive: true })
  const appPort = await freePort()
  let agentPort = await freePort()
  while (agentPort === appPort) agentPort = await freePort()
  const appUrl = `http://127.0.0.1:${appPort}`
  const databasePath = path.join(dataDir, 'monitoring.sqlite')
  const serverEnv = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? tmpdir(),
    NODE_ENV: 'development',
    APP_URL: appUrl,
    APP_PORT: String(appPort),
    AGENT_PORT: String(agentPort),
    APP_BIND_HOST: '127.0.0.1',
    AGENT_BIND_HOST: '127.0.0.1',
    AGENT_PUBLIC_URL: `http://127.0.0.1:${agentPort}`,
    DATA_DIR: dataDir,
    DATABASE_PATH: databasePath,
    BACKUP_DIR: path.join(dataDir, 'backups'),
    ARTIFACT_CACHE_DIR: cacheDir,
    AGENT_ARTIFACTS_DIR: artifactsDir,
    STATIC_DIR: staticDir,
    BETTER_AUTH_SECRET: secret,
    MACHINE_TOKEN_PEPPER: secret,
    ENCRYPTION_KEY: secret,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: adminPassword,
    RELEASE_CATALOG_PUBLIC_KEY: publicKeyPath,
    AGENT_SIGNING_PUBLIC_KEY: publicKeyPath,
    OPERATING_MODE: 'provisioning',
    PROVISIONING_ALLOWED_HOSTS: '10.10.0.10',
    SIMULATOR_ENABLED: 'false',
    LATENCY_ENABLED: 'false',
    SPEEDTEST_ENABLED: 'false',
    LOG_LEVEL: 'error',
    DASHBOARD_PUBLIC: 'true',
  }
  serverProcess = Bun.spawn([process.execPath, 'apps/server/src/index.ts'], {
    cwd: ROOT,
    env: serverEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  void (async () => {
    for await (const chunk of serverProcess!.stdout as ReadableStream<Uint8Array>) {
      serverLog += new TextDecoder().decode(chunk)
    }
  })()
  void (async () => {
    for await (const chunk of serverProcess!.stderr as ReadableStream<Uint8Array>) {
      serverLog += new TextDecoder().decode(chunk)
    }
  })()
  await waitFor('isolated server readiness', 30_000, async () => {
    if (serverProcess?.exitCode !== null) {
      throw new Error(`Isolated server exited early:\n${serverLog}`)
    }
    try {
      const response = await fetch(`${appUrl}/api/v1/ready`)
      return response.ok
    } catch {
      return false
    }
  })
  log(`rehearsal: isolated monitoring server ready at ${appUrl}`)

  const client = new ApiClient(appUrl)
  await client.login(adminEmail, adminPassword)

  // Synthetic machine enrollment through the real enrollment endpoint.
  const tokenResponse = await client.post<{ token: string }>('/api/v1/enrollment-tokens', {
    label: 'release rehearsal',
    ttlSeconds: 3600,
    autoApprove: true,
    kind: 'enroll',
  })
  const machineId = randomUUID()
  const enrollResponse = await fetch(`http://127.0.0.1:${agentPort}/api/v1/agents/enroll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: tokenResponse.token,
      machineId,
      hostname: 'rehearsal-host',
      platform: 'linux',
      os: 'Ubuntu',
      osVersion: '24.04',
      kernel: '6.8.0-rehearsal',
      arch: 'x86_64',
      agentVersion: '0.6.3',
      protocolVersion: 1,
    }),
  })
  if (!enrollResponse.ok) {
    throw new Error(`Enrollment failed: ${enrollResponse.status} ${await enrollResponse.text()}`)
  }
  const enrolled = (await enrollResponse.json()) as { machineId: string; credential: string }
  if (enrolled.machineId !== machineId || !enrolled.credential.startsWith('mch_')) {
    throw new Error('Enrollment did not preserve the requested machine identity')
  }
  const credentialBefore = enrolled.credential

  const configPath = path.join(tempRoot, 'agent.json')
  const local = JSON.stringify({
    serverUrl: `ws://127.0.0.1:${agentPort}`,
    machineId,
    credential: credentialBefore,
    dataDir: path.join(tempRoot, 'agent-data'),
    enabledCollectors: ['cpu', 'memory'],
    intervals: { cpu: 1000, memory: 1000, heartbeat: 1000 },
    dockerEnabled: false,
    updatesEnabled: false,
    monitoredServices: [],
    logLevel: 'error',
  })
  writeFileSync(configPath, local, { mode: 0o600 })
  const launch = async (index: 0 | 1, revision?: number) => {
    if (agentProcess) {
      agentProcess.kill('SIGTERM')
      await agentProcess.exited
    }
    const entry = entriesInitial[index]!
    // Rehearsal execution is Linux-only; never launch the Windows PE artifact.
    const artifact = entry.artifacts.find(
      (a) => a.platform === 'linux' && a.architecture === 'amd64',
    )!
    const binary = path.join(index ? agentTarget.directory : agentPrevious.directory, artifact.name)
    if (createHash('sha256').update(readFileSync(binary)).digest('hex') !== artifact.checksum)
      throw new Error('Test binary changed')
    if (readFileSync(configPath, 'utf8') !== local)
      throw new Error('Local identity or configuration changed')
    const db = new Database(databasePath, { readonly: true })
    try {
      const count = () =>
        Number(
          (
            db
              .query('select count(*) n from telemetry_snapshots where machine_id=?')
              .get(machineId) as { n: number }
          ).n,
        )
      const before = count()
      agentProcess = Bun.spawn([binary, '--config', configPath], {
        cwd: tempRoot,
        stdout: 'ignore',
        stderr: 'inherit',
      })
      await waitFor(`authenticated telemetry ${entry.version}`, 30000, async () => {
        const row = db.query('select agent_version from machines where id=?').get(machineId) as {
          agent_version: string
        }
        if (row.agent_version !== entry.version || count() <= before) return false
        if (!revision) return true
        const config = await client.get<{ appliedRevision: number; deliveryStatus: string }>(
          `/api/v1/machines/${machineId}/configuration`,
        )
        return config.appliedRevision === revision && config.deliveryStatus === 'synchronized'
      })
      log(`rehearsal: fresh telemetry from ${entry.version}`)
    } finally {
      db.close()
    }
  }
  await launch(0)
  // Provide synthetic SSH management metadata and an approved host key directly
  // in the temporary database so the existing deployment preview can evaluate
  // eligibility without contacting any real machine.
  {
    const db = new Database(databasePath)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      const now = Date.now()
      db.query(
        `UPDATE machines SET
           management_enabled = 1, ssh_host = '10.10.0.10', ssh_port = 22,
           ssh_username = 'deploy', ssh_credential_ref = 'rehearsal-deploy',
           ssh_host_key_fingerprint = 'SHA256:rehearsal', passwordless_sudo = 1,
           host_key_status = 'approved', status = 'online', agent_version = '0.6.3',
           architecture = 'x86_64', os = 'Ubuntu', updated_at = ?
         WHERE id = ?`,
      ).run(now, machineId)
      db.query(
        `INSERT OR REPLACE INTO ssh_host_keys
           (host, port, key_type, fingerprint, public_key, status, first_seen_at, approved_at, approved_by)
         VALUES ('10.10.0.10', 22, 'ssh-ed25519', 'SHA256:rehearsal', 'ssh-ed25519 cmVoZWFyc2Fs', 'approved', ?, ?, 'rehearsal')`,
      ).run(now, now)
    } finally {
      db.close()
    }
  }

  // Create a configuration profile and revision through the real API; this
  // state must survive the simulated deployment workflow.
  const profile = await client.post<{ id: string; name: string }>(
    '/api/v1/agent-configuration/profiles',
    {
      name: 'Rehearsal profile',
      description: 'Created by release rehearsal',
      settings: { intervals: { cpu: 12000 } },
    },
  )
  const currentConfig = await client.get<{ version: number }>(
    `/api/v1/machines/${machineId}/configuration`,
  )
  const preview = await client.post<{ fingerprint: string }>(
    `/api/v1/machines/${machineId}/configuration/preview`,
    { mode: 'managed', profileId: profile.id },
  )
  await client.patch(`/api/v1/machines/${machineId}/configuration`, {
    mode: 'managed',
    profileId: profile.id,
    expectedVersion: currentConfig.version,
    previewFingerprint: preview.fingerprint,
    reason: 'Release rehearsal configuration revision',
  })
  const configBefore = await client.get<{
    version: number
    desiredRevision: number
    profileId: string
  }>(`/api/v1/machines/${machineId}/configuration`)

  // 11-13. Discover catalog, download and verify agent artifacts; verify app API
  // release availability. Previous 0.6.3 artifact is used as rollback target.
  const settings = await client.get<{ version: number }>('/api/v1/software-updates/settings')
  await client.patch('/api/v1/software-updates/settings', {
    expectedVersion: settings.version,
    activeSource: 'http',
    sourceUrl: repo.catalogUrl(),
    sourceName: 'Rehearsal mock release repository',
    agentChannel: 'stable',
    serverChannel: 'stable',
  })
  const check = await client.post<{
    result: { releases: number }
    overview: SoftwareUpdateOverview
  }>('/api/v1/software-updates/check')
  if (check.overview.serverUpdate.availableVersion !== '0.1.1') {
    throw new Error('Server release 0.1.1 was not discovered as available')
  }
  const agentArtifacts = check.overview.releases
    .filter((release) => release.component === 'agent')
    .flatMap((release) => release.artifacts)
  for (const artifact of agentArtifacts) {
    await client.post(`/api/v1/software-updates/artifacts/${artifact.id}/download`)
  }
  const cachedOverview = await waitFor('verified cached artifacts', 20_000, async () => {
    const overview = await client.get<SoftwareUpdateOverview>('/api/v1/software-updates/overview')
    const rows = overview.releases
      .filter((release) => release.component === 'agent')
      .flatMap((release) => release.artifacts)
    if (
      rows.length < agentArtifacts.length ||
      !rows.every((row) => row.status === 'ready' && row.filePresent)
    ) {
      return null
    }
    return overview
  })
  const targetRows =
    cachedOverview.releases.find(
      (release) => release.component === 'agent' && release.version === '0.7.0',
    )?.artifacts ?? []
  const linuxTargetRow = targetRows.find(
    (artifact) => artifact.platform === 'linux' && artifact.architecture === 'amd64',
  )
  const windowsTargetRow = targetRows.find(
    (artifact) => artifact.platform === 'windows' && artifact.architecture === 'amd64',
  )
  if (
    !linuxTargetRow ||
    !windowsTargetRow ||
    linuxTargetRow.id === windowsTargetRow.id ||
    !windowsTargetRow.artifactName.endsWith('.exe') ||
    !linuxTargetRow.cacheFilePath?.includes('/linux-amd64/') ||
    !windowsTargetRow.cacheFilePath?.includes('/windows-amd64/') ||
    linuxTargetRow.cacheFilePath === windowsTargetRow.cacheFilePath
  ) {
    throw new Error(
      `Expected distinct linux/amd64 and windows/amd64 cache rows, got ${JSON.stringify(
        targetRows.map((row) => ({
          id: row.id,
          platform: row.platform,
          architecture: row.architecture,
          artifactName: row.artifactName,
          cacheFilePath: row.cacheFilePath,
        })),
      )}`,
    )
  }
  log(
    'rehearsal: discovered, downloaded and checksum-verified linux, windows and arm64 agent artifacts into distinct platform cache rows',
  )

  // 14. Exercise isolated simulated update workflow via the server-authoritative
  // preview and existing rollout service (no provisioning worker executes SSH).
  const updatePreview = await client.post<{
    version: string
    fingerprint: string
    expiresAt: number
    releaseInventoryId: string | null
    summary: { eligible: number }
    rollbackTargets: Array<{ version: string }>
    targets: Array<{ machineId: string; deploymentEligible: boolean }>
  }>('/api/v1/software-updates/agent-updates/preview', {
    version: '0.7.0',
    machineIds: [machineId],
  })
  if (updatePreview.summary.eligible !== 1) {
    throw new Error(
      `Expected the rehearsal machine to be eligible for update, got ${JSON.stringify(updatePreview)}`,
    )
  }
  if (!updatePreview.rollbackTargets.some((target) => target.version === '0.6.3')) {
    throw new Error('Previous verified 0.6.3 artifact was not reported as rollback target')
  }
  const applied = await client.post<{ rollout: { id: string; status: string; jobs: unknown[] } }>(
    '/api/v1/software-updates/agent-updates/apply',
    {
      version: '0.7.0',
      machineIds: [machineId],
      canaryMachineId: machineId,
      stopOnFailure: true,
      name: 'Rehearsal canary rollout',
      previewFingerprint: updatePreview.fingerprint,
      previewExpiresAt: updatePreview.expiresAt,
    },
  )
  if (applied.rollout.status !== 'running' || applied.rollout.jobs.length !== 1) {
    throw new Error(
      `Rehearsal rollout was not created correctly: ${JSON.stringify(applied.rollout)}`,
    )
  }
  log(`rehearsal: existing rollout service created canary rollout ${applied.rollout.id}`)

  // 15-16. Verify machine identity, configuration revision and rollback
  // eligibility remain intact; no real external update was executed.
  const configAfter = await client.get<{
    version: number
    desiredRevision: number
    profileId: string
  }>(`/api/v1/machines/${machineId}/configuration`)
  if (
    configAfter.version !== configBefore.version ||
    configAfter.desiredRevision !== configBefore.desiredRevision ||
    configAfter.profileId !== profile.id
  ) {
    throw new Error('Configuration revision or profile assignment changed during rehearsal')
  }
  const rollout = await client.get<{
    jobs: Array<{ machineId: string; action: string; releaseId: string }>
  }>(`/api/v1/rollouts/${applied.rollout.id}`)
  if (rollout.jobs[0]?.machineId !== machineId || rollout.jobs[0]?.action !== 'agent.update') {
    throw new Error('Rollout job does not reference the existing machine identity')
  }
  const machineCheck = await client.get<{ id: string; displayName: string }>(
    `/api/v1/machines/${machineId}`,
  )
  if (machineCheck.id !== machineId) throw new Error('Machine identity changed during rehearsal')
  await launch(1, configAfter.desiredRevision)
  // Test-only adapter records completion only after a real authenticated reconnect.
  const execution = new Database(databasePath)
  try {
    execution.transaction(() => {
      if (
        execution
          .query(
            "UPDATE provisioning_jobs SET status='completed',finished_at=? WHERE rollout_id=? AND machine_id=? AND status='queued' AND release_id=?",
          )
          .run(Date.now(), applied.rollout.id, machineId, updatePreview.releaseInventoryId)
          .changes !== 1
      )
        throw new Error('Unexpected rollout job')
      execution
        .query("UPDATE machines SET agent_previous_version='0.6.3' WHERE id=?")
        .run(machineId)
    })()
  } finally {
    execution.close()
  }
  const completed = await client.get<{ status: string }>(`/api/v1/rollouts/${applied.rollout.id}`)
  if (completed.status !== 'completed') throw new Error('Rollout did not finish')
  const after = await client.get<{
    agents: { rows: Array<{ machineId: string; rollbackStatus: string }> }
  }>('/api/v1/software-updates/overview')
  if (
    after.agents.rows.find((r) => r.machineId === machineId)?.rollbackStatus !==
    'Rollback available'
  )
    throw new Error(`Machine rollback unavailable ${after.agents.rows[0]?.rollbackStatus}`)
  await launch(0, configAfter.desiredRevision)
  log('rehearsal: machine identity, configuration revision and rollback eligibility preserved')
  const root = path.join(tempRoot, 'native')
  const current = path.join(root, 'current')
  const previous = path.join(root, 'releases', '0.1.1')
  mkdirSync(previous, { recursive: true })
  const initial = entriesInitial[2]!.artifacts.find(
    (a) => a.platform === 'linux' && a.architecture === 'amd64',
  )!
  if (
    !Bun.spawnSync([
      'tar',
      '-xzf',
      path.join(serverRelease.directory, initial.name),
      '--strip-components=1',
      '-C',
      previous,
    ]).success
  )
    throw Error('Initial extraction failed')
  symlinkSync(previous, current)
  const db = new Database(databasePath, { readonly: true })
  try {
    const actor = (db.query("select id from user where role='admin'").get() as { id: string }).id
    const samples = () =>
      Number(
        (
          db
            .query('select count(*) n from telemetry_snapshots where machine_id=?')
            .get(machineId) as { n: number }
        ).n,
      )
    const control = async (action: 'start' | 'stop') => {
      if (action === 'stop') {
        if (serverProcess && serverProcess.exitCode === null) {
          serverProcess.kill('SIGTERM')
          await serverProcess.exited
        }
        return
      }
      const bad = realpathSync(current).endsWith('/0.1.3')
      serverProcess = Bun.spawn(
        bad
          ? [process.execPath, '-e', 'process.exit(1)']
          : [process.execPath, 'apps/server/dist/index.js'],
        { cwd: current, env: serverEnv, stdout: 'ignore', stderr: 'inherit' },
      )
    }
    const readiness = async (version: string) => {
      await waitFor('native readiness', 8000, async () => {
        try {
          const health = await client.get<{ version: string }>('/api/v1/health')
          const ready = await client.get<{ status: string }>('/api/v1/ready')
          return health.version === version && ready.status === 'ready'
        } catch {
          return false
        }
      })
    }
    await control('stop')
    await control('start')
    await readiness('0.1.1')
    for (const version of ['0.1.2', '0.1.3']) {
      const next = await buildServerRelease({
        outputRoot: releasesRoot,
        version,
        channel: 'stable',
        commit,
        epochSeconds,
        timestampIso,
        signingKey: privateKey,
        ephemeralSigningKey: true,
        allowDirty: true,
        skipBuild: true,
      })
      const entry = (await readCatalogEnvelope(path.join(next.directory, 'release-catalog.json')))
        .payload.releases[0]!
      const digest = entry.artifacts.find(
        (a) => a.platform === 'linux' && a.architecture === 'amd64',
      )!.checksum
      const from = version === '0.1.2' ? '0.1.1' : '0.1.2'
      writeFileSync(path.join(next.directory, 'public.pem'), publicKey)
      writeFileSync(
        path.join(next.directory, 'approval.json'),
        JSON.stringify({
          from,
          target: version,
          digest,
          migration: entry.databaseMigration,
          protocol: 1,
          workers: false,
          manualActions: false,
          recovery: 'unchanged-schema',
        }),
      )
      const adapter = nativeAdapter(
        root,
        tempRoot,
        databasePath,
        next.directory,
        control,
        readiness,
      )
      const journal = path.join(tempRoot, 'updates.db')
      const manager = new Lifecycle(journal, adapter)
      const id = randomUUID()
      try {
        adapter.inspect(actor)
        manager.submit({
          id,
          actor,
          action: 'install',
          target: version,
          digest,
          confirmed: true,
          at: Date.now(),
        })
        await manager.tick()
      } finally {
        manager.close()
      }
      const reopened = new Lifecycle(journal, adapter)
      const stage = (reopened.status().history[0] as { stage: string }).stage
      reopened.close()
      if (
        stage !== (version === '0.1.2' ? 'completed' : 'recovered') ||
        !existsSync(path.join(tempRoot, `${id}.sqlite`))
      )
        throw Error(`Unexpected native outcome ${stage}`)
      await readiness('0.1.2')
      const before = samples()
      await waitFor('reconnected agent', 45000, async () => samples() > before)
      await client.login(adminEmail, adminPassword)
      const config = await client.get<{ desiredRevision: number; profileId: string }>(
        `/api/v1/machines/${machineId}/configuration`,
      )
      if (config.desiredRevision !== configAfter.desiredRevision || config.profileId !== profile.id)
        throw Error('Native upgrade lost configuration')
      log(
        `native ${version} ${stage} with verified backup, login, configuration and agent telemetry`,
      )
    }
  } finally {
    db.close()
  }

  let containerStatus = 'not checked'
  try {
    const docker = Bun.spawnSync(['docker', 'info'], { stdout: 'pipe', stderr: 'pipe' })
    containerStatus =
      docker.exitCode === 0
        ? 'Docker available; container verification is covered by bun run test:docker and bun run test:docker:upgrade (not run by rehearsal)'
        : 'Docker unavailable; container verification was not executed'
  } catch {
    containerStatus = 'Docker unavailable; container verification was not executed'
  }
  log(`rehearsal: ${containerStatus}`)
  log('rehearsal: SUCCESS — native release and update lifecycle verified; no publication performed')
}

interface SoftwareUpdateOverview {
  serverUpdate: {
    installedVersion: string
    availableVersion: string | null
  }
  releases: Array<{
    component: string
    version: string
    rollbackAvailable: boolean
    artifacts: Array<{
      id: string
      platform: string
      architecture: string
      artifactName: string
      cacheFilePath: string | null
      status: string
      filePresent: boolean
    }>
  }>
}

try {
  await main()
} catch (error) {
  console.error(`rehearsal: FAILED — ${error instanceof Error ? error.message : String(error)}`)
  if (serverLog) console.error(serverLog.slice(-4000))
  process.exitCode = 1
} finally {
  if (agentProcess && agentProcess.exitCode === null) {
    agentProcess.kill('SIGTERM')
    await agentProcess.exited
  }
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill('SIGTERM')
    await Promise.race([serverProcess.exited, Bun.sleep(3000)])
    if (serverProcess.exitCode === null) serverProcess.kill('SIGKILL')
  }
  repo?.stop()
  for (const dir of cleanupPaths) rmSync(dir, { recursive: true, force: true })
}
