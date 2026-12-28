import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, sign } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import { createLogger } from '../apps/server/src/logger.ts'
import { windowsInstallScript } from '../apps/server/src/modules/enrollment/windows-install-script.ts'
import {
  builtinMonitoringConfig,
  configDigest,
  resolveMonitoringConfig,
} from '../apps/server/src/services/agent-configuration/resolver.ts'
import { AgentReleaseService } from '../apps/server/src/services/releases.ts'
import { validateCatalogPayload } from '../apps/server/src/services/software-updates/catalog.ts'
import {
  resolveAgentAvailability,
  resolveDeploymentEligibility,
} from '../apps/server/src/services/software-updates/compatibility.ts'
import {
  buildInstallCommand,
  windowsInstallCommand as webWindowsInstallCommand,
} from '../apps/web/src/features/provisioning/install-commands.ts'
import {
  agentCommands,
  agentConfigurationMachines,
  agentReleases,
  machineCollectors,
  machines,
  releaseCatalogCache,
} from '../packages/database/src/index.ts'
import {
  AGENT_UPDATE_CAPABILITY,
  COLLECTOR_CATALOG,
  type ConfigAppliedMessage,
  collectorIdsForPlatform,
  MONITORING_CONFIG_CAPABILITY,
  PLATFORM_WINDOWS_CAPABILITY,
  type ReleaseCatalogArtifact,
  type ReleaseCatalogEntry,
} from '../packages/protocol/src/index.ts'
import {
  windowsPowerShellInstallCommand,
  windowsPowerShellUninstallCommand,
} from '../packages/shared/src/install-commands.ts'
import { createTestSigningIdentity, MockReleaseRepository } from './helpers/mock-release-repo.ts'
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

function contextWithCleanup(overrides: Record<string, unknown> = {}): TestContext {
  const context = createTestContext(overrides)
  cleanup.push(() => {
    context.services.softwareUpdates.stop()
    context.close()
  })
  return context
}

function fakeAuth(role: 'admin' | 'viewer' | null): Auth {
  const session =
    role === null
      ? null
      : {
          user: {
            id: `user-${role}`,
            name: role,
            email: `${role}@example.com`,
            role,
          },
          session: {
            id: `session-${role}`,
            userId: `user-${role}`,
            createdAt: new Date(),
            updatedAt: new Date(),
            expiresAt: new Date(Date.now() + 3_600_000),
            token: 'token',
          },
        }
  return {
    api: {
      getSession: async () => session,
      signOut: async () => Response.json({ success: true }),
    },
    handler: async () => Response.json({ ok: true }),
  } as unknown as Auth
}

function collectorState(overrides: Record<string, unknown> = {}) {
  return {
    key: 'cpu' as const,
    available: true,
    detail: null,
    lastSuccessAt: Date.now(),
    lastErrorAt: null,
    lastError: null,
    ...overrides,
  }
}

function mixedAgentEntry(input: {
  version: string
  publishedAt?: number
  linuxBytes?: Buffer
  windowsBytes?: Buffer
  includeArm64?: boolean
}): ReleaseCatalogEntry {
  const linuxAmd = input.linuxBytes ?? Buffer.from(`linux-amd64-${input.version}`)
  const linuxArm = Buffer.from(`linux-arm64-${input.version}`)
  const windowsAmd = input.windowsBytes ?? Buffer.from(`windows-amd64-${input.version}`)
  const name = (platform: 'linux' | 'windows', arch: string) =>
    platform === 'windows'
      ? `monitoring-agent-${input.version}-windows-${arch}.exe`
      : `monitoring-agent-${input.version}-linux-${arch}`
  const artifacts: ReleaseCatalogArtifact[] = [
    {
      id: `linux-amd64-${input.version}`,
      name: name('linux', 'amd64'),
      platform: 'linux',
      architecture: 'amd64',
      checksum: createHash('sha256').update(linuxAmd).digest('hex'),
      sizeBytes: linuxAmd.byteLength,
    },
    ...(input.includeArm64 !== false
      ? [
          {
            id: `linux-arm64-${input.version}`,
            name: name('linux', 'arm64'),
            platform: 'linux' as const,
            architecture: 'arm64' as const,
            checksum: createHash('sha256').update(linuxArm).digest('hex'),
            sizeBytes: linuxArm.byteLength,
          },
        ]
      : []),
    {
      id: `windows-amd64-${input.version}`,
      name: name('windows', 'amd64'),
      platform: 'windows',
      architecture: 'amd64',
      checksum: createHash('sha256').update(windowsAmd).digest('hex'),
      sizeBytes: windowsAmd.byteLength,
    },
  ]
  return {
    component: 'agent',
    version: input.version,
    channel: 'stable',
    releaseId: `agent-${input.version}-windows-test`,
    publishedAt: input.publishedAt ?? Date.parse('2026-01-01T00:00:00.000Z'),
    sourceRevision: 'abcdef1234567890',
    notes: 'Cross-platform test release',
    platforms: ['linux', 'windows'],
    architectures: input.includeArm64 === false ? ['amd64'] : ['amd64', 'arm64'],
    artifacts,
    minimumServerVersion: null,
    protocolRange: { minimum: 1, maximum: 1 },
    databaseMigration: null,
    upgradeNotes: 'Upgrade notes',
    rollbackNotes: 'Rollback notes',
  }
}

function serverReleaseWithWindowsArtifact(): ReleaseCatalogEntry {
  return {
    component: 'server',
    version: '0.4.0',
    channel: 'stable',
    releaseId: 'server-0.4.0-test',
    publishedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    sourceRevision: 'abcdef1234567890',
    notes: 'Server release',
    platforms: ['linux', 'windows'],
    architectures: ['amd64'],
    artifacts: [
      {
        id: 'linux-amd64',
        name: 'monitoring-server-linux-amd64.tar.gz',
        platform: 'linux',
        architecture: 'amd64',
        checksum: 'a'.repeat(64),
        sizeBytes: 10,
      },
      {
        id: 'windows-amd64',
        name: 'monitoring-server-windows-amd64.zip',
        platform: 'windows',
        architecture: 'amd64',
        checksum: 'b'.repeat(64),
        sizeBytes: 10,
      },
    ],
    minimumServerVersion: '0.4.0',
    protocolRange: null,
    databaseMigration: null,
    upgradeNotes: null,
    rollbackNotes: null,
  }
}

describe('Windows platform identity and collector support state', () => {
  test('enrollment and announcements persist explicit platform and derive legacy fallback', () => {
    const context = contextWithCleanup()
    const enabled = context.services.enrollment.createToken({
      label: 'win',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const explicit = context.services.enrollment.enroll({
      token: enabled.token,
      machineId: crypto.randomUUID(),
      hostname: 'win-explicit',
      arch: 'x64',
      os: 'Windows 11 Pro',
      osVersion: '10.0.22631',
      kernel: '10.0.22631',
      agentVersion: '0.8.0',
      protocolVersion: 1,
      platform: 'windows',
    })
    const explicitRow = context.services.machines.getRow(explicit.machineId)!
    expect(explicitRow.platform).toBe('windows')
    expect(explicitRow.architecture).toBe('x86_64')
    expect(context.services.machines.getSummary(explicit.machineId).platform).toBe('windows')

    const derived = enrollMachine(context)
    expect(context.services.machines.getRow(derived.machineId)?.platform).toBe('linux')
    const legacyToken = context.services.enrollment.createToken({
      label: 'win-derived',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const derivedWindows = context.services.enrollment.enroll({
      token: legacyToken.token,
      machineId: crypto.randomUUID(),
      hostname: 'win-derived',
      arch: 'aarch64',
      os: 'Windows Server 2022 Standard',
      osVersion: '20348',
      kernel: '10.0.20348',
      agentVersion: '0.8.0',
      protocolVersion: 1,
    })
    const derivedRow = context.services.machines.getRow(derivedWindows.machineId)!
    expect(derivedRow.platform).toBe('windows')
    expect(derivedRow.architecture).toBe('aarch64')

    const now = Date.now()
    context.services.machines.recordAnnouncement(
      explicit.machineId,
      {
        bootId: 'boot-win',
        sessionId: 'session-win',
        hostname: 'win-explicit',
        agentVersion: '0.8.0',
        protocolVersion: 1,
        capabilities: ['commands', PLATFORM_WINDOWS_CAPABILITY],
        os: {
          distribution: 'Windows 11 Pro',
          distributionVersion: '10.0.22631',
          kernel: '10.0.22631',
          arch: 'x64',
          platform: 'windows',
        },
      },
      now,
    )
    const announced = context.services.machines.getRow(explicit.machineId)!
    expect(announced.platform).toBe('windows')
    expect(announced.architecture).toBe('x86_64')
    expect(announced.capabilities).toContain(PLATFORM_WINDOWS_CAPABILITY)

    // Explicit platform is absent; capability/OS derive windows for legacy agents.
    context.services.machines.recordAnnouncement(
      derived.machineId,
      {
        bootId: 'boot-legacy',
        sessionId: 'session-legacy',
        hostname: 'legacy-upgrade',
        agentVersion: '0.8.0',
        protocolVersion: 1,
        capabilities: [PLATFORM_WINDOWS_CAPABILITY],
        os: {
          distribution: 'Windows Server 2022',
          distributionVersion: '20348',
          kernel: '10.0.20348',
          arch: 'x64',
        },
      },
      now,
    )
    expect(context.services.machines.getRow(derived.machineId)?.platform).toBe('windows')
    expect(context.services.machines.getSummary(derived.machineId).platform).toBe('windows')
  })

  test('collector supported reason prevents false degradation and is persisted', () => {
    const context = contextWithCleanup()
    const enrolled = enrollMachine(context)
    const machineId = enrolled.machineId
    context.runtime.db
      .update(machines)
      .set({ status: 'online', monitoringEnabled: true })
      .where(eq(machines.id, machineId))
      .run()

    context.services.telemetry.recordCollectors(machineId, [
      collectorState({
        key: 'cpu',
        available: false,
        supported: false,
        reason: 'unsupported-platform',
        detail: 'Unsupported on Windows',
        lastSuccessAt: null,
      }),
    ])
    expect(context.services.machines.getRow(machineId)?.status).toBe('online')
    const unsupported = context.runtime.db
      .select()
      .from(machineCollectors)
      .where(eq(machineCollectors.machineId, machineId))
      .all()
      .find((row) => row.key === 'cpu')
    expect(unsupported?.supported).toBe(false)
    expect(unsupported?.reason).toBe('unsupported-platform')

    const config = context.services.agentConfiguration.getMachineConfiguration(machineId)
    const reported = config.reported.collectors.find((item) => item.key === 'cpu')
    expect(reported?.supported).toBe(false)
    expect(reported?.reason).toBe('unsupported-platform')

    // Absent supported means true for old agents: an unavailable critical
    // collector still degrades the machine.
    context.services.telemetry.recordCollectors(machineId, [
      collectorState({
        key: 'cpu',
        available: false,
        supported: true,
        reason: 'failed',
        detail: 'CPU read failed',
      }),
    ])
    expect(context.services.machines.getRow(machineId)?.status).toBe('degraded')
    const failed = context.runtime.db
      .select()
      .from(machineCollectors)
      .where(eq(machineCollectors.machineId, machineId))
      .all()
      .find((row) => row.key === 'cpu')
    expect(failed?.supported).toBe(true)
    expect(failed?.reason).toBe('failed')

    context.services.telemetry.recordCollectors(machineId, [
      { ...collectorState({ key: 'cpu' }), supported: undefined } as never,
    ])
    expect(context.runtime.db.select().from(machineCollectors).all()[0]?.supported).toBe(true)
    context.services.telemetry.recordCollectors(machineId, [
      collectorState({ key: 'cpu', available: false }),
    ])
    expect(context.services.machines.getRow(machineId)?.status).toBe('degraded')
  })

  test('collector catalog declares Windows support for every collector except updates', () => {
    expect(new Set(collectorIdsForPlatform('linux')).size).toBe(13)
    const windows = collectorIdsForPlatform('windows')
    expect(windows).toHaveLength(12)
    expect(windows).not.toContain('updates')
    expect(windows).toContain('systemd')
    expect(windows).toContain('temperature')
    const fixture = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          '..',
          'packages',
          'protocol',
          'fixtures',
          'agent-configuration-catalog.json',
        ),
        'utf8',
      ),
    ) as { collectors: Array<{ id: string; platforms: string[] }> }
    for (const collector of COLLECTOR_CATALOG) {
      const fixtureCollector = fixture.collectors.find((item) => item.id === collector.id)
      expect(fixtureCollector?.platforms).toEqual([...collector.platforms])
    }
  })
})

describe('Windows managed configuration planning', () => {
  function windowsManagedMachine(context: TestContext, name = 'win-host') {
    const enabled = context.services.enrollment.createToken({
      label: name,
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const enrolled = context.services.enrollment.enroll({
      token: enabled.token,
      machineId: crypto.randomUUID(),
      hostname: name,
      arch: 'x86_64',
      os: 'Windows 11 Pro',
      osVersion: '10.0.22631',
      kernel: '10.0.22631',
      agentVersion: '0.8.0',
      protocolVersion: 1,
      platform: 'windows',
    })
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        capabilities: [
          'commands',
          'latency',
          PLATFORM_WINDOWS_CAPABILITY,
          MONITORING_CONFIG_CAPABILITY,
        ],
      })
      .where(eq(machines.id, enrolled.machineId))
      .run()
    return enrolled.machineId
  }

  test('filters platform-unsupported collectors, preserves digest and completes ack without loops', () => {
    const context = contextWithCleanup()
    const machineId = windowsManagedMachine(context)
    const service = context.services.agentConfiguration
    const sent: Array<{
      machineId: string
      snapshot: import('../packages/protocol/src/index.ts').MonitoringConfigSnapshot
    }> = []
    service.setPublisher((id, snapshot) => {
      sent.push({ machineId: id, snapshot })
      return true
    })

    const initial = service.getMachineConfiguration(machineId)
    expect(initial.platform.platform).toBe('windows')
    const preview = service.previewMachine(machineId, { mode: 'managed', overrides: {} })
    expect(preview.preview.validationIssues).toEqual([])
    expect(preview.preview.unsupportedCollectors).toEqual(['updates'])
    expect(preview.preview.warnings.join(' ')).toContain('updates')
    expect(preview.preview.proposedConfig?.enabledCollectors).not.toContain('updates')
    expect(preview.preview.proposedConfig?.enabledCollectors).toHaveLength(12)
    expect(preview.preview.proposedConfig?.intervals.updates).toBe(21_600_000)
    expect(preview.preview.digest).toBe(configDigest('managed', preview.preview.proposedConfig!))

    const applied = service.updateMachineConfiguration(
      machineId,
      {
        mode: 'managed',
        overrides: {},
        expectedVersion: initial.version,
        previewFingerprint: preview.fingerprint,
      },
      { id: 'user-admin', type: 'user' },
    )
    expect(applied.configuration.desiredConfig?.enabledCollectors).toHaveLength(12)
    expect(applied.configuration.desiredConfig?.enabledCollectors).not.toContain('updates')
    expect(sent).toHaveLength(1)
    const snapshot = sent[0]!.snapshot
    expect(snapshot.config?.enabledCollectors).toEqual(
      applied.configuration.desiredConfig?.enabledCollectors,
    )
    const ack: ConfigAppliedMessage = {
      type: 'config_applied',
      seq: 1,
      bootId: 'boot-win',
      sessionId: 'session-win',
      schemaVersion: 1,
      revision: snapshot.revision,
      generation: snapshot.generation,
      digest: snapshot.digest,
      appliedAt: Date.now(),
      status: 'applied',
      reasonCode: 'applied',
      limitations: [],
      effectiveConfig: snapshot.config,
      supportedCollectors: snapshot.config!.enabledCollectors,
      activeCollectors: snapshot.config!.enabledCollectors,
    }
    const result = service.delivery.handleAck(machineId, ack, Date.now())
    expect(result.accepted).toBe(true)
    const synchronized = service.getMachineConfiguration(machineId)
    expect(synchronized.deliveryStatus).toBe('synchronized')
    expect(synchronized.appliedDigest).toBe(snapshot.digest)
    const followUp = service.previewMachine(machineId, {})
    expect(followUp.preview.validationIssues).toEqual([])
    expect(followUp.preview.changed).toBe(false)
    expect(followUp.preview.digest).toBe(snapshot.digest)
  })

  test('accounts for reported supported collectors and keeps Linux defaults intact', () => {
    const context = contextWithCleanup()
    const machineId = windowsManagedMachine(context, 'win-subset')
    const service = context.services.agentConfiguration
    service.ensureState(machineId)
    context.runtime.db
      .update(agentConfigurationMachines)
      .set({ reportedSupportedCollectors: ['cpu', 'memory'] })
      .where(eq(agentConfigurationMachines.machineId, machineId))
      .run()
    const preview = service.previewMachine(machineId, {
      mode: 'managed',
      overrides: { enabledCollectors: ['cpu', 'memory', 'network'] },
    })
    expect(preview.preview.validationIssues).toEqual([])
    expect(preview.preview.proposedConfig?.enabledCollectors).toEqual(['cpu', 'memory'])
    expect(preview.preview.unsupportedCollectors).toEqual(['network'])

    const builtin = builtinMonitoringConfig()
    expect(builtin.enabledCollectors).toHaveLength(13)
    expect(builtin.enabledCollectors).toContain('updates')
    const linuxResolved = resolveMonitoringConfig({
      global: { enabledCollectors: [...builtin.enabledCollectors] },
      platform: 'linux',
    })
    expect(linuxResolved.config.enabledCollectors).toHaveLength(13)
    expect(linuxResolved.unsupportedCollectors).toEqual([])
    const windowsResolved = resolveMonitoringConfig({
      global: { enabledCollectors: [...builtin.enabledCollectors] },
      platform: 'windows',
    })
    expect(windowsResolved.config.enabledCollectors).toHaveLength(12)
    expect(windowsResolved.unsupportedCollectors).toEqual(['updates'])
    expect(configDigest('managed', windowsResolved.config)).toBe(
      configDigest('managed', {
        ...windowsResolved.config,
        enabledCollectors: [...windowsResolved.config.enabledCollectors].reverse(),
      }),
    )
  })
})

describe('Windows release catalog, availability and downloads', () => {
  test('catalog validation accepts sparse Windows agent artifacts only', () => {
    const agentEntry = mixedAgentEntry({ version: '0.9.0', includeArm64: false })
    const payload = validateCatalogPayload({
      schemaVersion: 1,
      generatedAt: 1,
      releases: [agentEntry],
    })
    expect(payload.releases[0]?.platforms).toEqual(['linux', 'windows'])
    expect(payload.releases[0]?.artifacts.map((a) => `${a.platform}/${a.architecture}`)).toEqual([
      'linux/amd64',
      'windows/amd64',
    ])

    expect(() =>
      validateCatalogPayload({
        schemaVersion: 1,
        generatedAt: 1,
        releases: [serverReleaseWithWindowsArtifact()],
      }),
    ).toThrow(/linux/i)

    expect(() =>
      validateCatalogPayload({
        schemaVersion: 1,
        generatedAt: 1,
        releases: [
          mixedAgentEntry({
            version: '0.9.0',
          }),
        ],
      }),
    ).not.toThrow()

    const duplicate = mixedAgentEntry({ version: '0.9.0', includeArm64: false })
    duplicate.artifacts.push({ ...duplicate.artifacts[1]!, id: 'duplicate-windows' })
    expect(() =>
      validateCatalogPayload({ schemaVersion: 1, generatedAt: 1, releases: [duplicate] }),
    ).toThrow(/duplicate/i)

    const missingWindows = mixedAgentEntry({ version: '0.9.0', includeArm64: false })
    missingWindows.artifacts = missingWindows.artifacts.filter((a) => a.platform === 'linux')
    expect(() =>
      validateCatalogPayload({ schemaVersion: 1, generatedAt: 1, releases: [missingWindows] }),
    ).toThrow(/platform windows without an artifact/i)

    const unsupported = mixedAgentEntry({ version: '0.9.0' })
    unsupported.artifacts[0] = { ...unsupported.artifacts[0]!, platform: 'darwin' as never }
    expect(() =>
      validateCatalogPayload({ schemaVersion: 1, generatedAt: 1, releases: [unsupported] }),
    ).toThrow(/unsupported platform/i)

    const windowsArm = mixedAgentEntry({ version: '0.9.0' })
    const armArtifact = windowsArm.artifacts.find(
      (artifact) => artifact.platform === 'linux' && artifact.architecture === 'arm64',
    )!
    armArtifact.platform = 'windows'
    armArtifact.name = `${armArtifact.name.replace(/\.exe$/i, '')}.exe`
    expect(() =>
      validateCatalogPayload({ schemaVersion: 1, generatedAt: 1, releases: [windowsArm] }),
    ).toThrow(/Windows release artifact.*amd64/i)

    const missingExe = mixedAgentEntry({ version: '0.9.0' })
    const windowsArtifact = missingExe.artifacts.find(
      (artifact) => artifact.platform === 'windows',
    )!
    windowsArtifact.name = windowsArtifact.name.replace(/\.exe$/i, '')
    expect(() =>
      validateCatalogPayload({ schemaVersion: 1, generatedAt: 1, releases: [missingExe] }),
    ).toThrow(/must end with \.exe/i)

    for (const missingRange of [undefined, null]) {
      const agentWithoutRange = mixedAgentEntry({ version: '0.9.0' }) as Record<string, unknown>
      agentWithoutRange.protocolRange = missingRange
      expect(() =>
        validateCatalogPayload({
          schemaVersion: 1,
          generatedAt: 1,
          releases: [agentWithoutRange],
        }),
      ).toThrow(/protocolRange/i)
    }
    const serverArtifacts = serverReleaseWithWindowsArtifact().artifacts
    const serverEntry = validateCatalogPayload({
      schemaVersion: 1,
      generatedAt: 1,
      releases: [
        {
          ...serverReleaseWithWindowsArtifact(),
          platforms: ['linux'],
          architectures: ['amd64'],
          artifacts: [serverArtifacts[0]!],
          protocolRange: null,
        },
      ],
    })
    expect(serverEntry.releases[0]?.protocolRange).toBeNull()
  })

  test('compatibility selects platform-specific artifacts and Linux-only SSH provisioning', () => {
    const entry = mixedAgentEntry({ version: '0.9.0' })
    const base = {
      installedVersion: '0.8.0',
      channel: 'stable' as const,
      architecture: 'x86_64',
      os: 'Ubuntu 24.04',
      protocolVersion: 1,
      installedServerVersion: '0.3.6',
      entries: [entry],
      artifactAvailability: () => 'ready' as const,
    }
    expect(resolveAgentAvailability(base).state).toBe('update_available')
    const windows = resolveAgentAvailability({
      ...base,
      os: 'Windows 11 Pro',
      platform: 'windows',
    })
    expect(windows.state).toBe('update_available')
    expect(windows.availableVersion).toBe('0.9.0')
    const linuxOnly = {
      ...entry,
      platforms: ['linux'],
      artifacts: entry.artifacts.filter((a) => a.platform === 'linux'),
    } satisfies ReleaseCatalogEntry
    expect(
      resolveAgentAvailability({
        ...base,
        os: 'Windows 11 Pro',
        platform: 'windows',
        entries: [linuxOnly],
      }).state,
    ).toBe('artifact_unavailable')
    expect(
      resolveAgentAvailability({
        ...base,
        os: 'Plan 9',
        platform: undefined,
      }).state,
    ).toBe('unsupported_platform')

    expect(
      resolveDeploymentEligibility({
        operatingMode: 'provisioning',
        provisioningEnabled: true,
        managementEnabled: true,
        sshConfigured: true,
        online: true,
        activeJobStatus: null,
        artifactReady: true,
        compatible: true,
        demoMode: false,
        platform: 'linux',
      }).eligible,
    ).toBe(true)
    const windowsEligibility = resolveDeploymentEligibility({
      operatingMode: 'provisioning',
      provisioningEnabled: true,
      managementEnabled: true,
      sshConfigured: true,
      online: true,
      activeJobStatus: null,
      artifactReady: true,
      compatible: true,
      demoMode: false,
      platform: 'windows',
    })
    expect(windowsEligibility.eligible).toBe(false)
    expect(windowsEligibility.reasons).toContain('manual_installation_required')
  })

  test('signed manifest defaults legacy entries to linux and separates platform identity', async () => {
    const context = contextWithCleanup()
    const identity = createTestSigningIdentity()
    const artifactsDir = path.join(context.dir, 'platform-artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const linuxBytes = Buffer.from('linux-agent-bytes')
    const windowsBytes = Buffer.from('MZ-windows-agent-bytes')
    const linuxFile = 'monitoring-agent-0.9.0-linux-amd64'
    const windowsFile = 'monitoring-agent-0.9.0-windows-amd64.exe'
    writeFileSync(path.join(artifactsDir, linuxFile), linuxBytes)
    writeFileSync(path.join(artifactsDir, windowsFile), windowsBytes)
    const base = {
      version: '0.9.0',
      arch: 'amd64',
      protocolVersion: 1,
      buildTimestamp: Date.parse('2026-01-01T00:00:00Z'),
      notes: 'platform test',
      channel: 'stable',
    }
    const linuxEntry = {
      ...base,
      checksum: createHash('sha256').update(linuxBytes).digest('hex'),
      sizeBytes: linuxBytes.byteLength,
      artifactFile: linuxFile,
    }
    const windowsEntry = {
      ...base,
      platform: 'windows',
      checksum: createHash('sha256').update(windowsBytes).digest('hex'),
      sizeBytes: windowsBytes.byteLength,
      artifactFile: windowsFile,
    }
    const releases = [linuxEntry, windowsEntry]
    const signature = sign(
      null,
      Buffer.from(JSON.stringify(releases)),
      identity.privateKey,
    ).toString('base64')
    writeFileSync(path.join(artifactsDir, 'manifest.json'), JSON.stringify({ releases, signature }))
    const service = new AgentReleaseService(
      context.runtime.db,
      artifactsDir,
      context.services.bus,
      createLogger('error'),
      identity.publicKey,
    )
    expect(await service.syncFromArtifacts()).toBe(2)
    const rows = context.runtime.db.select().from(agentReleases).all()
    expect(rows.find((row) => row.platform === 'linux')?.arch).toBe('amd64')
    expect(rows.find((row) => row.platform === 'windows')?.arch).toBe('amd64')
    expect(service.latestCompatible('amd64', 1, 'windows')?.platform).toBe('windows')
    expect(service.latestCompatible('amd64', 1, 'linux')?.platform).toBe('linux')
    const listed = service.list()
    expect(listed.map((row) => row.platform).sort()).toEqual(['linux', 'windows'])

    const win = enrollMachine(context)
    context.runtime.db
      .update(machines)
      .set({
        platform: 'windows',
        os: 'Windows 11 Pro',
        architecture: 'x86_64',
        agentVersion: '0.8.0',
        protocolVersion: 1,
        status: 'online',
        managementEnabled: true,
        sshHost: '10.0.0.5',
        sshUsername: 'deploy',
        sshCredentialRef: 'key',
        sshHostKeyFingerprint: 'SHA256:x',
      })
      .where(eq(machines.id, win.machineId))
      .run()
    const fleet = service.fleet().find((row) => row.machineId === win.machineId)!
    expect(fleet.platform).toBe('windows')
    expect(fleet.latestCompatibleVersion).toBe('0.9.0')
    expect(fleet.sshConfigured).toBe(false)
    // The legacy release preview drives SSH provisioning, which stays Linux-only.
    const windowsPreview = service.preview({
      releaseId: rows.find((row) => row.platform === 'windows')!.id,
    })
    expect(windowsPreview.eligible.map((row) => row.machineId)).not.toContain(win.machineId)
    expect(windowsPreview.ineligible.some((row) => row.machineId === win.machineId)).toBe(true)
    const linuxPreview = service.preview({
      releaseId: rows.find((row) => row.platform === 'linux')!.id,
    })
    expect(linuxPreview.ineligible.some((row) => row.machineId === win.machineId)).toBe(true)
  })

  test('download endpoint selects platform/arch, filename and accepts token header', async () => {
    const context = contextWithCleanup()
    const artifactsDir = path.join(context.dir, 'download-artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const linuxBytes = Buffer.from('linux-download')
    const windowsBytes = Buffer.from('windows-download')
    const linuxFile = path.join(artifactsDir, 'linux-agent')
    const windowsFile = path.join(artifactsDir, 'windows-agent.exe')
    writeFileSync(linuxFile, linuxBytes)
    writeFileSync(windowsFile, windowsBytes)
    for (const [platform, bytes, file] of [
      ['linux', linuxBytes, linuxFile],
      ['windows', windowsBytes, windowsFile],
    ] as const) {
      context.services.releases.registerVerifiedArtifact({
        version: '0.9.0',
        arch: 'amd64',
        platform,
        checksum: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
        protocolVersion: 1,
        buildTimestamp: Date.now(),
        notes: null,
        channel: 'stable',
        artifactFile: path.basename(file),
        artifactPath: file,
      })
    }
    const token = context.services.enrollment.createToken({
      label: 'download',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const app = createApp({
      config: context.services.config,
      services: context.services,
      auth: fakeAuth(null),
      logger: context.services.logger,
    })
    const windows = await app.request(
      `/api/v1/agents/download?token=${token.token}&platform=windows&arch=amd64`,
    )
    expect(windows.status).toBe(200)
    expect(windows.headers.get('content-disposition')).toContain(
      'monitoring-agent-0.9.0-windows-amd64.exe',
    )
    expect(windows.headers.get('x-checksum-sha256')).toBe(
      createHash('sha256').update(windowsBytes).digest('hex'),
    )
    expect(Buffer.from(await windows.arrayBuffer())).toEqual(windowsBytes)

    const viaHeader = await app.request('/api/v1/agents/download?platform=windows&arch=amd64', {
      headers: { 'X-Rackonte-Enrollment-Token': token.token },
    })
    expect(viaHeader.status).toBe(200)
    expect(viaHeader.headers.get('content-disposition')).toContain('.exe')

    const legacy = await app.request(`/api/v1/agents/download?token=${token.token}&arch=amd64`)
    expect(legacy.status).toBe(200)
    expect(legacy.headers.get('content-disposition')).toContain(
      'monitoring-agent-0.9.0-linux-amd64',
    )
    expect(legacy.headers.get('content-disposition')).not.toContain('.exe')

    const invalidPlatform = await app.request(
      `/api/v1/agents/download?token=${token.token}&platform=plan9&arch=amd64`,
    )
    expect(invalidPlatform.status).toBe(400)
    expect(((await invalidPlatform.json()) as { error: { code: string } }).error.code).toBe(
      'unsupported_platform',
    )
    const invalidArch = await app.request(
      `/api/v1/agents/download?token=${token.token}&platform=windows&arch=mips`,
    )
    expect(invalidArch.status).toBe(400)
    expect(((await invalidArch.json()) as { error: { code: string } }).error.code).toBe(
      'unsupported_architecture',
    )
    const missingToken = await app.request('/api/v1/agents/download?platform=windows&arch=amd64')
    expect(missingToken.status).toBe(401)
  })

  test('release-manifest serves signed metadata and download accepts pinned version', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithCleanup({ agentSigningPublicKey: identity.publicKey })
    const artifactsDir = path.join(context.dir, 'artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const linuxBytes = Buffer.from('linux-signed-agent')
    const windowsBytes = Buffer.from('windows-signed-agent')
    const linuxFile = 'monitoring-agent-0.9.0-linux-amd64'
    const windowsFile = 'monitoring-agent-0.9.0-windows-amd64.exe'
    writeFileSync(path.join(artifactsDir, linuxFile), linuxBytes)
    writeFileSync(path.join(artifactsDir, windowsFile), windowsBytes)
    const base = {
      version: '0.9.0',
      arch: 'amd64',
      protocolVersion: 1,
      buildTimestamp: Date.parse('2026-01-01T00:00:00Z'),
      notes: 'signed manifest',
      channel: 'stable',
    }
    const releases = [
      {
        ...base,
        checksum: createHash('sha256').update(linuxBytes).digest('hex'),
        sizeBytes: linuxBytes.byteLength,
        artifactFile: linuxFile,
      },
      {
        ...base,
        platform: 'windows',
        checksum: createHash('sha256').update(windowsBytes).digest('hex'),
        sizeBytes: windowsBytes.byteLength,
        artifactFile: windowsFile,
      },
    ]
    const signature = sign(
      null,
      Buffer.from(JSON.stringify(releases)),
      identity.privateKey,
    ).toString('base64')
    const manifestText = JSON.stringify({ releases, signature })
    writeFileSync(path.join(artifactsDir, 'manifest.json'), manifestText)
    expect(await context.services.releases.syncFromArtifacts()).toBe(2)
    const token = context.services.enrollment.createToken({
      label: 'manifest',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const app = createApp({
      config: context.services.config,
      services: context.services,
      auth: fakeAuth(null),
      logger: context.services.logger,
    })
    const unauthorized = await app.request(
      '/api/v1/agents/release-manifest?platform=windows&arch=amd64',
    )
    expect(unauthorized.status).toBe(401)
    const manifestResponse = await app.request(
      '/api/v1/agents/release-manifest?platform=windows&arch=amd64',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(manifestResponse.status).toBe(200)
    expect(await manifestResponse.text()).toBe(manifestText)
    const pinned = await app.request(
      '/api/v1/agents/download?platform=windows&arch=amd64&version=0.9.0',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(pinned.status).toBe(200)
    expect(pinned.headers.get('content-disposition')).toContain(
      'monitoring-agent-0.9.0-windows-amd64.exe',
    )
    const missingVersion = await app.request(
      '/api/v1/agents/download?platform=windows&arch=amd64&version=9.9.9',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(missingVersion.status).toBe(404)
    expect(((await missingVersion.json()) as { error: { code: string } }).error.code).toBe(
      'release_not_found',
    )

    const linuxOnlyReleases = [releases[0]]
    writeFileSync(
      path.join(artifactsDir, 'manifest.json'),
      JSON.stringify({
        releases: linuxOnlyReleases,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(linuxOnlyReleases)),
          identity.privateKey,
        ).toString('base64'),
      }),
    )
    const noWindowsMetadata = await app.request(
      '/api/v1/agents/release-manifest?platform=windows&arch=amd64',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(noWindowsMetadata.status).toBe(404)
    expect(((await noWindowsMetadata.json()) as { error: { code: string } }).error.code).toBe(
      'release_manifest_not_found',
    )
    const linuxMetadata = await app.request(
      '/api/v1/agents/release-manifest?platform=linux&arch=amd64',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(linuxMetadata.status).toBe(200)
  })

  test('release-manifest selects the signed metadata document covering the target', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithCleanup({
      agentSigningPublicKey: identity.publicKey,
      releaseCatalogPublicKey: identity.publicKey,
    })
    const artifactsDir = path.join(context.dir, 'artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const linuxEntries = [
      {
        version: '0.9.0',
        platform: 'linux',
        arch: 'amd64',
        checksum: 'c'.repeat(64),
        sizeBytes: 123,
        protocolVersion: 1,
        buildTimestamp: Date.parse('2026-01-01T00:00:00Z'),
        notes: 'linux only',
        channel: 'stable',
        artifactFile: 'monitoring-agent-0.9.0-linux-amd64',
      },
    ]
    const manifestText = JSON.stringify({
      releases: linuxEntries,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(linuxEntries)),
        identity.privateKey,
      ).toString('base64'),
    })
    writeFileSync(path.join(artifactsDir, 'manifest.json'), manifestText)
    const catalogPayload = {
      schemaVersion: 1,
      generatedAt: Date.parse('2026-01-01T00:00:00Z'),
      releases: [
        {
          component: 'agent',
          version: '0.9.0',
          channel: 'stable',
          releaseId: 'agent-0.9.0-windows',
          publishedAt: Date.parse('2026-01-01T00:00:00Z'),
          sourceRevision: 'abcdef1234567890',
          notes: null,
          platforms: ['windows'],
          architectures: ['amd64'],
          artifacts: [
            {
              id: 'windows-amd64',
              name: 'monitoring-agent-0.9.0-windows-amd64.exe',
              platform: 'windows',
              architecture: 'amd64',
              checksum: 'd'.repeat(64),
              sizeBytes: 456,
            },
          ],
          minimumServerVersion: null,
          protocolRange: { minimum: 1, maximum: 1 },
          databaseMigration: null,
          upgradeNotes: null,
          rollbackNotes: null,
        },
      ],
    }
    const catalogText = JSON.stringify({
      schemaVersion: 1,
      payload: catalogPayload,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(catalogPayload)),
        identity.privateKey,
      ).toString('base64'),
    })
    writeFileSync(path.join(artifactsDir, 'release-catalog.json'), catalogText)
    const token = context.services.enrollment.createToken({
      label: 'manifest-catalog',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const app = createApp({
      config: context.services.config,
      services: context.services,
      auth: fakeAuth(null),
      logger: context.services.logger,
    })
    const linuxResponse = await app.request(
      `/api/v1/agents/release-manifest?platform=linux&arch=amd64&token=${token.token}`,
    )
    expect(linuxResponse.status).toBe(200)
    expect(await linuxResponse.text()).toBe(manifestText)
    const windowsResponse = await app.request(
      '/api/v1/agents/release-manifest?platform=windows&arch=amd64',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(windowsResponse.status).toBe(200)
    expect(await windowsResponse.text()).toBe(catalogText)
    // Metadata-first publication is intentional in the release model: the
    // signed catalog may advertise a release before the server has downloaded
    // and verified its artifact. The download route then fails clearly.
    const notDownloaded = await app.request(
      '/api/v1/agents/download?platform=windows&arch=amd64&version=0.9.0',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(notDownloaded.status).toBe(404)
    expect(((await notDownloaded.json()) as { error: { code: string } }).error.code).toBe(
      'release_not_found',
    )

    const incompatiblePayload = {
      ...catalogPayload,
      releases: [{ ...catalogPayload.releases[0]!, protocolRange: { minimum: 2, maximum: 2 } }],
    }
    writeFileSync(
      path.join(artifactsDir, 'release-catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        payload: incompatiblePayload,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(incompatiblePayload)),
          identity.privateKey,
        ).toString('base64'),
      }),
    )
    const incompatible = await app.request(
      '/api/v1/agents/release-manifest?platform=windows&arch=amd64',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(incompatible.status).toBe(404)
    expect(((await incompatible.json()) as { error: { code: string } }).error.code).toBe(
      'release_manifest_not_found',
    )

    const missingProtocolRangePayload = {
      ...catalogPayload,
      releases: catalogPayload.releases.map((entry) => {
        const { protocolRange: _protocolRange, ...withoutRange } = entry
        return withoutRange
      }),
    }
    writeFileSync(
      path.join(artifactsDir, 'release-catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        payload: missingProtocolRangePayload,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(missingProtocolRangePayload)),
          identity.privateKey,
        ).toString('base64'),
      }),
    )
    const missingProtocolRange = await app.request(
      '/api/v1/agents/release-manifest?platform=windows&arch=amd64',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(missingProtocolRange.status).toBe(404)
  })

  test('release-manifest prefers the active cached remote catalog over an older local catalog', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithCleanup({
      agentSigningPublicKey: identity.publicKey,
      releaseCatalogPublicKey: identity.publicKey,
    })
    const artifactsDir = path.join(context.dir, 'artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const localPayload = {
      schemaVersion: 1,
      generatedAt: Date.parse('2026-01-01T00:00:00Z'),
      releases: [],
    }
    writeFileSync(
      path.join(artifactsDir, 'release-catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        payload: localPayload,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(localPayload)),
          identity.privateKey,
        ).toString('base64'),
      }),
    )
    const remotePayload = {
      schemaVersion: 1,
      generatedAt: Date.parse('2026-01-02T00:00:00Z'),
      releases: [
        {
          component: 'agent',
          version: '0.9.0',
          channel: 'stable',
          releaseId: 'agent-0.9.0-remote',
          publishedAt: Date.parse('2026-01-02T00:00:00Z'),
          sourceRevision: 'abcdef1234567890',
          notes: null,
          platforms: ['windows'],
          architectures: ['amd64'],
          artifacts: [
            {
              id: 'windows-amd64',
              name: 'monitoring-agent-0.9.0-windows-amd64.exe',
              platform: 'windows',
              architecture: 'amd64',
              checksum: 'e'.repeat(64),
              sizeBytes: 789,
            },
          ],
          minimumServerVersion: null,
          protocolRange: { minimum: 1, maximum: 1 },
          databaseMigration: null,
          upgradeNotes: null,
          rollbackNotes: null,
        },
      ],
    }
    const remoteText = JSON.stringify({
      schemaVersion: 1,
      payload: remotePayload,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(remotePayload)),
        identity.privateKey,
      ).toString('base64'),
    })
    const sourceUrl = 'https://releases.example.test/catalog.json'
    const settings = context.services.softwareUpdates.settings.dto()
    context.services.softwareUpdates.updateSettings(
      {
        expectedVersion: settings.version,
        activeSource: 'http',
        sourceUrl,
        sourceName: 'Remote manifest catalog',
      },
      'admin',
    )
    context.runtime.db
      .insert(releaseCatalogCache)
      .values({
        sourceId: `http:${createHash('sha256').update(sourceUrl).digest('hex').slice(0, 16)}`,
        catalogJson: remoteText,
        fetchedAt: Date.now(),
      })
      .run()
    const token = context.services.enrollment.createToken({
      label: 'remote-manifest',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const app = createApp({
      config: context.services.config,
      services: context.services,
      auth: fakeAuth(null),
      logger: context.services.logger,
    })
    const response = await app.request(
      '/api/v1/agents/release-manifest?platform=windows&arch=amd64',
      { headers: { 'X-Rackonte-Enrollment-Token': token.token } },
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(remoteText)
  })

  test('pinned download accepts non-stable semantic versions and rejects malformed versions', async () => {
    const context = contextWithCleanup()
    const artifactsDir = path.join(context.dir, 'pinned-artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const bytes = Buffer.from('windows-beta-binary')
    const file = path.join(artifactsDir, 'monitoring-agent-0.9.0-beta.1-windows-amd64.exe')
    writeFileSync(file, bytes)
    context.services.releases.registerVerifiedArtifact({
      version: '0.9.0-beta.1',
      arch: 'amd64',
      platform: 'windows',
      checksum: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.byteLength,
      protocolVersion: 1,
      buildTimestamp: Date.now(),
      notes: null,
      channel: 'beta',
      artifactFile: path.basename(file),
      artifactPath: file,
    })
    const token = context.services.enrollment.createToken({
      label: 'pinned',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const app = createApp({
      config: context.services.config,
      services: context.services,
      auth: fakeAuth(null),
      logger: context.services.logger,
    })
    const pinned = await app.request(
      `/api/v1/agents/download?platform=windows&arch=amd64&version=0.9.0-beta.1&token=${token.token}`,
    )
    expect(pinned.status).toBe(200)
    expect(pinned.headers.get('content-disposition')).toContain(
      'monitoring-agent-0.9.0-beta.1-windows-amd64.exe',
    )
    const latestStable = await app.request(
      `/api/v1/agents/download?platform=windows&arch=amd64&token=${token.token}`,
    )
    expect(latestStable.status).toBe(404)
    const malformed = await app.request(
      `/api/v1/agents/download?platform=windows&arch=amd64&version=${'x'.repeat(80)}&token=${token.token}`,
    )
    expect(malformed.status).toBe(400)
    expect(((await malformed.json()) as { error: { code: string } }).error.code).toBe(
      'invalid_version',
    )
  })

  test('install-info and public install.ps1 expose platform commands without secrets', async () => {
    const context = contextWithCleanup()
    const app = createApp({
      config: { ...context.services.config, dashboardPublic: true },
      services: context.services,
      auth: fakeAuth('viewer'),
      logger: context.services.logger,
    })
    const scriptResponse = await app.request('/install.ps1')
    expect(scriptResponse.status).toBe(200)
    const script = await scriptResponse.text()
    expect(script).toContain('#Requires -Version 5.1')
    expect(script).toContain('Read-Host -AsSecureString')
    expect(script).toContain('$EnrollmentTokenFile')
    expect(script).toContain('$ArtifactPath')
    expect(script).toContain('$ServerUrl')
    expect(script).toContain('$AgentUrl')
    expect(script).toContain('Assert-AgentUrl')
    expect(script).toContain('trusted-release-keys.pem')
    expect(script).toContain('Assert-TrustedOwner')
    expect(script).toContain('Get-PersistedCustomReleaseKeyBlocks')
    expect(script).toContain('Test-DedicatedRackontePath')
    expect(script).toContain(
      '[System.IO.File]::Replace($tempKeyPath, $script:TrustedReleaseKeysPath, $keyReplaceBackupPath)',
    )
    expect(script).not.toMatch(/\[System\.IO\.File\]::Replace\([^\r\n]*,\s*\$null\s*\)/i)
    expect(script).toContain('Stop-RackonteServiceIfRunning -Name $script:HelperServiceName')
    expect(script).toContain('X-Rackonte-Enrollment-Token')
    expect(script).toContain('platform=windows&arch=')
    expect(script).toContain('RackonteAgent')
    expect(script).toContain('Get-FileHash')
    expect(script).toContain("New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')")
    expect(script).toContain(
      "New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')",
    )
    expect(script).toContain('Get-AgentServiceVirtualSidString')
    expect(script).toContain('$Acl.GetOwner([System.Security.Principal.SecurityIdentifier])')
    expect(script).toContain('Using dedicated installer temp root $workDirBase')
    expect(script).not.toContain("New-Object System.Security.Principal.NTAccount('SYSTEM')")
    expect(script).not.toContain(
      "New-Object System.Security.Principal.NTAccount('BUILTIN\\Administrators')",
    )
    expect(script).not.toContain(
      "New-Object System.Security.Principal.NTAccount('NT SERVICE\\RackonteAgent')",
    )
    expect(script).not.toContain("BUILTIN\\Administrators'")
    expect(script).not.toContain("NT SERVICE\\RackonteAgent')")
    expect(script).not.toContain('Set-ExecutionPolicy')
    expect(script).not.toContain('ServerCertificateValidationCallback')
    expect(script).not.toMatch(/\biex\b|Invoke-Expression/i)
    expect(script).not.toContain('enr_')
    expect(windowsInstallScript()).toBe(script)

    const infoResponse = await app.request('/api/v1/agents/install-info')
    expect(infoResponse.status).toBe(200)
    const info = (await infoResponse.json()) as {
      arches: string[]
      installCommand: string
      uninstallCommand: string
      platforms: Array<{
        platform: string
        architectures: string[]
        installCommand: string
        uninstallCommand: string
      }>
    }
    expect(info.arches).toEqual(['amd64', 'arm64'])
    expect(info.installCommand).toContain('/install.sh?token=')
    expect(info.uninstallCommand).toContain('systemctl disable')
    const linux = info.platforms.find((item) => item.platform === 'linux')!
    const windows = info.platforms.find((item) => item.platform === 'windows')!
    expect(linux.architectures).toEqual(['amd64', 'arm64'])
    expect(linux.installCommand).toBe(info.installCommand)
    expect(windows.architectures).toEqual(['amd64'])
    const configuredBase = context.services.config.appUrl.replace(/\/+$/, '')
    const configuredAgent = context.services.config.agentPublicUrl.replace(/\/+$/, '')
    expect(windows.installCommand).toBe(
      windowsPowerShellInstallCommand(configuredBase, configuredAgent),
    )
    expect(windows.installCommand).toContain('/install.ps1')
    expect(windows.installCommand).toContain('-UseBasicParsing -Uri ')
    expect(windows.installCommand).toContain('-ErrorAction Stop')
    expect(windows.installCommand).toContain("[guid]::NewGuid().ToString('N')")
    expect(windows.installCommand).toContain('try { Invoke-WebRequest')
    expect(windows.installCommand).toContain('} finally { Remove-Item -LiteralPath $p')
    expect(windows.installCommand).toContain(
      '& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p -ServerUrl',
    )
    expect(windows.installCommand).not.toMatch(/powershell(?:\.exe)?\s+-NoProfile[^\r\n]*-Command/i)
    expect(windows.installCommand).not.toContain("Join-Path $env:TEMP 'install-rackonte.ps1'")
    expect(windows.installCommand).toContain(`-ServerUrl '${configuredBase}'`)
    if (configuredAgent !== configuredBase) {
      expect(windows.installCommand).toContain(`-AgentUrl '${configuredAgent}'`)
    }
    expect(windows.uninstallCommand).toBe(windowsPowerShellUninstallCommand())
    expect(windows.uninstallCommand).toContain('service uninstall --purge')
    expect(windows.uninstallCommand).not.toContain('powershell -NoProfile -Command')

    const sameOriginContext = contextWithCleanup({
      appUrl: 'https://monitor.example.com/',
      agentPublicUrl: 'https://monitor.example.com',
    })
    const sameOriginApp = createApp({
      config: { ...sameOriginContext.services.config, dashboardPublic: true },
      services: sameOriginContext.services,
      auth: fakeAuth('viewer'),
      logger: sameOriginContext.services.logger,
    })
    const sameOriginInfo = (await (
      await sameOriginApp.request('/api/v1/agents/install-info')
    ).json()) as {
      platforms: Array<{ platform: string; installCommand: string }>
    }
    const sameOriginWindows = sameOriginInfo.platforms.find((item) => item.platform === 'windows')!
    expect(sameOriginWindows.installCommand).toBe(
      windowsPowerShellInstallCommand('https://monitor.example.com'),
    )
    expect(sameOriginWindows.installCommand).toContain(
      "-Uri 'https://monitor.example.com/install.ps1'",
    )
    expect(sameOriginWindows.installCommand).toContain("-ServerUrl 'https://monitor.example.com'")
    expect(sameOriginWindows.installCommand).not.toContain('-AgentUrl')

    const splitOriginContext = contextWithCleanup({
      appUrl: "https://monitor.example.com/base's/",
      agentPublicUrl: "https://agents.example.com/a'b/",
    })
    const splitOriginApp = createApp({
      config: { ...splitOriginContext.services.config, dashboardPublic: true },
      services: splitOriginContext.services,
      auth: fakeAuth('viewer'),
      logger: splitOriginContext.services.logger,
    })
    const splitOriginInfo = (await (
      await splitOriginApp.request('/api/v1/agents/install-info')
    ).json()) as {
      platforms: Array<{ platform: string; installCommand: string }>
    }
    const splitWindows = splitOriginInfo.platforms.find((item) => item.platform === 'windows')!
    expect(splitWindows.installCommand).toBe(
      windowsPowerShellInstallCommand(
        "https://monitor.example.com/base's/",
        "https://agents.example.com/a'b/",
      ),
    )
    expect(splitWindows.installCommand).toContain(
      "-Uri 'https://monitor.example.com/base''s/install.ps1'",
    )
    expect(splitWindows.installCommand).toContain(
      "-ServerUrl 'https://monitor.example.com/base''s'",
    )
    expect(splitWindows.installCommand).toContain("-AgentUrl 'https://agents.example.com/a''b'")
    expect(splitWindows.installCommand).toContain(
      '& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p',
    )
  })

  test('Windows onboarding command is native PowerShell and never runs a stale temp installer', () => {
    const base = "https://monitor.example.com/base's/"
    const command = buildInstallCommand({
      platform: 'windows',
      baseUrl: base,
      token: 'enr_windows_secret_token',
    })
    expect(command).toBe(webWindowsInstallCommand(base))
    expect(command).toBe(windowsPowerShellInstallCommand(base))
    expect(command).not.toContain('enr_windows_secret_token')
    expect(command).not.toMatch(/powershell(?:\.exe)?\s+-NoProfile[^\r\n]*-Command/i)
    expect(command).toContain(
      "$p = Join-Path ([System.IO.Path]::GetTempPath()) ('install-rackonte-' + [guid]::NewGuid().ToString('N') + '.ps1')",
    )
    expect(command).toContain(
      "try { Invoke-WebRequest -UseBasicParsing -Uri 'https://monitor.example.com/base''s/install.ps1' -OutFile $p -ErrorAction Stop",
    )
    expect(command).toContain(
      "if (-not (Test-Path -LiteralPath $p -PathType Leaf) -or (Get-Item -LiteralPath $p).Length -le 0) { throw 'Installer download failed or returned an empty file.' }",
    )
    expect(command).toContain(
      "& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p -ServerUrl 'https://monitor.example.com/base''s'",
    )
    expect(command).toContain(
      '} finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }',
    )
    expect(command.indexOf('try { Invoke-WebRequest')).toBeLessThan(
      command.indexOf('& powershell.exe'),
    )
    expect(command.indexOf('& powershell.exe')).toBeLessThan(command.indexOf('} finally {'))
    expect(command).not.toContain("Join-Path $env:TEMP 'install-rackonte.ps1'")
  })
})

describe('Windows software update selection, cache and alerts', () => {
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

  test('overview, downloads, retention and preview key artifacts by platform and arch', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithCleanup({ releaseCatalogPublicKey: identity.publicKey })
    const entry = mixedAgentEntry({
      version: '0.9.0',
      linuxBytes: Buffer.from('linux-0.9.0'),
      windowsBytes: Buffer.from('windows-0.9.0'),
    })
    const repo = MockReleaseRepository.create({
      privateKey: identity.privateKey,
      releases: [entry],
      artifacts: Object.fromEntries(
        entry.artifacts.map((artifact) => [
          artifact.name,
          artifact.platform === 'windows'
            ? Buffer.from('windows-0.9.0')
            : artifact.architecture === 'arm64'
              ? Buffer.from('linux-arm64-0.9.0')
              : Buffer.from('linux-0.9.0'),
        ]),
      ),
    })
    await repo.start()
    cleanup.push(() => repo.stop())
    const linux = enrollMachine(context)
    const win = enrollMachine(context)
    context.runtime.db
      .update(machines)
      .set({
        agentVersion: '0.8.0',
        protocolVersion: 1,
        architecture: 'x86_64',
        os: 'Ubuntu 24.04',
        status: 'online',
      })
      .where(eq(machines.id, linux.machineId))
      .run()
    context.runtime.db
      .update(machines)
      .set({
        platform: 'windows',
        agentVersion: '0.8.0',
        protocolVersion: 1,
        architecture: 'x86_64',
        os: 'Windows 11 Pro',
        status: 'online',
        managementEnabled: true,
        sshHost: '10.0.0.5',
        sshPort: 22,
        sshUsername: 'deploy',
        sshCredentialRef: 'key',
        sshHostKeyFingerprint: 'SHA256:x',
      })
      .where(eq(machines.id, win.machineId))
      .run()
    const current = context.services.softwareUpdates.settings.dto()
    context.services.softwareUpdates.updateSettings(
      {
        expectedVersion: current.version,
        activeSource: 'http',
        sourceUrl: repo.catalogUrl(),
        sourceName: 'Mock platform repo',
      },
      'admin',
    )
    await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
    let overview = context.services.softwareUpdates.overview()
    const rows = new Map(overview.agents.rows.map((row) => [row.machineId, row]))
    expect(rows.get(linux.machineId)?.platform).toBe('linux')
    expect(rows.get(win.machineId)?.platform).toBe('windows')
    expect(rows.get(win.machineId)?.sshConfigured).toBe(false)
    expect(rows.get(win.machineId)?.eligibilityReasons).toContain('manual_installation_required')
    expect(rows.get(win.machineId)?.updateState).toBe('artifact_not_downloaded')

    const release = overview.releases.find((item) => item.component === 'agent')!
    const windowsArtifact = release.artifacts.find((item) => item.platform === 'windows')!
    const linuxArtifact = release.artifacts.find(
      (item) => item.platform === 'linux' && item.architecture === 'amd64',
    )!
    // Release download supports explicit targets while legacy architectures default linux.
    expect(() =>
      context.services.softwareUpdates.acquireRelease({
        component: 'agent',
        version: '0.9.0',
        targets: [{ platform: 'windows', architecture: 'arm64' }],
        actor: 'admin',
      }),
    ).toThrow(/does not provide a windows\/arm64 artifact/)
    const acquiredWindows = context.services.softwareUpdates.acquireRelease({
      component: 'agent',
      version: '0.9.0',
      targets: [{ platform: 'windows', architecture: 'amd64' }],
      actor: 'admin',
    })
    expect(acquiredWindows.downloads.some((item) => item.platform === 'windows')).toBe(true)
    await waitFor(
      'windows artifact ready',
      5_000,
      () => context.services.softwareUpdates.cache.get(windowsArtifact.id)?.status === 'ready',
    )
    const acquiredLinux = context.services.softwareUpdates.acquireRelease({
      component: 'agent',
      version: '0.9.0',
      architectures: ['amd64'],
      actor: 'admin',
    })
    expect(acquiredLinux.component).toBe('agent')
    await waitFor(
      'linux artifact ready',
      5_000,
      () => context.services.softwareUpdates.cache.get(linuxArtifact.id)?.status === 'ready',
    )
    const verified = context.runtime.db.select().from(agentReleases).all()
    expect(verified.some((row) => row.platform === 'windows' && row.version === '0.9.0')).toBe(true)
    expect(verified.some((row) => row.platform === 'linux' && row.version === '0.9.0')).toBe(true)

    // Retention groups by component:platform:architecture, so identical
    // versions on Linux and Windows do not evict each other.
    const readyBefore = context.services.softwareUpdates.cache
      .list()
      .filter((item) => item.status === 'ready' && item.component === 'agent')
      .map((item) => item.id)
    expect(readyBefore).toHaveLength(2)
    const removed = context.services.softwareUpdates.cache.enforceRetention(1)
    expect(removed).toEqual([])
    expect(
      context.services.softwareUpdates.cache
        .list()
        .filter((item) => item.status === 'ready' && item.component === 'agent'),
    ).toHaveLength(2)

    overview = context.services.softwareUpdates.overview()
    const preview = context.services.softwareUpdates.agentUpdatePreview({ version: '0.9.0' })
    const winTarget = preview.targets.find((target) => target.machineId === win.machineId)!
    expect(winTarget.platform).toBe('windows')
    expect(winTarget.updateState).toBe('update_available')
    expect(winTarget.deploymentEligible).toBe(false)
    expect(winTarget.platform).toBe('windows')
    expect(
      preview.requiredArtifacts.map((item) => `${item.platform}/${item.architecture}`).sort(),
    ).toEqual(['linux/amd64', 'windows/amd64'])
    expect(preview.rollbackTargets.some((target) => target.platform === 'windows')).toBe(false)
  })

  test('automatic download queues only the matching platform artifact', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWithCleanup({ releaseCatalogPublicKey: identity.publicKey })
    const entry = mixedAgentEntry({
      version: '0.9.0',
      includeArm64: false,
      linuxBytes: Buffer.from('linux-auto-0.9.0'),
      windowsBytes: Buffer.from('windows-auto-0.9.0'),
    })
    const artifacts: Record<string, Buffer> = {}
    for (const artifact of entry.artifacts) {
      artifacts[artifact.name] =
        artifact.platform === 'windows'
          ? Buffer.from('windows-auto-0.9.0')
          : Buffer.from('linux-auto-0.9.0')
    }
    const repo = MockReleaseRepository.create({
      privateKey: identity.privateKey,
      releases: [entry],
      artifacts,
    })
    await repo.start()
    cleanup.push(() => repo.stop())
    const linux = enrollMachine(context)
    const win = enrollMachine(context)
    context.runtime.db
      .update(machines)
      .set({
        agentVersion: '0.9.0',
        protocolVersion: 1,
        architecture: 'x86_64',
        os: 'Ubuntu 24.04',
        platform: 'linux',
        status: 'online',
      })
      .where(eq(machines.id, linux.machineId))
      .run()
    context.runtime.db
      .update(machines)
      .set({
        platform: 'windows',
        agentVersion: '0.8.0',
        protocolVersion: 1,
        architecture: 'x86_64',
        os: 'Windows 11 Pro',
        status: 'online',
      })
      .where(eq(machines.id, win.machineId))
      .run()
    const settings = context.services.softwareUpdates.settings.dto()
    context.services.softwareUpdates.updateSettings(
      {
        expectedVersion: settings.version,
        activeSource: 'http',
        sourceUrl: repo.catalogUrl(),
        sourceName: 'Mock platform repo',
        automaticDownload: true,
      },
      'admin',
    )
    await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
    const windowsRow = context.services.softwareUpdates.cache
      .list()
      .find((item) => item.component === 'agent' && item.platform === 'windows')!
    const linuxRow = context.services.softwareUpdates.cache
      .list()
      .find((item) => item.component === 'agent' && item.platform === 'linux')!
    await waitFor(
      'windows auto download ready',
      5_000,
      () => context.services.softwareUpdates.cache.get(windowsRow.id)?.status === 'ready',
    )
    // The row is shared by platform catalog; Linux machine is already current,
    // so only the Windows artifact is queued/completed. The Linux row remains
    // available rather than being auto-downloaded.
    expect(context.services.softwareUpdates.cache.get(linuxRow.id)?.status).toBe('available')
  })

  test('agent-outdated alert matches release platform and architecture', async () => {
    const context = contextWithCleanup()
    const win = enrollMachine(context)
    const linux = enrollMachine(context)
    const old = Date.now() - 90 * 86_400_000
    for (const machine of [win, linux]) {
      context.runtime.db
        .update(machines)
        .set({ agentVersion: '1.0.0', status: 'online', protocolVersion: 1 })
        .where(eq(machines.id, machine.machineId))
        .run()
    }
    context.runtime.db
      .update(machines)
      .set({ platform: 'windows', os: 'Windows 11 Pro', architecture: 'x86_64' })
      .where(eq(machines.id, win.machineId))
      .run()
    const insertRelease = (
      id: string,
      version: string,
      platform: 'linux' | 'windows',
      arch: string,
    ) =>
      context.runtime.db
        .insert(agentReleases)
        .values({
          id,
          version,
          platform,
          arch,
          checksum: 'a'.repeat(64),
          sizeBytes: 10,
          protocolVersion: 1,
          buildTimestamp: old,
          channel: 'stable',
          artifactPath: `/tmp/${id}`,
        })
        .run()
    insertRelease('rel-win-latest', '2.0.0', 'windows', 'amd64')
    insertRelease('rel-linux-current', '1.0.0', 'linux', 'amd64')
    const alerts = context.services.alerts as unknown as { startedAt: number }
    alerts.startedAt = Date.now() - 30_000
    await context.services.alerts.evaluate(Date.now())
    const incidents = context.services.incidents
      .active()
      .filter((incident) => incident.kind === 'agent-outdated')
    expect(incidents.map((incident) => incident.machineId)).toEqual([win.machineId])
  })
})

describe('Windows capability and Linux provisioning boundaries', () => {
  test('Windows management/update paths fail fast and agent_update dispatch requires capability', async () => {
    const context = contextWithCleanup()
    const win = context.services.enrollment.enroll({
      token: context.services.enrollment.createToken({
        label: 'win-ops',
        ttlSeconds: 600,
        autoApprove: true,
        createdBy: null,
      }).token,
      machineId: crypto.randomUUID(),
      hostname: 'win-ops',
      arch: 'x86_64',
      os: 'Windows 11 Pro',
      osVersion: '10.0.22631',
      kernel: '10.0.22631',
      agentVersion: '0.8.0',
      protocolVersion: 1,
      platform: 'windows',
    })
    Object.assign(context.services.config, {
      operatingMode: 'provisioning',
      managementEnabled: true,
      provisioningEnabled: true,
      provisioningAllowedHosts: ['10.0.0.10'],
      demoMode: false,
    })
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        managementEnabled: true,
        sshHost: '10.0.0.10',
        sshPort: 22,
        sshUsername: 'deploy',
        sshCredentialRef: 'key',
        sshHostKeyFingerprint: 'SHA256:test',
        capabilities: ['commands', PLATFORM_WINDOWS_CAPABILITY, AGENT_UPDATE_CAPABILITY],
      })
      .where(eq(machines.id, win.machineId))
      .run()
    let managementError: unknown
    try {
      context.services.operations.updateManagement(
        win.machineId,
        {
          enabled: true,
          host: '10.0.0.10',
          username: 'deploy',
          credentialRef: 'key',
        },
        'admin',
      )
    } catch (error) {
      managementError = error
    }
    expect((managementError as { code?: string })?.code).toBe('unsupported_platform')
    // Windows can toggle per-machine remote management without SSH fields.
    const toggledOff = context.services.operations.updateManagement(
      win.machineId,
      { enabled: false },
      'admin',
    )
    expect(toggledOff.enabled).toBe(false)
    const toggledOn = context.services.operations.updateManagement(
      win.machineId,
      { enabled: true },
      'admin',
    )
    expect(toggledOn.enabled).toBe(true)
    expect(context.services.operations.updateManagement(win.machineId, {}, 'admin').enabled).toBe(
      true,
    )

    const artifactDir = path.join(context.dir, 'artifact')
    mkdirSync(artifactDir, { recursive: true })
    const artifactPath = path.join(artifactDir, 'monitoring-agent-linux-amd64')
    const bytes = Buffer.from('agent-linux')
    writeFileSync(artifactPath, bytes)
    context.services.releases.registerVerifiedArtifact({
      version: '0.9.0',
      arch: 'amd64',
      platform: 'linux',
      checksum: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.byteLength,
      protocolVersion: 1,
      buildTimestamp: Date.now(),
      notes: null,
      channel: 'stable',
      artifactFile: 'monitoring-agent-linux-amd64',
      artifactPath,
    })
    const release = context.runtime.db.select().from(agentReleases).all()[0]!
    let provisioningError: unknown
    try {
      await context.services.provisioning.createUpdateJob(win.machineId, release.id, 'admin')
    } catch (error) {
      provisioningError = error
    }
    expect((provisioningError as { code?: string })?.code).toBe('unsupported_platform')

    const sent: unknown[] = []
    context.services.commands.attach((_machineId, message) => {
      sent.push(message)
      return true
    })
    context.runtime.db
      .update(machines)
      .set({ capabilities: ['commands'] })
      .where(eq(machines.id, win.machineId))
      .run()
    const blockedId = context.services.commands.enqueue({
      machineId: win.machineId,
      kind: 'agent_update',
      payload: {
        requestId: 'command-agent-update',
        version: '0.9.0',
        platform: 'windows',
        arch: 'amd64',
        checksum: 'a'.repeat(64),
      },
    })
    await context.services.commands.dispatch()
    const blocked = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, blockedId))
      .get()
    expect(blocked?.status).toBe('failed')
    expect(blocked?.error).toContain(AGENT_UPDATE_CAPABILITY)
    expect(sent).toHaveLength(0)

    context.runtime.db
      .update(machines)
      .set({ capabilities: ['commands', AGENT_UPDATE_CAPABILITY] })
      .where(eq(machines.id, win.machineId))
      .run()
    const allowedId = context.services.commands.enqueue({
      machineId: win.machineId,
      kind: 'agent_update',
      payload: {
        requestId: 'command-agent-update',
        version: '0.9.0',
        platform: 'windows',
        arch: 'amd64',
        checksum: 'a'.repeat(64),
      },
    })
    await context.services.commands.dispatch()
    const allowed = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, allowedId))
      .get()
    expect(allowed?.status).toBe('sent')
    expect(sent).toHaveLength(1)
  })

  test('self_uninstall dispatch requires per-machine remote management on Windows only', async () => {
    const context = contextWithCleanup({ operatingMode: 'managed' })
    const sent: unknown[] = []
    context.services.commands.attach((_machineId, message) => {
      sent.push(message)
      return true
    })
    const win = context.services.enrollment.enroll({
      token: context.services.enrollment.createToken({
        label: 'win-self-uninstall',
        ttlSeconds: 600,
        autoApprove: true,
        createdBy: null,
      }).token,
      machineId: crypto.randomUUID(),
      hostname: 'win-self-uninstall',
      arch: 'x86_64',
      os: 'Windows 11 Pro',
      osVersion: '10.0.22631',
      kernel: '10.0.22631',
      agentVersion: '0.8.0',
      protocolVersion: 1,
      platform: 'windows',
    })
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        managementEnabled: false,
        platform: 'windows',
        capabilities: ['commands', 'self-uninstall'],
      })
      .where(eq(machines.id, win.machineId))
      .run()
    const blockedId = context.services.commands.enqueue({
      machineId: win.machineId,
      kind: 'self_uninstall',
      payload: { requestedBy: 'admin' },
    })
    await context.services.commands.dispatch()
    const blocked = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, blockedId))
      .get()
    expect(blocked?.status).toBe('failed')
    expect(blocked?.error).toContain('remote management')
    expect(sent).toHaveLength(0)

    context.runtime.db
      .update(machines)
      .set({ managementEnabled: true })
      .where(eq(machines.id, win.machineId))
      .run()
    const allowedId = context.services.commands.enqueue({
      machineId: win.machineId,
      kind: 'self_uninstall',
      payload: { requestedBy: 'admin' },
    })
    await context.services.commands.dispatch()
    const allowed = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, allowedId))
      .get()
    expect(allowed?.status).toBe('sent')
    expect(sent).toHaveLength(1)

    const linux = enrollMachine(context)
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        managementEnabled: false,
        platform: 'linux',
        capabilities: ['commands', 'self-uninstall'],
      })
      .where(eq(machines.id, linux.machineId))
      .run()
    const linuxId = context.services.commands.enqueue({
      machineId: linux.machineId,
      kind: 'self_uninstall',
      payload: { requestedBy: 'admin' },
    })
    await context.services.commands.dispatch()
    const linuxCommand = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, linuxId))
      .get()
    expect(linuxCommand?.status).toBe('sent')
    expect(sent).toHaveLength(2)
  })

  test('global management disable fails queued update/uninstall commands closed', async () => {
    const context = contextWithCleanup({ operatingMode: 'managed' })
    const sent: unknown[] = []
    context.services.commands.attach((_machineId, message) => {
      sent.push(message)
      return true
    })
    const win = context.services.enrollment.enroll({
      token: context.services.enrollment.createToken({
        label: 'win-global-gate',
        ttlSeconds: 600,
        autoApprove: true,
        createdBy: null,
      }).token,
      machineId: crypto.randomUUID(),
      hostname: 'win-global-gate',
      arch: 'x86_64',
      os: 'Windows 11 Pro',
      osVersion: '10.0.22631',
      kernel: '10.0.22631',
      agentVersion: '0.8.0',
      protocolVersion: 1,
      platform: 'windows',
    })
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        managementEnabled: true,
        platform: 'windows',
        architecture: 'x86_64',
        capabilities: ['commands', AGENT_UPDATE_CAPABILITY, 'self-uninstall'],
      })
      .where(eq(machines.id, win.machineId))
      .run()
    const linux = enrollMachine(context)
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        managementEnabled: false,
        platform: 'linux',
        capabilities: ['commands', 'self-uninstall'],
      })
      .where(eq(machines.id, linux.machineId))
      .run()
    const updateId = context.services.commands.enqueue({
      machineId: win.machineId,
      kind: 'agent_update',
      payload: {
        requestId: 'command-agent-update',
        version: '0.9.0',
        platform: 'windows',
        arch: 'amd64',
        checksum: 'a'.repeat(64),
      },
    })
    const windowsUninstallId = context.services.commands.enqueue({
      machineId: win.machineId,
      kind: 'self_uninstall',
      payload: { requestedBy: 'admin' },
    })
    const linuxUninstallId = context.services.commands.enqueue({
      machineId: linux.machineId,
      kind: 'self_uninstall',
      payload: { requestedBy: 'admin' },
    })
    Object.assign(context.services.config, {
      operatingMode: 'monitoring',
      managementEnabled: false,
    })
    await context.services.commands.dispatch()
    for (const id of [updateId, windowsUninstallId, linuxUninstallId]) {
      const row = context.runtime.db
        .select()
        .from(agentCommands)
        .where(eq(agentCommands.id, id))
        .get()
      expect(row?.status).toBe('failed')
      expect(row?.error).toContain('remote management')
    }
    expect(sent).toHaveLength(0)

    Object.assign(context.services.config, {
      operatingMode: 'managed',
      managementEnabled: true,
    })
    const allowedLinuxId = context.services.commands.enqueue({
      machineId: linux.machineId,
      kind: 'self_uninstall',
      payload: { requestedBy: 'admin' },
    })
    await context.services.commands.dispatch()
    expect(
      context.runtime.db
        .select()
        .from(agentCommands)
        .where(eq(agentCommands.id, allowedLinuxId))
        .get()?.status,
    ).toBe('sent')
    expect(sent).toHaveLength(1)
  })
})
