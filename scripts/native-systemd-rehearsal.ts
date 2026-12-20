#!/usr/bin/env bun
/**
 * Disposable-VM integration rehearsal for the native systemd Rackonte release
 * coordinator. It only runs as root on a dedicated throwaway Linux VM with
 * systemd/polkit, refuses existing Rackonte paths, and requires explicit
 * confirmation. It uses real release archives, systemd units, polkit, the
 * coordinator socket, SQLite WAL backups and version-specific local artifacts.
 */
import { Database } from 'bun:sqlite'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { ReleaseCatalogEntry } from '../packages/shared/src/releases.ts'
import { compareSemVer } from '../packages/shared/src/semver.ts'
import {
  buildRehearsalCatalog,
  createRehearsalProvider,
  type RehearsalRelease,
  stageRehearsalArtifacts,
  verifyProviderArtifacts,
} from './lib/native-systemd-rehearsal-support.ts'
import { verifyReleaseDirectory } from './lib/release-verify.ts'

const ROOT = '/opt/rackonte'
const ETC = '/etc/rackonte'
const UPDATER_STATE = '/var/lib/rackonte-updater'
const SOCKET = '/run/rackonte-updater/control.sock'
const BASE_URL = 'http://127.0.0.1:3000'
const ARCH = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null
const log = (message: string) => console.log(`[native-systemd-rehearsal] ${message}`)

interface RehearsalReport {
  schemaVersion: 1
  status: 'running' | 'passed' | 'failed'
  startedAt: string
  finishedAt: string | null
  architecture: string | null
  host: { kernel: string; virtualization: string }
  releases: Record<string, { version: string; commit: string | null; directory: string }>
  artifactIntegrity: {
    catalogUrl: string | null
    verified: Array<{
      version: string
      component: string
      architecture: string
      name: string
      url: string
      sizeBytes: number
      checksum: string
    }>
    passed: boolean
  }
  steps: Array<{ name: string; status: 'passed' | 'failed' | 'skipped'; detail: string }>
  invariants: Record<string, unknown>
  error: string | null
}

function fail(message: string): never {
  throw new Error(message)
}

function run(
  command: string,
  args: string[],
  options: {
    env?: Record<string, string | undefined>
    cwd?: string
    quiet?: boolean
    timeoutMs?: number
  } = {},
): string {
  const result = Bun.spawnSync([command, ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: options.timeoutMs ?? 60_000,
  })
  if (result.exitCode !== 0) {
    const stderr = result.stderr?.toString().trim() ?? ''
    const stdout = result.stdout?.toString().trim() ?? ''
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.exitCode ?? 'timeout'}): ${stderr || stdout || 'no output'}`,
    )
  }
  return result.stdout?.toString().trim() ?? ''
}

function runQuiet(
  command: string,
  args: string[],
  options: Parameters<typeof run>[2] = {},
): boolean {
  try {
    run(command, args, { ...options, timeoutMs: options.timeoutMs ?? 15_000 })
    return true
  } catch {
    return false
  }
}

function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  return (async () => {
    while (Date.now() < deadline) {
      const value = await probe()
      if (value) return value
      await Bun.sleep(500)
    }
    fail(`Timed out waiting for ${label}`)
  })()
}

function readRelease(directory: string): RehearsalRelease & {
  releaseJson: { version: string; commit?: string; official?: boolean }
  entry: ReleaseCatalogEntry
  archive: string
  artifact: ReleaseCatalogEntry['artifacts'][number]
} {
  const resolved = resolve(directory)
  const catalogPath = join(resolved, 'release-catalog.json')
  if (!existsSync(catalogPath)) fail(`Missing release catalog in ${resolved}`)
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
    payload: { releases: ReleaseCatalogEntry[] }
  }
  const entry = catalog.payload.releases[0]
  if (!entry || entry.component !== 'server') fail(`Release ${resolved} is not a server release`)
  const releaseJson = JSON.parse(readFileSync(join(resolved, 'RELEASE.json'), 'utf8')) as {
    version: string
    commit?: string
    official?: boolean
  }
  if (releaseJson.version !== entry.version)
    fail(`Release version metadata mismatch in ${resolved}`)
  if (!ARCH) fail('Unsupported host architecture')
  const artifact = entry.artifacts.find(
    (item) => item.architecture === ARCH && item.platform === 'linux',
  )
  if (!artifact) fail(`Release ${entry.version} has no ${ARCH} artifact`)
  const archive = join(resolved, artifact.name)
  if (!existsSync(archive)) fail(`Missing archive ${archive}`)
  return { directory: resolved, entry, releaseJson, archive, artifact }
}

function ensureSystemdBun(report: RehearsalReport): void {
  const stable = '/usr/bin/bun'
  const provisioner = '/usr/local/bin/bun'
  const current = process.execPath
  const useBun = (target: string) => {
    if (existsSync(target)) {
      const version = run(target, ['--version'])
      report.invariants[`bun:${target}`] = version
      return
    }
    copyFileSync(current, target)
    chmodSync(target, 0o755)
    report.invariants[`bun:${target}`] = `installed from ${current}: ${run(target, ['--version'])}`
  }
  useBun(stable)
  if (!existsSync(provisioner)) {
    symlinkSync(stable, provisioner)
    report.invariants['bun:/usr/local/bin/bun'] = `symlink -> ${stable}`
  } else {
    report.invariants['bun:/usr/local/bin/bun'] = run(provisioner, ['--version'])
  }
  const version = run(stable, ['--version'])
  const majorMinor = /^(\d+)\.(\d+)/.exec(version)
  if (!majorMinor || Number(majorMinor[1]) < 1 || Number(majorMinor[2]) < 3) {
    fail(`The host Bun runtime at ${stable} must be >= 1.3 (found ${version})`)
  }
}

function verifyHost(report: RehearsalReport): void {
  if (process.getuid?.() !== 0) fail('Run as root inside a dedicated disposable Linux VM')
  if (process.env.RACKONTE_DISPOSABLE_VM_CONFIRM !== 'yes') {
    fail(
      'Refusing to modify this host. Set RACKONTE_DISPOSABLE_VM_CONFIRM=yes only on a disposable VM.',
    )
  }
  if (!existsSync('/run/systemd/system')) fail('systemd is not PID 1 in this environment')
  if (!runQuiet('systemctl', ['is-active', '--quiet', 'polkit.service'])) {
    fail('polkit.service must be active for coordinator service control')
  }
  if (existsSync(ROOT) || existsSync(ETC)) {
    fail(
      'Existing /opt/rackonte or /etc/rackonte detected; refusing to overwrite an existing installation',
    )
  }
  for (const command of ['tar', 'diff', 'systemctl', 'getent', 'chown']) {
    if (!runQuiet('sh', ['-c', `command -v ${command} >/dev/null 2>&1`])) {
      fail(`Required host command is missing: ${command}`)
    }
  }
  if (!ARCH) fail('Unsupported host architecture')
  report.architecture = ARCH
  try {
    report.host.kernel = readFileSync('/proc/sys/kernel/osrelease', 'utf8').trim()
  } catch {
    report.host.kernel = 'unknown'
  }
  try {
    report.host.virtualization = run('systemd-detect-virt', []) || 'none'
  } catch {
    report.host.virtualization = 'unknown'
  }
}

function writeReport(report: RehearsalReport): string {
  const file = resolve(
    process.env.RACKONTE_REHEARSAL_REPORT_FILE ?? '/tmp/rackonte-systemd-rehearsal-report.json',
  )
  report.finishedAt = new Date().toISOString()
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  return file
}

async function main(report: RehearsalReport): Promise<void> {
  verifyHost(report)
  ensureSystemdBun(report)
  const signingKeyFile = resolve(process.env.SIGNING_KEY_FILE ?? '')
  const publicKeyFile = resolve(process.env.PUBLIC_KEY_FILE ?? '')
  if (!existsSync(signingKeyFile) || !existsSync(publicKeyFile)) {
    fail(
      'SIGNING_KEY_FILE and PUBLIC_KEY_FILE are required (generate fixtures with rehearse:systemd:fixtures)',
    )
  }
  const publicKeyPem = readFileSync(publicKeyFile, 'utf8')
  const releaseA = readRelease(process.env.RELEASE_A_DIR ?? '')
  const releaseB = readRelease(process.env.RELEASE_B_DIR ?? '')
  const releaseU = readRelease(process.env.RELEASE_UNHEALTHY_DIR ?? '')
  report.releases = {
    a: {
      version: releaseA.entry.version,
      commit: releaseA.releaseJson.commit ?? null,
      directory: releaseA.directory,
    },
    b: {
      version: releaseB.entry.version,
      commit: releaseB.releaseJson.commit ?? null,
      directory: releaseB.directory,
    },
    unhealthy: {
      version: releaseU.entry.version,
      commit: releaseU.releaseJson.commit ?? null,
      directory: releaseU.directory,
    },
  }
  if (!releaseA.releaseJson.commit || !releaseB.releaseJson.commit)
    fail('Release directories must include RELEASE.json commit metadata')
  if (releaseA.releaseJson.commit === releaseB.releaseJson.commit) {
    fail('Releases A and B must be built from genuinely distinct application revisions/commits')
  }
  if (
    compareSemVer(releaseB.entry.version, releaseA.entry.version) <= 0 ||
    compareSemVer(releaseU.entry.version, releaseB.entry.version) <= 0
  ) {
    fail('Release versions must strictly increase A < B < unhealthy')
  }
  for (const release of [releaseA, releaseB, releaseU]) {
    const verified = await verifyReleaseDirectory(release.directory, {
      publicKey: publicKeyPem,
      requireOfficialFiles: true,
    })
    if (verified.version !== release.entry.version) {
      fail(`Release verification mismatch for ${release.directory}`)
    }
  }
  log(
    `disposable host architecture=${ARCH} A=${releaseA.entry.version} B=${releaseB.entry.version} unhealthy=${releaseU.entry.version}`,
  )

  const work = `/tmp/rackonte-systemd-rehearsal-${Date.now()}-${process.pid}`
  const providerRoot = join(work, 'provider')
  const artifactsRoot = join(providerRoot, 'artifacts')
  const catalogFile = join(providerRoot, 'release-catalog.json')
  mkdirSync(providerRoot, { recursive: true, mode: 0o700 })
  const releases = [releaseA, releaseB, releaseU]
  const staged = await stageRehearsalArtifacts(artifactsRoot, releases)
  const provider = createRehearsalProvider({
    catalogFile,
    artifactsRoot,
    registered: staged.registered,
  })
  const keepServices = process.env.RACKONTE_REHEARSAL_KEEP_SERVICES === '1'
  try {
    const signingKey = readFileSync(signingKeyFile, 'utf8')
    const catalog = buildRehearsalCatalog({
      baseUrl: provider.baseUrl,
      catalogFile,
      releases,
      signingKey,
    })
    report.artifactIntegrity.catalogUrl = provider.catalogUrl
    const integrity = await verifyProviderArtifacts({
      baseUrl: provider.baseUrl,
      releases,
      publicKey: publicKeyPem,
    })
    if (integrity.catalog.payload.generation !== catalog.payload.generation) {
      fail('Provider catalog generation changed during verification')
    }
    const unregisteredPath = `/artifacts/${encodeURIComponent(releaseA.entry.version)}/not-registered.tar.gz`
    const unregistered = await fetch(`${provider.baseUrl}${unregisteredPath}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (unregistered.status !== 404) {
      fail(`Provider unexpectedly served an unregistered path (HTTP ${unregistered.status})`)
    }
    report.artifactIntegrity.verified = integrity.artifacts.map((item) => ({
      version: item.version,
      component: item.component,
      architecture: item.architecture,
      name: item.name,
      url: item.url,
      sizeBytes: item.sizeBytes,
      checksum: item.checksum,
    }))
    report.artifactIntegrity.passed = true
    log(
      `verified ${integrity.artifacts.length} version-specific catalog artifacts through ${provider.baseUrl} before installation`,
    )

    const releaseDirA = join(ROOT, 'releases', releaseA.entry.version)
    mkdirSync(releaseDirA, { recursive: true, mode: 0o755 })
    const extract = Bun.spawnSync(
      [
        'tar',
        '-xzf',
        releaseA.archive,
        '--strip-components=1',
        '--no-same-owner',
        '-C',
        releaseDirA,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    if (extract.exitCode !== 0)
      fail(`Failed extracting initial release: ${extract.stderr.toString()}`)
    symlinkSync(releaseDirA, join(ROOT, 'current'))
    mkdirSync(join(ETC, 'updater'), { recursive: true, mode: 0o750 })
    mkdirSync('/var/lib/rackonte', { recursive: true, mode: 0o770 })
    mkdirSync(join(ETC, 'ssh-keys'), { recursive: true, mode: 0o750 })
    mkdirSync('/opt/rackonte/artifacts/agent', { recursive: true, mode: 0o755 })
    const secret = () => randomBytes(36).toString('base64')
    const adminPassword = `rehearsal-${randomBytes(12).toString('hex')}`
    const envFile = [
      'NODE_ENV=production',
      `APP_URL=${BASE_URL}`,
      'APP_PORT=3000',
      'APP_BIND_HOST=127.0.0.1',
      'AGENT_PUBLIC_URL=http://127.0.0.1:3001',
      'AGENT_PORT=3001',
      'AGENT_BIND_HOST=127.0.0.1',
      'ALLOW_INSECURE_HTTP=true',
      'DATA_DIR=/var/lib/rackonte',
      'DATABASE_PATH=/var/lib/rackonte/monitoring.sqlite',
      'BACKUP_DIR=/var/lib/rackonte/backups',
      'ARTIFACT_CACHE_DIR=/var/lib/rackonte/artifact-cache',
      'AGENT_ARTIFACTS_DIR=/opt/rackonte/artifacts/agent',
      'PROVISIONING_ARTIFACTS_DIR=/opt/rackonte/artifacts/agent',
      'OPERATING_MODE=provisioning',
      'PROVISIONING_ALLOWED_HOSTS=127.0.0.1',
      'PROVISIONING_KEY_DIR=/etc/rackonte/ssh-keys',
      `BETTER_AUTH_SECRET=${secret()}`,
      `MACHINE_TOKEN_PEPPER=${secret()}`,
      `ENCRYPTION_KEY=${secret()}`,
      'ADMIN_EMAIL=admin@example.com',
      `ADMIN_PASSWORD=${adminPassword}`,
      'DASHBOARD_PUBLIC=false',
      `TRUSTED_ORIGINS=${BASE_URL}`,
      'TRUSTED_PROXIES=127.0.0.1,::1',
      'LATENCY_ENABLED=false',
      'SPEEDTEST_ENABLED=false',
      'LOG_LEVEL=info',
    ].join('\n')
    writeFileSync(join(ETC, 'rackonte.env'), `${envFile}\n`, { mode: 0o640 })
    writeFileSync(join(ETC, 'provisioner.env'), `${envFile}\n`, { mode: 0o640 })
    run('bash', [join(releaseDirA, 'deploy/scripts/setup-coordinator.sh')], {
      env: { ...process.env, BUN_BIN: '/usr/bin/bun' },
    })
    chownSync(join(ETC, 'rackonte.env'), 0, 0)
    chownSync(join(ETC, 'provisioner.env'), 0, 0)
    chmodSync(join(ETC, 'rackonte.env'), 0o640)
    chmodSync(join(ETC, 'provisioner.env'), 0o640)
    run('chown', ['-R', 'rackonte-updater:rackonte', releaseDirA])
    const controlGid = Number(run('getent', ['group', 'rackonte-control']).split(':')[2])
    const provisionerGid = Number(run('getent', ['group', 'rackonte-provisioner']).split(':')[2])
    const provisionerUid = Number(run('getent', ['passwd', 'rackonte-provisioner']).split(':')[2])
    const publicKeyDest = join(ETC, 'updater/public.pem')
    copyFileSync(publicKeyFile, publicKeyDest)
    chmodSync(publicKeyDest, 0o640)
    chownSync(publicKeyDest, 0, controlGid)
    writeFileSync(
      join(ETC, 'updater/policy.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          mode: 'dashboard-approved',
          allowedChannels: ['stable'],
          catalogUrl: provider.catalogUrl,
          allowInsecureHttp: true,
          trustedKeyFiles: ['public.pem'],
          planTtlMinutes: 30,
        },
        null,
        2,
      )}\n`,
      { mode: 0o640 },
    )
    chmodSync(join(ETC, 'updater/policy.json'), 0o640)
    chownSync(join(ETC, 'updater/policy.json'), 0, controlGid)
    chownSync(join(ETC, 'ssh-keys'), provisionerUid, provisionerGid)
    chmodSync(join(ETC, 'ssh-keys'), 0o700)
    run('chown', ['rackonte:rackonte', '/opt/rackonte/artifacts/agent'])
    log('native release A installed, coordinator units/policy installed, services starting')
    run('systemctl', ['daemon-reload'])
    run('systemctl', [
      'start',
      'rackonte.service',
      'rackonte-provisioner.service',
      'rackonte-updater.service',
    ])
    await waitFor('coordinator socket', 30_000, () => existsSync(SOCKET))
    const socketMode = statSync(SOCKET).mode & 0o777
    if (socketMode !== 0o660) fail(`Unexpected coordinator socket mode ${socketMode.toString(8)}`)
    const policyMode = statSync(join(ETC, 'updater/policy.json')).mode & 0o777
    if (policyMode !== 0o640) fail('Operator policy permissions are not 0640')
    report.invariants.socketMode = socketMode.toString(8)
    report.invariants.policyMode = policyMode.toString(8)
    report.invariants.publicKeyMode = (statSync(publicKeyDest).mode & 0o777).toString(8)
    report.invariants.policyOwner = run('stat', ['-c', '%U:%G', join(ETC, 'updater/policy.json')])

    let cookie = ''
    const api = async <T>(
      path: string,
      method = 'GET',
      body?: unknown,
      expectStatus?: number,
    ): Promise<T> => {
      const response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          origin: BASE_URL,
          ...(cookie ? { cookie } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      })
      if (expectStatus && response.status !== expectStatus)
        fail(`${method} ${path} returned ${response.status}: ${await response.text()}`)
      if (!response.ok)
        fail(`${method} ${path} returned ${response.status}: ${await response.text()}`)
      return (await response.json()) as T
    }
    const health = async (version: string) => {
      try {
        const result = await fetch(`${BASE_URL}/api/v1/health`, {
          signal: AbortSignal.timeout(2500),
        })
        if (!result.ok) return false
        const json = (await result.json()) as { version: string }
        const ready = await fetch(`${BASE_URL}/api/v1/ready`, {
          signal: AbortSignal.timeout(2500),
        })
        if (!ready.ok) return false
        const readyJson = (await ready.json()) as {
          status: string
          database?: { reachable?: boolean }
        }
        return (
          json.version === version &&
          readyJson.status === 'ready' &&
          readyJson.database?.reachable === true
        )
      } catch {
        return false
      }
    }
    const active = (unit: string) => runQuiet('systemctl', ['is-active', '--quiet', unit])

    let server: ReturnType<typeof createRehearsalProvider> | null = provider
    try {
      await waitFor(`server ${releaseA.entry.version} readiness`, 90_000, () =>
        health(releaseA.entry.version),
      )
      const signIn = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { origin: BASE_URL, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'admin@example.com', password: adminPassword }),
      })
      if (!signIn.ok) fail(`Admin login failed: ${await signIn.text()}`)
      const setCookies = signIn.headers.getSetCookie?.() ?? []
      cookie = setCookies.map((item) => item.split(';')[0]).join('; ')
      if (!cookie) fail('Login did not set a session cookie')
      await api('/api/v1/software-updates/preferences', 'PATCH', { skipRelease: 'agent:0.6.3' })
      const preserved = async () => {
        const prefs = await api<{ skippedReleases: string[] }>(
          '/api/v1/software-updates/preferences',
        )
        return prefs.skippedReleases.includes('agent:0.6.3')
      }
      const prepare = async (version: string) => {
        const result = await api<{
          plan: {
            id: string
            from: string
            target: string
            digest: string
            migration: string
            backupRequired: boolean
            checks: string[]
          }
        }>('/api/v1/software-updates/server/prepare', 'POST', { version }, 202)
        const plan = result.plan
        if (!plan.backupRequired || !plan.checks.includes('compatible-database-schema'))
          fail('Installation plan preflight checks are incomplete')
        return plan
      }
      const submit = async (version: string, digest: string, at: number, id = randomUUID()) => {
        await api(
          '/api/v1/software-updates/server',
          'POST',
          {
            action: 'install',
            id,
            target: version,
            digest,
            at,
            confirmed: true,
          },
          202,
        )
        return id
      }
      const status = () =>
        api<{ history: Array<{ id: string; stage: string; target: string }>; mode: string }>(
          '/api/v1/software-updates/server',
        )
      const terminal = new Set(['completed', 'failed', 'recovered', 'cancelled', 'intervention'])
      const waitStage = (id: string, expected: string, timeoutMs = 240_000) =>
        waitFor(`update ${expected}`, timeoutMs, async () => {
          const current = await status().catch(() => null)
          const row = current?.history.find((item) => item.id === id)
          if (row && terminal.has(row.stage)) return row
          return false
        }).then((row) => {
          if (row.stage !== expected) fail(`Expected update stage ${expected}, got ${row.stage}`)
          return row
        })
      const checkBackup = (id: string) => {
        const backup = join(UPDATER_STATE, `${id}.sqlite`)
        if (!existsSync(backup)) fail(`Missing coordinator backup ${backup}`)
        const db = new Database(backup, { readonly: true })
        try {
          const result = db.query('pragma integrity_check').get() as { integrity_check: string }
          if (result.integrity_check !== 'ok') fail('Coordinator backup failed integrity check')
        } finally {
          db.close()
        }
      }
      if (!active('rackonte-provisioner.service')) fail('Provisioner worker did not start')
      await waitFor('database WAL mode', 15_000, () =>
        existsSync('/var/lib/rackonte/monitoring.sqlite-wal'),
      )
      report.invariants.walPresent = true

      log(
        '1/5 healthy A -> B upgrade with verified backup, worker stop/start and state preservation',
      )
      const planB = await prepare(releaseB.entry.version)
      const idB = await submit(releaseB.entry.version, planB.digest, Date.now())
      await waitStage(idB, 'completed')
      await waitFor(`server ${releaseB.entry.version} readiness`, 60_000, () =>
        health(releaseB.entry.version),
      )
      checkBackup(idB)
      if (!(await preserved())) fail('Application settings did not survive upgrade')
      if (!active('rackonte-provisioner.service') || !active('rackonte-updater.service'))
        fail('Worker or coordinator did not resume after update')
      report.steps.push({ name: 'healthy-upgrade-a-to-b', status: 'passed', detail: idB })

      log('2/5 unhealthy U upgrade fails verification and recovers to B')
      const planU = await prepare(releaseU.entry.version)
      const idU = await submit(releaseU.entry.version, planU.digest, Date.now())
      await waitStage(idU, 'recovered')
      await waitFor(`recovered server ${releaseB.entry.version} readiness`, 60_000, () =>
        health(releaseB.entry.version),
      )
      checkBackup(idU)
      if (!(await preserved())) fail('Application settings did not survive recovery')
      if (!active('rackonte-provisioner.service')) fail('Provisioner did not resume after recovery')
      report.steps.push({ name: 'unhealthy-upgrade-recovery', status: 'passed', detail: idU })

      log('3/5 scheduled operation persists across coordinator restart and cancels safely')
      const planU2 = await prepare(releaseU.entry.version)
      const cancelId = randomUUID()
      const scheduledAt = Date.now() + 600_000
      await submit(releaseU.entry.version, planU2.digest, scheduledAt, cancelId)
      run('systemctl', ['restart', 'rackonte-updater.service'])
      await waitFor('coordinator restart', 30_000, () => active('rackonte-updater.service'))
      const afterRestart = await status()
      if (!afterRestart.history.some((item) => item.id === cancelId && item.stage === 'scheduled'))
        fail('Scheduled update did not persist across coordinator restart')
      await api(
        '/api/v1/software-updates/server',
        'POST',
        {
          action: 'cancel',
          id: cancelId,
          target: releaseU.entry.version,
          digest: planU2.digest,
          at: scheduledAt,
          confirmed: true,
        },
        202,
      )
      await waitStage(cancelId, 'cancelled')
      report.steps.push({ name: 'scheduled-cancel-restart', status: 'passed', detail: cancelId })

      log('4/5 operator trust/ownership and service invariants verified')
      const statPolicy = statSync(join(ETC, 'updater/policy.json'))
      if ((statPolicy.mode & 0o007) !== 0) fail('Policy file is world-accessible')
      if ((statSync(join(ETC, 'updater')).mode & 0o007) !== 0)
        fail('Operator updater directory is world-accessible')
      if (
        !active('rackonte.service') ||
        !active('rackonte-updater.service') ||
        !active('rackonte-provisioner.service')
      )
        fail('Expected services are not all active before interruption scenario')
      report.steps.push({
        name: 'operator-trust-invariants',
        status: 'passed',
        detail: 'modes/service active checks',
      })

      log(
        '5/5 interrupted coordinator operation is classified as intervention; manual recovery from B',
      )
      const planKill = await prepare(releaseU.entry.version)
      const killId = await submit(releaseU.entry.version, planKill.digest, Date.now())
      await waitFor('update checking stage before interruption', 60_000, async () => {
        const current = await status().catch(() => null)
        const row = current?.history.find((item) => item.id === killId)
        return row?.stage === 'checking'
      })
      const updaterPid = run('systemctl', [
        'show',
        '-p',
        'MainPID',
        '--value',
        'rackonte-updater.service',
      ])
      if (!/^\d+$/.test(updaterPid) || updaterPid === '0') fail('Could not determine updater PID')
      run('kill', ['-9', updaterPid])
      await waitFor('coordinator automatic restart', 30_000, async () => {
        const newPid = run('systemctl', [
          'show',
          '-p',
          'MainPID',
          '--value',
          'rackonte-updater.service',
        ])
        return (
          /^\d+$/.test(newPid) &&
          newPid !== '0' &&
          newPid !== updaterPid &&
          active('rackonte-updater.service')
        )
      })
      const readHistoryStage = (id: string): string | null => {
        try {
          const db = new Database(join(UPDATER_STATE, 'history.db'), { readonly: true })
          try {
            const row = db.query('select stage from updates where id=?').get(id) as {
              stage?: string
            } | null
            return row?.stage ?? null
          } finally {
            db.close()
          }
        } catch {
          return null
        }
      }
      await waitFor(
        'intervention history after interrupted checking',
        30_000,
        () => readHistoryStage(killId) === 'intervention',
      )
      checkBackup(killId)
      // The unhealthy activated application is crash-looping and the API is unavailable;
      // verify the persisted intervention journal directly before manual recovery.
      // Manual operator recovery: switch the symlink back to the last known good release and start services.
      runQuiet('systemctl', ['stop', 'rackonte.service'])
      const tmpLink = join(ROOT, `manual-recovery-${Date.now()}`)
      symlinkSync(join(ROOT, 'releases', releaseB.entry.version), tmpLink)
      const { renameSync } = await import('node:fs')
      renameSync(tmpLink, join(ROOT, 'current'))
      run('systemctl', ['start', 'rackonte.service'])
      if (!active('rackonte-provisioner.service'))
        run('systemctl', ['start', 'rackonte-provisioner.service'])
      await waitFor(`manual recovered server ${releaseB.entry.version} readiness`, 60_000, () =>
        health(releaseB.entry.version),
      )
      if (!active('rackonte-updater.service')) fail('Coordinator stopped after manual recovery')
      const persisted = await status()
      if (!persisted.history.some((item) => item.id === killId && item.stage === 'intervention'))
        fail('Interrupted update intervention record was lost after manual recovery')
      if (readHistoryStage(killId) !== 'intervention')
        fail('Interrupted update intervention stage changed unexpectedly')
      report.steps.push({
        name: 'interrupted-operation-intervention',
        status: 'passed',
        detail: killId,
      })

      log('SUCCESS: real systemd/polkit native upgrade, recovery and interruption rehearsal passed')
      log(`Inspect: journalctl -u rackonte-updater -u rackonte; backups under ${UPDATER_STATE}`)
    } finally {
      server?.stop()
      server = null
    }
  } finally {
    provider.stop()
    if (!keepServices) {
      for (const unit of [
        'rackonte.service',
        'rackonte-provisioner.service',
        'rackonte-updater.service',
      ]) {
        runQuiet('systemctl', ['stop', unit])
      }
    }
    rmSync(work, { recursive: true, force: true })
  }
}

const report: RehearsalReport = {
  schemaVersion: 1,
  status: 'running',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  architecture: null,
  host: { kernel: 'unknown', virtualization: 'unknown' },
  releases: {},
  artifactIntegrity: { catalogUrl: null, verified: [], passed: false },
  steps: [],
  invariants: {},
  error: null,
}
try {
  await main(report)
  report.status = 'passed'
} catch (error) {
  report.status = 'failed'
  report.error = error instanceof Error ? error.message : String(error)
  console.error(`[native-systemd-rehearsal] FAILED: ${report.error}`)
  process.exitCode = 1
} finally {
  const reportFile = writeReport(report)
  console.log(`[native-systemd-rehearsal] report: ${reportFile}`)
}
