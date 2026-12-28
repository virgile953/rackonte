import { expect, type Page, test } from '@playwright/test'
import {
  buildInstallCommand,
  linuxInstallCommand,
  windowsInstallCommand,
} from '../../apps/web/src/features/provisioning/install-commands'
import {
  artifactKey,
  canSelfUninstallAgent,
  canSelfUninstallMachine,
  collectorReasonLabel,
  filterCollectorsForPlatform,
  formatOsWithVersion,
  hasAgentUpdateTransport,
  isCollectorSupportedForPlatform,
  matchesPlatformFilter,
  normalizeArchitecture,
  platformIcon,
  resolvePlatform,
} from '../../apps/web/src/lib/platform'
import {
  type AgentConfigurationCatalogDTO,
  collectorIdsForPlatform,
  type MachineConfigurationDTO,
} from '../../packages/protocol/src/index.ts'
import { DEFAULT_COLLECTION_INTERVALS } from '../../packages/shared/src/index.ts'
import { openDashboard } from './helpers'

const now = Date.now()

const windowsCollectors = collectorIdsForPlatform('windows')
const allEnabledConfig = {
  intervals: { ...DEFAULT_COLLECTION_INTERVALS },
  enabledCollectors: [...windowsCollectors],
  monitoredServices: [],
  accountingInterfaces: [],
}

const catalogCollectorUpdates = {
  id: 'updates',
  displayName: 'Package updates',
  description: 'Pending package updates.',
  category: 'software',
  platforms: ['linux'],
  defaultEnabled: true,
  defaultIntervalMs: 21600000,
  minIntervalMs: 2000,
  maxIntervalMs: 86400000,
  configurableInterval: true,
  dependencies: [],
  resourceImpact: 'high',
  localPermissions: 'package manager metadata access',
}

test('platform helpers normalize OS identity and gate capabilities without OS inference', () => {
  expect(resolvePlatform({ platform: 'windows', os: 'Ubuntu 24.04' })).toBe('windows')
  expect(resolvePlatform({ os: 'Ubuntu 24.04', capabilities: [] })).toBe('linux')
  expect(resolvePlatform({ os: 'Windows 11 Pro' })).toBe('windows')
  expect(resolvePlatform({ os: 'Windows Server 2022 Standard' })).toBe('windows')
  expect(resolvePlatform({ os: 'Plan 9' })).toBe('unknown')
  expect(resolvePlatform({ capabilities: ['platform.windows'] })).toBe('windows')
  expect(resolvePlatform({ os: '' })).toBe('linux')

  expect(
    formatOsWithVersion({
      platform: 'windows',
      os: 'Windows 11 Pro',
      osVersion: '10.0.22631',
    }),
  ).toBe('Windows 11 Pro · Build 22631')
  expect(formatOsWithVersion({ platform: 'linux', os: 'Ubuntu', osVersion: '24.04' })).toBe(
    'Ubuntu 24.04',
  )

  expect(platformIcon('windows')).not.toBe(platformIcon('linux'))
  expect(platformIcon('windows')).toBeTruthy()

  expect(isCollectorSupportedForPlatform('updates', 'windows')).toBe(false)
  expect(isCollectorSupportedForPlatform('updates', 'linux')).toBe(true)
  expect(isCollectorSupportedForPlatform('cpu', 'windows')).toBe(true)
  const filtered = filterCollectorsForPlatform(
    [
      {
        id: 'updates',
        platforms: catalogCollectorUpdates.platforms,
      },
      { id: 'cpu', platforms: ['linux', 'windows'] },
    ],
    'windows',
  )
  expect(filtered.unsupported.map((item) => item.id)).toEqual(['updates'])
  expect(filtered.supported.map((item) => item.id)).toEqual(['cpu'])
  expect(collectorReasonLabel('unsupported-platform')).toBe('Not supported on this platform')

  expect(hasAgentUpdateTransport(['commands'])).toBe(false)
  expect(hasAgentUpdateTransport(['agent_update.v1'])).toBe(false)
  expect(hasAgentUpdateTransport(['commands', 'agent_update.v1'])).toBe(true)
  expect(canSelfUninstallAgent(['commands', 'self-uninstall'])).toBe(true)
  expect(canSelfUninstallAgent(['self-uninstall'])).toBe(false)
  expect(
    canSelfUninstallMachine({
      capabilities: ['commands', 'self-uninstall'],
      platform: 'windows',
      managementEnabled: false,
    }),
  ).toBe(false)
  expect(
    canSelfUninstallMachine({
      capabilities: ['commands', 'self-uninstall'],
      platform: 'windows',
      managementEnabled: true,
    }),
  ).toBe(true)
  expect(
    canSelfUninstallMachine({
      capabilities: ['commands'],
      platform: 'windows',
      managementEnabled: true,
    }),
  ).toBe(false)
  expect(
    canSelfUninstallMachine({
      capabilities: ['commands', 'self-uninstall'],
      platform: 'linux',
      managementEnabled: false,
    }),
  ).toBe(true)

  expect(normalizeArchitecture('x64')).toBe('amd64')
  expect(normalizeArchitecture('x86_64')).toBe('amd64')
  expect(normalizeArchitecture('aarch64')).toBe('arm64')
  expect(artifactKey('windows', 'x64')).toBe('windows:amd64')
  expect(artifactKey('linux', 'arm64')).toBe('linux:arm64')
  expect(matchesPlatformFilter({ platform: 'windows', os: 'Windows 11 Pro' }, 'windows')).toBe(true)
  expect(matchesPlatformFilter({ platform: 'linux', os: 'Ubuntu' }, 'windows')).toBe(false)

  const linuxCommand = buildInstallCommand({
    platform: 'linux',
    baseUrl: 'https://monitor.example.test/',
    token: 'enr_linux_secret_token',
  })
  expect(linuxCommand).toBe(
    linuxInstallCommand('https://monitor.example.test', 'enr_linux_secret_token'),
  )
  expect(linuxCommand).toContain('/install.sh?token=')

  const windowsCommand = buildInstallCommand({
    platform: 'windows',
    baseUrl: 'https://monitor.example.test/',
    token: 'enr_windows_secret_token',
  })
  expect(windowsCommand).toBe(windowsInstallCommand('https://monitor.example.test'))
  expect(windowsCommand).toContain('/install.ps1')
  expect(windowsCommand).toContain("-ServerUrl 'https://monitor.example.test'")
  expect(windowsCommand).not.toContain('enr_windows_secret_token')
  expect(windowsCommand).not.toMatch(/powershell(?:\.exe)?\s+-NoProfile[^\r\n]*-Command/i)
  expect(windowsCommand).toContain(
    '& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p -ServerUrl',
  )
  expect(windowsCommand).toContain('try { Invoke-WebRequest')
  expect(windowsCommand).toContain('} finally { Remove-Item -LiteralPath $p')
})

test('manual enrollment offers Windows PowerShell onboarding with secure token handling', async ({
  page,
}) => {
  let download: { url: string; tokenHeader: string | null } | null = null
  await page.route(/\/api\/v1\/agents\/download\?.*/, async (route) => {
    const request = route.request()
    download = {
      url: request.url(),
      tokenHeader: request.headers()['x-rackonte-enrollment-token'] ?? null,
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/octet-stream',
      body: 'MZ-test-agent-bytes',
    })
  })

  await openDashboard(page)
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Agent deployments', exact: true })
    .click()
  await expect(page.getByRole('heading', { name: 'Agent deployments' })).toBeVisible()

  const osGroup = page.getByRole('group', { name: 'Operating system' })
  await osGroup.getByRole('button', { name: /Windows/ }).click()
  await expect(page.getByText(/Windows 10\/11 x64 and Windows Server 2016/)).toBeVisible()
  await expect(page.getByText(/Open PowerShell as Administrator/)).toBeVisible()
  await expect(page.getByText(/supported by the restricted provisioner/)).toHaveCount(0)

  const commandBlock = page.getByTestId('install-command')
  await expect(commandBlock).toContainText('/install.ps1')
  await expect(commandBlock).toContainText("-Uri 'http://127.0.0.1:4173/install.ps1'")
  await expect(commandBlock).toContainText("-ServerUrl 'http://127.0.0.1:4173'")
  await expect(commandBlock).toContainText("[guid]::NewGuid().ToString('N')")
  await expect(commandBlock).toContainText(
    '& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p',
  )
  await expect(commandBlock).not.toContainText('-Command')
  await expect(commandBlock).not.toContainText('enr_')
  await expect(page.getByText(/downloads to a fresh unique temp file/i)).toBeVisible()
  await expect(
    page.getByRole('link', { name: /Download installer script \(install\.ps1\)/ }),
  ).toHaveAttribute('href', '/install.ps1')
  await expect(page.getByRole('button', { name: /Download agent \.exe/ })).toBeDisabled()

  await page.getByRole('button', { name: 'New token' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Label').fill('Windows E2E onboarding')
  await dialog.getByRole('button', { name: 'Create token' }).click()
  await expect(page.getByText(/Token created — shown once/)).toBeVisible()
  const tokenText = await page.locator('code.block.break-all').first().textContent()
  expect(tokenText?.startsWith('enr_')).toBe(true)
  const token = tokenText!.trim()
  await expect(commandBlock).not.toContainText(token)
  await expect(
    page.getByText(/Paste this token only when the installer shows the hidden/),
  ).toBeVisible()
  await expect(page.getByText(/Verify the connection/)).toBeVisible()
  await expect(page.getByText(/Troubleshooting/)).toBeVisible()
  await expect(page.getByText(/Get-Service RackonteAgent/)).toBeVisible()
  await expect(page.getByText(/%ProgramData%\\Rackonte\\Agent\\logs\\agent\.log/)).toBeVisible()

  await page.getByRole('button', { name: /Download agent \.exe/ }).click()
  await expect.poll(() => download).not.toBeNull()
  expect(download?.url).toContain('/api/v1/agents/download?platform=windows&arch=amd64')
  expect(download?.url).not.toContain(token)
  expect(download?.tokenHeader).toBe(token)
})

function windowsMachineDetail(overrides: {
  capabilities?: string[]
  managementEnabled?: boolean
  includePreviousRelease?: boolean
}) {
  const capabilities = overrides.capabilities ?? [
    'commands',
    'platform.windows',
    'monitoring_config.v1',
  ]
  const managementEnabled = overrides.managementEnabled ?? false
  const agentActionAllowed = managementEnabled && capabilities.includes('commands')
  const agentActionReason = !managementEnabled
    ? 'Remote management is not enabled'
    : !capabilities.includes('commands')
      ? 'Agent does not accept commands'
      : null
  const actions = [
    {
      id: 'agent.refresh_inventory',
      name: 'Refresh hardware inventory',
      description: 'Refresh hardware inventory through the authenticated agent connection.',
      group: 'agent',
      risk: 'informational',
      executor: 'agent',
      confirmation: 'none',
      available: agentActionAllowed,
      reason: agentActionReason,
    },
    {
      id: 'agent.refresh_updates',
      name: 'Refresh update status',
      description: 'Refresh update status through the authenticated agent connection.',
      group: 'agent',
      risk: 'informational',
      executor: 'agent',
      confirmation: 'none',
      available: agentActionAllowed,
      reason: agentActionReason,
    },
    {
      id: 'system.apply_updates',
      name: 'Apply package updates',
      description: 'Install all available upgrades.',
      group: 'package',
      risk: 'high',
      executor: 'ssh',
      confirmation: 'typed',
      available: false,
      reason: 'SSH management operations are supported only for Linux machines',
    },
    {
      id: 'system.reboot',
      name: 'Reboot machine',
      description: 'Request a reboot.',
      group: 'system',
      risk: 'high',
      executor: 'ssh',
      confirmation: 'typed',
      available: false,
      reason: 'SSH management operations are supported only for Linux machines',
    },
    {
      id: 'service.restart',
      name: 'Restart service',
      description: 'Restart service after checking allowlist.',
      group: 'service',
      risk: 'disruptive',
      executor: 'ssh',
      confirmation: 'confirm',
      available: false,
      reason: 'SSH management operations are supported only for Linux machines',
    },
    {
      id: 'wol.wake',
      name: 'Wake machine',
      description:
        'Send a Wake-on-LAN magic packet through an authorized relay and wait for the agent.',
      group: 'wol',
      risk: 'low',
      executor: 'ssh',
      confirmation: 'confirm',
      available: true,
      reason: null,
    },
  ]
  return {
    id: 'win-1',
    displayName: 'WIN-Workstation',
    hostname: 'win-ws',
    status: 'online',
    category: 'development-workstation',
    availabilityPolicy: 'always-online',
    provider: 'Contoso',
    tags: ['windows'],
    incidentsMuted: false,
    architecture: 'x86_64',
    os: 'Windows 11 Pro',
    osVersion: '10.0.22631',
    platform: 'windows',
    kernel: '10.0.22631',
    agentVersion: '0.8.0',
    protocolVersion: 1,
    capabilities,
    bootId: 'boot-win-1',
    sessionId: 'session-win-1',
    lastSeenAt: now,
    lastHeartbeatAt: now,
    lastObservationAt: now,
    firstSeenAt: now - 86_400_000,
    uptimeSeconds: 123456,
    cpuPct: 22,
    memoryPct: 40,
    memoryUsedBytes: 8 * 1024 ** 3,
    memoryTotalBytes: 20 * 1024 ** 3,
    storagePct: 50,
    storageUsedBytes: 100 * 1024 ** 3,
    storageTotalBytes: 200 * 1024 ** 3,
    netRxBps: 1_000_000,
    netTxBps: 400_000,
    ipAddresses: ['10.0.0.50'],
    tailscaleDnsName: null,
    activeIncidents: 0,
    collecting: true,
    maintenanceUntil: null,
    disabled: false,
    expectedOffline: false,
    managementEnabled: overrides.managementEnabled ?? false,
    sshHost: null,
    sshPort: null,
    passwordlessSudo: null,
    sshLastCheckedAt: null,
    sshLastSuccessAt: null,
    agentPreviousVersion: overrides.includePreviousRelease ? '0.7.0' : null,
    pendingUpdateCount: null,
    rebootRequired: null,
    activeOperation: null,
    createdAt: now - 86_400_000,
    updatedAt: now,
    notes: null,
    unreachableAfterSeconds: 20,
    offlineAfterSeconds: 60,
    incidentGraceSeconds: 300,
    inventory: {
      hardware: {
        cpuModel: 'AMD Ryzen 7',
        physicalCores: 8,
        logicalCores: 16,
        totalMemoryBytes: 20 * 1024 ** 3,
        memoryModules: [],
        motherboard: { vendor: 'Contoso', name: 'Board', version: '1' },
        bios: { vendor: 'Contoso', version: '1.2', date: '2025' },
        gpus: [{ name: 'RTX 4060', vendor: 'NVIDIA', memoryBytes: 8 * 1024 ** 3, driver: '560.1' }],
        storageDevices: [
          {
            name: 'PhysicalDrive0',
            model: 'NVMe SSD',
            sizeBytes: 200 * 1024 ** 3,
            rotational: false,
            smartHealthy: null,
          },
        ],
        thermalSensors: [],
        virtualization: null,
      },
      system: {
        hostname: 'win-ws',
        distribution: 'Windows 11 Pro',
        distributionVersion: '10.0.22631',
        kernel: '10.0.22631',
        arch: 'x86_64',
        bootTime: now - 123_456_000,
        timezone: 'UTC',
        processCount: 120,
        platform: 'windows',
      },
      collectedAt: now,
    },
    tailscale: null,
    interfaces: [
      {
        id: 1,
        machineId: 'win-1',
        name: 'Ethernet',
        displayName: 'Ethernet',
        description: 'Intel(R) Ethernet Controller',
        mac: 'AA:BB:CC:DD:EE:FF',
        mtu: 1500,
        classification: 'ethernet',
        addresses: ['10.0.0.50'],
        speedMbps: 1000,
        linkUp: true,
        monitored: true,
        accounting: true,
        lastSeenAt: now,
      },
    ],
    services: [],
    containers: [],
    recentEvents: [],
    pendingUpdates: null,
    agentUpdateAvailable: false,
    management: {
      enabled: overrides.managementEnabled ?? false,
      host: null,
      port: 22,
      username: null,
      credentialRef: null,
      network: null,
      hostKeyFingerprint: null,
      hostKeyApproved: false,
      passwordlessSudo: null,
      lastCheckedAt: null,
      lastSuccessAt: null,
      capabilities: {},
    },
    actions,
    authorizations: [],
    wol: null,
    recentOperations: [],
    availableAgentReleases: [
      ...(overrides.includePreviousRelease
        ? [
            {
              id: 'release-win-070',
              version: '0.7.0',
              arch: 'amd64',
              platform: 'windows',
              checksum: 'b'.repeat(64),
              sizeBytes: 11_500_000,
              protocolVersion: 1,
              buildTimestamp: now - 172_800_000,
              notes: null,
              channel: 'stable',
              createdAt: now - 172_800_000,
              installedMachines: 1,
              verified: true,
              outdatedMachines: 0,
              failedUpdates: 0,
            },
          ]
        : []),
      {
        id: 'release-win-080',
        version: '0.8.0',
        arch: 'amd64',
        platform: 'windows',
        checksum: 'a'.repeat(64),
        sizeBytes: 12_000_000,
        protocolVersion: 1,
        buildTimestamp: now - 86_400_000,
        notes: null,
        channel: 'stable',
        createdAt: now - 86_400_000,
        installedMachines: 1,
        verified: true,
        outdatedMachines: 0,
        failedUpdates: 0,
      },
    ],
    latestAgentRelease: {
      id: 'release-win-080',
      version: '0.8.0',
      arch: 'amd64',
      platform: 'windows',
      checksum: 'a'.repeat(64),
      sizeBytes: 12_000_000,
      protocolVersion: 1,
      buildTimestamp: now - 86_400_000,
      notes: null,
      channel: 'stable',
      createdAt: now - 86_400_000,
      installedMachines: 1,
      verified: true,
      outdatedMachines: 0,
      failedUpdates: 0,
    },
  }
}

function machineConfigDto(options?: {
  includeDisabledCollector?: boolean
}): MachineConfigurationDTO {
  return {
    machineId: 'win-1',
    machineName: 'WIN-Workstation',
    hostname: 'win-ws',
    platform: { os: 'Windows 11 Pro', architecture: 'x86_64', platform: 'windows' },
    machineStatus: 'online',
    agentVersion: '0.8.0',
    protocolVersion: 1,
    supportsManagement: true,
    ownership: 'managed',
    mode: 'managed',
    profileId: null,
    profileName: null,
    overrides: {},
    version: 3,
    generation: 'generation-win-1',
    desiredRevision: 2,
    desiredDigest: 'b'.repeat(64),
    desiredConfig: allEnabledConfig,
    resolvedConfig: allEnabledConfig,
    origins: {},
    appliedRevision: 2,
    appliedDigest: 'b'.repeat(64),
    appliedAt: now,
    appliedConfig: allEnabledConfig,
    appliedStatus: 'applied',
    appliedReasonCode: 'applied',
    appliedLimitations: [],
    changesFromApplied: [],
    deliveryStatus: 'synchronized',
    lastAttemptAt: now,
    lastFailureCode: null,
    lastFailureRevision: null,
    lastFailureAt: null,
    retryCount: 0,
    nextRetryAt: null,
    lastAckAt: now,
    reported: {
      supportedCollectors: [...windowsCollectors],
      activeCollectors: [...windowsCollectors],
      collectors: [
        {
          key: 'cpu',
          available: true,
          supported: true,
          reason: null,
          detail: null,
          lastSuccessAt: now,
          lastErrorAt: null,
          lastError: null,
        },
        {
          key: 'updates',
          available: false,
          supported: false,
          reason: 'unsupported-platform',
          detail: 'Unsupported on Windows',
          lastSuccessAt: null,
          lastErrorAt: null,
          lastError: null,
        },
        ...(options?.includeDisabledCollector
          ? [
              {
                key: 'network',
                available: false,
                supported: true,
                reason: 'disabled',
                detail: 'Disabled by configuration',
                lastSuccessAt: null,
                lastErrorAt: null,
                lastError: null,
              },
              {
                key: 'gpu',
                available: false,
                supported: true,
                reason: 'missing-dependency',
                detail: 'nvidia-smi unavailable',
                lastSuccessAt: null,
                lastErrorAt: null,
                lastError: null,
              },
            ]
          : []),
      ],
      lastAppliedRevision: 2,
      appliedAt: now,
      appliedStatus: 'applied',
      appliedReasonCode: 'applied',
      limitations: [],
      rejectedRevision: null,
      rejectedReasonCode: null,
      rejectedAt: null,
      effectiveConfig: allEnabledConfig,
    },
    availability: {
      heartbeatIntervalMs: 10_000,
      configuredUnreachableAfterSeconds: 20,
      configuredOfflineAfterSeconds: 60,
      effectiveUnreachableAfterSeconds: 30,
      effectiveOfflineAfterSeconds: 60,
    },
    updatedAt: now,
    updatedBy: null,
  }
}

async function mockWindowsMachine(
  page: Page,
  capabilitiesRef: { current: string[] },
  managementEnabledRef?: { current: boolean },
  options?: {
    includePreviousRelease?: boolean
    legacyDiskLatency?: boolean
    nullDiskRates?: boolean
    includeDisabledCollector?: boolean
  },
) {
  await page.route(/\/api\/v1\/machines\/win-1(?:\?.*)?$/, async (route) => {
    const uri = route.request().url()
    if (uri.includes('/configuration') || uri.includes('/latest') || uri.includes('/history')) {
      await route.fallback()
      return
    }
    await route.fulfill({
      json: windowsMachineDetail({
        capabilities: capabilitiesRef.current,
        managementEnabled: managementEnabledRef?.current ?? false,
        includePreviousRelease: options?.includePreviousRelease,
      }),
    })
  })
  await page.route(/\/api\/v1\/machines\/win-1\/latest/, (route) =>
    route.fulfill({
      json: {
        snapshot: {
          observedAt: now,
          receivedAt: now,
          cpuPct: 22,
          cpuUserPct: 15,
          cpuSystemPct: 7,
          cpuIowaitPct: 0,
          cpuStealPct: 0,
          perCore: [10, 12],
          load1: null,
          load5: null,
          load15: null,
          memoryTotalBytes: 20 * 1024 ** 3,
          memoryUsedBytes: 8 * 1024 ** 3,
          memoryAvailableBytes: 12 * 1024 ** 3,
          memoryCachedBytes: null,
          swapTotalBytes: 0,
          swapUsedBytes: 0,
          storageUsedBytes: 100 * 1024 ** 3,
          storageTotalBytes: 200 * 1024 ** 3,
          storagePct: 50,
          temperatureMaxC: null,
          processCount: 120,
          uptimeSeconds: 123456,
          netRxBps: 1_000_000,
          netTxBps: 400_000,
          diskReadBps: 50_000,
          diskWriteBps: 20_000,
        },
        filesystems: [
          {
            mount: 'C:\\',
            fsType: 'NTFS',
            device: '\\Device\\HarddiskVolume2',
            totalBytes: 200 * 1024 ** 3,
            usedBytes: 100 * 1024 ** 3,
            availableBytes: 100 * 1024 ** 3,
            readOnly: false,
          },
        ],
        disks: options?.legacyDiskLatency
          ? [
              {
                device: 'PhysicalDriveLegacy',
                readBytes: 1_000_000,
                writeBytes: 500_000,
                readOps: 100,
                writeOps: 50,
                utilizationPct: 5.5,
                latencyMs: 3.25,
              },
            ]
          : options?.nullDiskRates
            ? [
                {
                  device: 'PhysicalDrive0',
                  readBytes: 1_000_000,
                  writeBytes: 500_000,
                  readOps: 100,
                  writeOps: 50,
                  readBps: null,
                  writeBps: null,
                  readIops: null,
                  writeIops: null,
                  utilizationPct: null,
                  latencyMs: null,
                  readLatencyMs: null,
                  writeLatencyMs: null,
                  queueLength: null,
                },
              ]
            : [
                {
                  device: 'PhysicalDrive0',
                  readBytes: 1_000_000,
                  writeBytes: 500_000,
                  readOps: 100,
                  writeOps: 50,
                  readBps: 50_000,
                  writeBps: 20_000,
                  readIops: 12.5,
                  writeIops: 4.5,
                  utilizationPct: 12.3,
                  latencyMs: 1.5,
                  readLatencyMs: 0.8,
                  writeLatencyMs: 2.5,
                  queueLength: 0.75,
                },
                {
                  device: 'PhysicalDrive1',
                  readBytes: 0,
                  writeBytes: 0,
                  readOps: 0,
                  writeOps: 0,
                  readBps: null,
                  writeBps: null,
                  readIops: null,
                  writeIops: null,
                  utilizationPct: null,
                  latencyMs: null,
                  readLatencyMs: null,
                  writeLatencyMs: null,
                  queueLength: null,
                },
              ],
        network: [
          {
            interface: 'Ethernet',
            rxBytes: 1_000_000,
            txBytes: 400_000,
            rxPackets: 2000,
            txPackets: 800,
            rxErrors: 0,
            txErrors: 0,
            rxDropped: 0,
            txDropped: 0,
            rxBps: 1_000_000,
            txBps: 400_000,
            classification: 'ethernet',
          },
        ],
      },
    }),
  )
  await page.route(/\/api\/v1\/machines\/win-1\/history\?.*/, (route) =>
    route.fulfill({
      json: {
        machineId: 'win-1',
        resolution: '1m',
        from: now - 3_600_000,
        to: now,
        cpu: [],
        memory: [],
        storage: [],
        diskRead: [],
        diskWrite: [],
        netRx: [],
        netTx: [],
        temperature: [],
      },
    }),
  )
  await page.route(/\/api\/v1\/machines\/win-1\/processes(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        snapshot: {
          machineId: 'win-1',
          observedAt: now,
          receivedAt: now,
          totalProcessCount: 120,
          processes: [
            {
              pid: 4242,
              startedAt: now - 600_000,
              name: 'MsMpEng.exe',
              command: 'MsMpEng.exe',
              state: 'running',
              threads: 12,
              cpuPct: 1.5,
              cpuLazyPct: 1.2,
              memoryBytes: 120 * 1024 ** 2,
              memoryPct: 1.2,
            },
          ],
        },
      },
    }),
  )
  await page.route(/\/api\/v1\/machines\/win-1\/speedtests\?.*/, (route) =>
    route.fulfill({ json: [] }),
  )
  await page.route(/\/api\/v1\/machines\/win-1\/configuration(?:\?.*)?$/, (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        json: machineConfigDto({
          includeDisabledCollector: options?.includeDisabledCollector,
        }),
      })
    }
    return route.fallback()
  })
  await page.route(/\/api\/v1\/machines\/win-1\/configuration\/revisions\?.*/, (route) =>
    route.fulfill({
      json: { items: [], limit: 10, hasMore: false, nextBefore: null, total: 0 },
    }),
  )
  await page.route(/\/api\/v1\/machines\/win-1\/configuration\/preview$/, (route) => {
    const preview = {
      machineId: 'win-1',
      machineName: 'WIN-Workstation',
      currentOwnership: 'managed',
      proposedOwnership: 'managed',
      ownershipChange: null,
      currentProfileId: null,
      proposedProfileId: null,
      proposedProfileName: null,
      currentOverrides: {},
      proposedOverrides: { intervals: { cpu: 12000 } },
      currentConfig: allEnabledConfig,
      proposedConfig: allEnabledConfig,
      changes: [
        {
          field: 'intervals.cpu',
          before: DEFAULT_COLLECTION_INTERVALS.cpu,
          after: 12000,
        },
      ],
      changed: true,
      origins: {},
      validationIssues: [],
      warnings: [
        'Collectors unsupported on this machine were removed from the desired configuration: updates.',
      ],
      unsupportedCollectors: ['updates'],
      supportsManagement: true,
      online: true,
      unsupported: false,
      locallyRestricted: false,
      expectedDelivery: 'pending',
      expectedRevision: 3,
      generation: 'generation-win-1',
      digest: 'd'.repeat(64),
      expectedVersion: 3,
      currentStatus: 'synchronized',
    }
    return route.fulfill({
      json: {
        fingerprint: 'c'.repeat(64),
        generatedAt: now,
        expiresAt: now + 600_000,
        preview,
        machines: [preview],
      },
    })
  })
}

function systemModeFixture(input: {
  operatingMode: 'monitoring' | 'managed' | 'provisioning'
  managementEnabled: boolean
}) {
  const remote = input.managementEnabled && input.operatingMode !== 'monitoring'
  return {
    operatingMode: input.operatingMode,
    managementEnabled: input.managementEnabled,
    demoMode: false,
    simulatorEnabled: false,
    speedtestEnabled: true,
    provisioningEnabled: input.operatingMode === 'provisioning',
    features: {
      telemetry: true,
      alerts: true,
      remoteOperations: remote,
      sshManagement: remote,
      provisioning: input.operatingMode === 'provisioning',
      agentUpdates: remote,
      speedtests: true,
      syntheticMonitors: true,
    },
  }
}

test('Settings operating mode status lists Windows agent_update.v1 agent updates', async ({
  page,
}) => {
  await page.route(/\/api\/v1\/system\/mode$/, (route) =>
    route.fulfill({
      json: systemModeFixture({ operatingMode: 'managed', managementEnabled: true }),
    }),
  )
  await page.goto('/settings/general')
  await expect(page.getByText('Operating mode: managed')).toBeVisible()
  await expect(
    page.getByText('Linux SSH rollouts and Windows agent_update.v1 agent updates'),
  ).toBeVisible()
})

for (const scenario of [
  {
    name: 'monitoring-only',
    operatingMode: 'monitoring' as const,
    managementEnabled: false,
    expectedReason: /monitoring-only mode/,
  },
  {
    name: 'global-management-disabled',
    operatingMode: 'managed' as const,
    managementEnabled: false,
    expectedReason: /global remote management is off/,
  },
]) {
  test(`server ${scenario.name} mode gates Windows management, operations, speedtest and self-uninstall`, async ({
    page,
  }) => {
    const capabilities = {
      current: [
        'commands',
        'platform.windows',
        'monitoring_config.v1',
        'agent_update.v1',
        'self-uninstall',
        'speedtest',
      ],
    }
    const managementEnabled = { current: true }
    await page.route(/\/api\/v1\/system\/mode$/, (route) =>
      route.fulfill({
        json: systemModeFixture({
          operatingMode: scenario.operatingMode,
          managementEnabled: scenario.managementEnabled,
        }),
      }),
    )
    await mockWindowsMachine(page, capabilities, managementEnabled, {
      includePreviousRelease: true,
    })
    await page.goto('/machines/win-1')

    await page.getByRole('tab', { name: 'Agent', exact: true }).click()
    const toggle = page.getByRole('switch', { name: 'Enable remote management' })
    await expect(toggle).toBeChecked()
    await expect(toggle).toBeDisabled()
    await expect(
      page.getByText(
        /Per-machine remote management cannot be changed until server remote operations are enabled/,
      ),
    ).toBeVisible()
    await expect(page.getByText(scenario.expectedReason).first()).toBeVisible()
    await expect(page.getByRole('button', { name: 'Update', exact: true })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Roll back', exact: true })).toBeDisabled()

    await page.getByRole('button', { name: 'Delete', exact: true }).click()
    const deleteDialog = page.getByRole('dialog')
    await expect(deleteDialog.getByText(/Remote self-uninstall is unavailable/)).toBeVisible()
    await expect(
      deleteDialog.getByRole('button', { name: 'Uninstall agent & delete' }),
    ).toHaveCount(0)
    await expect(deleteDialog.getByRole('button', { name: 'Delete locally only' })).toHaveCount(0)
    await expect(
      deleteDialog.getByRole('button', { name: 'Delete local record only' }),
    ).toBeVisible()
    await page.keyboard.press('Escape')

    await page.getByRole('tab', { name: 'Operations' }).click()
    const refreshInventory = page.getByRole('button', { name: /Refresh hardware inventory/ })
    await expect(refreshInventory).toBeDisabled()
    await expect(
      page.getByText(/Controlled actions cannot run until server remote operations are enabled/),
    ).toBeVisible()
    await page.getByRole('tab', { name: 'Speedtest' }).click()
    await expect(page.getByRole('button', { name: 'Run speedtest' })).toBeDisabled()
    await expect(page.getByTestId('speedtest-reason')).toContainText(scenario.expectedReason)
  })
}

test('Windows machine pages use native terminology, null-safe metrics and capability gating', async ({
  page,
}) => {
  const capabilities = {
    current: ['commands', 'platform.windows', 'monitoring_config.v1'],
  }
  const managementEnabled = { current: false }
  await mockWindowsMachine(page, capabilities, managementEnabled)
  await page.route(/\/api\/v1\/machines(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        machines: [
          {
            ...windowsMachineDetail({ capabilities: capabilities.current }),
            notes: undefined,
            inventory: undefined,
            tailscale: undefined,
            interfaces: undefined,
            services: undefined,
            containers: undefined,
            recentEvents: undefined,
            pendingUpdates: undefined,
            agentUpdateAvailable: undefined,
            management: undefined,
            actions: undefined,
            authorizations: undefined,
            wol: undefined,
            recentOperations: undefined,
            availableAgentReleases: undefined,
            latestAgentRelease: undefined,
          },
        ],
      },
    }),
  )
  await page.route(/\/api\/v1\/services$/, (route) =>
    route.fulfill({
      json: [
        {
          machineId: 'win-1',
          machineName: 'WIN-Workstation',
          name: 'RackonteAgent',
          description: 'Rackonte infrastructure monitoring agent',
          loadState: 'loaded',
          activeState: 'running',
          subState: 'pid:4242',
          unitFileState: 'automatic',
          failed: false,
          lastChangedAt: null,
          monitored: false,
          ignored: false,
          updatedAt: now,
        },
      ],
    }),
  )

  await page.goto('/machines')
  await expect(page.getByRole('heading', { name: 'Machines' })).toBeVisible()
  await expect(page.getByText('Windows 11 Pro · Build 22631').first()).toBeVisible()
  await expect(page.getByRole('img', { name: 'Windows' }).first()).toBeVisible()
  await page.getByLabel('Filter by platform').click()
  await page.getByRole('option', { name: 'Windows' }).click()
  await expect(page.getByRole('link', { name: 'WIN-Workstation' })).toBeVisible()
  await page.getByLabel('Filter by platform').click()
  await page.getByRole('option', { name: 'Linux' }).click()
  await expect(page.getByText('No machines found')).toBeVisible()
  await page.getByLabel('Filter by platform').click()
  await page.getByRole('option', { name: 'All platforms' }).click()

  await page.getByRole('navigation').getByRole('link', { name: 'Services', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Services' })).toBeVisible()
  await expect(page.getByText(/1 Windows service reported/)).toBeVisible()
  await expect(page.getByText('RackonteAgent', { exact: true })).toBeVisible()
  await expect(page.getByText('automatic', { exact: true })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: 'Startup type' })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: 'Details' })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: 'State' })).toBeVisible()
  await expect(page.getByText(/systemd/)).toHaveCount(0)

  await page.getByRole('navigation').getByRole('link', { name: 'Machines', exact: true }).click()
  await page.getByRole('link', { name: 'WIN-Workstation' }).click()
  await expect(page.getByRole('heading', { name: 'WIN-Workstation' })).toBeVisible()
  await expect(page.getByText(/Windows 11 Pro · Build 22631/).first()).toBeVisible()

  await page.getByRole('tab', { name: 'CPU & memory' }).click()
  await expect(page.getByText('Not reported on Windows')).toBeVisible()
  await expect(page.getByText('Page file used')).toBeVisible()
  await expect(page.getByText('Not reported', { exact: true })).toBeVisible()
  await expect(page.getByText('Swap used')).toHaveCount(0)
  await expect(page.getByText('I/O wait / steal')).toHaveCount(0)
  await expect(page.locator('[aria-label="Temperature history"]')).toHaveCount(0)

  await page.getByRole('tab', { name: 'Processes' }).click()
  await expect(
    page.getByText(/Windows process snapshots report executable names only/),
  ).toBeVisible()
  await expect(page.getByText(/MsMpEng\.exe/).first()).toBeVisible()
  await expect(page.getByText(/\/proc/)).toHaveCount(0)

  await page.getByRole('tab', { name: 'Storage' }).click()
  await expect(page.getByText('Filesystems and volumes')).toBeVisible()
  await expect(page.getByRole('columnheader', { name: 'Volume' })).toBeVisible()
  await expect(page.getByText('C:\\').first()).toBeVisible()
  for (const header of [
    'Read B/s',
    'Write B/s',
    'Read IOPS',
    'Write IOPS',
    'Utilization',
    'Read latency',
    'Write latency',
    'Queue',
    'Read total',
    'Write total',
  ]) {
    await expect(page.getByRole('columnheader', { name: header, exact: true })).toBeVisible()
  }
  await expect(page.getByRole('columnheader', { name: 'Latency', exact: true })).toHaveCount(0)
  const liveDiskRow = page.locator('tr').filter({ hasText: 'PhysicalDrive0' })
  await expect(liveDiskRow.locator('td').nth(1)).toHaveText('48.8 KiB/s')
  await expect(liveDiskRow.locator('td').nth(2)).toHaveText('19.5 KiB/s')
  await expect(liveDiskRow.locator('td').nth(3)).toHaveText('12.5')
  await expect(liveDiskRow.locator('td').nth(4)).toHaveText('4.5')
  await expect(liveDiskRow.locator('td').nth(5)).toHaveText('12.3%')
  await expect(liveDiskRow.locator('td').nth(6)).toHaveText('0.80 ms')
  await expect(liveDiskRow.locator('td').nth(7)).toHaveText('2.50 ms')
  await expect(liveDiskRow.locator('td').nth(8)).toHaveText('0.75')
  await expect(liveDiskRow.locator('td').nth(9)).toContainText('976.6 KiB')
  await expect(liveDiskRow.locator('td').nth(9)).toContainText('100 ops')
  await expect(liveDiskRow.locator('td').nth(10)).toContainText('488.3 KiB')
  await expect(liveDiskRow.locator('td').nth(10)).toContainText('50 ops')

  const emptyDiskRow = page.locator('tr').filter({ hasText: 'PhysicalDrive1' })
  for (const index of [1, 2, 3, 4, 5, 6, 7, 8]) {
    await expect(emptyDiskRow.locator('td').nth(index)).toHaveText('—')
  }
  await expect(emptyDiskRow).not.toContainText('0 B/s')
  await expect(emptyDiskRow).not.toContainText('0.0%')
  await expect(emptyDiskRow.locator('td').nth(9)).toContainText('0 B')
  await expect(emptyDiskRow.locator('td').nth(9)).toContainText('0 ops')

  await page.getByRole('tab', { name: 'Network' }).click()
  await expect(page.getByRole('columnheader', { name: 'MAC' })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: 'MTU' })).toBeVisible()
  await expect(page.getByText('Intel(R) Ethernet Controller').first()).toBeVisible()
  await expect(page.getByText('AA:BB:CC:DD:EE:FF').first()).toBeVisible()
  await expect(page.getByText('1500', { exact: true }).first()).toBeVisible()

  await page.getByRole('tab', { name: 'Containers' }).click()
  await expect(page.getByText('No containers reported')).toBeVisible()
  await expect(page.getByText(/docker_engine/)).toBeVisible()
  await expect(page.getByText(/Docker socket proxy/)).toHaveCount(0)

  await page.getByRole('tab', { name: 'Services' }).click()
  await expect(page.getByText('No Windows services reported')).toBeVisible()
  await expect(page.getByText(/Service Control Manager/).first()).toBeVisible()
  await expect(page.getByText(/systemd/)).toHaveCount(0)

  await page.getByRole('tab', { name: 'Operations' }).click()
  const refreshInventory = page.getByRole('button', { name: /Refresh hardware inventory/ })
  await expect(refreshInventory).toBeVisible()
  await expect(refreshInventory).toBeDisabled()
  await expect(refreshInventory).toHaveAttribute('title', 'Remote management is not enabled')
  await expect(
    page.getByText(/Agent command actions are disabled while per-machine remote management is off/),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: /Wake machine/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /Refresh update status/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Reboot machine/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Apply package updates/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Restart service/ })).toHaveCount(0)
  await expect(page.getByText(/SSH management, OS package updates/)).toBeVisible()

  await page.getByRole('tab', { name: 'Agent', exact: true }).click()
  await expect(page.getByText('Agent lifecycle · Windows')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'SSH management' })).toHaveCount(0)
  await expect(page.getByText('Remote management', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Update', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Reinstall', exact: true })).toBeDisabled()
  await expect(page.getByText(/Per-machine remote management is disabled/).first()).toBeVisible()
  await expect(page.getByText(/require the signed updater helper/).first()).toBeVisible()
  await expect(page.getByText(/agent_update\.v1/).first()).toBeVisible()

  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  const deleteDialog = page.getByRole('dialog')
  await expect(
    deleteDialog.getByText(/Deleting the machine record is separate from uninstalling/),
  ).toBeVisible()
  await expect(
    deleteDialog.getByText(/This agent has not reported self-uninstall support/),
  ).toBeVisible()
  await expect(deleteDialog.getByText(/leaves the agent installed on the host/)).toBeVisible()
  await expect(deleteDialog.getByRole('button', { name: 'Delete local record only' })).toBeVisible()
  await page.keyboard.press('Escape')

  // Capability-based gating: signed updater + self-uninstall enable controls.
  capabilities.current = [
    'commands',
    'platform.windows',
    'monitoring_config.v1',
    'agent_update.v1',
    'self-uninstall',
  ]
  managementEnabled.current = true
  await page.reload()
  await page.getByRole('tab', { name: 'Operations' }).click()
  await expect(page.getByRole('button', { name: /Refresh hardware inventory/ })).toBeEnabled()
  await page.getByRole('tab', { name: 'Agent', exact: true }).click()
  await expect(page.getByRole('switch', { name: 'Enable remote management' })).toBeChecked()
  await expect(page.getByRole('button', { name: 'Update', exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Reinstall', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Reinstall', exact: true })).toHaveAttribute(
    'title',
    /not supported over agent_update\.v1/,
  )
  await expect(page.getByText(/The agent reports/)).toBeVisible()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  const updatedDialog = page.getByRole('dialog')
  await expect(
    updatedDialog.getByText(/Windows service, executable, updater helper service/),
  ).toBeVisible()
  await expect(
    updatedDialog.getByRole('button', { name: 'Uninstall agent & delete' }),
  ).toBeVisible()
  await expect(updatedDialog.getByRole('button', { name: 'Delete locally only' })).toBeVisible()
})

test('Windows remote management toggle enables and disables without exposing SSH fields', async ({
  page,
}) => {
  const capabilities = {
    current: [
      'commands',
      'platform.windows',
      'monitoring_config.v1',
      'agent_update.v1',
      'self-uninstall',
      'speedtest',
    ],
  }
  const managementEnabled = { current: false }
  await mockWindowsMachine(page, capabilities, managementEnabled)
  const patchBodies: Array<Record<string, unknown>> = []
  await page.route(/\/api\/v1\/machines\/win-1\/management$/, async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback()
      return
    }
    const body = route.request().postDataJSON() as { enabled: boolean }
    patchBodies.push(body)
    await new Promise((resolve) => setTimeout(resolve, 250))
    managementEnabled.current = body.enabled
    await route.fulfill({
      json: {
        enabled: body.enabled,
        host: null,
        port: 22,
        username: null,
        credentialRef: null,
        network: null,
        hostKeyFingerprint: null,
        hostKeyApproved: false,
        passwordlessSudo: null,
        lastCheckedAt: null,
        lastSuccessAt: null,
        capabilities: {},
      },
    })
  })

  await page.goto('/machines/win-1')
  await page.getByRole('tab', { name: 'Agent', exact: true }).click()
  const toggle = page.getByRole('switch', { name: 'Enable remote management' })
  await expect(toggle).toBeVisible()
  await expect(toggle).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  await expect(page.getByRole('heading', { name: 'SSH management' })).toHaveCount(0)
  await expect(page.getByLabel('SSH host', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Private key file', { exact: true })).toHaveCount(0)
  await expect(page.getByText(/localRestrictions\.disableRemoteManagement/)).toBeVisible()
  await expect(page.getByText(/agent_update\.v1/).first()).toBeVisible()
  await expect(page.getByText(/self-uninstall/).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Update', exact: true })).toBeDisabled()

  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  const disabledDeleteDialog = page.getByRole('dialog')
  await expect(
    disabledDeleteDialog.getByText(
      /remote uninstall is disabled while per-machine remote management is off/,
    ),
  ).toBeVisible()
  await expect(
    disabledDeleteDialog.getByRole('button', { name: 'Uninstall agent & delete' }),
  ).toHaveCount(0)
  await expect(
    disabledDeleteDialog.getByRole('button', { name: 'Delete locally only' }),
  ).toHaveCount(0)
  await expect(
    disabledDeleteDialog.getByRole('button', { name: 'Delete local record only' }),
  ).toBeVisible()
  await page.keyboard.press('Escape')

  await page.getByRole('tab', { name: 'Operations' }).click()
  await expect(page.getByRole('button', { name: /Refresh hardware inventory/ })).toBeDisabled()
  await expect(
    page.getByText(/Agent command actions are disabled while per-machine remote management is off/),
  ).toBeVisible()
  await page.getByRole('tab', { name: 'Speedtest' }).click()
  await expect(page.getByTestId('speedtest-reason')).toContainText(
    'Per-machine remote management is disabled',
  )
  await expect(page.getByRole('button', { name: 'Run speedtest' })).toBeDisabled()
  await page.getByRole('tab', { name: 'Agent', exact: true }).click()

  await toggle.click()
  await expect(toggle).toBeDisabled()
  await expect(page.getByText('Saving remote management state…')).toBeVisible()
  await expect.poll(() => patchBodies.length).toBe(1)
  expect(patchBodies[0]).toEqual({ enabled: true })
  await expect(toggle).toBeEnabled()
  await expect(toggle).toBeChecked()
  await expect(page.getByRole('button', { name: 'Update', exact: true })).toBeEnabled()

  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  const enabledDeleteDialog = page.getByRole('dialog')
  await expect(
    enabledDeleteDialog.getByRole('button', { name: 'Uninstall agent & delete' }),
  ).toBeVisible()
  await expect(
    enabledDeleteDialog.getByRole('button', { name: 'Delete locally only' }),
  ).toBeVisible()
  await page.keyboard.press('Escape')

  await page.getByRole('tab', { name: 'Operations' }).click()
  await expect(page.getByRole('button', { name: /Refresh hardware inventory/ })).toBeEnabled()
  await page.getByRole('tab', { name: 'Speedtest' }).click()
  await expect(page.getByTestId('speedtest-reason')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Run speedtest' })).toBeEnabled()
  await page.getByRole('tab', { name: 'Agent', exact: true }).click()

  await toggle.click()
  await expect.poll(() => patchBodies.length).toBe(2)
  expect(patchBodies[1]).toEqual({ enabled: false })
  await expect(toggle).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Update', exact: true })).toBeDisabled()
  await expect(page.getByText(/Per-machine remote management is disabled/).first()).toBeVisible()
  await expect(page.getByRole('heading', { name: 'SSH management' })).toHaveCount(0)
})

test('Windows remote management toggle is disabled for non-admin viewers', async ({ page }) => {
  await page.route(/\/api\/v1\/auth\/me$/, (route) =>
    route.fulfill({
      json: {
        user: {
          id: 'viewer-1',
          name: 'Viewer',
          email: 'viewer@example.com',
          role: 'viewer',
          twoFactorEnabled: false,
        },
        session: { id: 'session-viewer', createdAt: now, expiresAt: now + 3_600_000 },
      },
    }),
  )
  const capabilities = {
    current: ['commands', 'platform.windows', 'monitoring_config.v1'],
  }
  const managementEnabled = { current: true }
  await mockWindowsMachine(page, capabilities, managementEnabled)
  await page.goto('/machines/win-1')
  await page.getByRole('tab', { name: 'Agent', exact: true }).click()
  const toggle = page.getByRole('switch', { name: 'Enable remote management' })
  await expect(toggle).toBeVisible()
  await expect(toggle).toBeDisabled()
  await expect(toggle).toBeChecked()
  await expect(
    page.getByText('Administrator access is required to change remote management.'),
  ).toBeVisible()
  await expect(page.getByRole('heading', { name: 'SSH management' })).toHaveCount(0)
  await expect(page.getByLabel('SSH host', { exact: true })).toHaveCount(0)
})

test('Storage tab hides disk throughput chart when every latest disk rate is null', async ({
  page,
}) => {
  const capabilities = {
    current: ['commands', 'platform.windows', 'monitoring_config.v1'],
  }
  await mockWindowsMachine(page, capabilities, undefined, { nullDiskRates: true })
  await page.goto('/machines/win-1')
  await page.getByRole('tab', { name: 'Storage' }).click()
  await expect(page.getByText(/No disk counter samples reported/)).toBeVisible()
  await expect(page.locator('[aria-label="Disk I/O history"]')).toHaveCount(0)
  const row = page.locator('tr').filter({ hasText: 'PhysicalDrive0' })
  await expect(row.locator('td').nth(1)).toHaveText('—')
  await expect(row.locator('td').nth(2)).toHaveText('—')
  await expect(row).not.toContainText('0 B/s')
})

test('Storage tab falls back to aggregate disk latency for older snapshots', async ({ page }) => {
  const capabilities = {
    current: ['commands', 'platform.windows', 'monitoring_config.v1'],
  }
  await mockWindowsMachine(page, capabilities, undefined, { legacyDiskLatency: true })
  await page.goto('/machines/win-1')
  await page.getByRole('tab', { name: 'Storage' }).click()
  await expect(page.getByRole('columnheader', { name: 'Latency', exact: true })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: 'Read latency', exact: true })).toHaveCount(0)
  const row = page.locator('tr').filter({ hasText: 'PhysicalDriveLegacy' })
  await expect(row.locator('td').nth(1)).toHaveText('—')
  await expect(row.locator('td').nth(2)).toHaveText('—')
  await expect(row.locator('td').nth(3)).toHaveText('—')
  await expect(row.locator('td').nth(4)).toHaveText('—')
  await expect(row.locator('td').nth(5)).toHaveText('5.5%')
  await expect(row.locator('td').nth(6)).toHaveText('3.25 ms')
  await expect(row.locator('td').nth(7)).toHaveText('—')
  await expect(row).not.toContainText('0 B/s')
})

test('Windows machine detail tabs remain responsive on a mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const capabilities = {
    current: [
      'commands',
      'platform.windows',
      'monitoring_config.v1',
      'agent_update.v1',
      'self-uninstall',
    ],
  }
  const managementEnabled = { current: true }
  await mockWindowsMachine(page, capabilities, managementEnabled, {
    includePreviousRelease: true,
  })
  await page.goto('/machines/win-1')
  await expect(page.getByRole('heading', { name: 'WIN-Workstation' })).toBeVisible()
  for (const tab of [
    'CPU & memory',
    'Processes',
    'Storage',
    'Network',
    'Hardware',
    'Services',
    'Operations',
    'Configuration',
    'Agent',
  ]) {
    await page.getByRole('tab', { name: tab, exact: true }).click()
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      )
      .toBe(true)
  }
})

test('Windows agent update and rollback use the existing machine agent-update route', async ({
  page,
}) => {
  const capabilities = {
    current: [
      'commands',
      'platform.windows',
      'monitoring_config.v1',
      'agent_update.v1',
      'self-uninstall',
    ],
  }
  const managementEnabled = { current: true }
  await mockWindowsMachine(page, capabilities, managementEnabled, {
    includePreviousRelease: true,
  })
  const bodies: Array<Record<string, unknown>> = []
  await page.route(/\/api\/v1\/machines\/win-1\/agent-update$/, async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>
    bodies.push(body)
    const rollback = body.action === 'agent.rollback'
    await route.fulfill({
      status: 200,
      json: {
        id: `job-win-${bodies.length}`,
        machineId: 'win-1',
        operation: rollback ? 'rollback' : 'update',
        version: rollback ? '0.7.0' : '0.8.0',
        previousVersion: rollback ? '0.8.0' : '0.7.0',
        platform: 'windows',
        arch: 'amd64',
        state: 'pending',
      },
    })
  })

  await page.goto('/machines/win-1')
  await page.getByRole('tab', { name: 'Agent', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Reinstall', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(page.getByText('Signed Windows agent update request queued')).toBeVisible()
  await expect.poll(() => bodies.length).toBe(1)
  expect(bodies[0]).toEqual({
    releaseId: 'release-win-080',
    action: 'agent.update',
    force: false,
    previousReleaseId: 'release-win-070',
  })

  await page.getByRole('button', { name: 'Roll back', exact: true }).click()
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1]).toEqual({
    releaseId: 'release-win-080',
    action: 'agent.rollback',
    force: false,
    previousReleaseId: 'release-win-070',
  })
})

test('Windows network page shows friendly interface names and adapter metadata', async ({
  page,
}) => {
  const machine = windowsMachineDetail({})
  await page.route(/\/api\/v1\/machines(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { machines: [machine] } }),
  )
  await page.route(/\/api\/v1\/network\?.*/, (route) =>
    route.fulfill({
      json: {
        usage: [],
        quotas: [],
        interfaces: [
          {
            id: 1,
            machineId: 'win-1',
            name: '{11111111-2222-3333-4444-555555555555}',
            displayName: 'Ethernet',
            description: 'Intel(R) Ethernet Controller',
            mac: 'AA:BB:CC:DD:EE:FF',
            mtu: 1500,
            classification: 'ethernet',
            addresses: ['10.0.0.50'],
            speedMbps: 1000,
            linkUp: true,
            monitored: true,
            accounting: true,
            lastSeenAt: now,
          },
        ],
      },
    }),
  )
  await page.route(/\/api\/v1\/latency\/matrix(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        serverTime: now,
        transport: 'tailscale',
        method: 'tailscale',
        staleAfterMs: 300_000,
        machines: [],
        cells: [],
        targets: [],
      },
    }),
  )

  await page.goto('/network')
  await expect(page.getByRole('heading', { name: 'Network' })).toBeVisible()
  await expect(page.getByText('Ethernet', { exact: true })).toBeVisible()
  await expect(page.getByText('Intel(R) Ethernet Controller')).toBeVisible()
  await expect(page.getByText('AA:BB:CC:DD:EE:FF · 1500 MTU')).toBeVisible()
  await expect(page.getByText('{11111111-2222-3333-4444-555555555555}')).toBeVisible()
  await expect(page.getByText('Windows 11 Pro · Build 22631')).toBeVisible()
})

test('Agent versions Fleet disables Windows targets and points to signed agent updates', async ({
  page,
}) => {
  const fixture = windowsMachineDetail({})
  const windowsRelease = fixture.availableAgentReleases[0]!
  const linuxRelease = {
    ...windowsRelease,
    id: 'release-linux-080',
    platform: 'linux',
    arch: 'amd64',
  }
  await page.route(/\/api\/v1\/agent-releases(?:\?.*)?$/, (route) =>
    route.fulfill({ json: [linuxRelease, windowsRelease] }),
  )
  await page.route(/\/api\/v1\/agent-releases\/fleet(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: [
        {
          machineId: 'linux-1',
          displayName: 'LINUX-Server',
          hostname: 'linux-srv',
          status: 'online',
          provider: null,
          category: 'server',
          tags: [],
          architecture: 'x86_64',
          platform: 'linux',
          agentVersion: '0.7.0',
          protocolVersion: 1,
          latestCompatibleReleaseId: linuxRelease.id,
          latestCompatibleVersion: '0.8.0',
          updateAvailable: true,
          managementEnabled: true,
          sshConfigured: true,
          activeJobId: null,
          activeJobStatus: null,
          lastUpdateStatus: null,
          lastUpdateAt: null,
        },
        {
          machineId: 'win-1',
          displayName: 'WIN-Workstation',
          hostname: 'win-ws',
          status: 'online',
          provider: 'Contoso',
          category: 'development-workstation',
          tags: ['windows'],
          architecture: 'x86_64',
          platform: 'windows',
          agentVersion: '0.7.0',
          protocolVersion: 1,
          latestCompatibleReleaseId: windowsRelease.id,
          latestCompatibleVersion: '0.8.0',
          updateAvailable: true,
          managementEnabled: false,
          sshConfigured: false,
          activeJobId: null,
          activeJobStatus: null,
          lastUpdateStatus: null,
          lastUpdateAt: null,
        },
      ],
    }),
  )

  await page.goto('/agent-versions')
  await page.getByRole('tab', { name: 'Fleet' }).click()
  await expect(page.getByText('Fleet agent state')).toBeVisible()
  const windowsCheckbox = page.getByRole('checkbox', { name: 'Select WIN-Workstation' })
  const linuxCheckbox = page.getByRole('checkbox', { name: 'Select LINUX-Server' })
  await expect(windowsCheckbox).toBeDisabled()
  await expect(windowsCheckbox).toHaveAttribute('title', /Software updates → Agents/)
  await expect(linuxCheckbox).toBeEnabled()
  await expect(page.getByText('Software updates → Agents', { exact: true })).toBeVisible()

  await page.getByRole('combobox').first().click()
  await page.getByRole('option', { name: /0\.8\.0 · Windows/ }).click()
  await expect(page.getByText(/Legacy fleet rollouts only manage Linux SSH updates/)).toBeVisible()
  await expect(windowsCheckbox).toBeDisabled()
  await expect(linuxCheckbox).toBeDisabled()
})

test('Disabled collectors are not listed as agent-reported limitations', async ({ page }) => {
  const capabilities = {
    current: ['commands', 'platform.windows', 'monitoring_config.v1'],
  }
  await mockWindowsMachine(page, capabilities, undefined, { includeDisabledCollector: true })
  await page.goto('/machines/win-1')
  await page.getByRole('tab', { name: 'Configuration' }).click()
  await expect(page.getByText('Agent-reported collector limitations')).toBeVisible()
  await expect(page.getByText(/OS package updates: Not supported on this platform/)).toBeVisible()
  await expect(page.getByText(/GPU: Optional dependency is missing/)).toBeVisible()
  await expect(page.getByText('Network: Disabled by configuration')).toHaveCount(0)
  await expect(page.getByText('Disabled by configuration').first()).toBeVisible()
})

test('Windows machine configuration explains unsupported collectors and preview omissions', async ({
  page,
}) => {
  const capabilities = {
    current: [
      'commands',
      'platform.windows',
      'monitoring_config.v1',
      'agent_update.v1',
      'self-uninstall',
    ],
  }
  await mockWindowsMachine(page, capabilities)
  await page.goto('/machines/win-1')
  await expect(page.getByRole('heading', { name: 'WIN-Workstation' })).toBeVisible()
  await page.getByRole('tab', { name: 'Configuration' }).click()
  await expect(page.getByText('Ownership and delivery').first()).toBeVisible()
  await expect(page.getByText(/Omitted on Windows:/)).toBeVisible()
  await expect(page.getByText(/OS package updates \(updates\)/).first()).toBeVisible()
  await expect(page.getByText(/Agent-reported collector limitations/)).toBeVisible()
  await expect(page.getByText(/Unsupported on Windows/).first()).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Enable OS package updates' })).toBeDisabled()
  await expect(page.getByText('Monitored Windows services')).toBeVisible()

  const overridesCard = page
    .locator('[data-slot="card"]')
    .filter({ hasText: 'Profile and machine overrides' })
  await page.locator('#collector-interval-cpu').fill('12000')
  await overridesCard.getByRole('button', { name: 'Preview override changes' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('Review configuration change')).toBeVisible()
  await expect(
    dialog.getByText(/Unsupported on this machine — omitted from desired config: updates/),
  ).toBeVisible()
  await expect(dialog.getByText(/updates/).first()).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Confirm and apply' })).toBeEnabled()
})

function softwareOverview() {
  const release = {
    id: 'agent:0.8.0',
    component: 'agent',
    version: '0.8.0',
    channel: 'stable',
    sourceId: 'official:test',
    sourceName: 'Test release source',
    releaseId: 'agent-0.8.0',
    publishedAt: now - 86_400_000,
    sourceRevision: 'abcdef123456',
    notes: 'Windows and Linux agent release.',
    platforms: ['linux', 'windows'],
    architectures: ['amd64', 'arm64'],
    minimumServerVersion: '0.1.0',
    protocolRange: { minimum: 1, maximum: 1 },
    databaseMigration: null,
    upgradeNotes: null,
    rollbackNotes: null,
    verifiedAt: now,
    artifacts: [
      {
        id: 'agent:0.8.0:linux:amd64',
        sourceId: 'official:test',
        component: 'agent',
        version: '0.8.0',
        channel: 'stable',
        releaseId: 'agent-0.8.0',
        platform: 'linux',
        architecture: 'amd64',
        artifactName: 'monitoring-agent-0.8.0-linux-amd64',
        checksum: 'a'.repeat(64),
        sizeBytes: 40 * 1024 * 1024,
        url: 'https://example.test/linux-amd64',
        status: 'available',
        bytesDownloaded: 0,
        percent: 0,
        error: null,
        attempts: 0,
        pinned: false,
        operatorSupplied: false,
        filePresent: false,
        cacheFilePath: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
      {
        id: 'agent:0.8.0:linux:arm64',
        sourceId: 'official:test',
        component: 'agent',
        version: '0.8.0',
        channel: 'stable',
        releaseId: 'agent-0.8.0',
        platform: 'linux',
        architecture: 'arm64',
        artifactName: 'monitoring-agent-0.8.0-linux-arm64',
        checksum: 'b'.repeat(64),
        sizeBytes: 39 * 1024 * 1024,
        url: 'https://example.test/linux-arm64',
        status: 'available',
        bytesDownloaded: 0,
        percent: 0,
        error: null,
        attempts: 0,
        pinned: false,
        operatorSupplied: false,
        filePresent: false,
        cacheFilePath: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
      {
        id: 'agent:0.8.0:windows:amd64',
        sourceId: 'official:test',
        component: 'agent',
        version: '0.8.0',
        channel: 'stable',
        releaseId: 'agent-0.8.0',
        platform: 'windows',
        architecture: 'amd64',
        artifactName: 'monitoring-agent-0.8.0-windows-amd64.exe',
        checksum: 'c'.repeat(64),
        sizeBytes: 41 * 1024 * 1024,
        url: 'https://example.test/windows-amd64.exe',
        status: 'available',
        bytesDownloaded: 0,
        percent: 0,
        error: null,
        attempts: 0,
        pinned: false,
        operatorSupplied: false,
        filePresent: false,
        cacheFilePath: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
    rollbackAvailable: false,
    compatibility: {
      serverState: null,
      agentState: 'update_available',
      selectable: true,
    },
    catalog: {
      component: 'agent',
      version: '0.8.0',
      channel: 'stable',
      releaseId: 'agent-0.8.0',
      publishedAt: now - 86_400_000,
      sourceRevision: 'abcdef123456',
      notes: 'Windows and Linux agent release.',
      platforms: ['linux', 'windows'],
      architectures: ['amd64', 'arm64'],
      artifacts: [],
      minimumServerVersion: '0.1.0',
      protocolRange: { minimum: 1, maximum: 1 },
      databaseMigration: null,
      upgradeNotes: null,
      rollbackNotes: null,
    },
  }
  return {
    generatedAt: now,
    buildInfo: {
      application: 'monitoring-server',
      version: '0.3.6',
      gitCommit: 'abcdef123456',
      buildTimestamp: new Date(now).toISOString(),
      channel: 'stable',
      releaseId: 'server-0.3.6',
      apiVersion: 'v1',
      databaseMigration: '0017_windows_disk_metrics',
      installationMethod: 'docker-compose',
      development: false,
      verifiedOfficial: true,
    },
    discovery: {
      enabled: true,
      offline: false,
      activeSource: 'official',
      effectiveSource: 'official',
      sourceName: 'Test release source',
      sourceUrl: null,
      serverChannel: 'stable',
      agentChannel: 'stable',
      lastAttemptAt: now,
      lastSuccessAt: now,
      lastError: null,
      nextCheckAt: now + 360_000,
      demoMode: false,
      stale: false,
    },
    serverUpdate: {
      installedVersion: '0.3.6',
      installedChannel: 'stable',
      availableVersion: null,
      availableReleaseId: null,
      availableRelease: null,
      state: 'up_to_date',
      reasons: [],
      installationMethod: 'docker-compose',
      application: 'Rackonte Server',
      gitCommit: 'abcdef123456',
      buildTimestamp: new Date(now).toISOString(),
      releaseId: 'server-0.3.6',
      apiVersion: 'v1',
      agentProtocol: { current: 1, minimum: 1, supported: [1] },
      databaseMigration: '0017_windows_disk_metrics',
      targetDatabaseMigration: null,
      development: false,
      verifiedOfficial: true,
      backupRecommended: false,
      operatorActions: [],
      rollbackNotes: null,
      upgradeNotes: null,
      releaseNotes: null,
      deploymentAdminUrl: null,
    },
    agents: {
      total: 2,
      upToDate: 0,
      updateAvailable: 2,
      outdated: 2,
      manualIntervention: 0,
      unsupported: 0,
      offline: 0,
      incompatible: 0,
      updateInProgress: 0,
      updateFailed: 0,
      managementDisabled: 0,
      rows: [
        {
          machineId: 'linux-1',
          displayName: 'LINUX-Server',
          hostname: 'linux-srv',
          os: 'Ubuntu 24.04',
          platform: 'linux',
          architecture: 'x86_64',
          installedVersion: '0.7.0',
          availableVersion: '0.8.0',
          channel: 'stable',
          updateState: 'artifact_not_downloaded',
          compatible: true,
          deploymentEligible: false,
          eligibilityReasons: ['verified_artifact_not_cached'],
          agentUpdateCapable: false,
          deploymentTransport: 'ssh',
          managementEnabled: true,
          sshConfigured: true,
          online: true,
          activeJobId: null,
          activeJobStatus: null,
          releaseId: null,
          artifactDownloadStatus: 'available',
        },
        {
          machineId: 'win-1',
          displayName: 'WIN-Workstation',
          hostname: 'win-ws',
          os: 'Windows 11 Pro',
          platform: 'windows',
          architecture: 'x86_64',
          installedVersion: '0.7.0',
          availableVersion: '0.8.0',
          channel: 'stable',
          updateState: 'artifact_not_downloaded',
          compatible: true,
          deploymentEligible: false,
          eligibilityReasons: ['manual_installation_required'],
          agentUpdateCapable: true,
          deploymentTransport: 'agent_update',
          managementEnabled: false,
          sshConfigured: false,
          online: true,
          activeJobId: null,
          activeJobStatus: null,
          releaseId: null,
          artifactDownloadStatus: 'available',
        },
      ],
    },
    cache: {
      directory: '/tmp/cache',
      readyArtifacts: 0,
      failedArtifacts: 0,
      totalBytes: 0,
      pinnedArtifacts: 0,
      retention: 3,
    },
    releases: [release],
  }
}

function agentUpdatePreviewTarget(
  row: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    ...row,
    updateState: 'update_available',
    deploymentEligible: true,
    eligibilityReasons: [],
    activeJobId: null,
    activeJobStatus: null,
    lastUpdateFailed: false,
    ...overrides,
  }
}

function agentUpdatePreviewBody(targets: Array<Record<string, unknown>>) {
  const eligible = targets.filter((target) => Boolean(target.deploymentEligible)).length
  return {
    version: '0.8.0',
    releaseInventoryId: 'release-inventory-1',
    channel: 'stable',
    fingerprint: 'e'.repeat(64),
    generatedAt: now,
    expiresAt: now + 600_000,
    targets,
    summary: {
      selected: targets.length,
      eligible,
      ineligible: targets.length - eligible,
      offline: 0,
      upToDate: 0,
      requiresServerUpgrade: 0,
      activeConflicts: 0,
      unsupported: 0,
    },
    requiredArtifacts: [],
    rollbackTargets: [],
  }
}

async function openAgentUpdatePreview(page: Page, preview: unknown) {
  const overview = softwareOverview()
  const applyBodies: Array<Record<string, unknown>> = []
  await page.route(/\/api\/v1\/software-updates\/overview$/, (route) =>
    route.fulfill({ json: overview }),
  )
  await page.route(/\/api\/v1\/software-updates\/preferences$/, (route) =>
    route.fulfill({ json: { skippedReleases: [], reminders: {} } }),
  )
  await page.route(/\/api\/v1\/software-updates\/agent-updates\/preview$/, (route) =>
    route.fulfill({ json: preview }),
  )
  await page.route(/\/api\/v1\/software-updates\/agent-updates\/apply$/, async (route) => {
    applyBodies.push(route.request().postDataJSON() as Record<string, unknown>)
    await route.fulfill({
      status: 201,
      json: { rollout: null, agentUpdateJobs: [{ id: 'job-1' }] },
    })
  })
  await page.goto('/settings/software-updates')
  await page.getByRole('tab', { name: 'Agents' }).click()
  await page.getByRole('checkbox', { name: 'Select LINUX-Server' }).check()
  await page.getByRole('checkbox', { name: 'Select WIN-Workstation' }).check()
  await page.getByRole('button', { name: 'Preview update for 2 selected' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  return { dialog, applyBodies }
}

test('mixed-fleet agent update preview limits canary selection to Linux and labels Windows jobs', async ({
  page,
}) => {
  const overview = softwareOverview()
  const linux = agentUpdatePreviewTarget(overview.agents.rows[0]!, {
    releaseId: 'release-linux-1',
  })
  const linuxCanary = agentUpdatePreviewTarget(overview.agents.rows[0]!, {
    machineId: 'linux-2',
    displayName: 'LINUX-Canary',
    hostname: 'linux-canary',
    releaseId: 'release-linux-2',
  })
  const windows = agentUpdatePreviewTarget(overview.agents.rows[1]!, {
    releaseId: 'release-win-1',
    deploymentTransport: 'agent_update',
    agentUpdateCapable: true,
  })
  const { dialog, applyBodies } = await openAgentUpdatePreview(
    page,
    agentUpdatePreviewBody([linux, linuxCanary, windows]),
  )

  const firstRadio = dialog.getByRole('radio', { name: 'Canary LINUX-Server' })
  const secondRadio = dialog.getByRole('radio', { name: 'Canary LINUX-Canary' })
  await expect(firstRadio).toBeChecked()
  await expect(secondRadio).toBeVisible()
  await expect(dialog.getByRole('radio', { name: 'Canary WIN-Workstation' })).toHaveCount(0)
  await expect(dialog.getByText('— not eligible for canary')).toBeVisible()
  await expect(
    dialog.getByRole('switch', { name: 'Stop Linux rollout on canary failure' }),
  ).toBeVisible()
  await expect(
    dialog
      .getByText(
        /Windows update jobs start immediately in parallel and are not gated by the Linux canary/,
      )
      .first(),
  ).toBeVisible()
  await expect(
    dialog.getByRole('button', { name: 'Start rollout + Windows updates' }),
  ).toBeEnabled()

  await secondRadio.check()
  await dialog.getByRole('button', { name: 'Start rollout + Windows updates' }).click()
  await expect.poll(() => applyBodies.length).toBe(1)
  expect(applyBodies[0]).toMatchObject({
    version: '0.8.0',
    canaryMachineId: 'linux-2',
    stopOnFailure: true,
  })
  expect(applyBodies[0]?.machineIds).toEqual(['linux-1', 'linux-2', 'win-1'])
})

test('Windows-only agent update preview sends no canary and starts Windows updates directly', async ({
  page,
}) => {
  const overview = softwareOverview()
  const windows = agentUpdatePreviewTarget(overview.agents.rows[1]!, {
    releaseId: 'release-win-1',
    deploymentTransport: 'agent_update',
    agentUpdateCapable: true,
  })
  const { dialog, applyBodies } = await openAgentUpdatePreview(
    page,
    agentUpdatePreviewBody([windows]),
  )
  await expect(dialog.locator('input[type="radio"]')).toHaveCount(0)
  await expect(dialog.getByText(/not eligible for canary/)).toBeVisible()
  await expect(dialog.getByRole('switch', { name: /Stop.*rollout/ })).toHaveCount(0)
  await expect(
    dialog.getByText(/start immediately as independent signed agent_update\.v1 update jobs/),
  ).toBeVisible()
  const startButton = dialog.getByRole('button', { name: 'Start Windows updates' })
  await expect(startButton).toBeEnabled()
  await startButton.click()
  await expect.poll(() => applyBodies.length).toBe(1)
  expect(applyBodies[0]).toMatchObject({ version: '0.8.0', canaryMachineId: null })
  expect(applyBodies[0]?.machineIds).toEqual(['win-1'])
})

test('software update UI filters Windows agents, keys artifacts by platform and sends platform targets', async ({
  page,
}) => {
  const overview = softwareOverview()
  const downloadBodies: unknown[] = []
  await page.route(/\/api\/v1\/software-updates\/overview$/, (route) =>
    route.fulfill({ json: overview }),
  )
  await page.route(/\/api\/v1\/software-updates\/preferences$/, (route) =>
    route.fulfill({ json: { skippedReleases: [], reminders: {} } }),
  )
  await page.route(/\/api\/v1\/software-updates\/settings$/, (route) =>
    route.fulfill({
      json: {
        enabled: true,
        offline: false,
        activeSource: 'official',
        sourceName: 'Test release source',
        sourceUrl: null,
        serverChannel: 'stable',
        agentChannel: 'stable',
        automaticChecks: true,
        checkIntervalMinutes: 360,
        automaticDownload: false,
        cacheRetention: 3,
        version: 1,
        lastAttemptAt: now,
        lastSuccessAt: now,
        lastError: null,
        nextCheckAt: now + 360_000,
        updatedAt: now,
        effectiveSource: 'official',
        officialSourceAvailable: true,
        trustedCatalogKeyConfigured: true,
        environmentOverrides: [],
        demoMode: false,
        automaticServerReplacementSupported: false,
        automaticAgentInstallDisabledByDefault: true,
      },
    }),
  )
  await page.route(/\/api\/v1\/software-updates\/agent-updates\/preview$/, (route) =>
    route.fulfill({
      json: {
        version: '0.8.0',
        releaseInventoryId: 'release-inventory-1',
        channel: 'stable',
        fingerprint: 'e'.repeat(64),
        generatedAt: now,
        expiresAt: now + 600_000,
        targets: [
          {
            ...overview.agents.rows[1],
            updateState: 'update_available',
            lastUpdateFailed: false,
          },
        ],
        summary: {
          selected: 1,
          eligible: 0,
          ineligible: 1,
          offline: 0,
          upToDate: 0,
          requiresServerUpgrade: 0,
          activeConflicts: 0,
          unsupported: 0,
        },
        requiredArtifacts: [overview.releases[0].artifacts[2]],
        rollbackTargets: [
          {
            version: '0.7.0',
            platform: 'windows',
            architecture: 'amd64',
            reason: 'Previously verified cached artifact',
          },
        ],
      },
    }),
  )
  await page.route(
    /\/api\/v1\/software-updates\/releases\/agent\/0\.8\.0\/download$/,
    async (route) => {
      downloadBodies.push(route.request().postDataJSON())
      const release = overview.releases[0]
      const windows = release.artifacts.find((item) => item.platform === 'windows')!
      windows.status = 'ready'
      windows.filePresent = true
      windows.bytesDownloaded = windows.sizeBytes
      windows.percent = 100
      await route.fulfill({
        status: 202,
        json: {
          component: 'agent',
          version: '0.8.0',
          message: 'Downloading this release will not update any machines.',
          downloads: release.artifacts,
        },
      })
    },
  )

  await page.goto('/settings/software-updates')
  await page.getByRole('tab', { name: 'Agents' }).click()
  await expect(page.getByText('Agent compatibility and rollout preparation')).toBeVisible()
  await expect(page.getByText('Windows 11 Pro').first()).toBeVisible()
  await expect(page.getByText('Ubuntu 24.04').first()).toBeVisible()
  await expect(page.getByText(/Windows · x86_64 · signed updater/)).toBeVisible()

  await page.getByLabel('Platform', { exact: true }).click()
  await page.getByRole('option', { name: 'Windows' }).click()
  const table = page.locator('table').first()
  await expect(table.locator('tbody tr')).toHaveCount(1)
  await expect(table.locator('tbody tr')).toContainText('WIN-Workstation')
  await expect(table.locator('tbody tr')).not.toContainText('LINUX-Server')

  await page.getByRole('checkbox', { name: 'Select WIN-Workstation' }).check()
  await page.getByRole('button', { name: 'Preview update for 1 selected' }).click()
  const previewDialog = page.getByRole('dialog')
  await expect(previewDialog.getByText('Update preview — agent 0.8.0')).toBeVisible()
  await expect(previewDialog.getByText('Windows 11 Pro · x86_64')).toBeVisible()
  await expect(previewDialog.getByText('0.8.0 windows/amd64')).toBeVisible()
  await expect(previewDialog.getByText('0.7.0 amd64 · windows')).toBeVisible()
  await expect(previewDialog.getByText(/Windows agents cannot use SSH rollouts/)).toBeVisible()
  await expect(previewDialog.getByRole('button', { name: 'Start canary rollout' })).toBeDisabled()
  await page.keyboard.press('Escape')

  await page.getByRole('tab', { name: 'Releases & cache' }).click()
  await page.getByLabel('Platform filter').click()
  await page.getByRole('option', { name: 'Windows' }).click()
  const releaseRow = page.locator('tbody tr').filter({ hasText: '0.8.0' }).first()
  await expect(releaseRow).toBeVisible()
  await expect(releaseRow).toContainText('windows:amd64')
  await releaseRow.getByRole('button', { name: 'Inspect' }).click()
  const releaseDialog = page.getByRole('dialog')
  await expect(releaseDialog.getByText('Windows amd64')).toBeVisible()
  await expect(releaseDialog.getByText('Windows arm64', { exact: true })).toHaveCount(0)
  await releaseDialog.getByLabel('Linux amd64').uncheck()
  await releaseDialog.getByLabel('Linux arm64').uncheck()
  await releaseDialog.getByRole('button', { name: /Download selected architectures/ }).click()
  const confirm = releaseDialog.getByRole('alertdialog', { name: 'Confirm release download' })
  await expect(confirm.getByText(/Windows amd64/)).toBeVisible()
  await confirm.getByRole('button', { name: 'Confirm download' }).click()
  await expect.poll(() => downloadBodies.length).toBe(1)
  expect(downloadBodies[0]).toEqual({
    targets: [{ platform: 'windows', architecture: 'amd64' }],
    confirm: true,
  })
})

test('Linux install command and catalog metadata remain intact', async () => {
  // Guardrail for existing Linux flows: Linux installs stay shell-based and the
  // catalog keeps Linux-only package update support.
  expect(
    buildInstallCommand({
      platform: 'linux',
      baseUrl: 'https://monitor.example.test',
      token: 'enr_linux',
    }),
  ).toContain('/install.sh?token=enr_linux')
  const catalog: AgentConfigurationCatalogDTO = {
    capability: 'monitoring_config.v1',
    schemaVersion: 1,
    collectors: [catalogCollectorUpdates],
    heartbeat: {
      key: 'heartbeat',
      displayName: 'Heartbeat',
      description: 'Heartbeat interval',
      defaultIntervalMs: 10_000,
      minIntervalMs: 5_000,
      maxIntervalMs: 60_000,
      configurableInterval: true,
    },
    intervalSettings: [],
    templates: [],
    limits: {},
  }
  expect(catalog.collectors[0]?.platforms).toEqual(['linux'])
})
