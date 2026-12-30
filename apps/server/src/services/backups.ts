import type { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppDatabase } from '@monitoring/database'
import { backups } from '@monitoring/database'
import type { BackupDTO } from '@monitoring/protocol'
import { redactText } from '@monitoring/shared/redact.ts'
import { desc, eq } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import type { Logger } from '../logger.ts'
import { BackupActionError } from './backup-errors.ts'
import { type BackupS3Uploader, createBackupS3Uploader } from './backup-s3.ts'
import { type EffectiveBackupSettings, getEffectiveBackupSettings } from './backup-settings.ts'
import { assertExternalExecutionAllowed } from './execution.ts'
import type { IncidentService } from './incidents.ts'

export class BackupService {
  private timer: ReturnType<typeof setInterval> | null = null
  private initialTimer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private readonly s3Override: BackupS3Uploader | null | undefined

  constructor(
    private readonly db: AppDatabase,
    private readonly sqlite: Database,
    private readonly config: AppConfig,
    private readonly incidents: IncidentService,
    private readonly logger: Logger,
    s3?: BackupS3Uploader | null,
  ) {
    // `undefined` means resolve the uploader from effective settings on each
    // run; an explicit uploader or null preserves constructor injection for
    // tests and custom deployments.
    this.s3Override = s3
    mkdirSync(config.backupsDir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(config.backupsDir, 0o700)
    } catch {
      // Best effort on filesystems that do not support POSIX modes.
    }
  }

  private settings(): EffectiveBackupSettings {
    return getEffectiveBackupSettings(this.db, this.config, this.logger)
  }

  private uploaderFor(settings: EffectiveBackupSettings): BackupS3Uploader | null {
    if (this.s3Override !== undefined) return this.s3Override
    return createBackupS3Uploader({
      backupS3Enabled: settings.s3Enabled,
      backupS3Bucket: settings.s3Bucket ?? undefined,
      backupS3Endpoint: settings.s3Endpoint ?? undefined,
      backupS3Region: settings.s3Region ?? undefined,
      backupS3AccessKeyId: settings.s3AccessKeyId ?? undefined,
      backupS3SecretAccessKey: settings.s3SecretAccessKey ?? undefined,
      backupS3VirtualHostedStyle: settings.s3VirtualHostedStyle,
    })
  }

  private schedule(): void {
    const intervalMs = Math.max(1, this.settings().scheduleHours) * 3_600_000
    this.timer = setInterval(() => void this.create('scheduled'), intervalMs)
    this.timer.unref?.()
  }

  start(): void {
    if (this.timer) return
    this.schedule()
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null
      const intervalMs = Math.max(1, this.settings().scheduleHours) * 3_600_000
      const latest = this.list(1)[0]
      if (!latest || Date.now() - latest.createdAt > intervalMs) void this.create('scheduled')
    }, 120_000)
    this.initialTimer.unref?.()
  }

  /** Applies updated schedule settings without restarting the server. */
  reconfigure(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
    this.schedule()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.initialTimer) clearTimeout(this.initialTimer)
    this.timer = null
    this.initialTimer = null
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

  private row(id: string): typeof backups.$inferSelect {
    const row = this.db.select().from(backups).where(eq(backups.id, id)).get()
    if (!row) throw new BackupActionError(404, 'backup_not_found', 'Backup not found')
    return row
  }

  private managedPath(target: string): string {
    const root = resolve(this.config.backupsDir)
    const full = resolve(target)
    if (full === root || !full.startsWith(root + sep)) {
      throw new BackupActionError(
        409,
        'backup_path_invalid',
        'Backup path is outside the backup directory',
      )
    }
    return full
  }

  /**
   * Starts a manual backup without waiting for the worker and integrity
   * verification to finish. Useful for long-running interfaces such as MCP
   * tools where the caller can poll `list()` for the final state.
   */
  startManual(trigger: 'manual' | 'scheduled' = 'manual'): BackupDTO {
    if (this.running) {
      throw new BackupActionError(409, 'backup_in_progress', 'A backup is already in progress')
    }
    this.running = true
    const id = crypto.randomUUID()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(this.config.backupsDir, `monitoring-${stamp}.sqlite`)
    const now = Date.now()
    try {
      this.db.insert(backups).values({ id, path, status: 'pending', trigger, createdAt: now }).run()
    } catch (error) {
      this.running = false
      throw error
    }
    const pending = mapBackup(this.row(id))
    void this.runBackup(id, path, trigger).catch(() => {
      // runBackup records the failed state and raises the incident; callers
      // observe it through list()/get().
    })
    return pending
  }

  async create(trigger: 'manual' | 'scheduled' = 'manual'): Promise<BackupDTO> {
    if (this.running) throw new Error('A backup is already in progress')
    this.running = true
    const id = crypto.randomUUID()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(this.config.backupsDir, `monitoring-${stamp}.sqlite`)
    const now = Date.now()
    try {
      this.db.insert(backups).values({ id, path, status: 'pending', trigger, createdAt: now }).run()
    } catch (error) {
      this.running = false
      throw error
    }
    return this.runBackup(id, path, trigger)
  }

  private async runBackup(
    id: string,
    path: string,
    trigger: 'manual' | 'scheduled',
  ): Promise<BackupDTO> {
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
      return mapBackup(this.row(id))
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

  /** Retries a failed local backup in place using the same row and destination. */
  async retry(id: string): Promise<BackupDTO> {
    if (this.running) {
      throw new BackupActionError(409, 'backup_in_progress', 'A backup is already in progress')
    }
    const row = this.row(id)
    if (row.status !== 'failed') {
      throw new BackupActionError(409, 'backup_not_failed', 'Only failed backups can be retried')
    }
    const filePath = this.managedPath(row.path)
    this.running = true
    try {
      if (existsSync(filePath)) unlinkSync(filePath)
      this.db
        .update(backups)
        .set({
          status: 'pending',
          error: null,
          verifiedAt: null,
          checksum: '',
          sizeBytes: 0,
          s3Key: null,
          s3Error: null,
        })
        .where(eq(backups.id, id))
        .run()
    } catch (error) {
      this.running = false
      const message = redactText(error instanceof Error ? error.message : String(error))
      throw new BackupActionError(500, 'backup_reset_failed', message)
    }
    try {
      return await this.runBackup(
        id,
        filePath,
        row.trigger === 'scheduled' ? 'scheduled' : 'manual',
      )
    } catch (error) {
      throw new BackupActionError(
        500,
        'backup_retry_failed',
        error instanceof Error ? error.message : 'Backup retry failed',
      )
    }
  }

  /** Manually uploads an existing verified local backup to offsite storage. */
  async syncOffsite(id: string): Promise<BackupDTO> {
    const row = this.row(id)
    if (row.status !== 'verified') {
      throw new BackupActionError(
        409,
        'backup_not_verified',
        'Only verified backups can be uploaded to offsite storage',
      )
    }
    const filePath = this.managedPath(row.path)
    if (!existsSync(filePath)) {
      throw new BackupActionError(404, 'backup_file_missing', 'Backup file is missing locally')
    }
    const settings = this.settings()
    const uploader = this.uploaderFor(settings)
    if (!uploader) {
      throw new BackupActionError(
        409,
        'offsite_not_configured',
        'Offsite backup storage is not configured',
      )
    }
    assertExternalExecutionAllowed(this.config, 'backup-s3')
    const uploaded = await this.uploadToS3(id, filePath)
    if (!uploaded) {
      throw new BackupActionError(
        503,
        'offsite_upload_failed',
        this.row(id).s3Error ?? 'Offsite backup upload failed',
      )
    }
    return mapBackup(this.row(id))
  }

  /** Deletes a backup row, its local file and any recorded offsite object. */
  async remove(id: string): Promise<{ id: string; offsiteDeleted: boolean }> {
    const row = this.row(id)
    if (this.running && row.status === 'pending') {
      throw new BackupActionError(409, 'backup_in_progress', 'A backup is already in progress')
    }
    const filePath = this.managedPath(row.path)
    const settings = this.settings()
    const uploader = this.uploaderFor(settings)
    let offsiteDeleted = false
    if (row.s3Key) {
      if (!uploader) {
        throw new BackupActionError(
          409,
          'offsite_not_configured',
          'Offsite backup storage is not configured, so the offsite copy cannot be deleted',
        )
      }
      assertExternalExecutionAllowed(this.config, 'backup-s3')
      try {
        await uploader.remove(row.s3Key)
        offsiteDeleted = true
      } catch (error) {
        const message = redactText(error instanceof Error ? error.message : String(error))
        this.logger.warn('backup.s3.delete_failed', { id, key: row.s3Key, error: message })
        throw new BackupActionError(
          503,
          'offsite_delete_failed',
          `Could not delete offsite backup: ${message}`,
        )
      }
    }
    try {
      if (existsSync(filePath)) unlinkSync(filePath)
    } catch (error) {
      const message = redactText(error instanceof Error ? error.message : String(error))
      throw new BackupActionError(
        500,
        'backup_delete_failed',
        `Could not delete local backup file: ${message}`,
      )
    }
    this.db.delete(backups).where(eq(backups.id, id)).run()
    this.logger.info('backup.deleted', { id, offsiteDeleted })
    return { id, offsiteDeleted }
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
  private async uploadToS3(id: string, filePath: string): Promise<boolean> {
    const settings = this.settings()
    const uploader = this.uploaderFor(settings)
    if (!uploader) return true
    const key = `${settings.s3Prefix}${basename(filePath)}`
    try {
      assertExternalExecutionAllowed(this.config, 'backup-s3')
      await uploader.upload(key, filePath)
      this.db.update(backups).set({ s3Key: key, s3Error: null }).where(eq(backups.id, id)).run()
      this.incidents.resolve('backup-s3:central', 'Offsite backup upload completed.')
      this.logger.info('backup.s3.uploaded', { id, key })
      return true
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
      return false
    }
  }

  /**
   * Keeps the effective `localKeep` newest backups as local files. Verified
   * backups outside that window with a successful offsite copy lose their
   * local file but keep their row as the index for restoring from the
   * bucket. Backups without an offsite copy are only dropped once they are
   * older than the effective `retentionDays`, since the local file is their
   * only copy.
   */
  prune(): void {
    const settings = this.settings()
    const uploader = this.uploaderFor(settings)
    const cutoff = Date.now() - settings.retentionDays * 86_400_000
    const keep = new Set(
      this.db
        .select()
        .from(backups)
        .orderBy(desc(backups.createdAt))
        .limit(settings.localKeep)
        .all()
        .map((row) => row.id),
    )
    for (const row of this.db.select().from(backups).all()) {
      if (keep.has(row.id) || row.status !== 'verified') continue
      if (row.s3Key && uploader) {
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
