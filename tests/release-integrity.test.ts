import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import { createLogger } from '../apps/server/src/logger.ts'
import { AgentReleaseService } from '../apps/server/src/services/releases.ts'
import { agentReleases, machines, sshHostKeys } from '../packages/database/src/index.ts'
import { createTestContext, enrollMachine, type TestContext } from './helpers.ts'

interface SignedFixture {
  artifactsDir: string
  privateKey: string
  publicKey: string
  artifactName: string
  artifactBytes: Buffer
}

function fixture(context: TestContext): SignedFixture {
  const keys = generateKeyPairSync('ed25519')
  const artifactsDir = path.join(context.dir, 'signed-artifacts')
  mkdirSync(artifactsDir, { recursive: true })
  const artifactBytes = Buffer.from('synthetic-agent-binary-not-executable')
  const artifactName = 'monitoring-agent-0.2.0-linux-amd64'
  writeFileSync(path.join(artifactsDir, artifactName), artifactBytes)
  return {
    artifactsDir,
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    artifactName,
    artifactBytes,
  }
}

function releaseEntry(overrides: Record<string, unknown> = {}) {
  return {
    version: '0.2.0',
    arch: 'amd64',
    checksum: '',
    sizeBytes: 0,
    protocolVersion: 1,
    buildTimestamp: Date.now(),
    notes: 'synthetic test release',
    channel: 'stable',
    artifactFile: 'monitoring-agent-0.2.0-linux-amd64',
    ...overrides,
  }
}

function publish(
  dir: string,
  releases: unknown[],
  privateKey?: string,
  signatureOverride?: string | null,
) {
  const manifest: Record<string, unknown> = { releases }
  if (signatureOverride !== undefined) {
    if (signatureOverride !== null) manifest.signature = signatureOverride
  } else if (privateKey) {
    manifest.signature = sign(null, Buffer.from(JSON.stringify(releases)), privateKey).toString(
      'base64',
    )
  }
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
}

function fakeDownloadAuth(): Auth {
  return {
    api: { getSession: async () => null },
    handler: async () => new Response(null, { status: 404 }),
  } as unknown as Auth
}

describe('agent release integrity', () => {
  let context: TestContext
  beforeEach(() => {
    context = createTestContext()
    Object.assign(context.services.config, { dashboardPublic: true })
  })
  afterEach(() => {
    context.close()
  })

  test('syncs a correctly Ed25519-signed release and detects later tampering', async () => {
    const signed = fixture(context)
    const entry = releaseEntry({
      checksum: createHash('sha256').update(signed.artifactBytes).digest('hex'),
      sizeBytes: signed.artifactBytes.byteLength,
      artifactFile: signed.artifactName,
    })
    publish(signed.artifactsDir, [entry], signed.privateKey)
    const service = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
      signed.publicKey,
    )
    expect(await service.syncFromArtifacts()).toBe(1)
    const rows = context.services.db.select().from(agentReleases).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.checksum).toBe(entry.checksum)
    expect(service.verifyArtifact(rows[0]!)).toBe(true)
    expect(service.list()[0]?.verified).toBe(true)

    const tampered = Buffer.from(signed.artifactBytes)
    tampered[0] = tampered[0] === 0x00 ? 0x01 : 0x00
    writeFileSync(path.join(signed.artifactsDir, signed.artifactName), tampered)
    expect(service.verifyArtifact(rows[0]!)).toBe(false)
    expect(service.list()[0]?.verified).toBe(false)

    // list() does not synchronously re-hash large artifacts; restoring the bytes
    // still invalidates the cached fingerprint until an explicit verification.
    writeFileSync(path.join(signed.artifactsDir, signed.artifactName), signed.artifactBytes)
    expect(service.list()[0]?.verified).toBe(false)
    expect(service.verifyArtifact(rows[0]!)).toBe(true)
    expect(service.list()[0]?.verified).toBe(true)
  })

  test('persists verification fingerprints across service restarts and invalidates changed files', async () => {
    const signed = fixture(context)
    const entry = releaseEntry({
      checksum: createHash('sha256').update(signed.artifactBytes).digest('hex'),
      sizeBytes: signed.artifactBytes.byteLength,
      artifactFile: signed.artifactName,
    })
    publish(signed.artifactsDir, [entry], signed.privateKey)
    const first = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
      signed.publicKey,
    )
    expect(await first.syncFromArtifacts()).toBe(1)
    const row = context.services.db.select().from(agentReleases).all()[0]!
    expect(first.isArtifactVerified(row)).toBe(true)

    // A fresh process loads the persisted fingerprint without recomputing the hash.
    const second = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
      signed.publicKey,
    )
    expect(second.isArtifactVerified(row)).toBe(true)
    expect(await second.syncFromArtifacts()).toBe(1)

    const altered = Buffer.from(signed.artifactBytes)
    altered[altered.length - 1] = altered[altered.length - 1] === 0x00 ? 0x01 : 0x00
    writeFileSync(path.join(signed.artifactsDir, signed.artifactName), altered)
    expect(second.isArtifactVerified(row)).toBe(false)
    expect(second.verifyArtifact(row)).toBe(false)
  })

  test('rejects manifests signed by an unexpected identity, unsigned manifests or malformed signatures', async () => {
    const signed = fixture(context)
    const other = generateKeyPairSync('ed25519')
    const otherPrivate = other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const entry = releaseEntry({
      checksum: createHash('sha256').update(signed.artifactBytes).digest('hex'),
      sizeBytes: signed.artifactBytes.byteLength,
      artifactFile: signed.artifactName,
    })
    const service = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
      signed.publicKey,
    )

    publish(signed.artifactsDir, [entry], otherPrivate)
    expect(await service.syncFromArtifacts()).toBe(0)

    publish(signed.artifactsDir, [entry])
    expect(await service.syncFromArtifacts()).toBe(0)

    publish(
      signed.artifactsDir,
      [entry],
      undefined,
      Buffer.from('not-a-signature').toString('base64'),
    )
    expect(await service.syncFromArtifacts()).toBe(0)
    expect(context.services.db.select().from(agentReleases).all()).toHaveLength(0)
  })

  test('rejects invalid metadata, duplicate entries and symlinked artifacts', async () => {
    const signed = fixture(context)
    const checksum = createHash('sha256').update(signed.artifactBytes).digest('hex')
    const base = releaseEntry({
      checksum,
      sizeBytes: signed.artifactBytes.byteLength,
      artifactFile: signed.artifactName,
    })
    publish(
      signed.artifactsDir,
      [
        { ...base, version: 'latest' },
        { ...base, arch: 'riscv64' },
        { ...base, checksum: 'not-a-sha256' },
        { ...base, sizeBytes: 0 },
        { ...base, sizeBytes: signed.artifactBytes.byteLength + 10 },
        { ...base, protocolVersion: 2 },
        { ...base, buildTimestamp: -1 },
        { ...base, artifactFile: '../escape' },
        { ...base, channel: 'nightly' },
      ],
      signed.privateKey,
    )
    const service = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
      signed.publicKey,
    )
    expect(await service.syncFromArtifacts()).toBe(0)

    publish(signed.artifactsDir, [base, { ...base }], signed.privateKey)
    expect(await service.syncFromArtifacts()).toBe(1)
    expect(context.services.db.select().from(agentReleases).all()).toHaveLength(1)

    context.runtime.sqlite.exec('DELETE FROM agent_releases')
    symlinkSync(
      path.join(signed.artifactsDir, signed.artifactName),
      path.join(signed.artifactsDir, 'linked-agent'),
    )
    publish(signed.artifactsDir, [{ ...base, artifactFile: 'linked-agent' }], signed.privateKey)
    expect(await service.syncFromArtifacts()).toBe(0)
  })

  test('derives channels from versions and rejects stable/beta mismatches', async () => {
    const signed = fixture(context)
    const checksum = createHash('sha256').update(signed.artifactBytes).digest('hex')
    const base = releaseEntry({
      checksum,
      sizeBytes: signed.artifactBytes.byteLength,
      artifactFile: signed.artifactName,
    })
    const service = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
      signed.publicKey,
    )
    const prerelease = { ...base, version: '0.2.0-beta.1' }
    publish(signed.artifactsDir, [{ ...prerelease, channel: 'stable' }], signed.privateKey)
    expect(await service.syncFromArtifacts()).toBe(0)
    expect(context.services.db.select().from(agentReleases).all()).toHaveLength(0)

    const { channel: _channel, ...withoutChannel } = prerelease
    publish(signed.artifactsDir, [withoutChannel], signed.privateKey)
    expect(await service.syncFromArtifacts()).toBe(1)
    expect(
      context.services.db
        .select()
        .from(agentReleases)
        .all()
        .find((row) => row.version === '0.2.0-beta.1')?.channel,
    ).toBe('beta')

    publish(
      signed.artifactsDir,
      [{ ...base, version: '0.2.1', channel: 'beta' }],
      signed.privateKey,
    )
    expect(await service.syncFromArtifacts()).toBe(0)
    expect(
      context.services.db
        .select()
        .from(agentReleases)
        .all()
        .some((row) => row.version === '0.2.1'),
    ).toBe(false)

    publish(
      signed.artifactsDir,
      [{ ...base, version: '0.2.1', channel: 'stable' }],
      signed.privateKey,
    )
    expect(await service.syncFromArtifacts()).toBe(1)
    expect(
      context.services.db
        .select()
        .from(agentReleases)
        .all()
        .find((row) => row.version === '0.2.1')?.channel,
    ).toBe('stable')
  })

  test('rejects truncated and modified artifacts and refuses to serve them', async () => {
    const signed = fixture(context)
    const checksum = createHash('sha256').update(signed.artifactBytes).digest('hex')
    const entry = releaseEntry({
      version: '0.2.0',
      checksum,
      sizeBytes: signed.artifactBytes.byteLength,
      artifactFile: signed.artifactName,
    })
    publish(signed.artifactsDir, [entry], signed.privateKey)
    const service = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
      signed.publicKey,
    )

    const artifactPath = path.join(signed.artifactsDir, signed.artifactName)
    writeFileSync(artifactPath, signed.artifactBytes.subarray(0, 10))
    expect(await service.syncFromArtifacts()).toBe(0)

    const altered = Buffer.from(signed.artifactBytes)
    altered[altered.length - 1] = altered[altered.length - 1] === 0x00 ? 0x01 : 0x00
    writeFileSync(artifactPath, altered)
    expect(await service.syncFromArtifacts()).toBe(0)

    writeFileSync(artifactPath, signed.artifactBytes)
    expect(await service.syncFromArtifacts()).toBe(1)
    const token = context.services.enrollment.createToken({
      label: 'download test',
      ttlSeconds: 3600,
      autoApprove: true,
      createdBy: null,
    })
    const app = createApp({
      config: context.services.config,
      services: context.services,
      auth: fakeDownloadAuth(),
      logger: context.services.logger,
    })
    const valid = await app.request(`/api/v1/agents/download?token=${token.token}&arch=amd64`)
    expect(valid.status).toBe(200)
    expect(valid.headers.get('x-checksum-sha256')).toBe(checksum)

    writeFileSync(artifactPath, altered)
    const invalid = await app.request(`/api/v1/agents/download?token=${token.token}&arch=amd64`)
    expect(invalid.status).toBe(503)
    const body = (await invalid.json()) as { error?: { code?: string } }
    expect(body.error?.code).toBe('artifact_invalid')
  })

  test('allows unsigned manifests only outside production', async () => {
    const signed = fixture(context)
    const entry = releaseEntry({
      checksum: createHash('sha256').update(signed.artifactBytes).digest('hex'),
      sizeBytes: signed.artifactBytes.byteLength,
      artifactFile: signed.artifactName,
    })
    publish(signed.artifactsDir, [entry])
    const devService = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
    )
    const original = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'test'
      expect(await devService.syncFromArtifacts()).toBe(1)
      context.runtime.sqlite.exec('DELETE FROM agent_releases')
      // Development accepts unsigned local artifacts only when explicitly not production.
      process.env.NODE_ENV = 'development'
      expect(await devService.syncFromArtifacts()).toBe(1)
      context.runtime.sqlite.exec('DELETE FROM agent_releases')
      process.env.NODE_ENV = 'production'
      expect(await devService.syncFromArtifacts()).toBe(0)
      expect(context.services.db.select().from(agentReleases).all()).toHaveLength(0)
    } finally {
      process.env.NODE_ENV = original
    }
  })

  test('rollback selects a retained signed release with an existing artifact', async () => {
    const signed = fixture(context)
    const oldBytes = Buffer.from('synthetic-previous-agent-binary')
    const oldName = 'monitoring-agent-0.1.0-linux-amd64'
    writeFileSync(path.join(signed.artifactsDir, oldName), oldBytes)
    const oldEntry = releaseEntry({
      version: '0.1.0',
      checksum: createHash('sha256').update(oldBytes).digest('hex'),
      sizeBytes: oldBytes.byteLength,
      artifactFile: oldName,
      buildTimestamp: Date.now() - 86_400_000,
    })
    const newEntry = releaseEntry({
      version: '0.2.0',
      checksum: createHash('sha256').update(signed.artifactBytes).digest('hex'),
      sizeBytes: signed.artifactBytes.byteLength,
      artifactFile: signed.artifactName,
    })
    publish(signed.artifactsDir, [oldEntry, newEntry], signed.privateKey)
    const service = new AgentReleaseService(
      context.runtime.db,
      signed.artifactsDir,
      context.services.bus,
      createLogger('error'),
      signed.publicKey,
    )
    expect(await service.syncFromArtifacts()).toBe(2)
    const rows = context.services.db.select().from(agentReleases).all()
    const oldRelease = rows.find((row) => row.version === '0.1.0')
    const newRelease = rows.find((row) => row.version === '0.2.0')
    expect(oldRelease && newRelease).toBeTruthy()
    expect(service.verifyArtifact(oldRelease!)).toBe(true)
    expect(service.verifyArtifact(newRelease!)).toBe(true)

    Object.assign(context.services.config, {
      operatingMode: 'provisioning',
      managementEnabled: true,
      provisioningEnabled: true,
      provisioningAllowedHosts: ['10.10.0.10'],
    })
    const machine = enrollMachine(context)
    context.services.db
      .update(machines)
      .set({
        managementEnabled: true,
        sshHost: '10.10.0.10',
        sshPort: 22,
        sshUsername: 'deploy',
        sshCredentialRef: 'agent-deploy',
        sshHostKeyFingerprint: 'SHA256:test',
        passwordlessSudo: true,
        status: 'online',
      })
      .where(eq(machines.id, machine.machineId))
      .run()
    context.services.db
      .insert(sshHostKeys)
      .values({
        host: '10.10.0.10',
        port: 22,
        keyType: 'ssh-ed25519',
        fingerprint: 'SHA256:test',
        publicKey: `ssh-ed25519 ${Buffer.from('test-key').toString('base64')}`,
        status: 'approved',
        approvedAt: Date.now(),
        approvedBy: 'admin',
      })
      .run()
    const job = await context.services.provisioning.createUpdateJob(
      machine.machineId,
      newRelease!.id,
      'admin',
      { action: 'agent.rollback', previousReleaseId: oldRelease!.id },
    )
    expect(job.action).toBe('agent.rollback')
    expect(job.releaseId).toBe(oldRelease!.id)
    expect(job.previousReleaseId).toBe(oldRelease!.id)
  })
})
