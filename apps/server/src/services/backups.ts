import type { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppDatabase } from '@monitoring/database'
import { backups } from '@monitoring/database'
import type { BackupDTO } from '@monitoring/protocol'
import { redactText } from '@monitoring/shared/redact.ts'
import { desc, eq } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import type { Logger } from '../logger.ts'
import { type BackupS3Uploader, createBackupS3Uploader } from './backup-s3.ts'
import { assertExternalExecutionAllowed } from './execution.ts'
import type { IncidentService } from './incidents.ts'

export class BackupService {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false

  constructor(
    private readonly db: AppDatabase,
    private readonly sqlite: Database,
    private readonly config: AppConfig,
    private readonly incidents: IncidentService,
    private readonly logger: Logger,
    private readonly s3: BackupS3Uploader | null = createBackupS3Uploader(config),
  ) {
    mkdirSync(config.backupsDir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(config.backupsDir, 0o700)
    } catch {
      // Best effort on filesystems that do not support POSIX modes.
    }
  }

  start(): void {
    if (this.timer) return
    const intervalMs = Math.max(1, this.config.backupScheduleHours) * 3_600_000
    this.timer = setInterval(() => void this.create('scheduled'), intervalMs)
    this.timer.unref?.()
    setTimeout(() => {
      const latest = this.list(1)[0]
      if (!latest || Date.now() - latest.createdAt > intervalMs) void this.create('scheduled')
    }, 120_000).unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  list(limit = 50): BackupDTO[] {
    return this.db
      .select()
      .from(backups)
      .orderBy(desc(backups.createdAt))
      .limit(Math.min(limit, 200))
      .all()
      .map(mapBackup)
  }

  async create(trigger: 'manual' | 'scheduled' = 'manual'): Promise<BackupDTO> {
    if (this.running) throw new Error('A backup is already in progress')
    this.running = true
    const id = crypto.randomUUID()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(this.config.backupsDir, `monitoring-${stamp}.sqlite`)
    const now = Date.now()
    this.db.insert(backups).values({ id, path, status: 'pending', trigger, createdAt: now }).run()
    try {
      this.sqlite.exec('PRAGMA wal_checkpoint(PASSIVE)')
      const result = await this.runBackupWorker(path)
      if (result.integrity !== 'ok') {
        throw new Error(`Backup integrity check failed: ${result.integrity}`)
      }
      this.db
        .update(backups)
        .set({
          status: 'verified',
          checksum: result.checksum,
          sizeBytes: result.sizeBytes,
          verifiedAt: Date.now(),
        })
        .where(eq(backups.id, id))
        .run()
      this.incidents.resolve('backup-failed:central', 'A verified database backup completed.')
      this.logger.info('backup.created', {
        id,
        path,
        sizeBytes: result.sizeBytes,
        trigger,
      })
      await this.uploadToS3(id, path)
      this.prune()
      return mapBackup(this.db.select().from(backups).where(eq(backups.id, id)).get()!)
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      const message = redactText(rawMessage)
      this.db
        .update(backups)
        .set({ status: 'failed', error: message, verifiedAt: Date.now() })
        .where(eq(backups.id, id))
        .run()
      this.logger.error('backup.failed', { id, error: message })
      this.incidents.raise({
        ruleId: 'rule-backup-failed',
        machineId: null,
        kind: 'backup-failed',
        severity: 'critical',
        title: 'Database backup failed',
        message,
        conditionKey: 'backup-failed:central',
        context: { trigger },
        cooldownSeconds: 3600,
      })
      throw new Error(message)
    } finally {
      this.running = false
    }
  }

  private async runBackupWorker(destination: string): Promise<{
    integrity: string
    checksum: string
    sizeBytes: number
  }> {
    const bundled = fileURLToPath(new URL('./backup-worker.js', import.meta.url))
    const source = fileURLToPath(new URL('../backup-worker.ts', import.meta.url))
    const worker = existsSync(bundled) ? bundled : source
    if (!existsSync(worker)) throw new Error('Backup worker entrypoint is missing')
    const cmd = [process.execPath, worker, this.config.databasePath, destination]
    // Keep the large database copy out of the way of dashboard and agent traffic.
    // ionice/nice are best-effort Linux conveniences; the backup still works when absent.
    if (existsSync('/usr/bin/nice')) cmd.unshift('/usr/bin/nice', '-n', '19')
    if (existsSync('/usr/bin/ionice')) cmd.unshift('/usr/bin/ionice', '-c', '2', '-n', '7')
    const child = Bun.spawn({
      cmd,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const timer = setTimeout(() => child.kill(), 30 * 60_000)
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr as ReadableStream).text(),
      child.exited,
    ])
    clearTimeout(timer)
    if (exitCode !== 0) {
      throw new Error(redactText(stderr.trim()) || `Backup worker exited with code ${exitCode}`)
    }
    const line = stdout.trim().split('\n').filter(Boolean).at(-1)
    if (!line) throw new Error('Backup worker returned no result')
    const result = JSON.parse(line) as {
      integrity?: string
      checksum?: string
      sizeBytes?: number
    }
    if (
      !result.checksum ||
      !/^[a-f0-9]{64}$/.test(result.checksum) ||
      !result.integrity ||
      !result.sizeBytes ||
      !Number.isInteger(result.sizeBytes) ||
      result.sizeBytes <= 0
    ) {
      throw new Error('Backup worker returned an incomplete or invalid result')
    }
    return {
      integrity: result.integrity,
      checksum: result.checksum,
      sizeBytes: result.sizeBytes,
    }
  }

  /**
   * Best-effort offsite copy of a verified backup. Failures are recorded on
   * the backup row and raised as a warning incident; they never fail the
   * local backup, which remains the restore source.
   */
  private async uploadToS3(id: string, filePath: string): Promise<void> {
    if (!this.s3) return
    const key = `${this.config.backupS3Prefix}${basename(filePath)}`
    try {
      assertExternalExecutionAllowed(this.config, 'backup-s3')
      await this.s3.upload(key, filePath)
      this.db.update(backups).set({ s3Key: key, s3Error: null }).where(eq(backups.id, id)).run()
      this.incidents.resolve('backup-s3:central', 'Offsite backup upload completed.')
      this.logger.info('backup.s3.uploaded', { id, key })
    } catch (error) {
      const message = redactText(error instanceof Error ? error.message : String(error))
      this.db.update(backups).set({ s3Error: message }).where(eq(backups.id, id)).run()
      this.logger.warn('backup.s3.upload_failed', { id, key, error: message })
      this.incidents.raise({
        ruleId: 'rule-backup-failed',
        machineId: null,
        kind: 'backup-failed',
        severity: 'warning',
        title: 'Offsite backup upload failed',
        message,
        conditionKey: 'backup-s3:central',
        context: { backupId: id },
        cooldownSeconds: 3600,
      })
    }
  }

  /**
   * Keeps the `backupLocalKeep` newest backups as local files. Verified
   * backups outside that window with a successful offsite copy lose their
   * local file but keep their row as the index for restoring from the
   * bucket. Backups without an offsite copy are only dropped once they are
   * older than `backupRetentionDays`, since the local file is their only
   * copy.
   */
  prune(): void {
    const cutoff = Date.now() - this.config.backupRetentionDays * 86_400_000
    const keep = new Set(
      this.db
        .select()
        .from(backups)
        .orderBy(desc(backups.createdAt))
        .limit(this.config.backupLocalKeep)
        .all()
        .map((row) => row.id),
    )
    for (const row of this.db.select().from(backups).all()) {
      if (keep.has(row.id) || row.status !== 'verified') continue
      if (row.s3Key && this.s3) {
        try {
          if (existsSync(row.path)) unlinkSync(row.path)
        } catch (error) {
          this.logger.warn('backup.prune.failed', {
            id: row.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        continue
      }
      if (row.createdAt >= cutoff) continue
      try {
        if (existsSync(row.path)) unlinkSync(row.path)
        this.db.delete(backups).where(eq(backups.id, row.id)).run()
      } catch (error) {
        this.logger.warn('backup.prune.failed', {
          id: row.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
}

function mapBackup(row: typeof backups.$inferSelect): BackupDTO {
  return {
    id: row.id,
    path: row.path,
    sizeBytes: row.sizeBytes,
    checksum: row.checksum,
    status: row.status,
    createdAt: row.createdAt,
    verifiedAt: row.verifiedAt,
    error: row.error,
    trigger: row.trigger,
    s3Key: row.s3Key,
    s3Error: row.s3Error,
  }
}
