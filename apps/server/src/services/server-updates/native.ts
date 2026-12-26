import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { compareSemVer } from '@monitoring/shared/semver.ts'
import { z } from 'zod'
import { verifyCatalogEnvelope } from '../software-updates/catalog.ts'
import type { Adapter, Plan } from './lifecycle.ts'

const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const approval = z
  .object({
    from: z.string().regex(semverPattern),
    target: z.string().regex(semverPattern),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    migration: z.string().min(1),
    workers: z.boolean(),
    recovery: z.enum(['unchanged-schema', 'manual-restore']),
    protocol: z.literal(1),
    manualActions: z.literal(false),
  })
  .strict()

export const policySchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    mode: z.enum(['disabled', 'manual', 'dashboard-approved']).default('manual'),
    allowedChannels: z
      .array(z.enum(['stable', 'beta']))
      .min(1)
      .max(2)
      .default(['stable']),
    catalogUrl: z.string().min(1).max(2048).optional(),
    allowInsecureHttp: z.boolean().optional(),
    allowDatabaseMigrations: z.boolean().default(false),
    planTtlMinutes: z.number().int().min(5).max(240).optional(),
    trustedKeyFiles: z.array(z.string().min(1).max(128)).min(1).max(10).optional(),
  })
  .strict()
export type CoordinatorPolicy = z.infer<typeof policySchema>

export const prepareRequest = z
  .object({
    operation: z.literal('prepare'),
    releaseId: z.string().min(1).max(200).optional(),
    version: z.string().regex(semverPattern),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    architecture: z.enum(['amd64', 'arm64']),
    actor: z.string().min(1).max(128),
  })
  .strict()
export type PrepareRequest = z.infer<typeof prepareRequest>

const preparedPlan = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().uuid(),
    createdAt: z.number(),
    expiresAt: z.number(),
    from: z.string().regex(semverPattern),
    target: z.string().regex(semverPattern),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    migration: z.string().min(1),
    releaseId: z.string().min(1),
    channel: z.enum(['stable', 'beta']),
    architecture: z.enum(['amd64', 'arm64']),
    downloadSize: z.number().int().positive(),
    checks: z.array(z.string()),
    fingerprint: z.string().min(1),
    archive: z.string().min(1),
    actor: z.string().min(1),
  })
  .strict()
type PreparedPlan = z.infer<typeof preparedPlan>

export interface InstallationPlan {
  id: string
  createdAt: number
  expiresAt: number
  from: string
  target: string
  digest: string
  migration: string
  releaseId: string
  channel: 'stable' | 'beta'
  architecture: 'amd64' | 'arm64'
  downloadSize: number
  checks: string[]
  backupRequired: boolean
  expectedInterruption: string
  rollback: string
}

function check(
  condition: unknown,
  message = 'Native update prerequisite failed',
): asserts condition {
  if (!condition) throw Error(message)
}
function json(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'))
}
function database<T>(file: string, fn: (db: Database) => T): T {
  const db = new Database(file, { readonly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
function schema(db: Database) {
  return JSON.stringify([
    db.query('select * from __drizzle_migrations order by id').all(),
    db.query('select name,sql from sqlite_schema where sql is not null order by name').all(),
  ])
}
function readMigrationSql(folder: string, tag: string): string {
  check(/^[0-9A-Za-z._-]+$/.test(tag), 'Invalid migration tag in release journal')
  try {
    return readFileSync(join(folder, `${tag}.sql`), 'utf8')
  } catch {
    throw Error('Release migration file is missing')
  }
}
function validateDatabaseMigrations(
  currentDir: string,
  targetDir: string,
  migration: string,
  allowMigrations: boolean,
) {
  const currentFolder = join(currentDir, 'packages/database/migrations')
  const targetFolder = join(targetDir, 'packages/database/migrations')
  const targetJournal = json(join(targetFolder, 'meta/_journal.json')) as {
    entries: Array<{
      idx: number
      version: string
      when: number
      tag: string
      breakpoints?: boolean
    }>
  }
  check(
    Array.isArray(targetJournal.entries) && targetJournal.entries.length > 0,
    'Release migration journal is invalid',
  )
  check(
    targetJournal.entries.at(-1)?.tag === migration,
    'Release migration does not match target manifest',
  )
  if (Bun.spawnSync(['/usr/bin/diff', '-qr', currentFolder, targetFolder]).success) return
  check(allowMigrations, 'Database migrations changed; manual upgrade required')
  const currentJournal = json(join(currentFolder, 'meta/_journal.json')) as {
    entries: typeof targetJournal.entries
  }
  check(
    Array.isArray(currentJournal.entries) &&
      currentJournal.entries.length <= targetJournal.entries.length,
    'Release cannot remove database migrations',
  )
  for (let index = 0; index < currentJournal.entries.length; index++) {
    const currentEntry = currentJournal.entries[index]!
    const targetEntry = targetJournal.entries[index]
    check(
      targetEntry && JSON.stringify(currentEntry) === JSON.stringify(targetEntry),
      'Release modifies existing database migrations',
    )
    check(
      readMigrationSql(currentFolder, currentEntry.tag) ===
        readMigrationSql(targetFolder, currentEntry.tag),
      'Release modifies existing database migrations',
    )
  }
  check(
    targetJournal.entries.length > currentJournal.entries.length,
    'Database migrations changed; manual upgrade required',
  )
  let previousWhen = currentJournal.entries.at(-1)?.when ?? Number.NEGATIVE_INFINITY
  for (let index = currentJournal.entries.length; index < targetJournal.entries.length; index++) {
    const entry = targetJournal.entries[index]!
    check(entry.idx === index, 'Release migration journal is not contiguous')
    check(
      Number.isSafeInteger(entry.when) && entry.when > previousWhen,
      'Release migration ordering is invalid',
    )
    previousWhen = entry.when
    check(readMigrationSql(targetFolder, entry.tag).trim().length > 0, 'Release migration is empty')
  }
}
function migrationLedgerMatches(source: string, releaseDir: string, migration: string): boolean {
  try {
    const folder = join(releaseDir, 'packages/database/migrations')
    const journal = json(join(folder, 'meta/_journal.json')) as {
      entries: Array<{ tag: string; when: number }>
    }
    if (!Array.isArray(journal.entries) || journal.entries.at(-1)?.tag !== migration) return false
    const expected = journal.entries.map((entry) => ({
      hash: createHash('sha256').update(readMigrationSql(folder, entry.tag)).digest('hex'),
      created_at: entry.when,
    }))
    const actual = database(source, (db) =>
      db.query('select hash, created_at from __drizzle_migrations order by created_at asc').all(),
    ) as Array<{ hash: string; created_at: number }>
    return (
      actual.length === expected.length &&
      actual.every(
        (row, index) =>
          row.hash === expected[index]?.hash &&
          Number(row.created_at) === expected[index]?.created_at,
      )
    )
  } catch {
    return false
  }
}
function isWithin(root: string, candidate: string) {
  return candidate === root || candidate.startsWith(`${root}/`)
}
function preparedDir(state: string) {
  const dir = join(state, 'prepared')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function cleanupPreparedPlans(state: string) {
  const dir = join(state, 'prepared')
  if (!existsSync(dir)) return
  const now = Date.now()
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const parsed = preparedPlan.parse(json(join(dir, name)))
      if (parsed.expiresAt > now) continue
      const planFile = join(dir, name)
      const archive = join(dir, parsed.archive)
      if (existsSync(planFile)) unlinkSync(planFile)
      if (existsSync(archive)) unlinkSync(archive)
    } catch {
      // Malformed records cannot authorize installation.
    }
  }
}

export function loadCoordinatorPolicy(inbox: string): CoordinatorPolicy | null {
  const file = join(inbox, 'policy.json')
  if (!existsSync(file)) return null
  return policySchema.parse(json(file))
}

export function coordinatorPolicySummary(inbox: string) {
  try {
    const policy = loadCoordinatorPolicy(inbox)
    if (!policy)
      return { configured: false, mode: 'manual' as const, allowDatabaseMigrations: false }
    return {
      configured: true,
      mode: policy.mode,
      allowedChannels: policy.allowedChannels,
      catalogConfigured: Boolean(
        policy.catalogUrl || existsSync(join(inbox, 'release-catalog.json')),
      ),
      dashboardApproved: policy.mode === 'dashboard-approved',
      allowDatabaseMigrations: policy.allowDatabaseMigrations,
    }
  } catch {
    return {
      configured: true,
      mode: 'invalid' as const,
      dashboardApproved: false,
      allowDatabaseMigrations: false,
    }
  }
}

function trustedKeys(inbox: string, policy: CoordinatorPolicy | null): string {
  const files = policy?.trustedKeyFiles ?? ['public.pem']
  const keys = files.map((name) => {
    check(
      !name.includes('/') && !name.includes('\\') && !name.includes('..'),
      'Invalid trusted key file',
    )
    const file = join(inbox, name)
    check(existsSync(file), 'Trusted release public key is missing')
    return readFileSync(file, 'utf8').trim()
  })
  return keys.join('\n')
}

function inspectCurrentState(source: string, current: string, actor?: string) {
  const manifest = json(join(current, 'version.json')) as {
    server: string
    agentProtocol: number
    databaseMigration: string
  }
  check(manifest.agentProtocol === 1, 'Unsupported agent protocol')
  const fingerprint = database(source, (db) => {
    if (actor)
      check(
        db
          .query("select id from user where id=? and role='admin' and coalesce(banned,0)=0")
          .get(actor),
        'Administrator authorization required',
      )
    check(
      !db
        .query(
          "select 1 from provisioning_jobs where status in ('running','queued','retrying') limit 1",
        )
        .get(),
      'Active provisioning jobs block update',
    )
    check(
      !db
        .query(
          `select 1 from rollouts r
           where r.status in ('running','paused')
             and exists (
               select 1 from provisioning_jobs j
               where j.rollout_id=r.id
                 and j.status in ('queued','running','retrying','paused')
             )
           limit 1`,
        )
        .get(),
      'Active rollouts block update',
    )
    const migrations = db.query('select created_at from __drizzle_migrations order by id').all()
    const journal = json(join(current, 'packages/database/migrations/meta/_journal.json')) as {
      entries: Array<{ tag: string; when: number }>
    }
    check(
      journal.entries.at(-1)?.tag === manifest.databaseMigration &&
        JSON.stringify(migrations) ===
          JSON.stringify(journal.entries.map((entry) => ({ created_at: entry.when }))),
      'Database migration state is inconsistent with the installed release',
    )
    return schema(db)
  })
  return { manifest, fingerprint }
}

function archivePaths(archive: string) {
  const list = Bun.spawnSync(['/usr/bin/tar', '-tzf', archive])
  check(list.success, 'Release archive could not be listed')
  const paths = new TextDecoder().decode(list.stdout).split('\n').filter(Boolean)
  check(paths.length > 0, 'Release archive is empty')
  let top: string | null = null
  for (const path of paths) {
    check(!path.startsWith('/') && !path.includes('\\'), 'Unsafe archive path')
    const segments = path.split('/')
    check(!segments.includes('..'), 'Unsafe archive path')
    if (top === null) top = segments[0]!
    check(segments[0] === top, 'Unexpected release archive layout')
  }
  const verbose = Bun.spawnSync(['/usr/bin/tar', '-tvzf', archive])
  check(verbose.success, 'Release archive could not be inspected')
  for (const line of new TextDecoder().decode(verbose.stdout).split('\n').filter(Boolean)) {
    const type = line[0]
    check(type === '-' || type === 'd', 'Archive contains unsupported file types or links')
  }
}

function requireExtractedReleaseFile(dir: string, name: string): string {
  const file = join(dir, name)
  let stats: ReturnType<typeof statSync>
  try {
    stats = statSync(file)
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown'
    const detail =
      code === 'ENOENT' ? `missing required file "${name}"` : `cannot inspect file "${name}"`
    throw Error(`Release archive layout is incomplete: ${detail} at ${file} (${code})`)
  }
  check(
    stats.isFile(),
    `Release archive layout is incomplete: "${name}" is not a regular file at ${file}`,
  )
  return file
}

export function validateExtractedRelease(
  dir: string,
  current: string,
  target: string,
  migration: string,
  allowMigrations: boolean,
) {
  const versionFile = requireExtractedReleaseFile(dir, 'version.json')
  const manifest = json(versionFile) as {
    server: string
    databaseMigration: string
    agentProtocol: number
  }
  check(
    manifest.server === target &&
      manifest.databaseMigration === migration &&
      manifest.agentProtocol === 1,
    'Release metadata does not match the approved plan',
  )
  for (const name of ['apps/server/dist/index.js', 'apps/web/dist/index.html', 'RELEASE.json']) {
    requireExtractedReleaseFile(dir, name)
  }
  check(
    (json(requireExtractedReleaseFile(dir, 'RELEASE.json')) as { version?: string }).version ===
      target,
    'Release manifest version mismatch',
  )
  validateDatabaseMigrations(current, dir, migration, allowMigrations)
}

function extractArchive(archive: string, dest: string) {
  const mask = process.umask(0o022)
  try {
    const result = Bun.spawnSync(
      [
        '/usr/bin/tar',
        '-xzf',
        archive,
        '--no-same-owner',
        '--no-same-permissions',
        '--strip-components=1',
        '-C',
        dest,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    check(result.success, 'Release extraction failed')
  } finally {
    process.umask(mask)
  }
}

function assertTrustedUrl(raw: string, policy: CoordinatorPolicy, label: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw Error(`${label} URL is invalid`)
  }
  check(!url.username && !url.password, `${label} URL must not contain credentials`)
  if (url.protocol === 'https:') return url
  const loopback =
    url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1'
  check(
    url.protocol === 'http:' && policy.allowInsecureHttp === true && loopback,
    `${label} URL must use HTTPS (insecure HTTP is limited to explicit loopback tests)`,
  )
  return url
}

async function downloadArtifact(
  url: URL,
  destination: string,
  expectedSize: number,
  expectedDigest: string,
) {
  let current = url
  let response: Response | null = null
  for (let redirect = 0; redirect <= 3; redirect++) {
    response = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      check(Boolean(location) && redirect < 3, 'Too many artifact redirects')
      const next = new URL(location!, current)
      check(next.protocol === 'https:' || next.protocol === current.protocol, 'Unsafe redirect')
      current = next
      continue
    }
    break
  }
  if (!response?.ok || !response.body) throw Error('Artifact download failed')
  const handle = openSync(destination, 'w', 0o600)
  const hash = createHash('sha256')
  let size = 0
  try {
    const reader = response.body!.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      check(size <= expectedSize, 'Artifact exceeds catalog size')
      hash.update(value)
      writeSync(handle, value)
    }
  } finally {
    closeSync(handle)
  }
  check(size === expectedSize, 'Artifact size mismatch')
  check(hash.digest('hex') === expectedDigest, 'Artifact checksum mismatch')
}

export async function prepareCoordinatorRelease(input: {
  root: string
  state: string
  source: string
  inbox: string
  request: PrepareRequest
}): Promise<InstallationPlan> {
  const { root, state, source, inbox, request } = input
  const policy = loadCoordinatorPolicy(inbox)
  check(
    policy?.mode === 'dashboard-approved',
    'Coordinator policy does not allow dashboard-approved staging',
  )
  cleanupPreparedPlans(state)
  const actualArchitecture =
    process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null
  check(
    process.platform === 'linux' && actualArchitecture === request.architecture,
    'Release architecture does not match this host',
  )
  const current = join(root, 'current')
  const currentState = inspectCurrentState(source, current, undefined)
  const { manifest, fingerprint } = currentState
  check(compareSemVer(request.version, manifest.server) > 0, 'Target version must be newer')
  database(source, (db) => {
    check(
      db
        .query("select id from user where id=? and role='admin' and coalesce(banned,0)=0")
        .get(request.actor),
      'Administrator authorization required',
    )
  })
  let catalogRaw: unknown
  if (policy.catalogUrl) {
    const url = assertTrustedUrl(policy.catalogUrl, policy, 'Catalog')
    try {
      const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      check(response.ok, 'Trusted release catalog unavailable')
      const text = await response.text()
      check(Buffer.byteLength(text) <= 1024 * 1024, 'Trusted release catalog is too large')
      catalogRaw = JSON.parse(text)
    } catch (error) {
      if (error instanceof Error && error.message.includes('catalog')) throw error
      throw Error('Trusted release catalog unavailable')
    }
  } else {
    const file = join(inbox, 'release-catalog.json')
    check(existsSync(file), 'Trusted release catalog is not configured')
    catalogRaw = json(file)
  }
  const { payload } = verifyCatalogEnvelope(catalogRaw, trustedKeys(inbox, policy))
  const entry = payload.releases.find(
    (item) =>
      item.component === 'server' &&
      item.version === request.version &&
      (!request.releaseId || item.releaseId === request.releaseId),
  )
  check(entry && !entry.revokedAt, 'Requested release is not present or was revoked')
  check(
    (entry.channel === 'stable' || entry.channel === 'beta') &&
      policy.allowedChannels.includes(entry.channel),
    'Release channel is not allowed by coordinator policy',
  )
  if (entry.databaseMigration !== manifest.databaseMigration) {
    check(
      policy.allowDatabaseMigrations,
      'Database migrations changed; this release requires manual upgrade',
    )
  }
  if (entry.protocolRange)
    check(
      entry.protocolRange.minimum <= 1 && entry.protocolRange.maximum >= 1,
      'Release protocol range is incompatible',
    )
  const artifact = entry.artifacts.find(
    (item) =>
      item.architecture === request.architecture &&
      item.platform === 'linux' &&
      item.checksum === request.digest,
  )
  check(artifact, 'Release artifact does not match approved identity')
  check(
    Boolean(artifact!.url) || Boolean(policy.catalogUrl),
    'Release artifact has no trusted download URL',
  )
  const artifactUrl = assertTrustedUrl(
    new URL(
      artifact!.url ?? artifact!.name,
      policy.catalogUrl ?? 'https://release.invalid/',
    ).toString(),
    policy,
    'Artifact',
  )
  const storage = statfsSync(state)
  check(
    storage.bavail * storage.bsize > artifact!.sizeBytes * 2 + 67_108_864,
    'Insufficient coordinator storage',
  )
  const disk = statfsSync(root)
  check(disk.bavail * disk.bsize > artifact!.sizeBytes * 10, 'Insufficient installation storage')
  const dir = preparedDir(state)
  const id = randomUUID()
  const archive = join(dir, `${id}.tar.gz`)
  const partial = `${archive}.part`
  try {
    await downloadArtifact(artifactUrl, partial, artifact!.sizeBytes, request.digest)
    renameSync(partial, archive)
  } catch (error) {
    try {
      unlinkSync(partial)
    } catch {}
    throw error
  }
  try {
    archivePaths(archive)
    const extracted = join(dir, `extract-${id}`)
    mkdirSync(extracted, { recursive: true, mode: 0o700 })
    try {
      extractArchive(archive, extracted)
      validateExtractedRelease(
        extracted,
        current,
        entry.version,
        entry.databaseMigration ?? manifest.databaseMigration,
        policy.allowDatabaseMigrations,
      )
    } finally {
      rmSync(extracted, { recursive: true, force: true })
    }
    const now = Date.now()
    const record: PreparedPlan = {
      schemaVersion: 1,
      id,
      createdAt: now,
      expiresAt: now + (policy.planTtlMinutes ?? 30) * 60_000,
      from: manifest.server,
      target: entry.version,
      digest: request.digest,
      migration: entry.databaseMigration ?? manifest.databaseMigration,
      releaseId: entry.releaseId,
      channel: entry.channel as 'stable' | 'beta',
      architecture: request.architecture,
      downloadSize: artifact!.sizeBytes,
      checks: [
        'trusted-release-metadata',
        'compatible-architecture',
        'compatible-database-schema',
        'sufficient-disk-space',
        'no-conflicting-operations',
        'coordinator-available',
      ],
      fingerprint,
      archive: `${id}.tar.gz`,
      actor: request.actor,
    }
    const planFile = join(dir, `${id}.json`)
    writeFileSync(planFile, JSON.stringify(record), { mode: 0o600 })
    chmodSync(planFile, 0o600)
    return {
      id,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      from: record.from,
      target: record.target,
      digest: record.digest,
      migration: record.migration,
      releaseId: record.releaseId,
      channel: record.channel,
      architecture: record.architecture,
      downloadSize: record.downloadSize,
      checks: record.checks,
      backupRequired: true,
      expectedInterruption:
        'The server is unavailable briefly while the application restarts and health checks pass.',
      rollback:
        'Automatic rollback to the previous compatible release is attempted if verification fails; the verified database backup is preserved.',
    }
  } catch (error) {
    try {
      unlinkSync(archive)
    } catch {}
    throw error
  }
}

const scopedBackupScript = `
import { Database } from 'bun:sqlite'
const [source, destination, baseline] = process.argv.slice(1)
function schema(db) {
  return JSON.stringify([
    db.query('select * from __drizzle_migrations order by id').all(),
    db.query('select name,sql from sqlite_schema where sql is not null order by name').all(),
  ])
}
try {
  if (!source || !destination || !baseline) throw new Error('Backup worker arguments are missing')
  const sourceDb = new Database(source, { readonly: true })
  try {
    if (
      sourceDb
        .query("select 1 from provisioning_jobs where status in ('running','queued','retrying') limit 1")
        .get()
    ) {
      throw new Error('Active provisioning jobs block update')
    }
    try {
      sourceDb.query('VACUUM INTO ?').run(destination)
    } catch (error) {
      throw new Error(
        'Backup failed: ' + (error instanceof Error ? error.message : String(error)),
      )
    }
  } finally {
    sourceDb.close()
  }
  const backupDb = new Database(destination, { readonly: true })
  try {
    const integrity = backupDb.query('pragma integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error('Backup integrity check failed')
    if (schema(backupDb) !== baseline) throw new Error('Backup schema mismatch')
  } finally {
    backupDb.close()
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
`

async function runScopedBackup(source: string, destination: string, baseline: string) {
  const cmd = [process.execPath, '-e', scopedBackupScript, source, destination, baseline]
  // Keep the large database copy out of the way of the maintenance listener.
  if (existsSync('/usr/bin/nice')) cmd.unshift('/usr/bin/nice', '-n', '19')
  if (existsSync('/usr/bin/ionice')) cmd.unshift('/usr/bin/ionice', '-c', '2', '-n', '7')
  const child = Bun.spawn({ cmd, stdout: 'ignore', stderr: 'pipe' })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill()
  }, 30 * 60_000)
  try {
    const [stderr, exitCode] = await Promise.all([
      new Response(child.stderr as ReadableStream).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw Error(
        timedOut
          ? 'Backup worker timed out'
          : stderr.trim() || `Backup worker exited with code ${exitCode}`,
      )
    }
  } finally {
    clearTimeout(timer)
  }
}

export function nativeAdapter(
  root: string,
  state: string,
  source: string,
  inbox: string,
  control: (action: 'start' | 'stop') => Promise<void>,
  ready: (version: string) => Promise<void>,
): Adapter {
  const current = join(root, 'current')
  const release = (version: string) => join(root, 'releases', version)
  let baseline = ''
  let baselineMigration = ''
  let allowMigrations = false
  let archive = ''
  let plan: Plan | undefined
  let activePreparedId: string | null = null

  function preparedPlans(): PreparedPlan[] {
    const dir = join(state, 'prepared')
    if (!existsSync(dir)) return []
    const now = Date.now()
    const plans: PreparedPlan[] = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const parsed = preparedPlan.parse(json(join(dir, name)))
        if (parsed.expiresAt <= now) continue
        plans.push(parsed)
      } catch {
        // Ignore malformed staging records; they cannot authorize installation.
      }
    }
    return plans.sort((a, b) => b.createdAt - a.createdAt)
  }

  function inspectPrepared(
    actor: string | undefined,
    expected?: { target?: string; digest?: string },
  ): Plan {
    const policy = loadCoordinatorPolicy(inbox)
    check(
      policy?.mode === 'dashboard-approved',
      'Coordinator policy does not allow dashboard updates',
    )
    const manifest = json(join(current, 'version.json')) as {
      server: string
      agentProtocol: number
      databaseMigration: string
    }
    const hostArch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null
    check(process.platform === 'linux' && hostArch, 'Unsupported update host platform')
    const candidates = preparedPlans().filter(
      (candidate) =>
        candidate.from === manifest.server &&
        candidate.architecture === hostArch &&
        (candidate.migration === manifest.databaseMigration || policy.allowDatabaseMigrations) &&
        (!expected?.target || candidate.target === expected.target) &&
        (!expected?.digest || candidate.digest === expected.digest),
    )
    check(candidates.length > 0, 'No unexpired prepared installation plan matches this request')
    const selected = candidates[0]!
    const archivePath = join(state, 'prepared', selected.archive)
    check(
      existsSync(archivePath) &&
        isWithin(join(state, 'prepared'), realpathSync(archivePath)) &&
        statSync(archivePath).isFile() &&
        statSync(archivePath).size === selected.downloadSize &&
        createHash('sha256').update(readFileSync(archivePath)).digest('hex') === selected.digest,
      'Prepared artifact is missing or changed',
    )
    const stateCheck = inspectCurrentState(source, current, actor)
    check(
      stateCheck.fingerprint === selected.fingerprint,
      'Installation state changed after the plan was prepared',
    )
    const storage = statfsSync(state)
    check(
      storage.bavail * storage.bsize > selected.downloadSize * 2 + 67_108_864,
      'Insufficient coordinator storage',
    )
    const disk = statfsSync(root)
    check(
      disk.bavail * disk.bsize > selected.downloadSize * 10,
      'Insufficient installation storage',
    )
    if (actor) {
      baseline = selected.fingerprint
      baselineMigration = manifest.databaseMigration
      allowMigrations =
        selected.migration !== manifest.databaseMigration && policy.allowDatabaseMigrations
      archive = archivePath
      activePreparedId = selected.id
      plan = {
        from: selected.from,
        target: selected.target,
        digest: selected.digest,
        migration: selected.migration,
        planId: selected.id,
        releaseId: selected.releaseId,
        channel: selected.channel,
        expiresAt: selected.expiresAt,
        checks: selected.checks,
        downloadSize: selected.downloadSize,
      }
    }
    return {
      from: selected.from,
      target: selected.target,
      digest: selected.digest,
      migration: selected.migration,
      planId: selected.id,
      releaseId: selected.releaseId,
      channel: selected.channel,
      expiresAt: selected.expiresAt,
      checks: selected.checks,
      downloadSize: selected.downloadSize,
    }
  }

  function inspectManual(
    actor: string | undefined,
    expected?: { target?: string; digest?: string },
  ): Plan {
    const approved = approval.parse(json(join(inbox, 'approval.json')))
    const { from, target, digest, migration, recovery } = approved
    check(
      process.platform === 'linux' &&
        ['arm64', 'x64'].includes(process.arch) &&
        compareSemVer(target, from) > 0,
    )
    check(realpathSync(current) === release(from))
    check(
      (!expected?.target || expected.target === target) &&
        (!expected?.digest || expected.digest === digest),
      'Requested release does not match the approved plan',
    )
    const arch = process.arch === 'x64' ? 'amd64' : 'arm64'
    const { payload } = verifyCatalogEnvelope(
      json(join(inbox, 'release-catalog.json')),
      join(inbox, 'public.pem'),
    )
    const entry = payload.releases.find(
      (e) => e.component === 'server' && e.version === target && e.channel === 'stable',
    )
    const artifact = entry?.artifacts.find(
      (a) => a.architecture === arch && a.platform === 'linux' && a.checksum === digest,
    )
    check(artifact && entry?.databaseMigration === migration)
    const file = join(inbox, artifact.name)
    check(
      statSync(file).size === artifact.sizeBytes &&
        createHash('sha256').update(readFileSync(file)).digest('hex') === digest,
    )
    const manifest = json(join(current, 'version.json')) as {
      server: string
      agentProtocol: number
      databaseMigration: string
    }
    check(manifest.server === from && manifest.agentProtocol === 1)
    const migrationChanged = manifest.databaseMigration !== migration
    check(
      migrationChanged ? recovery === 'manual-restore' : recovery === 'unchanged-schema',
      'Approved recovery policy does not match database migration change',
    )
    const storage = statfsSync(state)
    check(storage.bavail * storage.bsize > statSync(source).size * 2 + 67108864)
    const disk = statfsSync(root)
    check(disk.bavail * disk.bsize > artifact.sizeBytes * 10)
    const fingerprint = inspectCurrentState(source, current, actor).fingerprint
    if (actor) {
      baseline = fingerprint
      baselineMigration = manifest.databaseMigration
      allowMigrations = migrationChanged
      archive = file
      plan = { from, target, digest, migration }
    }
    return { from, target, digest, migration }
  }

  return {
    inspect(actor, expected) {
      const policy = loadCoordinatorPolicy(inbox)
      if (policy?.mode === 'disabled')
        throw Error('Coordinator updates are disabled by operator policy')
      check(
        realpathSync(current) ===
          release((json(join(current, 'version.json')) as { server: string }).server),
      )
      if (policy?.mode === 'dashboard-approved') return inspectPrepared(actor, expected)
      return inspectManual(actor, expected)
    },
    prepare(p) {
      check(plan?.digest === p.digest)
      const dest = release(p.target)
      check(!existsSync(dest))
      const bytes = readFileSync(archive)
      check(createHash('sha256').update(bytes).digest('hex') === p.digest)
      const dir = join(root, 'releases', randomUUID())
      const mask = process.umask(0o022)
      try {
        const mkdir = Bun.spawnSync(['/usr/bin/mkdir', dir])
        check(mkdir.success)
        const result = Bun.spawnSync(
          ['/usr/bin/tar', '-xz', '--no-same-owner', '--strip-components=1', '-C', dir],
          { stdin: bytes },
        )
        check(result.success)
      } finally {
        process.umask(mask)
      }
      validateExtractedRelease(dir, current, p.target, p.migration, allowMigrations)
      renameSync(dir, dest)
      if (activePreparedId) {
        try {
          const planFile = join(state, 'prepared', `${activePreparedId}.json`)
          const archiveFile = join(state, 'prepared', `${activePreparedId}.tar.gz`)
          if (existsSync(planFile)) unlinkSync(planFile)
          if (existsSync(archiveFile)) unlinkSync(archiveFile)
        } catch {}
        activePreparedId = null
      }
    },
    stop: () => control('stop'),
    async backup(id) {
      if (!database(source, (db) => schema(db) === baseline))
        throw Error('Database schema changed before backup')
      await runScopedBackup(source, join(state, `${id}.sqlite`), baseline)
    },
    activate(version) {
      check(plan && [plan.from, plan.target].includes(version))
      const tmp = join(root, randomUUID())
      symlinkSync(release(version), tmp)
      renameSync(tmp, current)
    },
    async start(version) {
      await control('start')
      await ready(version)
    },
    compatible(version) {
      if (!plan || plan.migration === baselineMigration) {
        return database(source, (db) => schema(db) === baseline)
      }
      if (version === plan.target) {
        return migrationLedgerMatches(source, release(plan.target), plan.migration)
      }
      if (version === plan.from) {
        return (
          database(source, (db) => schema(db) === baseline) &&
          migrationLedgerMatches(source, release(plan.from), baselineMigration)
        )
      }
      return false
    },
  }
}
