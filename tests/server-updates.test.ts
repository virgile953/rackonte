import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Lifecycle, type Order } from '../apps/server/src/services/server-updates/lifecycle.ts'
import { validateExtractedRelease } from '../apps/server/src/services/server-updates/native.ts'

for (const outcome of ['completed', 'recovered', 'intervention', 'cancelled', 'failed']) {
  test(`durable native update ${outcome}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rackonte-'))
    const path = join(dir, 'journal.db')
    const plan = { target: '0.1.2', from: '0.1.1', digest: 'a'.repeat(64), migration: '0011' }
    const order: Order = {
      action: 'install',
      id: crypto.randomUUID(),
      actor: 'admin',
      target: plan.target,
      digest: plan.digest,
      at: Date.now(),
      confirmed: true,
    }
    const calls: string[] = []
    const adapter = {
      inspect: () => plan,
      prepare() {
        if (outcome === 'failed') throw Error()
      },
      async stop() {},
      backup() {
        calls.push('backup')
      },
      activate(v: string) {
        calls.push(v)
      },
      async start(v: string) {
        if (v === plan.target && outcome !== 'completed') throw Error()
      },
      compatible: () => outcome !== 'intervention',
    }
    let manager = new Lifecycle(path, adapter)
    try {
      manager.submit(order)
      manager.submit(order)
      expect(() => manager.submit({ ...order, id: crypto.randomUUID() })).toThrow()
      manager.close()
      manager = new Lifecycle(path, adapter)
      if (outcome === 'cancelled') manager.submit({ ...order, action: 'cancel' })
      await Promise.all([manager.tick(), manager.tick()])
      expect(manager.status().history).toMatchObject([{ stage: outcome }])
      expect(calls).toEqual(
        outcome === 'failed' || outcome === 'cancelled'
          ? []
          : outcome === 'recovered'
            ? ['backup', plan.target, plan.from]
            : ['backup', plan.target],
      )
    } finally {
      manager.close()
      rmSync(dir, { recursive: true })
    }
  })
}

test('native release validation reports actionable incomplete archive layout errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-layout-'))
  try {
    const run = () => validateExtractedRelease(dir, dir, '0.4.0', '0016_test', false)
    expect(run).toThrow(/Release archive layout is incomplete/i)
    let message = ''
    try {
      run()
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('version.json')
    expect(message).toContain(join(dir, 'version.json'))
    expect(message).toContain('ENOENT')

    writeFileSync(
      join(dir, 'version.json'),
      JSON.stringify({ server: '0.4.0', databaseMigration: '0016_test', agentProtocol: 1 }),
    )
    expect(run).toThrow(/Release archive layout is incomplete/i)
    try {
      run()
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('apps/server/dist/index.js')
    expect(message).toContain(join(dir, 'apps/server/dist/index.js'))

    mkdirSync(join(dir, 'apps/server/dist'), { recursive: true })
    mkdirSync(join(dir, 'apps/web/dist'), { recursive: true })
    writeFileSync(join(dir, 'apps/server/dist/index.js'), 'export {}')
    writeFileSync(join(dir, 'apps/web/dist/index.html'), '<!doctype html>')
    expect(run).toThrow(/Release archive layout is incomplete/i)
    try {
      run()
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('RELEASE.json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lifecycle awaits async backup and exposes maintenance progress without blocking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-'))
  const path = join(dir, 'journal.db')
  const plan = { target: '0.1.2', from: '0.1.1', digest: 'b'.repeat(64), migration: '0012' }
  const order: Order = {
    action: 'install',
    id: crypto.randomUUID(),
    actor: 'admin',
    target: plan.target,
    digest: plan.digest,
    at: Date.now(),
    confirmed: true,
  }
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  let markFinished!: () => void
  const finished = new Promise<void>((resolve) => {
    markFinished = resolve
  })
  const compatibleCalls: string[] = []
  const adapter = {
    inspect: () => plan,
    prepare() {},
    async stop() {},
    backup() {
      markStarted()
      return finished
    },
    activate() {},
    async start() {},
    compatible(version: string) {
      compatibleCalls.push(version)
      return true
    },
  }
  const manager = new Lifecycle(path, adapter)
  try {
    manager.submit(order)
    const tick = manager.tick()
    await started
    expect(manager.progress()).toMatchObject({
      active: true,
      stage: 'backup',
      previous: '0.1.1',
      target: '0.1.2',
    })
    markFinished()
    await tick
    expect(manager.progress().stage).toBe('completed')
    expect(manager.progress().active).toBe(false)
    expect(manager.status().history).toMatchObject([{ stage: 'completed' }])
    expect(compatibleCalls).toEqual([plan.target])
  } finally {
    manager.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('maintenance responses serve progress JSON, a progress page and retryable 503s', async () => {
  const { UPDATE_PROGRESS_PATH, maintenanceResponse, startMaintenanceServer } = await import(
    '../apps/server/src/services/server-updates/maintenance.ts'
  )
  const progress = {
    active: true,
    stage: 'backup' as const,
    previous: '0.3.1',
    target: '0.3.2',
    at: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    serverTime: 1_700_000_002_000,
  }
  const json = maintenanceResponse(
    new Request(`http://localhost${UPDATE_PROGRESS_PATH}`, {
      headers: { accept: 'application/json' },
    }),
    () => progress,
  )
  expect(json.status).toBe(200)
  expect(json.headers.get('x-rackonte-maintenance')).toBe('1')
  expect(json.headers.get('cache-control')).toContain('no-store')
  expect(await json.json()).toEqual(progress)
  const head = maintenanceResponse(
    new Request(`http://localhost${UPDATE_PROGRESS_PATH}`, { method: 'HEAD' }),
    () => progress,
  )
  expect(head.status).toBe(200)
  expect(head.headers.get('x-rackonte-maintenance')).toBe('1')
  expect(await head.text()).toBe('')

  const page = maintenanceResponse(
    new Request('http://localhost/', { headers: { accept: 'text/html' } }),
    () => progress,
  )
  expect(page.status).toBe(200)
  expect(page.headers.get('content-type')).toContain('text/html')
  expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
  const html = await page.text()
  expect(html).toContain('role="progressbar"')
  expect(html).toContain('Backing up data')
  expect(html).toContain('"stage":"backup"')
  expect(html).toContain("localStorage.getItem('monitoring-theme')")
  expect(html).toContain('--primary: oklch(0.55 0.16 250)')
  expect(html).toContain('--primary: oklch(0.68 0.15 250)')
  expect(html).not.toContain('#ea580c')

  const unavailable = maintenanceResponse(
    new Request('http://localhost/api/v1/ready', { headers: { accept: 'application/json' } }),
    () => progress,
  )
  expect(unavailable.status).toBe(503)
  expect(unavailable.headers.get('retry-after')).toBe('2')
  expect(unavailable.headers.get('x-rackonte-maintenance')).toBe('1')
  expect(await unavailable.json()).toMatchObject({ error: { code: 'server_updating' } })
  const favicon = maintenanceResponse(
    new Request('http://localhost/favicon.ico', { method: 'GET' }),
    () => progress,
  )
  expect(favicon.status).toBe(204)

  let current = progress
  const server = startMaintenanceServer({
    hostname: '127.0.0.1',
    port: 0,
    progress: () => current,
  })
  try {
    const base = `http://127.0.0.1:${server.port}`
    const first = await fetch(`${base}${UPDATE_PROGRESS_PATH}`, {
      headers: { accept: 'application/json' },
    })
    expect(first.status).toBe(200)
    expect(first.headers.get('x-rackonte-maintenance')).toBe('1')
    expect(await first.json()).toMatchObject({ stage: 'backup' })
    current = { ...progress, stage: 'activating', updatedAt: progress.updatedAt + 2000 }
    const second = await fetch(`${base}${UPDATE_PROGRESS_PATH}`)
    expect(await second.json()).toMatchObject({ stage: 'activating' })
    const navigation = await fetch(`${base}/`, { headers: { accept: 'text/html' } })
    expect(navigation.status).toBe(200)
    expect(await navigation.text()).toContain('role="progressbar"')
  } finally {
    server.stop(true)
  }
})

test('notification observations are deduplicated and demo never consults the coordinator', async () => {
  const { createTestContext } = await import('./helpers.ts')
  const { notificationDestinations, notificationJobs } = await import(
    '../packages/database/src/index.ts'
  )
  const { reconcileNotifications } = await import(
    '../apps/server/src/services/server-updates/notifications.ts'
  )
  const ctx = createTestContext()
  try {
    const { db, config } = ctx.services
    db.insert(notificationDestinations)
      .values({ id: 'fake', type: 'webhook', name: 'test', configEncrypted: 'unused' })
      .run()
    const id = crypto.randomUUID()
    const read = async () => ({
      events: [{ id, target: '0.1.2', stage: 'recovered', at: Date.now() }],
    })
    const opts = {
      ...config,
      updateNotificationDestinations: ['fake'],
      updateNotificationEvents: ['available', 'recovered'],
    }
    await reconcileNotifications(db, { ...opts, demoMode: true }, '0.1.2', async () => {
      throw Error('demo contacted coordinator')
    })
    expect(db.select().from(notificationJobs).all()).toHaveLength(0)
    for (let i = 0; i < 2; i++)
      await reconcileNotifications(db, { ...opts, demoMode: false }, '0.1.2', read)
    expect(db.select().from(notificationJobs).all()).toHaveLength(2)
  } finally {
    ctx.close()
  }
})

test('native Rackonte layout defaults to the coordinator and can opt out', async () => {
  const { coordinator } = await import('../apps/server/src/services/server-updates/client.ts')
  const { createConfig } = await import('../apps/server/src/config.ts')
  const dir = mkdtempSync(join(tmpdir(), 'rackonte-client-'))
  const config = createConfig({
    env: 'test',
    isProduction: false,
    databasePath: '/var/lib/rackonte/monitoring.sqlite',
    dataDir: dir,
    backupsDir: join(dir, 'backups'),
    artifactsDir: join(dir, 'artifacts'),
    artifactCacheDir: join(dir, 'cache'),
    staticDir: dir,
  })
  const previousInstallation = process.env.INSTALLATION_METHOD
  const previousUpdater = process.env.RACKONTE_UPDATER
  const previousSocket = process.env.RACKONTE_UPDATER_SOCKET
  try {
    process.env.INSTALLATION_METHOD = 'native-linux'
    process.env.RACKONTE_UPDATER_SOCKET = join(dir, 'missing.sock')
    delete process.env.RACKONTE_UPDATER
    expect((await coordinator(config)).mode).toBe('unreachable')
    process.env.RACKONTE_UPDATER = 'disabled'
    expect((await coordinator(config)).mode).toBe('manual')
  } finally {
    if (previousInstallation === undefined) delete process.env.INSTALLATION_METHOD
    else process.env.INSTALLATION_METHOD = previousInstallation
    if (previousUpdater === undefined) delete process.env.RACKONTE_UPDATER
    else process.env.RACKONTE_UPDATER = previousUpdater
    if (previousSocket === undefined) delete process.env.RACKONTE_UPDATER_SOCKET
    else process.env.RACKONTE_UPDATER_SOCKET = previousSocket
    rmSync(dir, { recursive: true, force: true })
  }
})
