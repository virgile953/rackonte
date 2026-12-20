import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { openDashboard } from './helpers'

const screenshotDir = '/tmp/opencode/phase8-screenshots'
const DATABASE_PATH = '/tmp/monitoring-playwright/monitoring.sqlite'
const fixturePath = '/tmp/monitoring-playwright/mock-release.json'
const repoRoot = process.cwd()
const serverVersion = (
  JSON.parse(readFileSync(path.join(repoRoot, 'version.json'), 'utf8')) as { server: string }
).server
const [serverMajor, serverMinor, serverPatch] = serverVersion.split('.').map(Number)
const fixtureServerVersion = `${serverMajor}.${serverMinor}.${(serverPatch ?? 0) + 1}`
const staticDir = path.join(repoRoot, 'apps/web/dist')

test.describe.configure({ mode: 'serial' })

function fixture(): { catalogUrl: string; publicKey: string } {
  return JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    catalogUrl: string
    publicKey: string
  }
}

async function openSoftwareUpdates(page: Page) {
  await openDashboard(page)
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Software updates', exact: true })
    .click()
  await expect(page).toHaveURL(/\/settings\/software-updates$/)
  await expect(page.getByRole('button', { name: 'Check for updates' })).toHaveCount(1)
  await expect(page).toHaveTitle('Software updates · Rackonte')
  await expect(page.getByRole('heading', { name: 'Software updates' })).toBeVisible()
}

async function overview(page: Page) {
  const response = await page.request.get('/api/v1/software-updates/overview')
  expect(response.ok()).toBeTruthy()
  return (await response.json()) as {
    serverUpdate: {
      installedVersion: string
      availableVersion: string | null
      state: string
      installationMethod: string
      databaseMigration: string
    }
    discovery: {
      offline: boolean
      effectiveSource: string
      lastSuccessAt: number | null
      lastError: string | null
    }
    agents: {
      rows: Array<{
        machineId: string
        displayName: string
        updateState: string
        deploymentEligible: boolean
        availableVersion: string | null
        artifactDownloadStatus: string | null
        eligibilityReasons: string[]
      }>
      updateAvailable: number
      upToDate: number
    }
    cache: { readyArtifacts: number; failedArtifacts: number }
    releases: Array<{
      component: string
      version: string
      channel: string
      artifacts: Array<{
        id: string
        artifactName: string
        architecture: string
        status: string
        error: string | null
      }>
    }>
  }
}

async function saveUpdateSettings(page: Page, mutate: () => Promise<void>) {
  await page.getByRole('tab', { name: 'Update settings' }).click()
  await mutate()
  await page.getByRole('button', { name: 'Save update settings' }).click()
  await expect(page.getByText('Update settings saved').first()).toBeVisible()
}

async function inspectAndDownload(
  page: Page,
  releaseVersion: string,
  artifactName: string,
  expectedStatus: 'ready' | 'failed',
) {
  await page.getByRole('tab', { name: 'Releases & cache' }).click()
  const row = page.locator('tbody tr').filter({ hasText: releaseVersion }).first()
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Inspect' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText(releaseVersion, { exact: false }).first()).toBeVisible()
  const card = dialog
    .getByText(artifactName, { exact: true })
    .locator("xpath=ancestor::div[contains(@class,'p-2.5')]")
  await expect(card).toBeVisible()
  if (expectedStatus === 'ready') {
    await expect(card.getByRole('button', { name: 'Download' })).toBeVisible()
  }
  await card.getByRole('button', { name: 'Download' }).click()
  await expect(page.getByText('Download queued').first()).toBeVisible()
  if (expectedStatus === 'ready') {
    await expect(card.getByText('Ready', { exact: true })).toBeVisible({ timeout: 15_000 })
    await card.getByRole('button', { name: 'Verify' }).click()
    await expect(page.getByText('Artifact checksum and size verified').first()).toBeVisible()
    await card.getByRole('button', { name: 'Pin' }).click()
    await expect(page.getByText('Artifact pinned').first()).toBeVisible()
    await expect(card.getByRole('button', { name: 'Unpin' })).toBeVisible()
    await card.getByRole('button', { name: 'Unpin' }).click()
    await expect(page.getByText('Artifact unpinned').first()).toBeVisible()
  } else {
    await expect(card.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 15_000 })
    await expect(card.getByRole('alert')).toBeVisible()
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
}

test('discover signed releases, inspect notes, download verify, configure channels and offline mode', async ({
  page,
}) => {
  const mock = fixture()
  await openSoftwareUpdates(page)
  await expect(page.getByText('Installed server').first()).toBeVisible()
  const initial = await overview(page)
  expect(initial.serverUpdate.installedVersion).toBe(serverVersion)
  expect(initial.serverUpdate.installationMethod).toBe('docker-compose')
  await page.screenshot({
    path: `${screenshotDir}/updates-overview-initial-1280x720.png`,
    fullPage: true,
  })

  await saveUpdateSettings(page, async () => {
    await page.locator('#updates-active-source').click()
    await page.getByRole('option', { name: 'Configured signed HTTP catalog' }).click()
    await page.locator('#updates-source-url').fill(mock.catalogUrl)
    await page.locator('#updates-source-name').fill('E2E signed release source')
  })
  await expect.poll(async () => (await overview(page)).discovery.effectiveSource).toBe('http')

  await page.getByRole('tab', { name: 'Overview' }).click()
  await page.getByRole('button', { name: 'Check for updates' }).first().click()
  await expect(page.getByText('Update check completed (4 releases)').first()).toBeVisible()
  await expect
    .poll(async () => (await overview(page)).serverUpdate.availableVersion)
    .toBe(fixtureServerVersion)
  const discovered = await overview(page)
  expect(discovered.serverUpdate.state).toBe('update_available')
  expect(discovered.releases.length).toBeGreaterThanOrEqual(4)
  await expect(page.getByText(fixtureServerVersion, { exact: true }).first()).toBeVisible()
  await page.screenshot({
    path: `${screenshotDir}/updates-overview-update-available-1280x720.png`,
    fullPage: true,
  })

  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    for (const [width, height] of [
      [1920, 1080],
      [1440, 900],
      [1280, 720],
      [768, 1024],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height })
      await page.screenshot({
        path: `${screenshotDir}/rackonte-${width}-${colorScheme}.png`,
        fullPage: true,
      })
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true)
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 })
  // Server tab renders release notes and Docker Compose upgrade instructions.
  await page.getByRole('tab', { name: 'Server' }).click()
  await expect(page.getByText('Docker Compose upgrade procedure')).toBeVisible()
  await expect(
    page.getByText(`Server ${fixtureServerVersion} improves release verification`),
  ).toBeVisible()
  await expect(page.getByText('Backup recommended before upgrading')).toBeVisible()
  await expect(page.getByText('0012_provisioning_keys').first()).toBeVisible()
  const commands = await page.locator('pre').first().textContent()
  expect(commands).toContain(`MONITORING_VERSION="${fixtureServerVersion}"`)
  expect(commands).toContain('docker compose pull')
  await page.screenshot({
    path: `${screenshotDir}/updates-server-docker-1280x720.png`,
    fullPage: true,
  })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.screenshot({
    path: `${screenshotDir}/updates-server-docker-dark-1280x720.png`,
    fullPage: true,
  })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({
    path: `${screenshotDir}/updates-server-narrow-390x844.png`,
    fullPage: true,
  })
  await page.setViewportSize({ width: 1280, height: 720 })

  // Download and verify valid signed artifacts (rollback baseline and target).
  await inspectAndDownload(page, '0.6.3', 'monitoring-agent-0.6.3-linux-amd64', 'ready')
  await inspectAndDownload(page, '0.7.0', 'monitoring-agent-0.7.0-linux-amd64', 'ready')

  // Beta opt-in exposes the beta release; its tampered artifact fails verification.
  await saveUpdateSettings(page, async () => {
    await page.locator('#updates-agent-channel').click()
    await page.getByRole('option', { name: 'Beta (explicit opt-in)' }).click()
  })
  await expect
    .poll(async () => (await overview(page)).cache.readyArtifacts)
    .toBeGreaterThanOrEqual(2)
  await page.getByRole('tab', { name: 'Overview' }).click()
  await page.getByRole('button', { name: 'Check for updates' }).first().click()
  await expect
    .poll(async () => {
      const data = await overview(page)
      return data.releases.find((item) => item.version === '0.8.0-beta.1')
    })
    .toBeTruthy()
  await page.getByRole('tab', { name: 'Releases & cache' }).click()
  const betaRow = page.locator('tbody tr').filter({ hasText: '0.8.0-beta.1' }).first()
  await expect(betaRow).toBeVisible()
  await betaRow.getByRole('button', { name: 'Inspect' }).click()
  const dialog = page.getByRole('dialog')
  const betaCard = dialog
    .getByText('monitoring-agent-0.8.0-beta.1-linux-amd64', { exact: true })
    .locator("xpath=ancestor::div[contains(@class,'p-2.5')]")
  await expect(betaCard).toBeVisible()
  await betaCard.getByRole('button', { name: 'Download' }).click()
  await expect(page.getByText('Download queued').first()).toBeVisible()
  await expect(betaCard.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 15_000 })
  await expect(betaCard.getByRole('alert')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  const failedOverview = await overview(page)
  expect(failedOverview.cache.failedArtifacts).toBeGreaterThanOrEqual(1)

  // Restore stable channel and exercise offline mode.
  await saveUpdateSettings(page, async () => {
    await page.locator('#updates-agent-channel').click()
    await page
      .getByRole('option', { name: 'Stable (stable and legacy semantics preserved)' })
      .click()
  })
  await saveUpdateSettings(page, async () => {
    await page.locator('#updates-offline').click()
  })
  await page.getByRole('tab', { name: 'Overview' }).click()
  await expect(page.getByText('Offline mode is active')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Check for updates' }).first()).toBeDisabled()
  const offline = await overview(page)
  expect(offline.discovery.offline).toBe(true)
  await saveUpdateSettings(page, async () => {
    await page.locator('#updates-offline').click()
  })
  expect((await overview(page)).discovery.offline).toBe(false)
})

test('filter eligible agents, preview and start a canary rollout through existing deployment workflow', async ({
  page,
}) => {
  await openSoftwareUpdates(page)
  await page.getByRole('tab', { name: 'Agents' }).click()
  await expect(page.getByText('Agent compatibility and rollout preparation')).toBeVisible()

  // Filter by update state and eligibility.
  await page.getByLabel('Update state').click()
  await page.getByRole('option', { name: 'Update available' }).click()
  await expect(page.locator('tbody tr').first()).toBeVisible()
  await page.getByLabel('Eligibility').click()
  await page.getByRole('option', { name: 'eligible', exact: true }).click()
  const table = page.locator('table').first()
  await expect(table.locator('tbody tr')).toHaveCount(1)
  await expect(table.locator('tbody tr')).toContainText('SIM-OCI-Free')
  await expect(table.locator('tbody tr')).toContainText('Eligible')
  await page.getByRole('button', { name: 'Machine' }).click()
  await page.screenshot({
    path: `${screenshotDir}/updates-agents-filtered-1280x720.png`,
    fullPage: true,
  })

  await page.getByRole('checkbox', { name: 'Select SIM-OCI-Free' }).check()
  await page.getByRole('button', { name: 'Preview update for 1 selected' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('Update preview — agent 0.7.0')).toBeVisible()
  await expect(dialog.getByText('SIM-OCI-Free').first()).toBeVisible()
  await expect(dialog.getByText('0.6.3 → 0.7.0').first()).toBeVisible()
  await expect(dialog.getByText('0.6.3 amd64')).toBeVisible()
  await expect(dialog.getByText('Ready', { exact: true }).first()).toBeVisible()
  await dialog.locator('#rollout-name').fill('E2E canary rollout')
  await dialog.getByRole('button', { name: 'Start canary rollout' }).click()
  await expect(
    page.getByText('Canary rollout created through the existing deployment workflow').first(),
  ).toBeVisible()
  await expect(dialog).toBeHidden()

  const rolloutsResponse = await page.request.get('/api/v1/rollouts')
  expect(rolloutsResponse.ok()).toBeTruthy()
  const rollouts = (await rolloutsResponse.json()) as Array<{
    id: string
    name: string
    status: string
  }>
  const rollout = rollouts.find((item) => item.name === 'E2E canary rollout')
  expect(rollout).toBeTruthy()
  expect(rollout?.status).toBe('running')

  // Existing agent deployment rollout view remains responsible for operational progress.
  await page.goto('/agent-versions')
  await page.getByRole('tab', { name: 'Rollouts' }).click()
  await expect(page.getByText('E2E canary rollout').first()).toBeVisible()
  await expect(page.getByText('running', { exact: true }).first()).toBeVisible()
})

test('viewer has read-only software update access and fresh-session boundary is enforced', async ({
  browser,
  baseURL,
}) => {
  const viewerContext = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  })
  const viewer = await viewerContext.newPage()
  try {
    await viewer.goto('/login')
    await viewer.getByLabel('Email').fill('viewer@example.com')
    await viewer.getByLabel('Password').fill('correct-horse-battery')
    await viewer.getByRole('button', { name: 'Sign in' }).click()
    await expect(viewer).toHaveURL(/\/$/)
    await openSoftwareUpdates(viewer)
    await expect(viewer.getByText(serverVersion).first()).toBeVisible()
    await expect(viewer.getByRole('button', { name: 'Check for updates' }).first()).toBeDisabled()
    await viewer.getByRole('tab', { name: 'Agents' }).click()
    await expect(viewer.getByText('You have read-only access.', { exact: false })).toBeVisible()
    await viewer.getByRole('tab', { name: 'Update settings' }).click()
    await expect(viewer.getByText('You have read-only access to update settings')).toBeVisible()
    const current = await viewer.request.get('/api/v1/software-updates/settings')
    const settings = (await current.json()) as { version: number }
    const denied = await viewer.request.patch('/api/v1/software-updates/settings', {
      data: { expectedVersion: settings.version, offline: true },
    })
    expect(denied.status()).toBe(403)
  } finally {
    await viewerContext.close()
  }

  const staleContext = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  })
  const stale = await staleContext.newPage()
  try {
    await stale.goto('/login')
    await stale.getByLabel('Email').fill('stale-admin@example.com')
    await stale.getByLabel('Password').fill('correct-horse-battery')
    await stale.getByRole('button', { name: 'Sign in' }).click()
    await expect(stale).toHaveURL(/\/$/)
    const aged = spawnSync(
      'bun',
      [
        '-e',
        `import { Database } from 'bun:sqlite';
const db = new Database(process.env.DB_PATH);
const row = db.query("SELECT id FROM user WHERE email = ?").get(process.env.EMAIL);
if (!row) throw new Error("user missing");
db.query("UPDATE session SET createdAt = ?, updatedAt = ? WHERE userId = ?").run(Date.now() - 2 * 86_400_000, Date.now() - 2 * 86_400_000, row.id);
db.close();`,
      ],
      {
        env: { ...process.env, DB_PATH: DATABASE_PATH, EMAIL: 'stale-admin@example.com' },
        encoding: 'utf8',
      },
    )
    expect(aged.status).toBe(0)
    await stale.goto('/settings/software-updates')
    await stale.getByRole('tab', { name: 'Update settings' }).click()
    await stale.locator('#updates-offline').click()
    await stale.getByRole('button', { name: 'Save update settings' }).click()
    await expect(
      stale.getByRole('alert').filter({ hasText: 'Reauthentication required' }),
    ).toBeVisible()
    expect((await overview(stale)).discovery.offline).toBe(false)
  } finally {
    await staleContext.close()
  }
})

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function startIsolatedServer(extraEnv: Record<string, string>): Promise<{
  child: ReturnType<typeof spawn>
  baseUrl: string
  stop: () => Promise<void>
}> {
  const mock = fixture()
  const dir = mkdtempSync(path.join(tmpdir(), 'monitoring-update-e2e-'))
  const dataDir = path.join(dir, 'data')
  const backupsDir = path.join(dir, 'backups')
  const artifactsDir = path.join(dir, 'artifacts')
  const cacheDir = path.join(dir, 'cache')
  for (const item of [dataDir, backupsDir, artifactsDir, cacheDir])
    mkdirSync(item, { recursive: true })
  const appPort = await freePort()
  let agentPort = await freePort()
  while (agentPort === appPort) agentPort = await freePort()
  const appUrl = `http://127.0.0.1:${appPort}`
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? tmpdir(),
    NODE_ENV: 'development',
    APP_URL: appUrl,
    APP_PORT: String(appPort),
    APP_BIND_HOST: '127.0.0.1',
    AGENT_PUBLIC_URL: `http://127.0.0.1:${agentPort}`,
    AGENT_PORT: String(agentPort),
    AGENT_BIND_HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    DATABASE_PATH: path.join(dataDir, 'monitoring.sqlite'),
    BACKUP_DIR: backupsDir,
    AGENT_ARTIFACTS_DIR: artifactsDir,
    ARTIFACT_CACHE_DIR: cacheDir,
    STATIC_DIR: staticDir,
    BETTER_AUTH_SECRET: 'update-e2e-secret-value-at-least-32-characters',
    MACHINE_TOKEN_PEPPER: 'update-e2e-pepper-value-at-least-32-characters',
    ENCRYPTION_KEY: 'update-e2e-encryption-key-32-characters',
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'correct-horse-battery',
    RELEASE_CATALOG_PUBLIC_KEY: mock.publicKey,
    DASHBOARD_PUBLIC: 'true',
    TRUSTED_ORIGINS: appUrl,
    TRUSTED_PROXIES: '127.0.0.1,::1',
    SIMULATOR_ENABLED: 'false',
    LATENCY_ENABLED: 'false',
    SPEEDTEST_ENABLED: 'false',
    LOG_LEVEL: 'error',
    ...extraEnv,
  }
  const child = spawn('bun', ['apps/server/src/index.ts'], {
    cwd: repoRoot,
    env,
    stdio: 'pipe',
  })
  const deadline = Date.now() + 30_000
  let ready = false
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Isolated server exited before becoming ready')
    try {
      const response = await fetch(`${appUrl}/api/v1/health`)
      if (response.ok) {
        ready = true
        break
      }
    } catch {
      // Server still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  if (!ready) throw new Error('Isolated server readiness timeout')
  return {
    child,
    baseUrl: appUrl,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        await new Promise((resolve) => child.once('exit', resolve))
      }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('Dokploy and demonstration installations show appropriate guidance and synthetic restrictions', async ({
  browser,
}) => {
  const mock = fixture()
  const dokploy = await startIsolatedServer({
    INSTALLATION_METHOD: 'dokploy',
    DEPLOYMENT_ADMIN_URL: 'https://dokploy.example.test/apps/monitoring',
  })
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    await page.goto(`${dokploy.baseUrl}/login`)
    await page.getByLabel('Email').fill('admin@example.com')
    await page.getByLabel('Password').fill('correct-horse-battery')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page).toHaveURL(new RegExp(`^${dokploy.baseUrl}/$`))
    const settings = (await (
      await page.request.get(`${dokploy.baseUrl}/api/v1/software-updates/settings`)
    ).json()) as {
      version: number
    }
    const saved = await page.request.patch(`${dokploy.baseUrl}/api/v1/software-updates/settings`, {
      data: {
        expectedVersion: settings.version,
        activeSource: 'http',
        sourceUrl: mock.catalogUrl,
        sourceName: 'E2E dokploy source',
      },
    })
    expect(saved.ok()).toBeTruthy()
    const checked = await page.request.post(`${dokploy.baseUrl}/api/v1/software-updates/check`, {
      data: {},
    })
    expect(checked.ok()).toBeTruthy()
    await page.goto(`${dokploy.baseUrl}/settings/software-updates`)
    await page.getByRole('tab', { name: 'Server' }).click()
    await expect(page.getByText('Dokploy upgrade procedure')).toBeVisible()
    await expect(page.getByText(/Target image:/)).toBeVisible()
    const link = page.getByRole('link', { name: 'Open deployment administration' })
    await expect(link).toHaveAttribute('href', 'https://dokploy.example.test/apps/monitoring')
    await page.screenshot({
      path: `${screenshotDir}/updates-server-dokploy-1280x720.png`,
      fullPage: true,
    })
  } finally {
    await context.close()
    await dokploy.stop()
  }

  const demo = await startIsolatedServer({
    DEMO_MODE: 'true',
    OPERATING_MODE: 'monitoring',
    INSTALLATION_METHOD: 'docker-compose',
  })
  const demoContext = await browser.newContext()
  try {
    const page = await demoContext.newPage()
    await page.goto(`${demo.baseUrl}/login`)
    await page.getByLabel('Email').fill('admin@example.com')
    await page.getByLabel('Password').fill('correct-horse-battery')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page).toHaveURL(new RegExp(`^${demo.baseUrl}/$`))
    await page.goto(`${demo.baseUrl}/settings/software-updates`)
    await expect(page.getByText('Demonstration mode — synthetic release data')).toBeVisible()
    const demoOverview = (await (
      await page.request.get(`${demo.baseUrl}/api/v1/software-updates/overview`)
    ).json()) as {
      discovery: { demoMode: boolean }
      releases: Array<{ version: string; channel: string }>
    }
    expect(demoOverview.discovery.demoMode).toBe(true)
    expect(demoOverview.releases.length).toBeGreaterThan(0)
    await page.getByRole('tab', { name: 'Releases & cache' }).click()
    await expect(page.getByText('Verified release cache')).toBeVisible()
    await page.screenshot({
      path: `${screenshotDir}/updates-demo-mode-1280x720.png`,
      fullPage: true,
    })
    const denied = await page.request.post(`${demo.baseUrl}/api/v1/software-updates/check`, {
      data: {},
    })
    expect(denied.ok()).toBeTruthy()
  } finally {
    await demoContext.close()
    await demo.stop()
  }
})

test('native approval review, scheduled cancellation and recovery history use coordinator state', async ({
  page,
}) => {
  let stage = ''
  let id = ''
  const digest = 'a'.repeat(64)
  const plan = {
    from: serverVersion,
    target: fixtureServerVersion,
    digest,
    migration: '0012_provisioning_keys',
  }
  await page.route('**/api/v1/software-updates/overview', async (route) => {
    const response = await route.fetch()
    const json = await response.json()
    const release = json.releases.find((r: { component: string }) => r.component === 'server')
    release.artifacts[0].checksum = digest
    Object.assign(json.serverUpdate, {
      installationMethod: 'native-linux',
      availableVersion: plan.target,
      availableRelease: release,
    })
    await route.fulfill({ response, json })
  })
  await page.route('**/api/v1/software-updates/server', async (route) => {
    if (route.request().method() === 'POST') {
      const order = route.request().postDataJSON()
      expect(order.confirmed).toBe(true)
      expect(order.target).toBe(plan.target)
      if (order.action === 'cancel') {
        expect(order.id).toBe(id)
        stage = 'cancelled'
      } else {
        expect(order.digest).toBe(digest)
        id = order.id
        stage = order.at > Date.now() + 60000 ? 'scheduled' : 'checking'
      }
      await route.fulfill({ json: { accepted: true } })
      return
    }
    await route.fulfill({
      json: {
        mode: 'native',
        plan,
        history: stage
          ? [
              {
                id,
                actor: 'admin',
                stage,
                previous: plan.from,
                target: plan.target,
                at: Date.now(),
                updated: Date.now(),
              },
            ]
          : [],
      },
    })
  })
  await openSoftwareUpdates(page)
  await page.getByRole('tab', { name: 'Server' }).click()
  await page.getByText('Review approved update').click()
  await expect(page.getByText(/Signed Linux archive verified/)).toBeVisible()
  await page.locator('#server-start').fill('2099-01-02T03:04')
  await page.getByText('Confirm schedule').click()
  await page.getByText('Cancel scheduled update').click()
  await expect(page.getByText(`${plan.from} → ${plan.target} · cancelled`)).toBeVisible()
  await page.getByText('Review approved update').click()
  await page.locator('#server-start').fill('')
  await page.getByText('Confirm update now').click()
  await expect(page.getByText(`${plan.from} → ${plan.target} · checking`)).toBeVisible()
  stage = 'recovered'
  await page.reload()
  await expect(page.getByText(`${plan.from} → ${plan.target} · recovered`)).toBeVisible()
  await page.screenshot({ path: `${screenshotDir}/rackonte-recovery.png`, fullPage: true })
})
