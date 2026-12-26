import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import type { BackupS3Uploader } from '../apps/server/src/services/backup-s3.ts'
import { BackupService } from '../apps/server/src/services/backups.ts'
import { backups } from '../packages/database/src/index.ts'
import { createTestContext, type TestContext } from './helpers.ts'

type Role = 'admin' | 'viewer' | null

function backupServiceWithS3(context: TestContext, s3: BackupS3Uploader | null): BackupService {
  return new BackupService(
    context.services.db,
    context.services.sqlite,
    context.services.config,
    context.services.incidents,
    context.services.logger,
    s3,
  )
}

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

async function request(
  role: Role,
  method: string,
  url: string,
  body: unknown,
  sessionAgeMs = 0,
): Promise<{ status: number; body: unknown }> {
  const context = activeContext
  const app = createApp({
    config: { ...context.services.config, dashboardPublic: true },
    services: context.services,
    auth: fakeAuth(role, sessionAgeMs),
    logger: context.services.logger,
  })
  const response = await app.request(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json().catch(() => null),
  }
}

let activeContext: TestContext

describe('backup row actions', () => {
  let context: TestContext
  afterEach(() => {
    context?.close()
    activeContext = undefined as unknown as TestContext
  })

  test('syncOffsite uploads an existing verified backup and records the object key', async () => {
    context = createTestContext()
    activeContext = context
    const created = await backupServiceWithS3(context, null).create('manual')
    const uploaded: Array<{ key: string; filePath: string }> = []
    const service = backupServiceWithS3(context, {
      upload: async (key, filePath) => {
        uploaded.push({ key, filePath })
      },
      remove: async () => {},
    })
    const synced = await service.syncOffsite(created.id)
    expect(synced.s3Key).toBe(path.basename(created.path))
    expect(synced.s3Error).toBeNull()
    expect(uploaded).toEqual([{ key: synced.s3Key!, filePath: created.path }])
  })

  test('syncOffsite records upload failure and throws a 503 action error', async () => {
    context = createTestContext()
    activeContext = context
    const created = await backupServiceWithS3(context, null).create('manual')
    const service = backupServiceWithS3(context, {
      upload: async () => {
        throw new Error('bucket unavailable')
      },
      remove: async () => {},
    })
    await expect(service.syncOffsite(created.id)).rejects.toMatchObject({
      name: 'BackupActionError',
      status: 503,
      code: 'offsite_upload_failed',
    })
    const row = context.services.db.select().from(backups).where(eq(backups.id, created.id)).get()
    expect(row?.s3Key).toBeNull()
    expect(row?.s3Error).toContain('bucket unavailable')
    expect(existsSync(created.path)).toBe(true)
  })

  test('syncOffsite rejects missing, unverified, missing-file and unconfigured backups', async () => {
    context = createTestContext()
    activeContext = context
    const created = await backupServiceWithS3(context, null).create('manual')
    await expect(
      backupServiceWithS3(context, null).syncOffsite('missing-id'),
    ).rejects.toMatchObject({
      status: 404,
      code: 'backup_not_found',
    })
    await expect(backupServiceWithS3(context, null).syncOffsite(created.id)).rejects.toMatchObject({
      status: 409,
      code: 'offsite_not_configured',
    })
    const uploader: BackupS3Uploader = {
      upload: async () => {},
      remove: async () => {},
    }
    const service = backupServiceWithS3(context, uploader)
    context.services.db
      .update(backups)
      .set({ status: 'failed' })
      .where(eq(backups.id, created.id))
      .run()
    await expect(service.syncOffsite(created.id)).rejects.toMatchObject({
      status: 409,
      code: 'backup_not_verified',
    })
    context.services.db
      .update(backups)
      .set({ status: 'verified' })
      .where(eq(backups.id, created.id))
      .run()
    const missingFile = path.join(context.services.config.backupsDir, 'missing.sqlite')
    context.services.db
      .update(backups)
      .set({ path: missingFile })
      .where(eq(backups.id, created.id))
      .run()
    await expect(service.syncOffsite(created.id)).rejects.toMatchObject({
      status: 404,
      code: 'backup_file_missing',
    })
  })

  test('retry re-runs a failed backup in place and verifies it', async () => {
    context = createTestContext()
    activeContext = context
    const id = crypto.randomUUID()
    const failedPath = path.join(context.services.config.backupsDir, 'retry-target.sqlite')
    writeFileSync(failedPath, 'partial backup')
    context.services.db
      .insert(backups)
      .values({
        id,
        path: failedPath,
        status: 'failed',
        trigger: 'manual',
        createdAt: Date.now(),
        verifiedAt: Date.now(),
        error: 'worker failed',
      })
      .run()
    const uploaded: string[] = []
    const service = backupServiceWithS3(context, {
      upload: async (key) => {
        uploaded.push(key)
      },
      remove: async () => {},
    })
    const retried = await service.retry(id)
    expect(retried.id).toBe(id)
    expect(retried.status).toBe('verified')
    expect(retried.error).toBeNull()
    expect(retried.checksum).toHaveLength(64)
    expect(retried.sizeBytes).toBeGreaterThan(0)
    expect(uploaded).toEqual([path.basename(failedPath)])
    const restored = new Database(failedPath, { readonly: true })
    const integrity = restored.query('PRAGMA integrity_check').get() as { integrity_check: string }
    restored.close()
    expect(integrity.integrity_check).toBe('ok')
    await expect(service.retry(id)).rejects.toMatchObject({
      status: 409,
      code: 'backup_not_failed',
    })
    await expect(service.retry('missing-id')).rejects.toMatchObject({
      status: 404,
      code: 'backup_not_found',
    })
  })

  test('remove deletes local and offsite copies with the database row', async () => {
    context = createTestContext()
    activeContext = context
    const created = await backupServiceWithS3(context, null).create('manual')
    const removed: string[] = []
    const service = backupServiceWithS3(context, {
      upload: async () => {},
      remove: async (key) => {
        removed.push(key)
      },
    })
    const synced = await service.syncOffsite(created.id)
    expect(synced.s3Key).not.toBeNull()
    const result = await service.remove(created.id)
    expect(result).toEqual({ id: created.id, offsiteDeleted: true })
    expect(removed).toEqual([synced.s3Key])
    expect(existsSync(created.path)).toBe(false)
    expect(
      context.services.db.select().from(backups).where(eq(backups.id, created.id)).get(),
    ).toBeUndefined()
    await expect(service.remove(created.id)).rejects.toMatchObject({
      status: 404,
      code: 'backup_not_found',
    })
  })

  test('remove protects local-only, unconfigured and path-escaping backups', async () => {
    context = createTestContext()
    activeContext = context
    const localOnly = await backupServiceWithS3(context, null).create('manual')
    const result = await backupServiceWithS3(context, null).remove(localOnly.id)
    expect(result.offsiteDeleted).toBeFalse()
    expect(existsSync(localOnly.path)).toBe(false)

    const offsite = await backupServiceWithS3(context, null).create('manual')
    context.services.db
      .update(backups)
      .set({ s3Key: `backups/${path.basename(offsite.path)}` })
      .where(eq(backups.id, offsite.id))
      .run()
    await expect(backupServiceWithS3(context, null).remove(offsite.id)).rejects.toMatchObject({
      status: 409,
      code: 'offsite_not_configured',
    })
    expect(existsSync(offsite.path)).toBe(true)
    await expect(
      backupServiceWithS3(context, {
        upload: async () => {},
        remove: async () => {
          throw new Error('access denied')
        },
      }).remove(offsite.id),
    ).rejects.toMatchObject({
      status: 503,
      code: 'offsite_delete_failed',
    })
    expect(existsSync(offsite.path)).toBe(true)
    expect(
      context.services.db.select().from(backups).where(eq(backups.id, offsite.id)).get(),
    ).toBeDefined()

    const invalidId = crypto.randomUUID()
    context.services.db
      .insert(backups)
      .values({
        id: invalidId,
        path: '/tmp/not-in-backups.sqlite',
        status: 'verified',
        trigger: 'manual',
        createdAt: Date.now(),
      })
      .run()
    await expect(backupServiceWithS3(context, null).remove(invalidId)).rejects.toMatchObject({
      status: 409,
      code: 'backup_path_invalid',
    })
  })

  test('HTTP actions enforce admin freshness and map action errors', async () => {
    context = createTestContext()
    activeContext = context
    const verified = await context.services.backups.create('manual')
    expect(
      (await request('viewer', 'POST', `/api/v1/backups/${verified.id}/sync`, {})).status,
    ).toBe(403)
    expect(
      (
        await request(
          'admin',
          'DELETE',
          `/api/v1/backups/${verified.id}`,
          undefined,
          25 * 3_600_000,
        )
      ).status,
    ).toBe(403)
    expect(await request('admin', 'POST', '/api/v1/backups/missing-id/sync', {})).toMatchObject({
      status: 404,
      body: { error: { code: 'backup_not_found' } },
    })
    expect(await request('admin', 'POST', `/api/v1/backups/${verified.id}/sync`, {})).toMatchObject(
      {
        status: 409,
        body: { error: { code: 'offsite_not_configured' } },
      },
    )
    expect(
      await request('admin', 'POST', `/api/v1/backups/${verified.id}/retry`, {}),
    ).toMatchObject({
      status: 409,
      body: { error: { code: 'backup_not_failed' } },
    })
    const failedId = crypto.randomUUID()
    const failedPath = path.join(context.services.config.backupsDir, 'http-retry.sqlite')
    writeFileSync(failedPath, 'partial')
    context.services.db
      .insert(backups)
      .values({
        id: failedId,
        path: failedPath,
        status: 'failed',
        trigger: 'manual',
        createdAt: Date.now(),
        error: 'failed earlier',
      })
      .run()
    const retried = await request('admin', 'POST', `/api/v1/backups/${failedId}/retry`, {})
    expect(retried.status).toBe(200)
    expect((retried.body as { status: string }).status).toBe('verified')
    const removed = await request('admin', 'DELETE', `/api/v1/backups/${failedId}`, undefined)
    expect(removed.status).toBe(204)
    expect(existsSync(failedPath)).toBe(false)
  })
})
