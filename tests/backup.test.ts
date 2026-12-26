import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import type { BackupS3Uploader } from '../apps/server/src/services/backup-s3.ts'
import { BackupService } from '../apps/server/src/services/backups.ts'
import { backups } from '../packages/database/src/index.ts'
import { createTestContext, enrollMachine, type TestContext } from './helpers.ts'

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

describe('database backups', () => {
  let context: TestContext
  afterEach(() => context?.close())

  test('creates an integrity-checked consistent backup with inventory', async () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const backup = await context.services.backups.create('manual')
    expect(backup.status).toBe('verified')
    expect(backup.checksum?.length).toBe(64)
    expect(existsSync(backup.path)).toBe(true)
    const restored = new Database(backup.path, { readonly: true })
    const row = restored.query('SELECT id FROM machines WHERE id = ?').get(enrolled.machineId) as {
      id: string
    } | null
    const integrity = restored.query('PRAGMA integrity_check').get() as { integrity_check: string }
    restored.close()
    expect(row?.id).toBe(enrolled.machineId)
    expect(integrity.integrity_check).toBe('ok')
  })

  test('protects backup file permissions and restores into a fresh database copy', async () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const backup = await context.services.backups.create('manual')
    expect(backup.status).toBe('verified')
    expect(statSync(context.services.config.backupsDir).mode & 0o777).toBe(0o700)
    expect(statSync(backup.path).mode & 0o777).toBe(0o600)

    const restoreDir = mkdtempSync(path.join(tmpdir(), 'monitoring-restore-'))
    try {
      const restoredPath = path.join(restoreDir, 'restored.sqlite')
      copyFileSync(backup.path, restoredPath)
      const restored = new Database(restoredPath)
      const integrity = restored.query('PRAGMA integrity_check').get() as {
        integrity_check: string
      }
      const machine = restored
        .query('SELECT id, hostname FROM machines WHERE id = ?')
        .get(enrolled.machineId) as {
        id: string
        hostname: string
      } | null
      const credentialCount = restored
        .query('SELECT count(*) AS count FROM machine_credentials')
        .get() as { count: number }
      restored.close()
      expect(integrity.integrity_check).toBe('ok')
      expect(machine).toEqual({ id: enrolled.machineId, hostname: 'test-host' })
      expect(credentialCount.count).toBe(1)
    } finally {
      rmSync(restoreDir, { recursive: true, force: true })
    }
  })

  test('prune leaves unrecognized files in the backup directory untouched', async () => {
    context = createTestContext()
    const unknownDir = path.join(context.services.config.backupsDir, 'notes')
    mkdirSync(unknownDir, { recursive: true })
    const unknownFile = path.join(context.services.config.backupsDir, 'unrecognized.sqlite')
    writeFileSync(unknownFile, 'not a managed backup')
    const unknownNested = path.join(unknownDir, 'readme.txt')
    writeFileSync(unknownNested, 'keep')
    context.services.backups.prune()
    expect(existsSync(unknownFile)).toBe(true)
    expect(existsSync(unknownNested)).toBe(true)
  })

  describe('S3 offsite storage', () => {
    test('uploads the verified backup and records the object key', async () => {
      context = createTestContext()
      const uploaded: Array<{ key: string; filePath: string }> = []
      const service = backupServiceWithS3(context, {
        upload: async (key, filePath) => {
          uploaded.push({ key, filePath })
        },
        remove: async () => {},
      })
      const backup = await service.create('manual')
      expect(backup.status).toBe('verified')
      expect(backup.s3Key).toBe(path.basename(backup.path))
      expect(backup.s3Error).toBeNull()
      expect(uploaded).toHaveLength(1)
      expect(uploaded[0]).toEqual({ key: backup.s3Key, filePath: backup.path })
    })

    test('upload failure keeps the local backup verified and records s3Error', async () => {
      context = createTestContext()
      const service = backupServiceWithS3(context, {
        upload: async () => {
          throw new Error('bucket unreachable')
        },
        remove: async () => {},
      })
      const backup = await service.create('manual')
      expect(backup.status).toBe('verified')
      expect(existsSync(backup.path)).toBe(true)
      expect(backup.s3Key).toBeNull()
      expect(backup.s3Error).toContain('bucket unreachable')
    })

    test('prune frees the local file of an aged offsite backup but keeps the row', async () => {
      context = createTestContext()
      const removed: string[] = []
      const service = backupServiceWithS3(context, {
        upload: async () => {},
        remove: async (key) => {
          removed.push(key)
        },
      })
      const backup = await service.create('manual')
      expect(backup.s3Key).not.toBeNull()
      // Prune keeps the newest backups regardless of age; add newer backups
      // so the aged one falls outside the keep window.
      await service.create('manual')
      await service.create('manual')
      await service.create('manual')
      context.services.db
        .update(backups)
        .set({ createdAt: Date.now() - 30 * 86_400_000 })
        .where(eq(backups.id, backup.id))
        .run()
      service.prune()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(existsSync(backup.path)).toBe(false)
      // The row stays as the index for the offsite archive; the object is kept.
      const row = context.services.db.select().from(backups).where(eq(backups.id, backup.id)).get()
      expect(row?.s3Key).toBe(backup.s3Key)
      expect(removed).toHaveLength(0)
    })

    test('backupLocalKeep controls how many recent backups stay on the host', async () => {
      context = createTestContext({ backupLocalKeep: 1 })
      const service = backupServiceWithS3(context, {
        upload: async () => {},
        remove: async () => {},
      })
      const older = await service.create('manual')
      const newer = await service.create('manual')
      // The older backup has an offsite copy and is outside the keep window:
      // its local file is freed while the row remains.
      expect(existsSync(older.path)).toBe(false)
      expect(existsSync(newer.path)).toBe(true)
      const olderRow = context.services.db
        .select()
        .from(backups)
        .where(eq(backups.id, older.id))
        .get()
      expect(olderRow?.s3Key).toBe(older.s3Key)
    })

    test('prune keeps a backup without an offsite copy until the retention cutoff', async () => {
      context = createTestContext({ backupLocalKeep: 1 })
      const service = backupServiceWithS3(context, null)
      const older = await service.create('manual')
      await service.create('manual')
      // Outside the keep window but inside the retention window: kept.
      context.services.db
        .update(backups)
        .set({ createdAt: Date.now() - 5 * 86_400_000 })
        .where(eq(backups.id, older.id))
        .run()
      service.prune()
      expect(existsSync(older.path)).toBe(true)
      // Past the retention cutoff: the only copy is dropped.
      context.services.db
        .update(backups)
        .set({ createdAt: Date.now() - 30 * 86_400_000 })
        .where(eq(backups.id, older.id))
        .run()
      service.prune()
      expect(existsSync(older.path)).toBe(false)
      const row = context.services.db.select().from(backups).where(eq(backups.id, older.id)).get()
      expect(row).toBeUndefined()
    })

    test('demonstration mode skips the upload at the execution boundary', async () => {
      context = createTestContext({ demoMode: true })
      let uploads = 0
      const service = backupServiceWithS3(context, {
        upload: async () => {
          uploads += 1
        },
        remove: async () => {},
      })
      const backup = await service.create('manual')
      expect(backup.status).toBe('verified')
      expect(uploads).toBe(0)
      expect(backup.s3Key).toBeNull()
      expect(backup.s3Error).toContain('demonstration mode')
    })
  })
})
