import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, sign } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import { loadVersionManifest } from '../apps/server/src/build-info.ts'
import type { AppConfig } from '../apps/server/src/config.ts'
import { createLogger } from '../apps/server/src/logger.ts'
import { ProvisioningJobStore } from '../apps/server/src/services/provisioning/worker/job-store.ts'
import {
  resolveAgentAvailability,
  resolveDeploymentEligibility,
  resolveServerAvailability,
} from '../apps/server/src/services/software-updates/compatibility.ts'
import { ArtifactCacheService } from '../apps/server/src/services/software-updates/downloads.ts'
import {
  agentReleases,
  appSettings,
  artifactDownloads,
  machines,
  provisioningJobs,
  releaseCatalogEntries,
  sshHostKeys,
} from '../packages/database/src/index.ts'
import type { ReleaseCatalogEntry } from '../packages/shared/src/releases.ts'
import {
  createTestSigningIdentity,
  MockReleaseRepository,
  makeAgentEntry,
  makeServerEntry,
  signCatalogPayload,
  type TestSigningIdentity,
} from './helpers/mock-release-repo.ts'
import { createTestContext, enrollMachine, type TestContext } from './helpers.ts'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      fn()
    } catch {
      // best effort
    }
  }
})

function contextWithKey(
  identity: TestSigningIdentity,
  overrides: Partial<AppConfig> = {},
): TestContext {
  const context = createTestContext({
    releaseCatalogPublicKey: identity.publicKey,
    ...overrides,
  })
  cleanup.push(() => {
    context.services.softwareUpdates.stop()
    context.close()
  })
  return context
}

async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => T | null | undefined | false,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = probe()
    if (value) return value
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function configureRemote(
  context: TestContext,
  url: string,
  extra: Record<string, unknown> = {},
): void {
  const current = context.services.softwareUpdates.settings.dto()
  context.services.softwareUpdates.updateSettings(
    {
      expectedVersion: current.version,
      activeSource: 'http',
      sourceUrl: url,
      sourceName: 'Mock release repository',
      ...extra,
    },
    'admin',
  )
}

function configureManagement(context: TestContext, machineId: string): void {
  Object.assign(context.services.config, {
    operatingMode: 'provisioning',
    managementEnabled: true,
    provisioningEnabled: true,
    provisioningAllowedHosts: ['10.10.0.10'],
    demoMode: false,
  })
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
    .where(eq(machines.id, machineId))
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
}

describe('software update compatibility resolver', () => {
  const entry = (
    version: string,
    channel: 'stable' | 'beta' | 'legacy',
    component: 'server' | 'agent' = 'server',
  ) =>
    ({
      component,
      version,
      channel,
      releaseId: `${component}-${version}`,
      publishedAt: 1,
      sourceRevision: 'abc1234',
      notes: null,
      platforms: ['linux'],
      architectures: ['amd64', 'arm64'],
      artifacts: [
        {
          id: `a-${version}`,
          name: `artifact-${version}`,
          platform: 'linux',
          architecture: 'amd64',
          checksum: 'a'.repeat(64),
          sizeBytes: 10,
        },
      ],
      minimumServerVersion: null,
      protocolRange: component === 'agent' ? { minimum: 1, maximum: 1 } : null,
      databaseMigration: null,
      upgradeNotes: null,
      rollbackNotes: null,
    }) satisfies ReleaseCatalogEntry

  test('handles stable, beta and legacy semantics without downgrading prereleases', () => {
    const entries = [
      entry('0.9.9', 'stable'),
      entry('0.10.0-beta.2', 'beta'),
      entry('0.10.0', 'stable'),
      entry('0.1.0', 'legacy'),
    ]
    expect(
      resolveServerAvailability({ installedVersion: '0.9.9', channel: 'stable', entries })
        .availableVersion,
    ).toBe('0.10.0')
    expect(
      resolveServerAvailability({ installedVersion: '0.9.9', channel: 'beta', entries })
        .availableVersion,
    ).toBe('0.10.0')
    const prerelease = resolveServerAvailability({
      installedVersion: '0.11.0-rc.1',
      channel: 'beta',
      entries,
    })
    expect(prerelease.state).toBe('newer_version_installed')
    expect(prerelease.availableVersion).toBe('0.10.0')
    expect(
      resolveServerAvailability({ installedVersion: '0.9.9', channel: 'legacy', entries })
        .availableVersion,
    ).toBe('0.1.0')
    expect(
      resolveServerAvailability({
        installedVersion: '0.10.0',
        channel: 'stable',
        entries,
      }).state,
    ).toBe('up_to_date')
  })

  test('classifies agent outcomes separately from deployment eligibility', () => {
    const artifacts = { amd64: Buffer.from('agent'), arm64: Buffer.from('arm') }
    const stable: ReleaseCatalogEntry = makeAgentEntry({
      version: '0.7.0',
      channel: 'stable',
      artifacts,
    })
    const base = {
      installedVersion: '0.6.3',
      channel: 'stable' as const,
      architecture: 'x86_64',
      os: 'Ubuntu 24.04',
      protocolVersion: 1,
      installedServerVersion: '0.1.0',
      entries: [stable],
    }
    expect(
      resolveAgentAvailability({
        ...base,
        entries: [
          { ...stable, minimumServerVersion: '0.2.1' },
          makeAgentEntry({ version: '0.6.4', channel: 'stable', artifacts }),
        ],
        artifactAvailability: () => 'ready',
      }).availableVersion,
    ).toBe('0.6.4')
    expect(
      resolveAgentAvailability({ ...base, artifactAvailability: () => 'not_downloaded' }).state,
    ).toBe('artifact_not_downloaded')
    expect(resolveAgentAvailability({ ...base, artifactAvailability: () => 'ready' }).state).toBe(
      'update_available',
    )
    expect(
      resolveAgentAvailability({ ...base, artifactAvailability: () => 'verification_failed' })
        .state,
    ).toBe('verification_failed')
    expect(
      resolveAgentAvailability({
        ...base,
        architecture: 'mips',
        artifactAvailability: () => 'ready',
      }).state,
    ).toBe('unsupported_architecture')
    expect(
      resolveAgentAvailability({ ...base, os: 'Windows', artifactAvailability: () => 'ready' })
        .state,
    ).toBe('artifact_unavailable')
    expect(
      resolveAgentAvailability({
        ...base,
        os: 'Plan 9',
        platform: undefined,
        artifactAvailability: () => 'ready',
      }).state,
    ).toBe('unsupported_platform')
    expect(
      resolveAgentAvailability({
        ...base,
        installedVersion: null,
        artifactAvailability: () => 'ready',
      }).state,
    ).toBe('manual_installation_required')
    expect(
      resolveAgentAvailability({
        ...base,
        entries: [{ ...stable, minimumServerVersion: '9.0.0' }],
        artifactAvailability: () => 'ready',
      }).state,
    ).toBe('server_update_required')
    expect(
      resolveAgentAvailability({
        ...base,
        protocolVersion: 2,
        artifactAvailability: () => 'ready',
      }).state,
    ).toBe('incompatible_protocol')
    expect(
      resolveAgentAvailability({
        ...base,
        installedVersion: '0.8.0-beta.1',
        channel: 'beta',
        artifactAvailability: () => 'ready',
      }).state,
    ).toBe('newer_version_installed')

    const offlineEligibility = resolveDeploymentEligibility({
      operatingMode: 'provisioning',
      provisioningEnabled: true,
      managementEnabled: true,
      sshConfigured: true,
      online: false,
      activeJobStatus: null,
      artifactReady: true,
      compatible: true,
      demoMode: false,
    })
    expect(offlineEligibility.eligible).toBe(false)
    expect(offlineEligibility.reasons).toContain('machine_offline')
    expect(
      resolveDeploymentEligibility({
        operatingMode: 'monitoring',
        provisioningEnabled: false,
        managementEnabled: false,
        sshConfigured: false,
        online: true,
        activeJobStatus: null,
        artifactReady: true,
        compatible: true,
        demoMode: false,
      }).reasons,
    ).toEqual(
      expect.arrayContaining([
        'operating_mode_monitoring',
        'provisioning_disabled',
        'update_management_disabled',
        'manual_installation_required',
      ]),
    )
  })
})

describe('software update settings', () => {
  test('validates channels, sources, optimistic versions and environment precedence', () => {
    const identity = createTestSigningIdentity()
    const context = contextWithKey(identity)
    const service = context.services.softwareUpdates
    const initial = service.settings.dto()
    expect(initial.automaticChecks).toBe(false)
    expect(initial.automaticDownload).toBe(false)
    expect(initial.automaticServerReplacementSupported).toBe(false)
    expect(initial.effectiveSource).toBe('local')
    expect(() => service.updateSettings({ expectedVersion: 999, enabled: false }, 'admin')).toThrow(
      /changed concurrently/,
    )
    expect(() =>
      service.updateSettings(
        { expectedVersion: initial.version, serverChannel: 'nightly' as unknown as 'stable' },
        'admin',
      ),
    ).toThrow(/Unknown server release channel/)
    expect(() =>
      service.updateSettings(
        { expectedVersion: initial.version, activeSource: 'official' },
        'admin',
      ),
    ).toThrow(/No official release source is configured/)
    expect(() =>
      service.updateSettings(
        { expectedVersion: initial.version, activeSource: 'http', sourceUrl: null },
        'admin',
      ),
    ).toThrow(/URL is required/)
    expect(() =>
      service.updateSettings(
        {
          expectedVersion: initial.version,
          activeSource: 'http',
          sourceUrl: 'http://user:pass@example.com/catalog.json',
        },
        'admin',
      ),
    ).toThrow(/must not embed credentials/)
    const updated = service.updateSettings(
      {
        expectedVersion: initial.version,
        activeSource: 'http',
        sourceUrl: 'http://127.0.0.1:9999/catalog.json',
        sourceName: 'Private',
        serverChannel: 'beta',
        automaticChecks: true,
        checkIntervalMinutes: 30,
      },
      'admin',
    )
    expect(service.settings.dto().version).toBe(initial.version + 1)
    expect(updated.discovery.serverChannel).toBe('beta')
    expect(updated.discovery.nextCheckAt).toBeGreaterThan(Date.now())

    // Environment source/offline settings take precedence over dashboard rows.
    Object.assign(context.services.config, {
      updateSourceUrl: 'https://env.example/catalog.json',
      updateOffline: true,
    })
    const effective = service.settings.dto()
    expect(effective.sourceUrl).toBe('https://env.example/catalog.json')
    expect(effective.offline).toBe(true)
    expect(effective.effectiveSource).toBe('offline')
    expect(effective.environmentOverrides).toEqual(
      expect.arrayContaining(['UPDATE_SOURCE_URL', 'UPDATE_OFFLINE']),
    )
  })
})

describe('release discovery, verified cache and existing deployment integration', () => {
  test('discovers signed catalog, downloads once, verifies, survives conditional checks and integrates with rollouts', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithKey(identity, { demoMode: false })
    context.services.config.artifactsDir = path.join(context.dir, 'artifacts')
    const agentAmd = Buffer.from('synthetic-agent-binary-amd64-content-'.repeat(10))
    const serverAmd = Buffer.from('synthetic-server-archive-amd64-content-'.repeat(10))
    const [serverMajor, serverMinor, serverPatch] = loadVersionManifest()
      .server.split('.')
      .map(Number)
    const serverFixtureVersion = `${serverMajor}.${serverMinor}.${(serverPatch ?? 0) + 1}`
    const repo = MockReleaseRepository.create({
      privateKey: identity.privateKey,
      releases: [
        makeAgentEntry({
          version: '0.7.0',
          channel: 'stable',
          artifacts: { amd64: agentAmd, arm64: Buffer.from('arm64') },
        }),
        makeServerEntry({
          version: serverFixtureVersion,
          channel: 'stable',
          artifacts: { amd64: serverAmd, arm64: Buffer.from('server-arm64') },
        }),
      ],
      artifacts: {
        'monitoring-agent-0.7.0-linux-amd64': agentAmd,
        'monitoring-agent-0.7.0-linux-arm64': Buffer.from('arm64'),
        [`monitoring-server-${serverFixtureVersion}-linux-amd64.tar.gz`]: serverAmd,
      },
    })
    await repo.start()
    cleanup.push(() => repo.stop())
    // Catalog entries reference artifact names without URL; resolution uses the catalog URL.
    configureRemote(context, repo.catalogUrl())

    const machine = enrollMachine(context)
    configureManagement(context, machine.machineId)
    context.services.db
      .update(machines)
      .set({
        protocolVersion: 1,
        agentVersion: '0.6.3',
        architecture: 'x86_64',
        status: 'online',
        os: 'Ubuntu',
      })
      .where(eq(machines.id, machine.machineId))
      .run()

    const result = await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
    expect(result.releases).toBe(2)
    expect(context.services.db.select().from(releaseCatalogEntries).all()).toHaveLength(2)
    let overview = context.services.softwareUpdates.overview()
    expect(overview.serverUpdate.state).toBe('update_available')
    expect(overview.serverUpdate.availableVersion).toBe(serverFixtureVersion)
    expect(overview.agents.rows[0]?.updateState).toBe('artifact_not_downloaded')
    expect(overview.agents.rows[0]?.deploymentEligible).toBe(false)

    const agentRow = overview.releases
      .find((release) => release.component === 'agent')
      ?.artifacts.find((artifact) => artifact.architecture === 'amd64')
    if (!agentRow) throw new Error('agent artifact missing')
    // Duplicate download requests do not create duplicate rows.
    const queuedA = context.services.softwareUpdates.queueDownload(agentRow.id, 'admin')
    const queuedB = context.services.softwareUpdates.queueDownload(agentRow.id, 'admin')
    expect(queuedA.id).toBe(queuedB.id)
    expect(
      context.services.db
        .select()
        .from(artifactDownloads)
        .where(eq(artifactDownloads.component, 'agent'))
        .all()
        .filter((row) => row.architecture === 'amd64').length,
    ).toBe(1)

    await waitFor('verified agent artifact', 5000, () => {
      const row = context.services.softwareUpdates.cache.get(agentRow.id)
      return row?.status === 'ready' ? row : null
    })
    const ready = context.services.softwareUpdates.cache.get(agentRow.id)!
    expect(ready.filePresent).toBe(true)
    expect(ready.percent).toBe(100)
    const readyAbsolute = ready.cacheFilePath
      ? path.join(context.services.config.artifactCacheDir, ready.cacheFilePath)
      : ''
    expect(readFileSync(readyAbsolute)).toEqual(agentAmd)
    // The optional provisioner reads verified artifacts through group access.
    expect(statSync(readyAbsolute).mode & 0o040).toBeTruthy()
    const verified = context.services.softwareUpdates.verifyDownload(agentRow.id, 'admin')
    expect(verified.verified).toBe(true)
    expect(context.services.db.select().from(agentReleases).all()).toHaveLength(1)

    overview = context.services.softwareUpdates.overview()
    expect(overview.agents.rows[0]?.updateState).toBe('update_available')
    expect(overview.agents.rows[0]?.deploymentEligible).toBe(true)
    expect(overview.agents.rows[0]?.releaseId).toBeTruthy()

    // Conditional catalog request reuses verified cached payload.
    const second = await context.services.softwareUpdates.checkNow({ manual: false })
    expect(second.conditional).toBe(true)
    expect(repo.requests.some((request) => request.ifNoneMatch?.includes('catalog-v1'))).toBe(true)
    expect(context.services.softwareUpdates.overview().releases).toHaveLength(2)

    const arm = enrollMachine(context)
    const source = context.services.db
      .select()
      .from(machines)
      .where(eq(machines.id, machine.machineId))
      .get()!
    context.services.db
      .update(machines)
      .set({
        managementEnabled: true,
        sshHost: source.sshHost,
        sshUsername: source.sshUsername,
        sshCredentialRef: source.sshCredentialRef,
        sshHostKeyFingerprint: source.sshHostKeyFingerprint,
        passwordlessSudo: true,
        architecture: 'aarch64',
        protocolVersion: 1,
        status: 'online',
        agentVersion: '0.6.3',
      })
      .where(eq(machines.id, arm.machineId))
      .run()
    const artifact = overview.releases
      .find((r) => r.component === 'agent')!
      .artifacts.find((a) => a.architecture === 'arm64')!
    context.services.softwareUpdates.queueDownload(artifact.id, 'admin')
    await waitFor(
      'arm64',
      5000,
      () => context.services.softwareUpdates.cache.get(artifact.id)?.status === 'ready',
    )
    const mixed = context.services.softwareUpdates.agentUpdatePreview({ version: '0.7.0' })
    expect(mixed.summary.eligible).toBe(2)
    const armOnly = context.services.softwareUpdates.agentUpdatePreview({
      version: '0.7.0',
      machineIds: [arm.machineId],
    })
    expect(armOnly.releaseInventoryId).toBe(armOnly.targets[0]!.releaseId)
    // Preview and apply reuse the existing rollout service and canary semantics.
    const preview = context.services.softwareUpdates.agentUpdatePreview({
      version: '0.7.0',
      machineIds: [machine.machineId],
    })
    expect(preview.summary.eligible).toBe(1)
    const recheck = (expiry: number) =>
      context.services.softwareUpdates.agentUpdatePreview(
        { version: preview.version, machineIds: [machine.machineId] },
        expiry,
      ).fingerprint
    expect(recheck(preview.expiresAt)).toBe(preview.fingerprint)
    expect(recheck(preview.expiresAt + 1)).not.toBe(preview.fingerprint)
    expect(preview.requiredArtifacts[0]?.status).toBe('ready')
    expect(preview.releaseInventoryId).toBeTruthy()
    expect(() => context.services.softwareUpdates.agentUpdatePreview({ version: '9.9.9' })).toThrow(
      /not present/,
    )
    const rollout = await context.services.rollouts.create({
      releaseId: preview.releaseInventoryId!,
      machineIds: mixed.targets.map((t) => t.machineId),
      releaseByMachine: new Map(mixed.targets.map((t) => [t.machineId, t.releaseId!])),
      canaryMachineId: arm.machineId,
      actor: 'admin',
    })
    expect(rollout.status).toBe('running')
    expect(rollout.jobs).toHaveLength(2)
    expect(rollout.architectureProgress?.map((g) => g.architecture).sort()).toEqual([
      'amd64',
      'arm64',
    ])
    for (const t of mixed.targets)
      expect(
        context.services.db
          .select()
          .from(provisioningJobs)
          .where(eq(provisioningJobs.machineId, t.machineId))
          .get()?.releaseId,
      ).toBe(t.releaseId)
    expect(
      context.services.db
        .select()
        .from(provisioningJobs)
        .where(eq(provisioningJobs.machineId, machine.machineId))
        .get()?.releaseId,
    ).toBe(preview.releaseInventoryId)
    // Active rollout protects the artifact from removal.
    expect(() => context.services.softwareUpdates.removeArtifact(agentRow.id, 'admin')).toThrow(
      /active rollout/,
    )
    const worker = () =>
      new ProvisioningJobStore(context.services.db, context.services.bus, context.services.logger)
    const canary = worker().claim(Date.now())!
    expect(canary.machineId).toBe(arm.machineId)
    expect(worker().claim(Date.now())).toBeNull()
    worker().fail(canary.id, null, 'rehearsal failure')
    expect(worker().claim(Date.now())).toBeNull()
    context.services.rollouts.retryFailed(rollout.id, 'admin')
    expect(worker().claim(Date.now())?.id).toBe(canary.id)
    context.services.db
      .update(provisioningJobs)
      .set({ status: 'completed' })
      .where(eq(provisioningJobs.id, canary.id))
      .run()
    context.services.rollouts.cancel(rollout.id, 'admin')
    expect(worker().claim(Date.now())).toBeNull()
    context.services.softwareUpdates.pinArtifact(agentRow.id, true, 'admin')
    expect(() => context.services.softwareUpdates.removeArtifact(agentRow.id, 'admin')).toThrow(
      /pinned/,
    )
    context.services.softwareUpdates.pinArtifact(agentRow.id, false, 'admin')
    context.services.db
      .update(machines)
      .set({ agentPreviousVersion: '0.7.0' })
      .where(eq(machines.id, machine.machineId))
      .run()
    expect(() => context.services.softwareUpdates.removeArtifact(agentRow.id, 'admin')).toThrow(
      /rollback target/,
    )
    context.services.db
      .update(machines)
      .set({ agentPreviousVersion: null })
      .where(eq(machines.id, machine.machineId))
      .run()
    const removed = context.services.softwareUpdates.removeArtifact(agentRow.id, 'admin')
    expect(removed.status).toBe('removed')
    expect(
      existsSync(path.join(context.services.config.artifactCacheDir, ready.cacheFilePath!)),
    ).toBe(false)
  })

  test('rejects verification failures, interrupted transfers, wrong sizes, tampering, provider outages and signature failures', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithKey(identity, { demoMode: false })
    const repo = MockReleaseRepository.create({ privateKey: identity.privateKey, releases: [] })
    await repo.start()
    cleanup.push(() => repo.stop())
    configureRemote(context, repo.catalogUrl())

    const bytes = Buffer.from('server-artifact-content-'.repeat(20))
    const serverEntry = makeServerEntry({
      version: '0.2.1',
      channel: 'stable',
      artifacts: { amd64: bytes, arm64: Buffer.from('arm') },
    })
    repo.updateCatalog([serverEntry])
    const artifactName = 'monitoring-server-0.2.1-linux-amd64.tar.gz'
    repo.setArtifact(artifactName, bytes)
    await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
    const artifact = context.services.softwareUpdates
      .overview()
      .serverUpdate.availableRelease?.artifacts.find((item) => item.architecture === 'amd64')
    if (!artifact) throw new Error('server artifact missing')

    for (const behavior of [
      'tampered',
      'wrong-size',
      'interrupted',
      'missing',
      'unavailable',
    ] as const) {
      repo.setBehavior(artifactName, behavior)
      // Use a fresh row id each attempt by re-registering through discovery after resetting the row.
      const existing = context.services.softwareUpdates.cache.get(artifact.id)
      if (existing && existing.status === 'ready') {
        context.services.db
          .delete(artifactDownloads)
          .where(eq(artifactDownloads.id, artifact.id))
          .run()
        await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
      }
      const current = context.services.softwareUpdates
        .overview()
        .serverUpdate.availableRelease?.artifacts.find((item) => item.architecture === 'amd64')
      if (!current) throw new Error(`No server artifact for ${behavior}`)
      if (current.status !== 'available' && current.status !== 'failed') {
        context.services.db
          .delete(artifactDownloads)
          .where(eq(artifactDownloads.id, current.id))
          .run()
        await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
      }
      const fresh = context.services.softwareUpdates
        .overview()
        .serverUpdate.availableRelease?.artifacts.find((item) => item.architecture === 'amd64')
      if (!fresh) throw new Error(`No refreshed server artifact for ${behavior}`)
      context.services.softwareUpdates.queueDownload(fresh.id, 'admin')
      const failed = await waitFor(`${behavior} failure`, 5000, () => {
        const row = context.services.softwareUpdates.cache.get(fresh.id)
        return row?.status === 'failed' ? row : null
      })
      expect(failed.error).toBeTruthy()
      const tmpFiles = readdirSync(path.join(context.services.config.artifactCacheDir, '.tmp'))
      expect(tmpFiles).toEqual([])
    }

    repo.setBehavior(artifactName, 'ok')
    repo.corruptSignature()
    const previousSuccess = context.services.softwareUpdates.settings.dto().lastSuccessAt
    await expect(
      context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' }),
    ).rejects.toThrow(/signature verification failed/i)
    const afterFailure = context.services.softwareUpdates.settings.dto()
    expect(afterFailure.lastError).toMatch(/signature/)
    expect(afterFailure.lastSuccessAt).toBe(previousSuccess)
    // Last known verified catalog entries remain available after provider failure.
    expect(context.services.softwareUpdates.overview().releases.length).toBeGreaterThan(0)
    repo.corruptSignature()
    repo.updateCatalog([serverEntry])
    repo.catalogBehavior = 'unavailable'
    await expect(context.services.softwareUpdates.checkNow({ manual: true })).rejects.toThrow(
      /unavailable/,
    )
    repo.catalogBehavior = 'ok'
    repo.updateCatalog([serverEntry])
    await expect(context.services.softwareUpdates.checkNow({ manual: true })).resolves.toBeTruthy()

    // Wrong trust identity rejects the same catalog even though it is syntactically valid.
    const other = createTestSigningIdentity()
    const envelope = signCatalogPayload(
      { schemaVersion: 1, generatedAt: Date.now(), releases: [serverEntry] },
      identity.privateKey,
    )
    const wrong = contextWithKey(other)
    configureRemote(wrong, repo.catalogUrl())
    repo.updateCatalog([serverEntry])
    // Restore a valid envelope signed by the original key, then verify with the wrong key.
    await expect(wrong.services.softwareUpdates.checkNow({ manual: true })).rejects.toThrow(
      /signature verification failed/i,
    )
    expect(envelope.signature).toBeTruthy()
    // Missing verification key yields an actionable error.
    const noKey = createTestContext({
      releaseCatalogPublicKey: undefined,
    })
    cleanup.push(() => {
      noKey.services.softwareUpdates.stop()
      noKey.close()
    })
    configureRemote(noKey, repo.catalogUrl())
    await expect(noKey.services.softwareUpdates.checkNow({ manual: true })).rejects.toThrow(
      /No trusted release catalog verification key/,
    )
  })

  test('cancels an active download, retries after failure, handles restart recovery and modified cached files', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithKey(identity, { demoMode: false })
    const repo = MockReleaseRepository.create({ privateKey: identity.privateKey, releases: [] })
    await repo.start()
    cleanup.push(() => repo.stop())
    configureRemote(context, repo.catalogUrl())
    const bytes = Buffer.from('slow-artifact-'.repeat(300))
    const entry = makeServerEntry({
      version: '0.2.1',
      channel: 'stable',
      artifacts: { amd64: bytes, arm64: Buffer.from('arm') },
    })
    const name = 'monitoring-server-0.2.1-linux-amd64.tar.gz'
    repo.setArtifact(name, bytes)
    repo.setBehavior(name, 'slow')
    repo.updateCatalog([entry])
    await context.services.softwareUpdates.checkNow({ manual: true })
    const artifact = context.services.softwareUpdates
      .overview()
      .serverUpdate.availableRelease!.artifacts.find((item) => item.architecture === 'amd64')!
    context.services.softwareUpdates.queueDownload(artifact.id, 'admin')
    await waitFor('downloading state', 3000, () => {
      const row = context.services.softwareUpdates.cache.get(artifact.id)
      return row?.status === 'downloading' ? row : null
    })
    const cancelled = context.services.softwareUpdates.cancelDownload(artifact.id, 'admin')
    expect(cancelled.status).toBe('failed')
    expect(cancelled.error).toMatch(/Cancelled/)
    await waitFor('temp cleanup after cancel', 3000, () => {
      const rows = readdirSync(path.join(context.services.config.artifactCacheDir, '.tmp'))
      return rows.length === 0
    })

    repo.setBehavior(name, 'ok')
    context.services.softwareUpdates.retryDownload(artifact.id, 'admin')
    await waitFor('ready after retry', 5000, () => {
      const row = context.services.softwareUpdates.cache.get(artifact.id)
      return row?.status === 'ready' ? row : null
    })

    // Restart recovery: simulated in-flight rows become failed and temp files are removed.
    const ready = context.services.softwareUpdates.cache.get(artifact.id)!
    context.services.db
      .insert(artifactDownloads)
      .values({
        id: 'interrupted-after-restart',
        sourceId: ready.sourceId,
        component: ready.component,
        version: '0.3.0',
        channel: ready.channel,
        releaseId: 'interrupted-release',
        platform: 'linux',
        architecture: 'amd64',
        artifactName: 'interrupted.tar.gz',
        checksum: 'b'.repeat(64),
        sizeBytes: 100,
        url: repo.artifactUrl('interrupted.tar.gz'),
        status: 'downloading',
        cachePath: null,
        bytesDownloaded: 50,
        error: null,
        attempts: 1,
        pinned: false,
        operatorSupplied: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        completedAt: null,
      })
      .run()
    writeFileSync(
      path.join(context.services.config.artifactCacheDir, '.tmp', 'partial.part'),
      'partial',
    )
    context.services.softwareUpdates.cache.recoverInterrupted()
    const recovered = context.services.softwareUpdates.cache.get('interrupted-after-restart')
    expect(recovered?.status).toBe('failed')
    expect(recovered?.error).toMatch(/interrupted by server restart/)
    expect(readdirSync(path.join(context.services.config.artifactCacheDir, '.tmp'))).toEqual([])

    // Restart service over same DB/cache reconstructs inventory; missing or modified files fail safely.
    const filePath = path.join(context.services.config.artifactCacheDir, ready.cacheFilePath!)
    const before = readFileSync(filePath)
    writeFileSync(filePath, Buffer.from('modified'))
    const verification = context.services.softwareUpdates.verifyDownload(artifact.id, 'admin')
    expect(verification.verified).toBe(false)
    const failedView = context.services.softwareUpdates.cache.get(artifact.id)!
    expect(failedView.status).toBe('failed')
    writeFileSync(filePath, before)
    const newServices = context.services.softwareUpdates.cache
    newServices.reconcileCache()
    unlinkSync(filePath)
    newServices.reconcileCache()
    expect(newServices.get(artifact.id)?.status).toBe('failed')
  })

  test('persists artifact verification fingerprints across cache service restarts', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithKey(identity, { demoMode: false })
    const artifactsDir = context.services.config.artifactsDir
    mkdirSync(artifactsDir, { recursive: true })
    const bytes = Buffer.from('cached operator artifact '.repeat(50))
    const artifactName = 'monitoring-agent-0.9.0-linux-amd64'
    writeFileSync(path.join(artifactsDir, artifactName), bytes)
    const entry = makeAgentEntry({
      version: '0.9.0',
      channel: 'stable',
      architecture: 'amd64',
      artifacts: { amd64: bytes },
    })
    entry.artifacts = [
      {
        ...entry.artifacts[0]!,
        name: artifactName,
        checksum: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
        artifactFile: artifactName,
      },
    ]
    const first = new ArtifactCacheService(
      context.runtime.db,
      context.services.config,
      createLogger('error'),
    )
    const registered = first.registerCatalogEntry({
      sourceId: 'local',
      entry,
      baseUrl: null,
      operatorArtifactRoot: artifactsDir,
    })
    expect(registered[0]?.status).toBe('ready')
    const stored = context.runtime.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'internal.artifactVerificationCache'))
      .get()
    expect(stored).toBeTruthy()

    let externalCalls = 0
    const second = new ArtifactCacheService(
      context.runtime.db,
      context.services.config,
      createLogger('error'),
      undefined,
      {
        createDirectories: false,
        isArtifactVerified: () => {
          externalCalls += 1
          return true
        },
      },
    )
    const reverified = second.registerCatalogEntry({
      sourceId: 'local',
      entry,
      baseUrl: null,
      operatorArtifactRoot: artifactsDir,
    })
    expect(reverified[0]?.status).toBe('ready')
    expect(externalCalls).toBe(0)
  })

  test('retains bounded cache releases while protecting pins, rollback targets and operator-supplied artifacts', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithKey(identity, { demoMode: false })
    const repo = MockReleaseRepository.create({ privateKey: identity.privateKey, releases: [] })
    await repo.start()
    cleanup.push(() => repo.stop())
    configureRemote(context, repo.catalogUrl())
    const versions = ['0.4.0', '0.5.0', '0.6.0', '0.7.0']
    const artifacts: Record<string, Buffer> = {}
    const entries = versions.map((version) => {
      const bytes = Buffer.from(`agent-${version}-`.repeat(30))
      artifacts[`monitoring-agent-${version}-linux-amd64`] = bytes
      return makeAgentEntry({
        version,
        channel: 'stable',
        architecture: 'amd64',
        artifacts: { amd64: bytes, arm64: Buffer.from(`arm-${version}`) },
      })
    })
    for (const [name, bytes] of Object.entries(artifacts)) repo.setArtifact(name, bytes)
    repo.updateCatalog(entries)
    await context.services.softwareUpdates.checkNow({ manual: true })
    const overview = context.services.softwareUpdates.overview()
    const rows = overview.releases
      .filter((release) => release.component === 'agent')
      .flatMap((release) => release.artifacts)
      .filter((artifact) => artifact.architecture === 'amd64')
    for (const row of rows) context.services.softwareUpdates.queueDownload(row.id, 'admin')
    await waitFor('all retention artifacts ready', 5000, () => {
      const list = context.services.softwareUpdates.cache.list()
      return rows.every((row) => list.find((item) => item.id === row.id)?.status === 'ready')
    })
    const byVersion = new Map(
      context.services.softwareUpdates.cache
        .list()
        .filter((row) => row.architecture === 'amd64')
        .map((row) => [row.version, row]),
    )
    context.services.softwareUpdates.pinArtifact(byVersion.get('0.5.0')!.id, true, 'admin')
    context.services.db
      .insert(machines)
      .values({
        id: crypto.randomUUID(),
        displayName: 'rollback-target-machine',
        hostname: 'rollback.example',
        agentVersion: '0.6.0',
        agentPreviousVersion: '0.6.0',
        status: 'offline',
      })
      .run()
    const result = context.services.softwareUpdates.enforceRetention('admin')
    expect(result.removed.map((row) => row.version)).toEqual(['0.4.0'])
    const remaining = new Set(
      context.services.softwareUpdates.cache
        .list()
        .filter((row) => row.status !== 'removed')
        .map((row) => row.version),
    )
    expect(remaining.has('0.4.0')).toBe(false)
    expect(remaining.has('0.5.0')).toBe(true)
    expect(remaining.has('0.6.0')).toBe(true)
    expect(remaining.has('0.7.0')).toBe(true)
  })

  test('supports local signed offline artifacts, offline mode and demonstration isolation', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithKey(identity, { demoMode: false })
    mkdirSync(context.services.config.artifactsDir, { recursive: true })
    const bytes = Buffer.from('local-operator-agent-binary')
    const name = 'monitoring-agent-0.7.0-linux-amd64'
    writeFileSync(path.join(context.services.config.artifactsDir, name), bytes)
    const releases = [
      {
        version: '0.7.0',
        arch: 'amd64',
        checksum: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
        protocolVersion: 1,
        buildTimestamp: Date.parse('2026-01-01T00:00:00.000Z'),
        notes: 'locally supplied signed agent',
        channel: 'stable',
        artifactFile: name,
      },
    ]
    writeFileSync(
      path.join(context.services.config.artifactsDir, 'manifest.json'),
      JSON.stringify({
        releases,
        signature: sign(null, Buffer.from(JSON.stringify(releases)), identity.privateKey).toString(
          'base64',
        ),
      }),
    )
    Object.assign(context.services.config, { agentSigningPublicKey: identity.publicKey })
    const serverBytes = Buffer.from('local-server-archive')
    const serverName = 'monitoring-server-0.2.1-linux-amd64.tar.gz'
    writeFileSync(path.join(context.services.config.artifactsDir, serverName), serverBytes)
    const serverEntry = makeServerEntry({
      version: '0.2.1',
      channel: 'stable',
      artifacts: { amd64: serverBytes, arm64: Buffer.from('arm') },
    })
    const localServerEntry: ReleaseCatalogEntry = {
      ...serverEntry,
      artifacts: serverEntry.artifacts.map((artifact) =>
        artifact.architecture === 'amd64'
          ? { ...artifact, name: serverName, artifactFile: serverName }
          : artifact,
      ),
    }
    const catalogPayload = {
      schemaVersion: 1 as const,
      generatedAt: Date.now(),
      releases: [localServerEntry],
    }
    writeFileSync(
      path.join(context.services.config.artifactsDir, 'release-catalog.json'),
      JSON.stringify(signCatalogPayload(catalogPayload, identity.privateKey)),
    )

    const result = await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
    expect(result.sourceId).toBe('local')
    const overview = context.services.softwareUpdates.overview()
    expect(overview.releases).toHaveLength(2)
    const agentArtifact = overview.releases
      .find((release) => release.component === 'agent')
      ?.artifacts.find((artifact) => artifact.architecture === 'amd64')
    if (!agentArtifact) throw new Error('Expected local agent amd64 artifact')
    expect(agentArtifact.status).toBe('ready')
    expect(agentArtifact.operatorSupplied).toBe(true)
    expect(agentArtifact.filePresent).toBe(true)
    expect(() =>
      context.services.softwareUpdates.removeArtifact(agentArtifact.id, 'admin'),
    ).toThrow(/Operator-supplied/)
    expect(context.services.db.select().from(agentReleases).all().length).toBeGreaterThanOrEqual(1)

    // Offline mode with a remote source records an explicit error and never contacts the network.
    configureRemote(context, 'http://127.0.0.1:1/catalog.json', { offline: true })
    await expect(context.services.softwareUpdates.checkNow({ manual: true })).rejects.toThrow(
      /Offline mode is enabled/,
    )
    // Local entries remain visible alongside the remote source.
    expect(context.services.softwareUpdates.overview().releases.length).toBeGreaterThanOrEqual(2)

    // Demonstration mode uses synthetic fixtures and never performs remote discovery.
    const demoIdentity = createTestSigningIdentity()
    const demo = contextWithKey(demoIdentity, { demoMode: true, updateSourceUrl: undefined })
    demo.services.softwareUpdates.start()
    const demoResult = await demo.services.softwareUpdates.checkNow({
      manual: true,
      actor: 'admin',
    })
    expect(demoResult.sourceId).toBe('demo')
    const demoOverview = demo.services.softwareUpdates.overview()
    expect(demoOverview.discovery.demoMode).toBe(true)
    expect(demoOverview.discovery.offline).toBe(true)
    expect(demoOverview.serverUpdate.availableVersion).toBe('0.2.2')
    expect(demoOverview.releases.length).toBeGreaterThan(0)
    expect(demoOverview.cache.readyArtifacts).toBeGreaterThan(0)
    expect(() =>
      demo.services.softwareUpdates.queueDownload(
        demoOverview.releases[0]!.artifacts[0]!.id,
        'admin',
      ),
    ).toThrow(/demonstration mode/i)
  })

  test('serves viewer overview read-only while privileged mutations remain admin-protected', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithKey(identity)
    context.services.config.dashboardPublic = true
    const app = createApp({
      config: context.services.config,
      services: context.services,
      auth: {
        api: {
          getSession: async () => ({
            user: { id: 'viewer', email: 'viewer@example.com', role: 'viewer' },
            session: { id: 's1', createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000) },
          }),
        },
        handler: async () => new Response(null, { status: 404 }),
      } as unknown as Auth,
      logger: createLogger('error'),
    })
    const overview = await app.request('http://localhost:3000/api/v1/software-updates/overview')
    expect(overview.status).toBe(200)
    const settings = await app.request('http://localhost:3000/api/v1/software-updates/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
      body: JSON.stringify({ expectedVersion: 1, enabled: false }),
    })
    expect(settings.status).toBe(403)
    const check = await app.request('http://localhost:3000/api/v1/software-updates/check', {
      method: 'POST',
      headers: { origin: 'http://localhost:3000' },
    })
    expect(check.status).toBe(403)
  })
})
