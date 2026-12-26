import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import type { BackupS3Uploader } from '../apps/server/src/services/backup-s3.ts'
import {
  BackupSettingsError,
  getBackupSettings,
  getEffectiveBackupSettings,
  saveBackupSettings,
} from '../apps/server/src/services/backup-settings.ts'
import { BackupService } from '../apps/server/src/services/backups.ts'
import { appSettings } from '../packages/database/src/index.ts'
import { decryptJson } from '../packages/shared/src/crypto.ts'
import { createTestContext, type TestContext } from './helpers.ts'

type Role = 'admin' | 'viewer' | null

function fakeAuth(role: Role, sessionAgeMs = 0): Auth {
  return {
    api: {
      getSession: async () =>
        role
          ? {
              user: {
                id: `user-${role}`,
                name: role,
                email: `${role}@example.com`,
                role,
                twoFactorEnabled: true,
              },
              session: {
                id: `session-${role}`,
                userId: `user-${role}`,
                createdAt: new Date(Date.now() - sessionAgeMs),
                updatedAt: new Date(Date.now() - sessionAgeMs),
                expiresAt: new Date(Date.now() + 3_600_000),
                token: 'token',
              },
            }
          : null,
    },
    handler: async () => new Response(null, { status: 404 }),
  } as unknown as Auth
}

const S3_ENV = {
  backupS3Enabled: true,
  backupS3Endpoint: 'https://s3.example.com',
  backupS3Region: 'eu-west-1',
  backupS3Bucket: 'env-bucket',
  backupS3AccessKeyId: 'env-access',
  backupS3SecretAccessKey: 'env-secret',
  backupS3Prefix: 'env-prefix/',
  backupS3VirtualHostedStyle: true,
} as const

describe('backup settings', () => {
  let context: TestContext
  afterEach(() => context?.close())

  test('environment defaults apply while no database configuration is stored', () => {
    context = createTestContext({
      backupScheduleHours: 12,
      backupRetentionDays: 21,
      backupLocalKeep: 5,
      ...S3_ENV,
      backupS3Prefix: '/env-prefix',
    })
    const settings = getBackupSettings(context.services.db, context.services.config)
    expect(settings).toEqual({
      scheduleHours: 12,
      retentionDays: 21,
      localKeep: 5,
      s3Enabled: true,
      s3Endpoint: 'https://s3.example.com',
      s3Region: 'eu-west-1',
      s3Bucket: 'env-bucket',
      s3AccessKeyId: 'env-access',
      s3SecretAccessKeyConfigured: true,
      s3Prefix: 'env-prefix/',
      s3VirtualHostedStyle: true,
      source: 'environment',
    })
    expect('s3SecretAccessKey' in settings).toBe(false)
    // Backup settings must not be seeded, otherwise environment defaults freeze.
    const row = context.services.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'backups'))
      .get()
    expect(row).toBeUndefined()
  })

  test('stored configuration wins over changed environment values', () => {
    context = createTestContext({
      backupScheduleHours: 12,
      backupRetentionDays: 21,
      backupLocalKeep: 5,
      ...S3_ENV,
    })
    saveBackupSettings(context.services.db, context.services.config, { localKeep: 2 }, 'user-admin')
    const changedConfig = {
      ...context.services.config,
      backupScheduleHours: 99,
      backupRetentionDays: 99,
      backupLocalKeep: 99,
      backupS3Bucket: 'changed-bucket',
      backupS3Prefix: 'changed/',
    }
    const resolved = getEffectiveBackupSettings(context.services.db, changedConfig)
    expect(resolved.source).toBe('database')
    expect(resolved.scheduleHours).toBe(12)
    expect(resolved.retentionDays).toBe(21)
    expect(resolved.localKeep).toBe(2)
    expect(resolved.s3Bucket).toBe('env-bucket')
    expect(resolved.s3Prefix).toBe('env-prefix/')
    expect(resolved.s3SecretAccessKey).toBe('env-secret')
  })

  test('the S3 secret is write-only, encrypted at rest, preserved when blank and cleared with null', () => {
    context = createTestContext(S3_ENV)
    const db = context.services.db
    const config = context.services.config
    saveBackupSettings(db, config, { localKeep: 2 }, 'user-admin')
    const storedSecret = () =>
      db.select().from(appSettings).where(eq(appSettings.key, 'backups.s3-secret')).get()

    const first = storedSecret()
    expect(typeof first?.value).toBe('string')
    expect(String(first?.value)).not.toContain('env-secret')
    expect(decryptJson<{ secret: string }>(String(first?.value), config.encryptionKey).secret).toBe(
      'env-secret',
    )

    const rotated = saveBackupSettings(
      db,
      config,
      { s3SecretAccessKey: 'rotated-secret', s3Prefix: '/custom' },
      'user-admin',
    )
    expect(rotated.s3SecretAccessKeyConfigured).toBe(true)
    expect(rotated.s3Prefix).toBe('custom/')
    expect(JSON.stringify(rotated)).not.toContain('rotated-secret')
    const encrypted = storedSecret()
    expect(String(encrypted?.value)).not.toContain('rotated-secret')
    expect(
      decryptJson<{ secret: string }>(String(encrypted?.value), config.encryptionKey).secret,
    ).toBe('rotated-secret')

    saveBackupSettings(db, config, { s3SecretAccessKey: '' }, 'user-admin')
    const preserved = storedSecret()
    expect(
      decryptJson<{ secret: string }>(String(preserved?.value), config.encryptionKey).secret,
    ).toBe('rotated-secret')

    const cleared = saveBackupSettings(
      db,
      config,
      { s3Enabled: false, s3SecretAccessKey: null },
      'user-admin',
    )
    expect(cleared.s3SecretAccessKeyConfigured).toBe(false)
    expect(storedSecret()).toBeUndefined()
  })

  test('rejects invalid ranges, endpoints and incomplete S3 configuration', () => {
    context = createTestContext()
    const db = context.services.db
    const config = context.services.config
    const invalid = [
      { scheduleHours: 0 },
      { retentionDays: 1.5 },
      { localKeep: 400 },
      { s3Endpoint: 'not-a-url' },
      { s3Endpoint: 'ftp://s3.example.com' },
      { s3Enabled: true },
      { s3Enabled: true, s3Bucket: 'bucket' },
      { s3Enabled: true, s3Bucket: 'bucket', s3AccessKeyId: 'key' },
    ]
    for (const patch of invalid) {
      let caught: unknown
      try {
        saveBackupSettings(db, config, patch, 'user-admin')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(BackupSettingsError)
      expect((caught as BackupSettingsError).code).toBe('invalid_backup_settings')
    }
    const row = db.select().from(appSettings).where(eq(appSettings.key, 'backups')).get()
    expect(row).toBeUndefined()
  })

  test('BackupService honors stored retention, keep-window and prefix over environment config', async () => {
    context = createTestContext({ backupLocalKeep: 5, backupS3Prefix: 'env-prefix/' })
    saveBackupSettings(
      context.services.db,
      context.services.config,
      { localKeep: 1, s3Prefix: '/db-archive' },
      'user-admin',
    )
    const uploaded: Array<{ key: string; filePath: string }> = []
    const uploader: BackupS3Uploader = {
      upload: async (key, filePath) => {
        uploaded.push({ key, filePath })
      },
      remove: async () => {},
    }
    const service = new BackupService(
      context.services.db,
      context.services.sqlite,
      context.services.config,
      context.services.incidents,
      context.services.logger,
      uploader,
    )
    const older = await service.create('manual')
    const newer = await service.create('manual')
    expect(older.s3Key).toBe(`db-archive/${older.path.split('/').at(-1)}`)
    expect(newer.s3Key).toBe(`db-archive/${newer.path.split('/').at(-1)}`)
    expect(uploaded.map((item) => item.key)).toEqual([older.s3Key, newer.s3Key])
    expect(older.path).toBeTruthy()
    expect(newer.path).toBeTruthy()
    // DB localKeep=1 overrides the environment default of 5.
    expect(service.list().find((item) => item.id === older.id)?.s3Key).toBe(older.s3Key)
    const exists = await Bun.file(older.path).exists()
    expect(exists).toBe(false)
    expect(await Bun.file(newer.path).exists()).toBe(true)
  })
})

describe('backup settings HTTP API', () => {
  let context: TestContext
  afterEach(() => context?.close())

  function app(role: Role, ageMs = 0) {
    return createApp({
      config: { ...context.services.config, dashboardPublic: true },
      services: context.services,
      auth: fakeAuth(role, ageMs),
      logger: context.services.logger,
    })
  }

  async function call(role: Role, method: string, path: string, body?: unknown, ageMs = 0) {
    const response = await app(role, ageMs).request(path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    }
  }

  test('GET exposes environment-derived backups without the secret value', async () => {
    context = createTestContext({
      backupScheduleHours: 6,
      backupRetentionDays: 7,
      backupLocalKeep: 4,
      ...S3_ENV,
      backupS3SecretAccessKey: 'super-secret-value',
    })
    const result = await call('viewer', 'GET', '/api/v1/settings')
    expect(result.status).toBe(200)
    const backups = result.body.backups as Record<string, unknown>
    expect(backups.scheduleHours).toBe(6)
    expect(backups.retentionDays).toBe(7)
    expect(backups.localKeep).toBe(4)
    expect(backups.source).toBe('environment')
    expect(backups.s3SecretAccessKeyConfigured).toBe(true)
    expect('s3SecretAccessKey' in backups).toBe(false)
    expect(JSON.stringify(result.body)).not.toContain('super-secret-value')
  })

  test('only a fresh administrator can update backup settings and the secret stays out of audit logs', async () => {
    context = createTestContext()
    const patch = {
      scheduleHours: 8,
      retentionDays: 9,
      localKeep: 2,
      s3Enabled: true,
      s3Endpoint: 'https://s3.example.com',
      s3Region: 'us-east-1',
      s3Bucket: 'saved-bucket',
      s3AccessKeyId: 'saved-access',
      s3SecretAccessKey: 'route-secret-value',
      s3Prefix: 'saved',
      s3VirtualHostedStyle: false,
    }
    expect((await call('viewer', 'PATCH', '/api/v1/settings/backups', patch)).status).toBe(403)
    expect(
      (await call('admin', 'PATCH', '/api/v1/settings/backups', patch, 25 * 3_600_000)).status,
    ).toBe(403)
    const saved = await call('admin', 'PATCH', '/api/v1/settings/backups', patch)
    expect(saved.status).toBe(200)
    expect(saved.body.source).toBe('database')
    expect(saved.body.s3SecretAccessKeyConfigured).toBe(true)
    expect(saved.body.s3Prefix).toBe('saved/')
    expect('s3SecretAccessKey' in saved.body).toBe(false)
    expect(JSON.stringify(saved.body)).not.toContain('route-secret-value')

    const fetched = await call('viewer', 'GET', '/api/v1/settings')
    const backups = fetched.body.backups as Record<string, unknown>
    expect(backups.source).toBe('database')
    expect(backups.s3Bucket).toBe('saved-bucket')
    expect(backups.s3SecretAccessKeyConfigured).toBe(true)

    const audit = await call('admin', 'GET', '/api/v1/audit')
    expect(audit.status).toBe(200)
    expect(JSON.stringify(audit.body)).toContain('settings.updated')
    expect(JSON.stringify(audit.body)).not.toContain('route-secret-value')
  })

  test('invalid backup settings return an actionable 400 error', async () => {
    context = createTestContext()
    const result = await call('admin', 'PATCH', '/api/v1/settings/backups', {
      s3Enabled: true,
      s3Endpoint: 'not-a-url',
    })
    expect(result.status).toBe(400)
    expect((result.body.error as { code?: string }).code).toBe('invalid_backup_settings')
  })
})
