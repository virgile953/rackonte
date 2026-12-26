import { mkdirSync } from 'node:fs'
import { expect, type Page, test } from '@playwright/test'

const screenshotDir = '/tmp/opencode/phase8c-screenshots'
mkdirSync(screenshotDir, { recursive: true })
test.describe.configure({ mode: 'serial' })

const checksumAmd = 'a'.repeat(64)
const checksumArm = 'b'.repeat(64)
const planDigest = checksumAmd
const now = Date.now()

function artifact(
  component: 'server' | 'agent',
  version: string,
  arch: 'amd64' | 'arm64',
  status: string,
) {
  return {
    id: `${component}:${version}:${arch}`,
    sourceId: 'official:test',
    component,
    version,
    channel: 'stable',
    releaseId: `${component}-${version}-release`,
    platform: 'linux',
    architecture: arch,
    artifactName:
      component === 'server'
        ? `monitoring-server-linux-${arch}.tar.gz`
        : `monitoring-agent-${version}-linux-${arch}`,
    checksum: arch === 'amd64' ? checksumAmd : checksumArm,
    sizeBytes: arch === 'amd64' ? 42 * 1024 * 1024 : 40 * 1024 * 1024,
    url: `https://github.com/virgile953/rackonte/releases/download/${component}-v${version}/${component}`,
    status,
    bytesDownloaded:
      status === 'ready' ? 42 * 1024 * 1024 : status === 'downloading' ? 21 * 1024 * 1024 : 0,
    percent: status === 'ready' ? 100 : status === 'downloading' ? 50 : 0,
    error: status === 'failed' ? 'checksum mismatch: artifact verification failed' : null,
    attempts: status === 'failed' ? 1 : 0,
    pinned: false,
    operatorSupplied: false,
    filePresent: status === 'ready',
    cacheFilePath: status === 'ready' ? `agent/${version}/linux-${arch}/artifact` : null,
    createdAt: now - 60_000,
    updatedAt: now,
    completedAt: status === 'ready' ? now : null,
  }
}

function releaseDto(
  component: 'server' | 'agent',
  version: string,
  statuses: Record<'amd64' | 'arm64', string>,
) {
  const notes =
    component === 'agent'
      ? '## Added\n- Faster collection and reliable reconnect handling.\n- **Verified** artifact caching.\n\n## Upgrade instructions\nDownload the required architecture, then deploy through the rollout workflow. [Release notes](https://github.com/virgile953/rackonte/releases)\n\n<script>window.__phase8c_xss = true</script>'
      : '## Added\n- Improved release verification and update discovery.\n\n## Upgrade instructions\nBack up the database and review the installation plan before updating.'
  return {
    id: `${component}:${version}`,
    component,
    version,
    channel: 'stable',
    sourceId: 'official:test',
    sourceName: 'Official project release source',
    releaseId: `${component}-${version}-release`,
    publishedAt: now - 86_400_000,
    sourceRevision: 'abcdef1234567890',
    notes,
    platforms: ['linux'],
    architectures: ['amd64', 'arm64'],
    minimumServerVersion: component === 'agent' ? '0.1.0' : version,
    protocolRange: component === 'agent' ? { minimum: 1, maximum: 1 } : null,
    databaseMigration: component === 'server' ? '0012_provisioning_keys' : null,
    upgradeNotes:
      component === 'agent'
        ? 'No database migration is required.'
        : 'Back up SQLite before upgrading.',
    rollbackNotes: 'Preserve the verified backup and previous release for recovery.',
    verifiedAt: now,
    artifacts: [
      artifact(component, version, 'amd64', statuses.amd64),
      artifact(component, version, 'arm64', statuses.arm64),
    ],
    rollbackAvailable: false,
    compatibility: {
      serverState: component === 'server' ? 'update_available' : null,
      agentState: component === 'agent' ? 'update_available' : null,
      selectable: true,
    },
    catalog: {
      component,
      version,
      channel: 'stable',
      releaseId: `${component}-${version}-release`,
      publishedAt: now - 86_400_000,
      sourceRevision: 'abcdef1234567890',
      notes,
      platforms: ['linux'],
      architectures: ['amd64', 'arm64'],
      artifacts: [],
      minimumServerVersion: component === 'agent' ? '0.1.0' : version,
      protocolRange: component === 'agent' ? { minimum: 1, maximum: 1 } : null,
      databaseMigration: component === 'server' ? '0012_provisioning_keys' : null,
      upgradeNotes: null,
      rollbackNotes: null,
    },
  }
}

function makeOverview(
  options: {
    serverStatus?: Record<'amd64' | 'arm64', string>
    agentStatus?: Record<'amd64' | 'arm64', string>
    method?: 'native-linux' | 'docker-compose' | 'dokploy' | 'unknown'
    installedVersion?: string
    serverState?: string
  } = {},
) {
  const method = options.method ?? 'native-linux'
  const installedVersion = options.installedVersion ?? '0.2.0'
  const serverRelease = releaseDto(
    'server',
    '0.2.1',
    options.serverStatus ?? { amd64: 'available', arm64: 'available' },
  )
  const agentRelease = releaseDto(
    'agent',
    '0.7.0',
    options.agentStatus ?? { amd64: 'ready', arm64: 'downloading' },
  )
  const serverUpdate = {
    installedVersion,
    installedChannel: 'stable',
    availableVersion: '0.2.1',
    availableReleaseId: serverRelease.releaseId,
    availableRelease: serverRelease,
    state:
      options.serverState ?? (installedVersion === '0.2.1' ? 'up_to_date' : 'update_available'),
    reasons: [],
    installationMethod: method,
    application: 'Rackonte Server',
    gitCommit: 'abcdef1234567890',
    buildTimestamp: new Date(now - 86_400_000).toISOString(),
    releaseId: 'server-0.2.0',
    apiVersion: 'v1',
    agentProtocol: { current: 1, minimum: 1, supported: [1] },
    databaseMigration: '0012_provisioning_keys',
    targetDatabaseMigration: '0012_provisioning_keys',
    development: false,
    verifiedOfficial: true,
    backupRecommended: true,
    operatorActions: ['Back up the SQLite database before upgrading.'],
    rollbackNotes: 'Restore the pre-upgrade backup if a newer migration was applied.',
    upgradeNotes: 'Back up the database before upgrading.',
    releaseNotes: serverRelease.notes,
    deploymentAdminUrl: null,
    coordinatorManagedUpdates: method === 'native-linux',
  }
  const rows = [
    {
      machineId: 'machine-amd',
      displayName: 'SIM-AMD',
      hostname: 'sim-amd.example.invalid',
      os: 'linux',
      architecture: 'amd64',
      installedVersion: '0.6.3',
      availableVersion: '0.7.0',
      channel: 'stable',
      updateState: 'update_available',
      compatible: true,
      deploymentEligible: true,
      eligibilityReasons: [],
      managementEnabled: true,
      sshConfigured: true,
      online: true,
      activeJobId: null,
      activeJobStatus: null,
      releaseId: 'release-agent-amd',
      artifactDownloadStatus: 'ready',
    },
    {
      machineId: 'machine-arm',
      displayName: 'SIM-ARM',
      hostname: 'sim-arm.example.invalid',
      os: 'linux',
      architecture: 'arm64',
      installedVersion: '0.6.3',
      availableVersion: '0.7.0',
      channel: 'stable',
      updateState: 'update_available',
      compatible: true,
      deploymentEligible: true,
      eligibilityReasons: [],
      managementEnabled: true,
      sshConfigured: true,
      online: true,
      activeJobId: null,
      activeJobStatus: null,
      releaseId: 'release-agent-arm',
      artifactDownloadStatus: 'downloading',
    },
  ]
  return {
    generatedAt: now,
    buildInfo: {
      application: 'monitoring-server',
      version: installedVersion,
      gitCommit: 'abcdef1234567890',
      buildTimestamp: new Date(now - 86_400_000).toISOString(),
      channel: 'stable',
      releaseId: 'server-0.2.0',
      apiVersion: 'v1',
      databaseMigration: '0012_provisioning_keys',
      installationMethod: method,
      development: false,
      verifiedOfficial: true,
    },
    discovery: {
      enabled: true,
      offline: false,
      activeSource: 'official',
      effectiveSource: 'official',
      sourceName: 'Official project release source',
      sourceUrl: 'https://virgile953.github.io/rackonte/release-catalog.json',
      serverChannel: 'stable',
      agentChannel: 'stable',
      lastAttemptAt: now - 60_000,
      lastSuccessAt: now - 12 * 60_000,
      lastError: null,
      nextCheckAt: now + 360 * 60_000,
      demoMode: false,
      stale: false,
      officialDistributionIdentity: 'rackonte-official',
      trustedCatalogKeyConfigured: true,
    },
    serverUpdate,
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
      rows,
    },
    cache: {
      directory: 'artifact-cache',
      readyArtifacts: 1,
      failedArtifacts: 0,
      totalBytes: 42 * 1024 * 1024,
      pinnedArtifacts: 0,
      retention: 3,
    },
    releases: [serverRelease, agentRelease],
  }
}

function settingsDto() {
  return {
    enabled: true,
    offline: false,
    activeSource: 'official',
    sourceName: 'Official project release source',
    sourceUrl: null,
    serverChannel: 'stable',
    agentChannel: 'stable',
    automaticChecks: true,
    checkIntervalMinutes: 360,
    automaticDownload: false,
    cacheRetention: 3,
    version: 1,
    lastAttemptAt: now - 60_000,
    lastSuccessAt: now - 12 * 60_000,
    lastError: null,
    nextCheckAt: now + 360 * 60_000,
    updatedAt: now,
    effectiveSource: 'official',
    officialSourceAvailable: true,
    trustedCatalogKeyConfigured: true,
    environmentOverrides: [],
    demoMode: false,
    automaticServerReplacementSupported: false,
    automaticAgentInstallDisabledByDefault: true,
    officialDistributionIdentity: 'rackonte-official',
    officialCatalogUrl: 'https://virgile953.github.io/rackonte/release-catalog.json',
    trustedCatalogKeyIds: ['ed25519:test'],
    discoveryStale: false,
  }
}

interface MockState {
  overview: ReturnType<typeof makeOverview>
  preferences: { skippedReleases: string[]; reminders: Record<string, number> }
  serverStatus: Record<string, unknown>
  serverPrepareError?: string
  requests: Array<{ method: string; path: string; body: unknown }>
  restartingOverview?: boolean
}

async function mockSoftwareUpdatesApi(page: Page, state: MockState) {
  await page.route(/\/api\/v1\/software-updates\//, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/v1/software-updates', '')
    const method = request.method()
    let body: unknown
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        body = request.postDataJSON()
      } catch {
        body = undefined
      }
    }
    state.requests.push({ method, path, body })
    const json = (data: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) })
    if (path === '/overview' && method === 'GET') {
      if (state.restartingOverview)
        return json({ error: { code: 'unavailable', message: 'Server restarting' } }, 503)
      return json(state.overview)
    }
    if (path === '/settings' && method === 'GET') return json(settingsDto())
    if (path === '/releases' && method === 'GET') return json(state.overview.releases)
    if (path === '/preferences' && method === 'GET') return json(state.preferences)
    if (path === '/preferences' && method === 'PATCH') {
      const patch = body as Record<string, unknown>
      if (
        typeof patch.skipRelease === 'string' &&
        !state.preferences.skippedReleases.includes(patch.skipRelease)
      )
        state.preferences.skippedReleases.push(patch.skipRelease)
      if (typeof patch.clearSkip === 'string')
        state.preferences.skippedReleases = state.preferences.skippedReleases.filter(
          (item) => item !== patch.clearSkip,
        )
      if (typeof patch.remindRelease === 'string') {
        const until = patch.snooze === 'week' ? Date.now() + 7 * 86400_000 : Date.now() + 86400_000
        state.preferences.reminders[patch.remindRelease] = until
      }
      return json(state.preferences)
    }
    if (path === '/check' && method === 'POST')
      return json({
        result: { releases: state.overview.releases.length },
        overview: state.overview,
      })
    if (path === '/server' && method === 'GET') return json(state.serverStatus)
    if (path === '/server/prepare' && method === 'POST') {
      if (state.serverPrepareError)
        return json({ error: { code: 'prepare_rejected', message: state.serverPrepareError } }, 409)
      const plan = {
        id: '11111111-1111-4111-8111-111111111111',
        createdAt: Date.now(),
        expiresAt: Date.now() + 30 * 60_000,
        from: '0.2.0',
        target: '0.2.1',
        digest: planDigest,
        migration: '0012_provisioning_keys',
        releaseId: 'server-0.2.1-release',
        channel: 'stable',
        architecture: 'amd64',
        downloadSize: 42 * 1024 * 1024,
        checks: [
          'trusted-release-metadata',
          'compatible-architecture',
          'compatible-database-schema',
          'sufficient-disk-space',
          'no-conflicting-operations',
          'coordinator-available',
        ],
        backupRequired: true,
        expectedInterruption: 'Brief restart',
        rollback: 'Compatible rollback is attempted automatically.',
      }
      state.serverStatus = { ...state.serverStatus, plan }
      return json({ plan }, 202)
    }
    if (path === '/server' && method === 'POST') {
      const order = body as { action: string; target: string; at: number }
      if (order.action === 'install') {
        const entry = {
          id: '11111111-1111-4111-8111-111111111111',
          stage: 'scheduled',
          target: order.target,
          previous: '0.2.0',
          at: order.at,
          updated: Date.now(),
          actor: 'admin',
        }
        state.serverStatus = { ...state.serverStatus, history: [entry] }
      } else {
        state.serverStatus = {
          ...state.serverStatus,
          history: [
            {
              ...(state.serverStatus.history as Array<Record<string, unknown>>)[0],
              stage: 'cancelled',
            },
          ],
        }
      }
      return json({ accepted: true }, 202)
    }
    if (path === '/releases/agent/0.7.0/download' && method === 'POST') {
      const payload = body as { architectures: string[]; confirm: boolean }
      const release = state.overview.releases.find(
        (item) => item.component === 'agent' && item.version === '0.7.0',
      )!
      for (const architecture of payload.architectures as Array<'amd64' | 'arm64'>) {
        const target = release.artifacts.find((item) => item.architecture === architecture)
        if (target) {
          target.status = 'ready'
          target.error = null
          target.bytesDownloaded = target.sizeBytes
          target.percent = 100
          target.filePresent = true
          target.cacheFilePath = `agent/0.7.0/linux-${architecture}/artifact`
        }
        for (const row of state.overview.agents.rows) {
          if (row.architecture === architecture) row.artifactDownloadStatus = 'ready'
        }
      }
      state.overview.cache.readyArtifacts = release.artifacts.filter(
        (item) => item.status === 'ready',
      ).length
      state.overview.cache.failedArtifacts = release.artifacts.filter(
        (item) => item.status === 'failed',
      ).length
      return json(
        {
          component: 'agent',
          version: '0.7.0',
          message:
            'Downloading this release will not update any machines. Verified artifacts become available for later deployment.',
          downloads: release.artifacts,
        },
        202,
      )
    }
    if (path.endsWith('/agent-updates/apply') && method === 'POST') {
      return json(
        { error: { code: 'unexpected', message: 'Deployment must not be triggered by download' } },
        500,
      )
    }
    return json(
      { error: { code: 'not_found', message: `Unhandled mock route ${method} ${path}` } },
      404,
    )
  })
}

async function openUpdatesTab(
  page: Page,
  tab: 'Overview' | 'Server' | 'Agents' | 'Releases & cache' | 'Update settings',
) {
  await page.goto('/settings/software-updates')
  await expect(page.getByRole('heading', { name: 'Software updates' })).toBeVisible()
  await page.getByRole('tab', { name: tab }).click()
}

test('navbar popover shows distinct releases and release review downloads without deployment', async ({
  page,
}) => {
  const state: MockState = {
    overview: makeOverview(),
    preferences: { skippedReleases: [], reminders: {} },
    serverStatus: {
      mode: 'native',
      plan: null,
      history: [],
      blocker: null,
      coordinator: {
        configured: true,
        mode: 'dashboard-approved',
        dashboardApproved: true,
        catalogConfigured: true,
      },
    },
    requests: [],
  }
  await mockSoftwareUpdatesApi(page, state)
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/')
  await page.getByRole('heading', { name: 'Infrastructure overview' }).waitFor()
  const trigger = page.getByRole('button', { name: /2 actionable release updates/i })
  await expect(trigger).toBeVisible()
  await trigger.click()
  const popover = page.getByRole('dialog', { name: 'Software updates' })
  await expect(popover.getByText('Rackonte Server')).toBeVisible()
  await expect(popover.getByText('0.2.0 → 0.2.1')).toBeVisible()
  await expect(popover.getByText('Rackonte Agent 0.7.0')).toBeVisible()
  await expect(popover.getByText('2 machines affected')).toBeVisible()
  await expect(popover.getByText(/Last checked/)).toBeVisible()
  await page.screenshot({
    path: `${screenshotDir}/navbar-popover-desktop-1280x720.png`,
    fullPage: true,
  })
  await popover.getByRole('button', { name: 'Remind later' }).first().click()
  await expect.poll(() => state.preferences.reminders['server:0.2.1']).toBeGreaterThan(Date.now())
  await expect(page.getByRole('button', { name: /1 actionable release update/i })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({
    path: `${screenshotDir}/navbar-popover-mobile-390x844.png`,
    fullPage: true,
  })
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 1280, height: 720 })
  await openUpdatesTab(page, 'Releases & cache')
  const row = page.locator('tbody tr').filter({ hasText: '0.7.0' }).first()
  await row.getByRole('button', { name: 'Inspect' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText(/Agent release acquisition/)).toBeVisible()
  await expect(dialog.getByText('Faster collection and reliable reconnect handling.')).toBeVisible()
  await expect(dialog.getByText('Verified artifact caching.')).toBeVisible()
  await expect(dialog.getByRole('link', { name: 'Release notes' })).toHaveAttribute(
    'href',
    'https://github.com/virgile953/rackonte/releases',
  )
  expect(
    await page.evaluate(() => (window as unknown as { __phase8c_xss?: boolean }).__phase8c_xss),
  ).toBeUndefined()
  await expect(
    dialog.getByText(/Downloading this release will not update any machines/),
  ).toBeVisible()
  await expect(
    dialog.getByRole('button', { name: /Download selected architectures/ }),
  ).toBeVisible()
  await dialog.getByRole('button', { name: /Download selected architectures/ }).click()
  const confirmPanel = dialog.getByRole('alertdialog', { name: 'Confirm release download' })
  await expect(
    confirmPanel.getByText('Downloading this release will not update any machines.'),
  ).toBeVisible()
  await expect(confirmPanel.getByText(/82\.0 MiB/)).toBeVisible()
  await page.screenshot({
    path: `${screenshotDir}/agent-release-review-download-confirmation-1280x720.png`,
    fullPage: true,
  })
  await confirmPanel.getByRole('button', { name: 'Confirm download' }).click()
  await expect
    .poll(() => state.requests.some((item) => item.path === '/releases/agent/0.7.0/download'))
    .toBe(true)
  const downloadRequest = state.requests.find(
    (item) => item.path === '/releases/agent/0.7.0/download',
  )
  expect(downloadRequest?.body).toEqual({ architectures: ['amd64', 'arm64'], confirm: true })
  await expect(
    page.getByText(/Downloading this release will not update any machines/).first(),
  ).toBeVisible()
  await expect(
    dialog.getByText('2 of 2 artifacts downloaded and digest verified', { exact: false }),
  ).toBeVisible({ timeout: 10_000 })
  await expect
    .poll(() => state.overview.agents.rows.every((row) => row.artifactDownloadStatus === 'ready'))
    .toBe(true)
  expect(state.requests.some((item) => item.path.includes('agent-updates/apply'))).toBe(false)
  await page.screenshot({
    path: `${screenshotDir}/agent-release-ready-to-deploy-1280x720.png`,
    fullPage: true,
  })
  await dialog.getByRole('button', { name: 'Skip this version' }).click()
  await expect.poll(() => state.preferences.skippedReleases).toContain('agent:0.7.0')
  await expect(dialog.getByText(/This release is skipped for your user account/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Clear skip' }).click()
  await expect.poll(() => state.preferences.skippedReleases).toEqual([])
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({
    path: `${screenshotDir}/agent-release-review-mobile-390x844.png`,
    fullPage: true,
  })
})

test('partial per-architecture download failure is displayed and separate from deployment', async ({
  page,
}) => {
  const state: MockState = {
    overview: makeOverview({ agentStatus: { amd64: 'available', arm64: 'available' } }),
    preferences: { skippedReleases: [], reminders: {} },
    serverStatus: { mode: 'native', plan: null, history: [], blocker: null },
    requests: [],
  }
  await mockSoftwareUpdatesApi(page, state)
  await page.route(
    /\/api\/v1\/software-updates\/releases\/agent\/0\.7\.0\/download/,
    async (route) => {
      state.requests.push({
        method: route.request().method(),
        path: '/releases/agent/0.7.0/download',
        body: route.request().postDataJSON(),
      })
      const release = state.overview.releases.find(
        (item) => item.component === 'agent' && item.version === '0.7.0',
      )!
      const amd = release.artifacts.find((item) => item.architecture === 'amd64')!
      amd.status = 'ready'
      amd.bytesDownloaded = amd.sizeBytes
      amd.percent = 100
      amd.filePresent = true
      const arm = release.artifacts.find((item) => item.architecture === 'arm64')!
      arm.status = 'failed'
      arm.error = 'checksum mismatch: artifact verification failed'
      arm.attempts = 1
      state.overview.cache.readyArtifacts = 1
      state.overview.cache.failedArtifacts = 1
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          component: 'agent',
          version: '0.7.0',
          message: 'Downloading this release will not update any machines.',
          downloads: release.artifacts,
        }),
      })
    },
  )
  await page.setViewportSize({ width: 1280, height: 720 })
  await openUpdatesTab(page, 'Releases & cache')
  await page
    .locator('tbody tr')
    .filter({ hasText: '0.7.0' })
    .first()
    .getByRole('button', { name: 'Inspect' })
    .click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /Download selected architectures/ }).click()
  await dialog
    .getByRole('alertdialog', { name: 'Confirm release download' })
    .getByRole('button', { name: 'Confirm download' })
    .click()
  await expect(dialog.getByText(/1 failed/).first()).toBeVisible()
  await expect(dialog.getByRole('alert')).toContainText('checksum mismatch')
  await expect(dialog.getByText('Ready', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Retry' })).toBeVisible()
  expect(state.requests.some((item) => item.path.includes('agent-updates/apply'))).toBe(false)
  await page.screenshot({
    path: `${screenshotDir}/agent-release-partial-architecture-failure-1280x720.png`,
    fullPage: true,
  })
})

test('native server preparation review confirmation and schedule use real preflight plan', async ({
  page,
}) => {
  const state: MockState = {
    overview: makeOverview(),
    preferences: { skippedReleases: [], reminders: {} },
    serverStatus: {
      mode: 'native',
      plan: null,
      history: [],
      blocker: null,
      coordinator: {
        configured: true,
        mode: 'dashboard-approved',
        dashboardApproved: true,
        catalogConfigured: true,
      },
    },
    requests: [],
  }
  await mockSoftwareUpdatesApi(page, state)
  await page.setViewportSize({ width: 1280, height: 720 })
  await openUpdatesTab(page, 'Server')
  await expect(page.getByText('Native update coordinator · native')).toBeVisible()
  await expect(page.getByText(/Coordinator-managed staging is enabled/)).toBeVisible()
  await page.getByRole('button', { name: 'Prepare trusted release' }).click()
  await expect(page.getByRole('button', { name: 'Review approved update' })).toBeVisible()
  expect(state.requests.some((item) => item.path === '/server/prepare')).toBe(true)
  await page.getByRole('button', { name: 'Review approved update' }).click()
  await expect(page.getByText('Rackonte Server 0.2.0 → 0.2.1')).toBeVisible()
  await expect(page.getByText(/download size 42\.0 MiB/i)).toBeVisible()
  await expect(page.getByText('Trusted signed release metadata verified')).toBeVisible()
  await expect(page.getByText('Compatible database schema')).toBeVisible()
  await expect(
    page.getByText('A verified database backup will be created before installation.'),
  ).toBeVisible()
  await expect(page.getByText(/SHA-256/)).toBeVisible()
  await page.screenshot({
    path: `${screenshotDir}/server-installation-review-desktop-1280x720.png`,
    fullPage: true,
  })
  await page.getByRole('button', { name: 'Update now' }).click()
  await expect
    .poll(() => state.requests.some((item) => item.path === '/server' && item.method === 'POST'))
    .toBe(true)
  const installRequest = state.requests.find(
    (item) => item.path === '/server' && item.method === 'POST',
  )
  expect(installRequest?.body).toMatchObject({
    action: 'install',
    confirmed: true,
    target: '0.2.1',
    digest: planDigest,
  })
  await expect(page.getByText(/Updates are scheduled\. The server remains available/)).toBeVisible()
  await page.getByRole('button', { name: 'Cancel scheduled update' }).click()
  await expect(page.getByText('Scheduled update cancelled.')).toBeVisible()

  // Scheduling stores an absolute future timestamp, displayed in local timezone context.
  const scheduleState: MockState = {
    overview: makeOverview(),
    preferences: { skippedReleases: [], reminders: {} },
    serverStatus: {
      mode: 'native',
      plan: {
        from: '0.2.0',
        target: '0.2.1',
        digest: planDigest,
        migration: '0012_provisioning_keys',
        planId: 'plan-expiring',
        expiresAt: Date.now() + 600_000,
        checks: ['trusted-release-metadata'],
        downloadSize: 1024,
      },
      history: [],
      coordinator: {
        configured: true,
        mode: 'dashboard-approved',
        dashboardApproved: true,
        catalogConfigured: true,
      },
    },
    requests: [],
  }
  await page.unroute(/\/api\/v1\/software-updates\//)
  await mockSoftwareUpdatesApi(page, scheduleState)
  await page.reload()
  await page.getByRole('tab', { name: 'Server' }).click()
  await page.getByRole('button', { name: 'Review approved update' }).click()
  const future = new Date(Date.now() + 25 * 60_000)
  const local = new Date(future.getTime() - future.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16)
  await page.locator('#server-start').fill(local)
  await page.getByRole('button', { name: 'Confirm schedule' }).click()
  await expect
    .poll(() =>
      scheduleState.requests.some((item) => item.path === '/server' && item.method === 'POST'),
    )
    .toBe(true)
  const scheduleBody = scheduleState.requests.find(
    (item) => item.path === '/server' && item.method === 'POST',
  )?.body as { at: number }
  expect(scheduleBody.at).toBe(new Date(local).getTime())
})

test('expired installation plan rejection is actionable and does not claim success', async ({
  page,
}) => {
  const state: MockState = {
    overview: makeOverview(),
    preferences: { skippedReleases: [], reminders: {} },
    serverStatus: {
      mode: 'native',
      plan: null,
      history: [],
      blocker: null,
      coordinator: {
        configured: true,
        mode: 'dashboard-approved',
        dashboardApproved: true,
        catalogConfigured: true,
      },
    },
    serverPrepareError:
      'The prepared installation plan expired. Prepare and review a fresh plan before installing.',
    requests: [],
  }
  await mockSoftwareUpdatesApi(page, state)
  await openUpdatesTab(page, 'Server')
  await page.getByRole('button', { name: 'Prepare trusted release' }).click()
  await expect(page.getByText(/installation plan expired/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Prepare trusted release' })).toBeEnabled()
  expect(state.requests.some((item) => item.path === '/server' && item.method === 'POST')).toBe(
    false,
  )
})

test('expected restart reconnects and verifies installed version after completion', async ({
  page,
}) => {
  const pendingId = '22222222-2222-4222-8222-222222222222'
  const restartState: MockState = {
    overview: makeOverview(),
    preferences: { skippedReleases: [], reminders: {} },
    serverStatus: { mode: 'native', plan: null, history: [], blocker: null },
    requests: [],
  }
  await mockSoftwareUpdatesApi(page, restartState)
  await page.goto('/')
  await page.evaluate((id) => sessionStorage.setItem('rackonte-server-request', id), pendingId)
  restartState.restartingOverview = true
  await page.goto('/settings/software-updates')
  await expect(
    page.getByText(/Reconnecting to Rackonte while the server update restarts/),
  ).toBeVisible()
  await expect(
    page.getByRole('img', {
      name: 'Racky is waiting for Rackonte to return after a server update',
    }),
  ).toBeVisible()
  await page.screenshot({
    path: `${screenshotDir}/server-expected-restart-reconnecting-1280x720.png`,
    fullPage: true,
  })
  restartState.restartingOverview = false
  restartState.overview = makeOverview({ installedVersion: '0.2.1' })
  restartState.overview.cache.readyArtifacts = 1
  restartState.serverStatus = {
    mode: 'native',
    plan: null,
    history: [
      {
        id: pendingId,
        stage: 'completed',
        target: '0.2.1',
        previous: '0.2.0',
        at: Date.now(),
        updated: Date.now(),
        actor: 'admin',
      },
    ],
    coordinator: {
      configured: true,
      mode: 'dashboard-approved',
      dashboardApproved: true,
      catalogConfigured: true,
    },
  }
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect
    .poll(
      async () => {
        try {
          return await page.evaluate(() => sessionStorage.getItem('rackonte-server-request'))
        } catch {
          // The retry reloads the page; the execution context can be destroyed mid-poll.
          return 'navigating'
        }
      },
      { timeout: 15_000 },
    )
    .toBeNull()
  await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('0.2.1').first()).toBeVisible()
  await page.getByRole('tab', { name: 'Server' }).click()
  await expect(page.getByText('Update completed and all health checks passed.')).toBeVisible()
})

test('failed, recovered and missing coordinator states are clearly distinguished', async ({
  page,
}) => {
  const base = () => ({
    overview: makeOverview(),
    preferences: { skippedReleases: [], reminders: {} },
    requests: [],
  })
  // Failed upgrade
  const failed: MockState = {
    ...base(),
    serverStatus: {
      mode: 'native',
      plan: null,
      history: [
        {
          id: '33333333-3333-4333-8333-333333333333',
          stage: 'failed',
          target: '0.2.1',
          previous: '0.2.0',
          at: Date.now(),
          updated: Date.now(),
          actor: 'admin',
        },
      ],
      coordinator: {
        configured: true,
        mode: 'dashboard-approved',
        dashboardApproved: true,
        catalogConfigured: true,
      },
    },
  }
  await mockSoftwareUpdatesApi(page, failed)
  await openUpdatesTab(page, 'Server')
  await expect(
    page.getByText('Update failed before activation. The previous release remains installed.'),
  ).toBeVisible()
  await page.screenshot({
    path: `${screenshotDir}/server-update-failed-1280x720.png`,
    fullPage: true,
  })
  await page.unroute(/\/api\/v1\/software-updates\//)

  // Recovered upgrade is explicitly not success
  const recovered: MockState = {
    ...base(),
    serverStatus: {
      mode: 'native',
      plan: null,
      history: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          stage: 'recovered',
          target: '0.2.1',
          previous: '0.2.0',
          at: Date.now(),
          updated: Date.now(),
          actor: 'admin',
        },
      ],
      coordinator: {
        configured: true,
        mode: 'dashboard-approved',
        dashboardApproved: true,
        catalogConfigured: true,
      },
    },
  }
  await mockSoftwareUpdatesApi(page, recovered)
  await page.reload()
  await page.getByRole('tab', { name: 'Server' }).click()
  await expect(
    page.getByText(
      'Update failed and the previous release was recovered. This was not a successful update.',
    ),
  ).toBeVisible()
  await page.screenshot({
    path: `${screenshotDir}/server-update-recovered-1280x720.png`,
    fullPage: true,
  })
  await page.unroute(/\/api\/v1\/software-updates\//)

  // Missing coordinator
  const unreachable: MockState = {
    ...base(),
    serverStatus: { mode: 'unreachable', history: [] },
  }
  await mockSoftwareUpdatesApi(page, unreachable)
  await page.reload()
  await page.getByRole('tab', { name: 'Server' }).click()
  await expect(
    page.getByText(
      'Coordinator unreachable. Check the rackonte-updater service and socket permissions.',
    ),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Prepare trusted release' })).toHaveCount(0)
  await page.screenshot({
    path: `${screenshotDir}/server-coordinator-missing-1280x720.png`,
    fullPage: true,
  })
  await page.unroute(/\/api\/v1\/software-updates\//)

  // Unsupported deployment method
  const unsupported: MockState = {
    ...base(),
    overview: makeOverview({ method: 'unknown' }),
    serverStatus: { mode: 'manual', history: [] },
  }
  await mockSoftwareUpdatesApi(page, unsupported)
  await page.reload()
  await page.getByRole('tab', { name: 'Server' }).click()
  await expect(page.getByText(/Installation method is unknown/)).toBeVisible()
  await expect(
    page.getByText('Production upgrade actions are not presented as available.'),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: /Update now|Schedule update|Prepare trusted release/ }),
  ).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({
    path: `${screenshotDir}/server-unsupported-method-mobile-390x844.png`,
    fullPage: true,
  })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
})
