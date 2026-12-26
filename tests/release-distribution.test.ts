import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadOfficialDistributionConfig } from '../apps/server/src/build-info.ts'
import { createConfig } from '../apps/server/src/config.ts'
import {
  loadCoordinatorPolicy,
  nativeAdapter,
  prepareCoordinatorRelease,
} from '../apps/server/src/services/server-updates/native.ts'
import type {
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
  ReleaseCatalogPayload,
} from '../packages/shared/src/releases.ts'
import {
  buildRehearsalCatalog,
  createRehearsalProvider,
  makeServerReleaseUnhealthy,
  stageRehearsalArtifacts,
  verifyProviderArtifacts,
  verifyRehearsalCatalogEnvelope,
} from '../scripts/lib/native-systemd-rehearsal-support.ts'
import {
  publicKeyFromPrivate,
  sha256File,
  signingKeyIdFor,
  signPayload,
  verifyPayloadSignature,
  writeChecksums,
} from '../scripts/lib/release.ts'
import {
  containerImagesForEntry,
  mergeReleaseCatalog,
  validateCatalogConsistency,
  verifyCatalogEnvelopeWithKeys,
} from '../scripts/lib/release-catalog.ts'
import { validateReleaseNotes } from '../scripts/lib/release-notes.ts'
import { nextVersion } from '../scripts/lib/release-prepare.ts'
import { verifyReleaseDirectory } from '../scripts/lib/release-verify.ts'
import { createTestContext } from './helpers.ts'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      fn()
    } catch {}
  }
})

test('release notes reject unresolved drafts and missing guidance', () => {
  expect(
    validateReleaseNotes(
      'server',
      '0.2.1',
      '<!-- RELEASE_NOTES_DRAFT: edit before publishing -->\nTODO',
    ).valid,
  ).toBe(false)
  expect(
    validateReleaseNotes('agent', '0.6.4', '## Added\nA small feature that is long enough.').valid,
  ).toBe(false)
  expect(
    validateReleaseNotes(
      'agent',
      '0.6.4',
      '## Added\n- Improve agent reconnect handling for slower networks.\n\n## Upgrade instructions\nDownload and verify the agent artifact, then deploy it through the existing rollout workflow.',
    ).valid,
  ).toBe(true)
})

test('signing key identifiers ignore surrounding PEM whitespace', () => {
  const { publicKey } = generateKeyPairSync('ed25519')
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  expect(signingKeyIdFor(pem)).toBe(signingKeyIdFor(pem.trim()))
  expect(signingKeyIdFor(`\n${pem}\n`)).toBe(signingKeyIdFor(pem))
})

test('independent component version progression', () => {
  expect(nextVersion('0.2.0', 'patch')).toBe('0.2.1')
  expect(nextVersion('0.2.0', 'minor')).toBe('0.3.0')
  expect(nextVersion('0.2.0', 'major')).toBe('1.0.0')
  expect(nextVersion('0.2.0', '0.4.0-beta.1')).toBe('0.4.0-beta.1')
  expect(() => nextVersion('0.2.0', 'not-a-version')).toThrow()
  expect(() => nextVersion('0.2.0', '1.2')).toThrow()
})

test('catalog merge preserves other components, rejects mutation and increments generation', () => {
  const { privateKey } = generateKeyPairSync('ed25519')
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKey = publicKeyFromPrivate(key)
  const artifact = (component: string, version: string, checksum: string) => ({
    id: `${component}-${version}`,
    name: `${component}-${version}.tar.gz`,
    platform: 'linux' as const,
    architecture: 'amd64' as const,
    checksum,
    sizeBytes: 100,
  })
  const serverEntry = (checksum: string): ReleaseCatalogEntry => ({
    component: 'server',
    version: '0.2.1',
    channel: 'stable',
    releaseId: 'server-0.2.1-abcdef123456',
    publishedAt: Date.now(),
    sourceRevision: 'abcdef123456',
    notes: 'Server release notes.',
    platforms: ['linux'],
    architectures: ['amd64'],
    artifacts: [artifact('server', '0.2.1', checksum)],
    minimumServerVersion: '0.2.1',
    protocolRange: null,
    databaseMigration: '0012_provisioning_keys',
    upgradeNotes: 'Upgrade guidance.',
    rollbackNotes: 'Rollback guidance.',
  })
  const agentEntry: ReleaseCatalogEntry = {
    ...serverEntry('c'.repeat(64)),
    component: 'agent',
    version: '0.6.4',
    releaseId: 'agent-0.6.4-abcdef123456',
    artifacts: [artifact('agent', '0.6.4', 'c'.repeat(64))],
    protocolRange: { minimum: 1, maximum: 1 },
  }
  const server = mergeReleaseCatalog({ entries: [serverEntry('a'.repeat(64))], signingKey: key })
  expect(server.payload.generation).toBe(1)
  expect(verifyPayloadSignature(server.payload, server.signature, publicKey)).toBe(true)
  const merged = mergeReleaseCatalog({
    existing: server,
    entries: [agentEntry],
    signingKey: key,
    containerImages: undefined,
  })
  expect(merged.payload.releases.map((entry) => `${entry.component}@${entry.version}`)).toEqual([
    'agent@0.6.4',
    'server@0.2.1',
  ])
  expect(merged.payload.generation).toBe(2)
  expect(merged.payload.previousGenerationSha256).toBeTruthy()
  expect(
    merged.payload.releases.every((entry) =>
      entry.artifacts.every((item) =>
        item.url?.startsWith('https://github.com/virgile953/rackonte/releases/download/'),
      ),
    ),
  ).toBe(true)
  expect(() =>
    mergeReleaseCatalog({
      existing: server,
      entries: [serverEntry('b'.repeat(64))],
      signingKey: key,
    }),
  ).toThrow(/immutable release/)
  expect(() =>
    mergeReleaseCatalog({
      existing: merged,
      entries: [{ ...agentEntry, version: '0.6.3', releaseId: 'agent-0.6.3-old' }],
      signingKey: key,
    }),
  ).toThrow(/version regression/)
})

test('coordinator independently prepares and verifies a dashboard-approved release', async () => {
  const latestMigration = (
    JSON.parse(
      readFileSync(
        join(import.meta.dir, '..', 'packages/database/migrations/meta/_journal.json'),
        'utf8',
      ),
    ) as { entries: Array<{ tag: string }> }
  ).entries.at(-1)!.tag
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-prepare-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'opt')
  const state = join(dir, 'state')
  const inbox = join(dir, 'inbox')
  const databasePath = join(dir, 'monitoring.sqlite')
  const current = join(root, 'releases', '0.2.0')
  mkdirSync(inbox, { recursive: true })
  mkdirSync(state, { recursive: true })
  mkdirSync(join(current, 'apps/server/dist'), { recursive: true })
  mkdirSync(join(current, 'apps/web/dist'), { recursive: true })
  mkdirSync(join(current, 'packages/database'), { recursive: true })
  cpSync(
    join(import.meta.dir, '..', 'packages/database/migrations'),
    join(current, 'packages/database/migrations'),
    { recursive: true },
  )
  writeFileSync(join(current, 'apps/server/dist/index.js'), '')
  writeFileSync(join(current, 'apps/web/dist/index.html'), '<html></html>')
  writeFileSync(join(current, 'RELEASE.json'), JSON.stringify({ version: '0.2.0' }))
  writeFileSync(
    join(current, 'version.json'),
    JSON.stringify({
      server: '0.2.0',
      agentProtocol: 1,
      databaseMigration: latestMigration,
    }),
  )
  mkdirSync(join(root, 'releases'), { recursive: true })
  symlinkSync(current, join(root, 'current'))
  const journal = JSON.parse(
    readFileSync(join(current, 'packages/database/migrations/meta/_journal.json'), 'utf8'),
  ) as { entries: Array<{ when: number }> }
  const db = new Database(databasePath)
  db.exec(`
    CREATE TABLE user (id TEXT PRIMARY KEY, role TEXT, banned INTEGER DEFAULT 0);
    CREATE TABLE provisioning_jobs (id TEXT, status TEXT, rollout_id TEXT);
    CREATE TABLE rollouts (id TEXT, status TEXT);
    CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT, created_at INTEGER);
  `)
  db.query('INSERT INTO user (id, role) VALUES (?, ?)').run('admin', 'admin')
  db.query('INSERT INTO rollouts (id, status) VALUES (?, ?)').run('stale-rollout', 'running')
  db.query('INSERT INTO provisioning_jobs (id, status, rollout_id) VALUES (?, ?, ?)').run(
    'stale-job',
    'paused',
    'stale-rollout',
  )
  for (const entry of journal.entries) {
    db.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
      'h',
      entry.when,
    )
  }
  db.close()
  const { privateKey } = generateKeyPairSync('ed25519')
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = publicKeyFromPrivate(privatePem)
  writeFileSync(join(inbox, 'public.pem'), publicPem)
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const sourceParent = join(dir, 'source')
  const top = 'monitoring-server-linux-amd64'
  const next = join(sourceParent, top)
  mkdirSync(join(next, 'apps/server/dist'), { recursive: true })
  mkdirSync(join(next, 'apps/web/dist'), { recursive: true })
  mkdirSync(join(next, 'packages/database'), { recursive: true })
  cpSync(
    join(import.meta.dir, '..', 'packages/database/migrations'),
    join(next, 'packages/database/migrations'),
    { recursive: true },
  )
  writeFileSync(join(next, 'apps/server/dist/index.js'), '// 0.2.1')
  writeFileSync(join(next, 'apps/web/dist/index.html'), '<html>0.2.1</html>')
  writeFileSync(join(next, 'RELEASE.json'), JSON.stringify({ version: '0.2.1' }))
  writeFileSync(
    join(next, 'version.json'),
    JSON.stringify({
      server: '0.2.1',
      agentProtocol: 1,
      databaseMigration: latestMigration,
    }),
  )
  const archivePath = join(dir, 'monitoring-server-linux-amd64.tar.gz')
  const tar = Bun.spawnSync(['tar', '-czf', archivePath, '-C', sourceParent, top])
  expect(tar.success).toBe(true)
  const checksum = await sha256File(archivePath)
  const archiveBytes = readFileSync(archivePath)
  const entry: ReleaseCatalogEntry = {
    component: 'server',
    version: '0.2.1',
    channel: 'stable',
    releaseId: 'server-0.2.1-abcdef123456',
    publishedAt: Date.now(),
    sourceRevision: 'abcdef123456',
    notes: 'Server release notes for coordinator staging.',
    platforms: ['linux'],
    architectures: [arch],
    artifacts: [
      {
        id: 'server-0.2.1',
        name: 'monitoring-server-linux-amd64.tar.gz',
        platform: 'linux',
        architecture: arch,
        checksum,
        sizeBytes: archiveBytes.byteLength,
        url: '',
      },
    ],
    minimumServerVersion: '0.2.1',
    protocolRange: null,
    databaseMigration: latestMigration,
    upgradeNotes: 'Back up the database before upgrading.',
    rollbackNotes: 'Restore the verified backup if migration fails.',
  }
  let baseUrl = ''
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/archive.tar.gz') {
        return new Response(archiveBytes, { headers: { 'content-type': 'application/gzip' } })
      }
      if (url.pathname === '/catalog.json') {
        const finalEntry = {
          ...entry,
          artifacts: [{ ...entry.artifacts[0]!, url: `${baseUrl}/archive.tar.gz` }],
        }
        const payload: ReleaseCatalogPayload = {
          schemaVersion: 1,
          generatedAt: Date.now(),
          releases: [finalEntry],
        }
        return Response.json({
          schemaVersion: 1,
          payload,
          signature: signPayload(payload, privatePem),
        })
      }
      return new Response(null, { status: 404 })
    },
  })
  cleanup.push(() => server.stop(true))
  baseUrl = `http://127.0.0.1:${server.port}`
  writeFileSync(
    join(inbox, 'policy.json'),
    JSON.stringify({
      schemaVersion: 1,
      mode: 'dashboard-approved',
      allowedChannels: ['stable'],
      catalogUrl: `${baseUrl}/catalog.json`,
      allowInsecureHttp: true,
      trustedKeyFiles: ['public.pem'],
    }),
  )
  expect(loadCoordinatorPolicy(inbox)?.mode).toBe('dashboard-approved')
  const request = {
    operation: 'prepare' as const,
    releaseId: entry.releaseId,
    version: '0.2.1',
    digest: checksum,
    architecture: arch,
    actor: 'admin',
  }
  await expect(
    prepareCoordinatorRelease({ root, state, source: databasePath, inbox, request }),
  ).rejects.toThrow(/Active rollouts block update/)
  const staleDb = new Database(databasePath)
  staleDb.query("UPDATE provisioning_jobs SET status='completed' WHERE id='stale-job'").run()
  staleDb.close()
  const plan = await prepareCoordinatorRelease({
    root,
    state,
    source: databasePath,
    inbox,
    request,
  })
  expect(plan.from).toBe('0.2.0')
  expect(plan.target).toBe('0.2.1')
  expect(plan.digest).toBe(checksum)
  expect(plan.backupRequired).toBe(true)
  expect(plan.checks).toContain('compatible-database-schema')
  expect(existsSync(join(state, 'prepared', `${plan.id}.json`))).toBe(true)
  expect(existsSync(join(state, 'prepared', `${plan.id}.tar.gz`))).toBe(true)
  const adapter = nativeAdapter(
    root,
    state,
    databasePath,
    inbox,
    async () => {},
    async () => {},
  )
  const inspected = adapter.inspect('admin', { target: '0.2.1', digest: checksum })
  expect(inspected.planId).toBe(plan.id)
  adapter.prepare(inspected)
  expect(
    JSON.parse(readFileSync(join(root, 'releases', '0.2.1', 'version.json'), 'utf8')).server,
  ).toBe('0.2.1')
  expect(existsSync(join(state, 'prepared', `${plan.id}.json`))).toBe(false)
  await adapter.backup('backup-test')
  const backupPath = join(state, 'backup-test.sqlite')
  expect(existsSync(backupPath)).toBe(true)
  const backupDb = new Database(backupPath, { readonly: true })
  try {
    expect(backupDb.query('pragma integrity_check').get()).toEqual({ integrity_check: 'ok' })
    expect(backupDb.query('select id from user where id = ?').get('admin')).toEqual({
      id: 'admin',
    })
  } finally {
    backupDb.close()
  }
  await expect(
    prepareCoordinatorRelease({
      root,
      state,
      source: databasePath,
      inbox,
      request: {
        operation: 'prepare',
        releaseId: entry.releaseId,
        version: '0.2.1',
        digest: 'd'.repeat(64),
        architecture: arch,
        actor: 'admin',
      },
    }),
  ).rejects.toThrow(/artifact does not match|mismatch/i)
})

test('coordinator requires opt-in policy for database migrations and verifies target ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-migrate-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'opt')
  const state = join(dir, 'state')
  const inbox = join(dir, 'inbox')
  const databasePath = join(dir, 'monitoring.sqlite')
  const current = join(root, 'releases', '0.2.0')
  const fullMigrations = join(import.meta.dir, '..', 'packages/database/migrations')
  const allJournal = JSON.parse(
    readFileSync(join(fullMigrations, 'meta/_journal.json'), 'utf8'),
  ) as {
    version: number
    dialect: string
    entries: Array<{ idx: number; version: string; when: number; tag: string }>
  }
  const currentJournal = { ...allJournal, entries: allJournal.entries.slice(0, -1) }
  const currentMigration = currentJournal.entries.at(-1)!.tag
  const targetMigration = allJournal.entries.at(-1)!.tag
  mkdirSync(inbox, { recursive: true })
  mkdirSync(state, { recursive: true })
  mkdirSync(join(current, 'apps/server/dist'), { recursive: true })
  mkdirSync(join(current, 'apps/web/dist'), { recursive: true })
  mkdirSync(join(current, 'packages/database/migrations/meta'), { recursive: true })
  for (const entry of currentJournal.entries) {
    cpSync(
      join(fullMigrations, `${entry.tag}.sql`),
      join(current, 'packages/database/migrations', `${entry.tag}.sql`),
    )
  }
  writeFileSync(
    join(current, 'packages/database/migrations/meta/_journal.json'),
    JSON.stringify(currentJournal),
  )
  writeFileSync(join(current, 'apps/server/dist/index.js'), '')
  writeFileSync(join(current, 'apps/web/dist/index.html'), '<html></html>')
  writeFileSync(join(current, 'RELEASE.json'), JSON.stringify({ version: '0.2.0' }))
  writeFileSync(
    join(current, 'version.json'),
    JSON.stringify({ server: '0.2.0', agentProtocol: 1, databaseMigration: currentMigration }),
  )
  mkdirSync(join(root, 'releases'), { recursive: true })
  symlinkSync(current, join(root, 'current'))
  const db = new Database(databasePath)
  db.exec(`
    CREATE TABLE user (id TEXT PRIMARY KEY, role TEXT, banned INTEGER DEFAULT 0);
    CREATE TABLE provisioning_jobs (id TEXT, status TEXT, rollout_id TEXT);
    CREATE TABLE rollouts (id TEXT, status TEXT);
    CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT, created_at INTEGER);
  `)
  db.query('INSERT INTO user (id, role) VALUES (?, ?)').run('admin', 'admin')
  for (const entry of currentJournal.entries) {
    const sql = readFileSync(
      join(current, 'packages/database/migrations', `${entry.tag}.sql`),
      'utf8',
    )
    db.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
      createHash('sha256').update(sql).digest('hex'),
      entry.when,
    )
  }
  db.close()
  const { privateKey } = generateKeyPairSync('ed25519')
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = publicKeyFromPrivate(privatePem)
  writeFileSync(join(inbox, 'public.pem'), publicPem)
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const sourceParent = join(dir, 'source')
  const top = 'monitoring-server-linux-amd64'
  const next = join(sourceParent, top)
  mkdirSync(join(next, 'apps/server/dist'), { recursive: true })
  mkdirSync(join(next, 'apps/web/dist'), { recursive: true })
  mkdirSync(join(next, 'packages/database'), { recursive: true })
  cpSync(fullMigrations, join(next, 'packages/database/migrations'), { recursive: true })
  writeFileSync(join(next, 'apps/server/dist/index.js'), '// 0.2.1')
  writeFileSync(join(next, 'apps/web/dist/index.html'), '<html>0.2.1</html>')
  writeFileSync(join(next, 'RELEASE.json'), JSON.stringify({ version: '0.2.1' }))
  writeFileSync(
    join(next, 'version.json'),
    JSON.stringify({ server: '0.2.1', agentProtocol: 1, databaseMigration: targetMigration }),
  )
  const archivePath = join(dir, 'monitoring-server-linux-amd64.tar.gz')
  expect(Bun.spawnSync(['tar', '-czf', archivePath, '-C', sourceParent, top]).success).toBe(true)
  const checksum = await sha256File(archivePath)
  const archiveBytes = readFileSync(archivePath)
  const entry: ReleaseCatalogEntry = {
    component: 'server',
    version: '0.2.1',
    channel: 'stable',
    releaseId: 'server-0.2.1-abcdef123456',
    publishedAt: Date.now(),
    sourceRevision: 'abcdef123456',
    notes: 'Migration release.',
    platforms: ['linux'],
    architectures: [arch],
    artifacts: [
      {
        id: 'server-0.2.1',
        name: 'monitoring-server-linux-amd64.tar.gz',
        platform: 'linux',
        architecture: arch,
        checksum,
        sizeBytes: archiveBytes.byteLength,
        url: '',
      },
    ],
    minimumServerVersion: '0.2.1',
    protocolRange: null,
    databaseMigration: targetMigration,
    upgradeNotes: 'Back up the database before upgrading.',
    rollbackNotes: 'Restore the verified backup if migration fails.',
  }
  let baseUrl = ''
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/archive.tar.gz')
        return new Response(archiveBytes, { headers: { 'content-type': 'application/gzip' } })
      if (url.pathname === '/catalog.json') {
        const finalEntry = {
          ...entry,
          artifacts: [{ ...entry.artifacts[0]!, url: `${baseUrl}/archive.tar.gz` }],
        }
        const payload: ReleaseCatalogPayload = {
          schemaVersion: 1,
          generatedAt: Date.now(),
          releases: [finalEntry],
        }
        return Response.json({
          schemaVersion: 1,
          payload,
          signature: signPayload(payload, privatePem),
        })
      }
      return new Response(null, { status: 404 })
    },
  })
  cleanup.push(() => server.stop(true))
  baseUrl = `http://127.0.0.1:${server.port}`
  const policy = {
    schemaVersion: 1,
    mode: 'dashboard-approved',
    allowedChannels: ['stable'],
    catalogUrl: `${baseUrl}/catalog.json`,
    allowInsecureHttp: true,
    allowDatabaseMigrations: false,
    trustedKeyFiles: ['public.pem'],
  }
  writeFileSync(join(inbox, 'policy.json'), JSON.stringify(policy))
  const request = {
    operation: 'prepare' as const,
    releaseId: entry.releaseId,
    version: '0.2.1',
    digest: checksum,
    architecture: arch,
    actor: 'admin',
  }
  await expect(
    prepareCoordinatorRelease({ root, state, source: databasePath, inbox, request }),
  ).rejects.toThrow(/manual upgrade/)
  writeFileSync(
    join(inbox, 'policy.json'),
    JSON.stringify({ ...policy, allowDatabaseMigrations: true }),
  )
  const plan = await prepareCoordinatorRelease({
    root,
    state,
    source: databasePath,
    inbox,
    request,
  })
  expect(plan.migration).toBe(targetMigration)
  const adapter = nativeAdapter(
    root,
    state,
    databasePath,
    inbox,
    async () => {},
    async () => {},
  )
  const inspected = adapter.inspect('admin', { target: '0.2.1', digest: checksum })
  expect(inspected.migration).toBe(targetMigration)
  adapter.prepare(inspected)
  await adapter.backup('migration-backup')
  expect(adapter.compatible('0.2.0')).toBe(true)
  expect(adapter.compatible('0.2.1')).toBe(false)
  const target = allJournal.entries.at(-1)!
  const targetSql = readFileSync(join(fullMigrations, `${target.tag}.sql`), 'utf8')
  const migrated = new Database(databasePath)
  migrated
    .query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
    .run(createHash('sha256').update(targetSql).digest('hex'), target.when)
  migrated.close()
  expect(adapter.compatible('0.2.1')).toBe(true)
  expect(adapter.compatible('0.2.0')).toBe(false)
})

test('per-user reminder and skip preferences are persisted independently', () => {
  const ctx = createTestContext()
  cleanup.push(() => ctx.close())
  const updates = ctx.services.softwareUpdates
  expect(updates.preferences('user-a')).toEqual({ skippedReleases: [], reminders: {} })
  updates.updatePreferences(
    'user-a',
    { skipRelease: 'server:0.2.1', snooze: 'tomorrow', remindRelease: 'agent:0.6.4' },
    'user-a',
  )
  const first = updates.preferences('user-a')
  expect(first.skippedReleases).toEqual(['server:0.2.1'])
  expect(first.reminders['agent:0.6.4']).toBeGreaterThan(Date.now())
  expect(updates.preferences('user-b')).toEqual({ skippedReleases: [], reminders: {} })
  updates.updatePreferences('user-a', { clearSkip: 'server:0.2.1' }, 'user-a')
  expect(updates.preferences('user-a').skippedReleases).toEqual([])
  expect(() => updates.updatePreferences('user-a', { skipRelease: '../bad' }, 'user-a')).toThrow(
    /Release identity/,
  )
})

test('catalog immutability, idempotent duplicates, container metadata and key rotation', async () => {
  const first = generateKeyPairSync('ed25519')
  const second = generateKeyPairSync('ed25519')
  const firstKey = first.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const secondKey = second.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const firstPublic = publicKeyFromPrivate(firstKey)
  const secondPublic = publicKeyFromPrivate(secondKey)
  const entry: ReleaseCatalogEntry = {
    component: 'server',
    version: '0.2.1',
    channel: 'stable',
    releaseId: 'server-0.2.1-abcdef123456',
    publishedAt: 1000,
    sourceRevision: 'abcdef123456',
    notes: 'Release notes.',
    platforms: ['linux'],
    architectures: ['amd64', 'arm64'],
    artifacts: [
      {
        id: 'amd64',
        name: 'server-amd64.tar.gz',
        platform: 'linux',
        architecture: 'amd64',
        checksum: 'a'.repeat(64),
        sizeBytes: 100,
      },
      {
        id: 'arm64',
        name: 'server-arm64.tar.gz',
        platform: 'linux',
        architecture: 'arm64',
        checksum: 'b'.repeat(64),
        sizeBytes: 100,
      },
    ],
    minimumServerVersion: '0.2.1',
    protocolRange: null,
    databaseMigration: '0012_provisioning_keys',
    upgradeNotes: 'Upgrade notes.',
    rollbackNotes: 'Rollback notes.',
  }
  const digest = `sha256:${'c'.repeat(64)}`
  const containerImages = containerImagesForEntry(entry, 'ghcr.io/virgile953/rackonte', digest)
  expect(containerImages?.map((image) => image.tag)).toEqual(['0.2.1', '0.2', 'latest'])
  expect(
    containerImagesForEntry(
      { ...entry, version: '0.3.0-beta.1', channel: 'beta' },
      'ghcr.io/virgile953/rackonte',
      digest,
    )?.map((image) => image.tag),
  ).toEqual(['0.3.0-beta.1', 'beta'])
  const initial = mergeReleaseCatalog({ entries: [entry], signingKey: firstKey, containerImages })
  expect(verifyCatalogEnvelopeWithKeys(initial, [firstPublic])).toBe(true)
  expect(verifyCatalogEnvelopeWithKeys(initial, [secondPublic])).toBe(false)
  const duplicate = mergeReleaseCatalog({
    existing: initial,
    entries: [entry],
    signingKey: firstKey,
    containerImages,
  })
  expect(duplicate.payload.generation).toBe(2)
  expect(duplicate.payload.releases[0]).toEqual(initial.payload.releases[0])
  expect(() =>
    mergeReleaseCatalog({
      existing: initial,
      entries: [{ ...entry, notes: 'Changed notes.' }],
      signingKey: firstKey,
      containerImages,
    }),
  ).toThrow(/immutable release/)
  expect(() =>
    mergeReleaseCatalog({
      existing: initial,
      entries: [entry],
      signingKey: firstKey,
      containerImages: [
        { ...containerImages![0]!, digest: `sha256:${'d'.repeat(64)}` },
        ...containerImages!.slice(1),
      ],
    }),
  ).toThrow(/immutable release/)
  const rotated = mergeReleaseCatalog({
    existing: initial,
    entries: [
      {
        ...entry,
        component: 'agent',
        version: '0.6.4',
        releaseId: 'agent-0.6.4-abcdef123456',
        artifacts: [
          { ...entry.artifacts[0]!, id: 'agent', name: 'agent-amd64', architecture: 'amd64' },
        ],
        architectures: ['amd64'],
        protocolRange: { minimum: 1, maximum: 1 },
        minimumServerVersion: null,
        databaseMigration: null,
      },
    ],
    signingKey: secondKey,
  })
  expect(verifyCatalogEnvelopeWithKeys(rotated, [firstPublic, secondPublic])).toBe(true)
  expect(verifyCatalogEnvelopeWithKeys(rotated, [firstPublic])).toBe(false)
  // New key signs the envelope after old-key catalog signature verifies with trusted old key.
  expect(verifyCatalogEnvelopeWithKeys(initial, [firstPublic, secondPublic])).toBe(true)
})

test('official distribution metadata with empty keys does not enable official source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-official-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const releaseFile = join(dir, 'RELEASE.json')
  const distributionFile = join(dir, 'official-distribution.json')
  writeFileSync(
    releaseFile,
    JSON.stringify({
      schemaVersion: 1,
      component: 'server',
      version: '0.2.1',
      channel: 'stable',
      official: true,
      distribution: 'rackonte-official',
    }),
  )
  writeFileSync(
    distributionFile,
    JSON.stringify({
      schemaVersion: 1,
      distribution: { identity: 'rackonte-official' },
      keys: [],
    }),
  )
  const env = {
    MONITORING_RELEASE_FILE: releaseFile,
    MONITORING_OFFICIAL_DISTRIBUTION_FILE: distributionFile,
  }
  expect(loadOfficialDistributionConfig(env)).toBeNull()
  const config = createConfig({ env: 'test', isProduction: false, ...env } as never)
  expect(config.officialUpdateSourceUrl).toBeUndefined()
  expect(config.releaseCatalogPublicKey).toBeUndefined()
})

test('catalog publication script creates branch, preserves entries and is idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-catalog-git-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const bare = join(dir, 'origin.git')
  const work = join(dir, 'work')
  const runGit = (args: string[], cwd: string) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  expect(Bun.spawnSync(['git', 'init', '--bare', bare]).success).toBe(true)
  expect(Bun.spawnSync(['git', 'init', '-b', 'main', work]).success).toBe(true)
  runGit(['config', 'user.email', 'test@example.invalid'], work)
  runGit(['config', 'user.name', 'Test'], work)
  writeFileSync(join(work, 'README.md'), 'test\n')
  runGit(['add', 'README.md'], work)
  runGit(['commit', '-m', 'initial'], work)
  runGit(['remote', 'add', 'origin', bare], work)
  runGit(['push', 'origin', 'main'], work)
  const { privateKey } = generateKeyPairSync('ed25519')
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = publicKeyFromPrivate(privatePem)
  const keyFile = join(dir, 'key.pem')
  writeFileSync(keyFile, privatePem)
  const keysFile = join(dir, 'keys.json')
  writeFileSync(
    keysFile,
    JSON.stringify({
      schemaVersion: 1,
      distribution: 'rackonte-official',
      keys: [
        {
          keyId: signingKeyIdFor(publicPem),
          publicKey: publicPem,
          status: 'active',
        },
      ],
    }),
  )
  const makeReleaseDir = async (
    component: 'server' | 'agent',
    version: string,
    checksum: string,
  ) => {
    const releaseDir = join(dir, `release-${component}-${version}`)
    mkdirSync(releaseDir, { recursive: true })
    const entry: ReleaseCatalogEntry = {
      component,
      version,
      channel: 'stable',
      releaseId: `${component}-${version}-abcdef123456`,
      publishedAt: 1000,
      sourceRevision: 'abcdef123456',
      notes: 'Release notes.',
      platforms: ['linux'],
      architectures: ['amd64', 'arm64'],
      artifacts: [
        {
          id: `${component}-${version}-amd64`,
          name: `${component}-linux-amd64`,
          platform: 'linux',
          architecture: 'amd64',
          checksum,
          sizeBytes: 10,
        },
        {
          id: `${component}-${version}-arm64`,
          name: `${component}-linux-arm64`,
          platform: 'linux',
          architecture: 'arm64',
          checksum: checksum.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')),
          sizeBytes: 10,
        },
      ],
      minimumServerVersion: component === 'server' ? version : null,
      protocolRange: component === 'agent' ? { minimum: 1, maximum: 1 } : null,
      databaseMigration: component === 'server' ? '0012_provisioning_keys' : null,
      upgradeNotes: 'Upgrade notes.',
      rollbackNotes: 'Rollback notes.',
    }
    const payload: ReleaseCatalogPayload = {
      schemaVersion: 1,
      generatedAt: 1000,
      releases: [entry],
    }
    writeFileSync(
      join(releaseDir, 'release-catalog.json'),
      JSON.stringify({ schemaVersion: 1, payload, signature: signPayload(payload, privatePem) }),
    )
    return releaseDir
  }
  const publish = (args: string[]) => {
    const result = Bun.spawnSync(
      [
        'bun',
        'run',
        join(import.meta.dir, '..', 'scripts/release-catalog-publish.ts'),
        ...args,
        '--key-file',
        keyFile,
        '--trusted-keys',
        keysFile,
        '--repo-root',
        work,
        '--confirm-push',
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }
  }
  const serverDir = await makeReleaseDir('server', '0.2.1', 'a'.repeat(64))
  const unconfirmed = Bun.spawnSync(
    [
      'bun',
      'run',
      join(import.meta.dir, '..', 'scripts/release-catalog-publish.ts'),
      '--component',
      'server',
      '--version',
      '0.2.1',
      '--release-dir',
      serverDir,
      '--container-digest',
      `sha256:${'c'.repeat(64)}`,
      '--key-file',
      keyFile,
      '--trusted-keys',
      keysFile,
      '--repo-root',
      work,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  expect(unconfirmed.exitCode).not.toBe(0)
  expect(runGit(['--git-dir', bare, 'branch', '--list', 'gh-pages'], dir)).toBe('')
  const fakeNetworkRepo = join(dir, 'network-work')
  mkdirSync(fakeNetworkRepo, { recursive: true })
  Bun.spawnSync(['git', 'init'], { cwd: fakeNetworkRepo })
  Bun.spawnSync(['git', 'config', 'user.email', 'test@example.invalid'], { cwd: fakeNetworkRepo })
  Bun.spawnSync(['git', 'config', 'user.name', 'Test'], { cwd: fakeNetworkRepo })
  writeFileSync(join(fakeNetworkRepo, 'README.md'), 'isolated test repo\n')
  Bun.spawnSync(['git', 'add', 'README.md'], { cwd: fakeNetworkRepo })
  Bun.spawnSync(['git', 'commit', '-m', 'init'], { cwd: fakeNetworkRepo })
  Bun.spawnSync(['git', 'remote', 'add', 'origin', 'https://github.com/virgile953/rackonte.git'], {
    cwd: fakeNetworkRepo,
  })
  const publishAt = (repoRoot: string, extra: string[] = [], env: Record<string, string> = {}) =>
    Bun.spawnSync(
      [
        'bun',
        'run',
        join(import.meta.dir, '..', 'scripts/release-catalog-publish.ts'),
        '--component',
        'server',
        '--version',
        '0.2.1',
        '--release-dir',
        serverDir,
        '--container-digest',
        `sha256:${'c'.repeat(64)}`,
        '--key-file',
        keyFile,
        '--trusted-keys',
        keysFile,
        '--repo-root',
        repoRoot,
        '--confirm-push',
        ...extra,
      ],
      { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NODE_ENV: 'test', ...env } },
    )
  const noRemoteFlag = publishAt(fakeNetworkRepo)
  expect(noRemoteFlag.exitCode).not.toBe(0)
  expect(noRemoteFlag.stderr.toString()).toContain('--allow-remote-push')
  const testRuntimeBlocked = publishAt(fakeNetworkRepo, ['--allow-remote-push'], {
    NODE_ENV: 'test',
  })
  expect(testRuntimeBlocked.exitCode).not.toBe(0)
  expect(testRuntimeBlocked.stderr.toString()).toContain('test runtime')
  const testAncestorBlocked = publishAt(fakeNetworkRepo, ['--allow-remote-push'], {
    NODE_ENV: 'production',
  })
  expect(testAncestorBlocked.exitCode).not.toBe(0)
  expect(testAncestorBlocked.stderr.toString()).toContain('test runtime')
  Bun.spawnSync(['git', 'remote', 'set-url', 'origin', 'https://github.com/example/other.git'], {
    cwd: fakeNetworkRepo,
  })
  const unexpectedRemote = publishAt(fakeNetworkRepo, ['--allow-remote-push'], {
    NODE_ENV: 'production',
  })
  expect(unexpectedRemote.exitCode).not.toBe(0)
  expect(unexpectedRemote.stderr.toString()).toContain('unexpected network git remote')
  // Local bare repositories remain the only publication path in tests.
  const first = publish([
    '--component',
    'server',
    '--version',
    '0.2.1',
    '--release-dir',
    serverDir,
    '--container-digest',
    `sha256:${'c'.repeat(64)}`,
  ])
  expect(first.exitCode).toBe(0)
  const firstCatalog = JSON.parse(
    Bun.spawnSync(['git', '--git-dir', bare, 'show', 'gh-pages:release-catalog.json'], {
      stdout: 'pipe',
    }).stdout.toString(),
  ) as ReleaseCatalogEnvelope
  expect(firstCatalog.payload.releases.map((item) => `${item.component}@${item.version}`)).toEqual([
    'server@0.2.1',
  ])
  expect(firstCatalog.payload.generation).toBe(1)
  const agentDir = await makeReleaseDir('agent', '0.6.4', 'd'.repeat(64))
  const second = publish(['--component', 'agent', '--version', '0.6.4', '--release-dir', agentDir])
  expect(second.exitCode).toBe(0)
  const catalogText = Bun.spawnSync(
    ['git', '--git-dir', bare, 'show', 'gh-pages:release-catalog.json'],
    { stdout: 'pipe' },
  ).stdout.toString()
  const catalog = JSON.parse(catalogText) as ReleaseCatalogEnvelope
  expect(
    catalog.payload.releases.map((item) => `${item.component}@${item.version}`).sort(),
  ).toEqual(['agent@0.6.4', 'server@0.2.1'])
  expect(catalog.payload.generation).toBe(2)
  expect(verifyCatalogEnvelopeWithKeys(catalog, [publicPem])).toBe(true)
  const before = runGit(['--git-dir', bare, 'rev-parse', 'gh-pages'], dir)
  const duplicate = publish([
    '--component',
    'server',
    '--version',
    '0.2.1',
    '--release-dir',
    serverDir,
    '--container-digest',
    `sha256:${'c'.repeat(64)}`,
  ])
  expect(duplicate.exitCode).toBe(0)
  expect(runGit(['--git-dir', bare, 'rev-parse', 'gh-pages'], dir)).toBe(before)
  const preflightArgs = (releaseDir: string) => [
    'bun',
    'run',
    join(import.meta.dir, '..', 'scripts/release-catalog-publish.ts'),
    '--component',
    'server',
    '--version',
    '0.2.1',
    '--release-dir',
    releaseDir,
    '--container-digest',
    `sha256:${'c'.repeat(64)}`,
    '--key-file',
    keyFile,
    '--trusted-keys',
    keysFile,
    '--repo-root',
    work,
    '--preflight-only',
  ]
  const validPreflight = Bun.spawnSync(preflightArgs(serverDir), {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(validPreflight.exitCode).toBe(0)
  expect(validPreflight.stdout.toString()).toContain('release already published')
  // Workflows run server preflight before the image digest is known.
  const digestlessPreflight = Bun.spawnSync(
    preflightArgs(serverDir).filter(
      (arg, index, args) =>
        arg !== '--container-digest' && args[index - 1] !== '--container-digest',
    ),
    { stdout: 'pipe', stderr: 'pipe' },
  )
  expect(digestlessPreflight.exitCode).toBe(0)
  expect(digestlessPreflight.stdout.toString()).toContain('release already published')
  const mutated = await makeReleaseDir('server', '0.2.1', 'e'.repeat(64))
  const mutatedPreflight = Bun.spawnSync(preflightArgs(mutated), {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(mutatedPreflight.exitCode).not.toBe(0)
  expect(mutatedPreflight.stderr.toString()).toContain('immutable release')
  const conflict = publish([
    '--component',
    'server',
    '--version',
    '0.2.1',
    '--release-dir',
    mutated,
    '--container-digest',
    `sha256:${'c'.repeat(64)}`,
  ])
  expect(conflict.exitCode).not.toBe(0)
})

test('official workflows deploy Pages through pinned Actions in workflow mode without legacy PAT hacks', () => {
  const fs = require('node:fs') as typeof import('node:fs')
  for (const file of ['release-server.yml', 'release-agent.yml']) {
    const text = fs.readFileSync(join(import.meta.dir, '..', '.github/workflows', file), 'utf8')
    expect(text).toContain('actions/configure-pages@45bfe0192ca1faeb007ade9deae92b16b8254a0d')
    expect(text).toContain('actions/upload-pages-artifact@fc324d3547104276b827a68afc52ff2a11cc49c9')
    expect(text).toContain('actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346')
    expect(text).toContain('include-hidden-files: true')
    expect(text).toContain('group: release-pages-deployment')
    expect(text).toContain('--allow-remote-push')
    const deployJob = text.slice(text.indexOf('  deploy:'))
    expect(deployJob).not.toContain('RELEASE_SIGNING_PRIVATE_KEY')
    expect(deployJob).toContain('pages: write')
    expect(deployJob).toContain('id-token: write')
    expect(deployJob).toContain('Verify anonymously accessible deployed catalog')
  }
  const setup = fs.readFileSync(
    join(import.meta.dir, '..', 'scripts/release-github-setup.ts'),
    'utf8',
  )
  expect(setup).toContain('build_type=workflow')
  expect(setup).not.toContain('build_type=legacy')
  const docs = fs.readFileSync(join(import.meta.dir, '..', 'docs/release-publishing.md'), 'utf8')
  expect(docs).not.toContain('build_type=legacy')
})

test('systemd rehearsal stages version-specific artifacts and validates provider integrity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-rehearsal-provider-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const key = generateKeyPairSync('ed25519')
  const privatePem = key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = publicKeyFromPrivate(privatePem)
  const makeRelease = async (version: string, content: string) => {
    const directory = join(dir, `release-${version}`)
    mkdirSync(directory, { recursive: true })
    const name = 'monitoring-server-linux-amd64.tar.gz'
    writeFileSync(join(directory, name), content)
    const bytes = Buffer.from(content)
    const checksum = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')
    const entry: ReleaseCatalogEntry = {
      component: 'server',
      version,
      channel: 'stable',
      releaseId: `server-${version}-abcdef123456`,
      publishedAt: 1000,
      sourceRevision: 'abcdef123456',
      notes: 'Rehearsal fixture notes.',
      platforms: ['linux'],
      architectures: ['amd64'],
      artifacts: [
        {
          id: `server-${version}-amd64`,
          name,
          platform: 'linux',
          architecture: 'amd64',
          checksum,
          sizeBytes: bytes.byteLength,
        },
      ],
      minimumServerVersion: version,
      protocolRange: null,
      databaseMigration: '0012_provisioning_keys',
      upgradeNotes: 'Back up the database before upgrading.',
      rollbackNotes: 'Restore the verified backup if recovery is required.',
    }
    return { directory, entry }
  }
  const releaseA = await makeRelease('0.2.0', 'first version artifact contents')
  const releaseB = await makeRelease('0.2.1', 'second version different contents')
  const artifactsRoot = join(dir, 'provider/artifacts')
  const staged = await stageRehearsalArtifacts(artifactsRoot, [releaseA, releaseB])
  expect([...staged.basePaths.keys()].sort()).toEqual(['0.2.0', '0.2.1'])
  const paths = staged.registered.map((item) => item.urlPath).sort()
  expect(paths).toEqual([
    '/artifacts/0.2.0/monitoring-server-linux-amd64.tar.gz',
    '/artifacts/0.2.1/monitoring-server-linux-amd64.tar.gz',
  ])
  expect(
    readFileSync(join(artifactsRoot, '0.2.0/monitoring-server-linux-amd64.tar.gz'), 'utf8'),
  ).toBe('first version artifact contents')
  expect(
    readFileSync(join(artifactsRoot, '0.2.1/monitoring-server-linux-amd64.tar.gz'), 'utf8'),
  ).toBe('second version different contents')
  const catalogFile = join(dir, 'provider/release-catalog.json')
  // Provider needs the base URL before building the catalog; port is known after creation.
  const bootstrap = createRehearsalProvider({
    catalogFile,
    artifactsRoot,
    registered: staged.registered,
  })
  cleanup.push(() => bootstrap.stop())
  buildRehearsalCatalog({
    baseUrl: bootstrap.baseUrl,
    catalogFile,
    releases: [releaseA, releaseB],
    signingKey: privatePem,
  })
  const verified = await verifyProviderArtifacts({
    baseUrl: bootstrap.baseUrl,
    releases: [releaseA, releaseB],
    publicKey: publicPem,
  })
  expect(verified.artifacts).toHaveLength(2)
  expect(verified.artifacts.map((item) => `${item.version}:${item.url}`).sort()).toEqual([
    `0.2.0:${bootstrap.baseUrl}/artifacts/0.2.0/monitoring-server-linux-amd64.tar.gz`,
    `0.2.1:${bootstrap.baseUrl}/artifacts/0.2.1/monitoring-server-linux-amd64.tar.gz`,
  ])
  expect((await fetch(`${bootstrap.baseUrl}/artifacts/0.2.0/unknown.tar.gz`)).status).toBe(404)
  expect(
    (
      await fetch(
        `${bootstrap.baseUrl}/artifacts/0.2.0/..%2F0.2.1%2Fmonitoring-server-linux-amd64.tar.gz`,
      )
    ).status,
  ).toBe(404)
  await expect(
    stageRehearsalArtifacts(join(dir, 'duplicate'), [releaseA, releaseA]),
  ).rejects.toThrow(/Duplicate rehearsal release version/)
  // Tampering with a staged file is detected by the same provider integrity verification.
  writeFileSync(
    join(artifactsRoot, '0.2.1/monitoring-server-linux-amd64.tar.gz'),
    'second version DIFFERENT contents',
  )
  await expect(
    verifyProviderArtifacts({
      baseUrl: bootstrap.baseUrl,
      releases: [releaseA, releaseB],
      publicKey: publicPem,
    }),
  ).rejects.toThrow(/SHA-256 mismatch|size mismatch/)
})

test('unhealthy fixture helper re-signs metadata and preserves release verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-unhealthy-fixture-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const { privateKey } = generateKeyPairSync('ed25519')
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = publicKeyFromPrivate(privatePem)
  const releaseDir = join(dir, 'release')
  const source = join(dir, 'source')
  const top = 'monitoring-server-linux-amd64'
  mkdirSync(join(source, top, 'apps/server/dist'), { recursive: true })
  writeFileSync(join(source, top, 'apps/server/dist/index.js'), '// healthy server bundle\n')
  const archivePath = join(releaseDir, 'monitoring-server-linux-amd64.tar.gz')
  mkdirSync(releaseDir, { recursive: true })
  const tar = Bun.spawnSync(['tar', '-czf', archivePath, '-C', source, top])
  expect(tar.success).toBe(true)
  const archiveChecksum = await sha256File(archivePath)
  const archiveSize = readFileSync(archivePath).byteLength
  const entry: ReleaseCatalogEntry = {
    component: 'server',
    version: '0.2.2',
    channel: 'stable',
    releaseId: 'server-0.2.2-abcdef123456',
    publishedAt: 1000,
    sourceRevision: 'abcdef123456',
    notes: 'Rehearsal fixture notes.',
    platforms: ['linux'],
    architectures: ['amd64'],
    artifacts: [
      {
        id: 'server-0.2.2-amd64',
        name: 'monitoring-server-linux-amd64.tar.gz',
        platform: 'linux',
        architecture: 'amd64',
        checksum: archiveChecksum,
        sizeBytes: archiveSize,
      },
    ],
    minimumServerVersion: '0.2.2',
    protocolRange: null,
    databaseMigration: '0012_provisioning_keys',
    upgradeNotes: 'Back up database before upgrade.',
    rollbackNotes: 'Restore verified backup if required.',
  }
  const payload: ReleaseCatalogPayload = {
    schemaVersion: 1,
    generatedAt: 1000,
    releases: [entry],
  }
  writeFileSync(
    join(releaseDir, 'release-catalog.json'),
    JSON.stringify({
      schemaVersion: 1,
      payload,
      signature: signPayload(payload, privatePem),
      signingKeyId: signingKeyIdFor(publicPem),
    }),
  )
  writeFileSync(
    join(releaseDir, 'server-manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      component: 'server',
      version: '0.2.2',
      channel: 'stable',
      releaseId: entry.releaseId,
      publishedAt: 1000,
      sourceRevision: entry.sourceRevision,
      minimumServerVersion: '0.2.2',
      databaseMigration: '0012_provisioning_keys',
      official: true,
      artifacts: [
        {
          name: entry.artifacts[0]!.name,
          component: 'server',
          version: '0.2.2',
          platform: 'linux',
          architecture: 'amd64',
          sizeBytes: archiveSize,
          checksum: archiveChecksum,
        },
      ],
    }),
  )
  writeFileSync(
    join(releaseDir, 'sbom.spdx.json'),
    JSON.stringify({ spdxVersion: 'SPDX-2.3', name: 'rehearsal' }),
  )
  await writeChecksums(releaseDir, [
    'monitoring-server-linux-amd64.tar.gz',
    'release-catalog.json',
    'server-manifest.json',
    'sbom.spdx.json',
  ])
  const before = await verifyReleaseDirectory(releaseDir, {
    publicKey: publicPem,
    requireOfficialFiles: true,
  })
  expect(before.official).toBe(true)
  const unhealthy = await makeServerReleaseUnhealthy({
    releaseDir,
    signingKey: privatePem,
    architecture: 'amd64',
  })
  expect(unhealthy.checksum).not.toBe(archiveChecksum)
  const envelope = JSON.parse(readFileSync(join(releaseDir, 'release-catalog.json'), 'utf8'))
  expect(await verifyRehearsalCatalogEnvelope(envelope, publicPem)).toBe(true)
  const manifest = JSON.parse(readFileSync(join(releaseDir, 'server-manifest.json'), 'utf8'))
  expect(manifest.artifacts[0].checksum).toBe(unhealthy.checksum)
  expect(manifest.artifacts[0].sizeBytes).toBe(unhealthy.sizeBytes)
  const checksums = readFileSync(join(releaseDir, 'checksums.txt'), 'utf8')
  expect(checksums).toContain(`${unhealthy.checksum}  monitoring-server-linux-amd64.tar.gz`)
  const after = await verifyReleaseDirectory(releaseDir, {
    publicKey: publicPem,
    requireOfficialFiles: true,
  })
  expect(after.version).toBe('0.2.2')
})

test('release platform catalog validation supports sparse Windows agent coverage and rejects server or duplicate targets', () => {
  const artifact = (
    platform: 'linux' | 'windows',
    architecture: 'amd64' | 'arm64',
    name: string,
  ) => ({
    id: `${platform}-${architecture}`,
    name,
    platform,
    architecture,
    checksum: 'a'.repeat(64),
    sizeBytes: 10,
  })
  const entry = (overrides: Partial<ReleaseCatalogEntry> = {}): ReleaseCatalogEntry => ({
    component: 'agent',
    version: '0.8.0',
    channel: 'stable',
    releaseId: 'agent-0.8.0-abcdef123456',
    publishedAt: 1,
    sourceRevision: 'abcdef123456',
    notes: 'Release notes.',
    platforms: ['linux', 'windows'],
    architectures: ['amd64', 'arm64'],
    artifacts: [
      artifact('linux', 'amd64', 'monitoring-agent-linux-amd64'),
      artifact('linux', 'arm64', 'monitoring-agent-linux-arm64'),
      artifact('windows', 'amd64', 'monitoring-agent-windows-amd64.exe'),
    ],
    minimumServerVersion: null,
    protocolRange: { minimum: 1, maximum: 1 },
    databaseMigration: null,
    upgradeNotes: 'Upgrade notes.',
    rollbackNotes: 'Rollback notes.',
    ...overrides,
  })
  const envelope = (release: ReleaseCatalogEntry): ReleaseCatalogEnvelope => ({
    schemaVersion: 1,
    payload: { schemaVersion: 1, generatedAt: 1, releases: [release] },
    signature: 'test',
  })
  expect(validateCatalogConsistency(envelope(entry()))).toEqual([])
  // Sparse coverage (linux amd64 + windows amd64) is valid without windows/arm64.
  expect(
    validateCatalogConsistency(
      envelope(
        entry({
          architectures: ['amd64'],
          artifacts: [
            artifact('linux', 'amd64', 'monitoring-agent-linux-amd64'),
            artifact('windows', 'amd64', 'monitoring-agent-windows-amd64.exe'),
          ],
        }),
      ),
    ),
  ).toEqual([])
  // Older Linux-only agent releases remain valid.
  expect(
    validateCatalogConsistency(
      envelope(
        entry({
          platforms: ['linux'],
          architectures: ['amd64', 'arm64'],
          artifacts: [
            artifact('linux', 'amd64', 'monitoring-agent-linux-amd64'),
            artifact('linux', 'arm64', 'monitoring-agent-linux-arm64'),
          ],
        }),
      ),
    ),
  ).toEqual([])
  expect(
    validateCatalogConsistency(
      envelope(
        entry({
          artifacts: [
            ...entry().artifacts,
            { ...artifact('windows', 'amd64', 'duplicate.exe'), id: 'duplicate' },
          ],
        }),
      ),
    ).join('\n'),
  ).toMatch(/duplicate artifact target windows\/amd64/)
  expect(
    validateCatalogConsistency(
      envelope(
        entry({
          component: 'server',
          platforms: ['linux', 'windows'],
          artifacts: [
            artifact('linux', 'amd64', 'monitoring-server-linux-amd64.tar.gz'),
            artifact('linux', 'arm64', 'monitoring-server-linux-arm64.tar.gz'),
            { ...artifact('windows', 'amd64', 'monitoring-server-windows-amd64.exe') },
          ],
        }),
      ),
    ).join('\n'),
  ).toMatch(
    /server artifacts must target linux only|unsupported platform\/architecture windows\/amd64/,
  )
  // Adding a Windows artifact to an already published version is immutable.
  const { privateKey } = generateKeyPairSync('ed25519')
  const signingKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const existing = mergeReleaseCatalog({ entries: [entry()], signingKey })
  expect(() =>
    mergeReleaseCatalog({
      existing,
      entries: [
        entry({
          artifacts: [
            ...entry().artifacts,
            { ...artifact('windows', 'amd64', 'monitoring-agent-windows-amd64.exe'), id: 'other' },
          ],
        }),
      ],
      signingKey,
    }),
  ).toThrow(/immutable release/)
})

test('Windows agent build scripts and workflows cover cross-build, native CI and PE verification', () => {
  const fs = require('node:fs') as typeof import('node:fs')
  const root = join(import.meta.dir, '..')
  const buildScript = fs.readFileSync(join(root, 'apps/agent/scripts/build.sh'), 'utf8')
  expect(buildScript).toContain('CGO_ENABLED=0')
  expect(buildScript).toContain('GOOS="$platform"')
  expect(buildScript).toContain('-trimpath -buildvcs=false')
  expect(buildScript).toContain(
    `monitoring-agent-go-\${version}-\${platform}-\${arch}\${extension}`,
  )
  expect(buildScript).toContain('build windows amd64 ".exe"')
  expect(buildScript).toContain('SHA256SUMS')
  expect(buildScript).toContain('go version -m "$output"')
  expect(buildScript).toContain('GOOS=$platform')
  expect(buildScript).toContain('4d5a*')
  const makefile = fs.readFileSync(join(root, 'apps/agent/Makefile'), 'utf8')
  expect(makefile).toContain('build-windows')
  expect(makefile).toContain('build-linux')
  expect(makefile).toContain('build-all')
  expect(makefile).toContain('COMMIT="$(COMMIT)"')
  expect(makefile).toContain('BUILD_TIMESTAMP="$(BUILD_TIMESTAMP)"')
  const agentBuild = fs.readFileSync(join(root, 'scripts/build-agent.ts'), 'utf8')
  expect(agentBuild).toContain(`monitoring-agent-\${version}-windows-amd64.exe`)
  expect(agentBuild).toContain("platform: 'windows'")
  expect(agentBuild).toContain('resolveAgentBuildVersion(root)')
  expect(agentBuild).toContain('channelForVersion(version)')
  const releaseBuild = fs.readFileSync(join(root, 'scripts/lib/release-build.ts'), 'utf8')
  expect(releaseBuild).toContain(`monitoring-agent-windows-\${architecture}.exe`)
  expect(releaseBuild).toContain('AGENT_RELEASE_TARGETS')
  expect(releaseBuild).toContain('JSON.stringify(manifest.releases)')
  const releaseVerify = fs.readFileSync(join(root, 'scripts/lib/release-verify.ts'), 'utf8')
  expect(releaseVerify).toContain('validateWindowsPeBytes')
  expect(releaseVerify).toContain("platform ?? 'linux'")
  const postverify = fs.readFileSync(join(root, 'scripts/release-postverify.ts'), 'utf8')
  expect(postverify).toContain('validateWindowsPeBytes')
  expect(postverify).toContain('validateLinuxElfBytes')
  expect(postverify).toContain('No Microsoft Authenticode')

  const ci = fs.readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
  expect(ci).toContain('runs-on: windows-latest')
  expect(ci).toContain('go build ./...')
  expect(ci).toContain('go test ./...')
  expect(ci).toContain('go vet ./...')
  expect(ci).toContain('CGO_ENABLED: "0"')
  expect(ci).toContain('go test -race ./...')
  expect(ci).toContain('install-rackonte.ps1')
  expect(ci).toContain('System.Management.Automation.Language.Parser')
  expect(ci).toContain('release:build --component agent')
  expect(ci).toContain("$channel = if ($version -match '-') { 'beta' } else { 'stable' }")
  expect(ci).toContain('--ephemeral-key --allow-dirty')
  expect(ci).not.toContain('RELEASE_SIGNING_PRIVATE_KEY')
  expect(ci).toContain('release:verify')
  expect(ci).toContain('monitoring-agent-windows-amd64.exe')
  expect(ci).toContain('monitoring-agent-go-"*"-windows-amd64.exe')
  // Existing Linux jobs remain in place.
  expect(ci).toContain('runs-on: ubuntu-latest')
  expect(ci).toContain('bun run test:protocol')
  expect(ci).toContain('Container build and runtime smoke test')
  expect(ci).toContain('Browser workflows')

  const releaseAgent = fs.readFileSync(join(root, '.github/workflows/release-agent.yml'), 'utf8')
  expect(releaseAgent).toContain('monitoring-agent-windows-amd64.exe')
  expect(releaseAgent).toContain("grep -Eq 'PE32\\+ executable.*x86-64'")
  expect(releaseAgent).toContain('GOOS=windows')
  expect(releaseAgent).toContain('GOARCH=amd64')
  expect(releaseAgent).toContain('CGO_ENABLED=0')
  expect(releaseAgent).toContain('grep -aF "$VERSION"')
  expect(releaseAgent).toContain('monitoring-agent-windows-amd64.exe')
  const enforceVerify = fs.readFileSync(join(root, '.github/workflows/release-verify.yml'), 'utf8')
  expect(enforceVerify).toContain('bun run release:dry-run --component all')
  expect(enforceVerify).toContain('bun run release:verify')
  expect(fs.readFileSync(join(root, '.github/workflows/release-dry-run.yml'), 'utf8')).toContain(
    'bun run release:verify',
  )
})
