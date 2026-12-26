import type { AppDatabase } from '@monitoring/database'
import { appSettings } from '@monitoring/database'
import type { BackupSettingsDTO } from '@monitoring/protocol'
import { decryptJson, encryptJson } from '@monitoring/shared/crypto.ts'
import { eq } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import type { Logger } from '../logger.ts'

const SETTINGS_KEY = 'backups'
const SECRET_KEY = 'backups.s3-secret'

export class BackupSettingsError extends Error {
  readonly code = 'invalid_backup_settings'
  readonly status = 400

  constructor(message: string) {
    super(message)
    this.name = 'BackupSettingsError'
  }
}

/** Fully resolved backup settings, including the S3 secret for internal use only. */
export interface ResolvedBackupSettings {
  scheduleHours: number
  retentionDays: number
  localKeep: number
  s3Enabled: boolean
  s3Endpoint: string | null
  s3Region: string | null
  s3Bucket: string | null
  s3AccessKeyId: string | null
  s3SecretAccessKey: string | null
  s3Prefix: string
  s3VirtualHostedStyle: boolean
}

export interface EffectiveBackupSettings extends ResolvedBackupSettings {
  source: 'environment' | 'database'
}

/** Patch handling for the write-only S3 credential (omitted/blank keeps, null clears, text replaces). */
export interface BackupSettingsPatch {
  scheduleHours?: number
  retentionDays?: number
  localKeep?: number
  s3Enabled?: boolean
  s3Endpoint?: string | null
  s3Region?: string | null
  s3Bucket?: string | null
  s3AccessKeyId?: string | null
  s3SecretAccessKey?: string | null
  s3Prefix?: string
  s3VirtualHostedStyle?: boolean
}

type StoredBackupSettings = Omit<BackupSettingsDTO, 's3SecretAccessKeyConfigured' | 'source'>

function normalizePrefix(value: string): string {
  const trimmed = value.trim().replace(/^\/+/, '')
  if (!trimmed) return ''
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`
}

function cleanOptional(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

export function environmentBackupSettings(config: AppConfig): ResolvedBackupSettings {
  return {
    scheduleHours: config.backupScheduleHours,
    retentionDays: config.backupRetentionDays,
    localKeep: config.backupLocalKeep,
    s3Enabled: config.backupS3Enabled,
    s3Endpoint: config.backupS3Endpoint ?? null,
    s3Region: config.backupS3Region ?? null,
    s3Bucket: config.backupS3Bucket ?? null,
    s3AccessKeyId: config.backupS3AccessKeyId ?? null,
    s3SecretAccessKey: config.backupS3SecretAccessKey ?? null,
    s3Prefix: normalizePrefix(config.backupS3Prefix),
    s3VirtualHostedStyle: config.backupS3VirtualHostedStyle,
  }
}

function readStoredSettings(db: AppDatabase): StoredBackupSettings | null {
  const row = db.select().from(appSettings).where(eq(appSettings.key, SETTINGS_KEY)).get()
  if (!row || typeof row.value !== 'object' || row.value === null) return null
  return row.value as StoredBackupSettings
}

function readStoredSecret(db: AppDatabase, config: AppConfig, logger?: Logger): string | null {
  const row = db.select().from(appSettings).where(eq(appSettings.key, SECRET_KEY)).get()
  if (!row || typeof row.value !== 'string') return null
  try {
    const decoded = decryptJson<{ secret?: unknown }>(row.value, config.encryptionKey)
    return typeof decoded.secret === 'string' && decoded.secret.length > 0 ? decoded.secret : null
  } catch (error) {
    logger?.warn('backup.settings.secret_unreadable', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Resolves effective backup settings. A stored database configuration replaces
 * the environment defaults entirely; environment values are used only while no
 * configuration row has been saved.
 */
export function getEffectiveBackupSettings(
  db: AppDatabase,
  config: AppConfig,
  logger?: Logger,
): EffectiveBackupSettings {
  const env = environmentBackupSettings(config)
  const stored = readStoredSettings(db)
  if (!stored) return { ...env, source: 'environment' }
  return {
    scheduleHours: stored.scheduleHours ?? env.scheduleHours,
    retentionDays: stored.retentionDays ?? env.retentionDays,
    localKeep: stored.localKeep ?? env.localKeep,
    s3Enabled: stored.s3Enabled ?? env.s3Enabled,
    s3Endpoint: cleanOptional(stored.s3Endpoint),
    s3Region: cleanOptional(stored.s3Region),
    s3Bucket: cleanOptional(stored.s3Bucket),
    s3AccessKeyId: cleanOptional(stored.s3AccessKeyId),
    s3SecretAccessKey: readStoredSecret(db, config, logger),
    s3Prefix: normalizePrefix(stored.s3Prefix ?? env.s3Prefix),
    s3VirtualHostedStyle: stored.s3VirtualHostedStyle ?? env.s3VirtualHostedStyle,
    source: 'database',
  }
}

/** Public settings DTO: never contains the S3 secret value. */
export function getBackupSettings(
  db: AppDatabase,
  config: AppConfig,
  logger?: Logger,
): BackupSettingsDTO {
  const { s3SecretAccessKey, ...rest } = getEffectiveBackupSettings(db, config, logger)
  return {
    ...rest,
    s3SecretAccessKeyConfigured: Boolean(s3SecretAccessKey),
  }
}

function assertRange(value: number, name: string, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BackupSettingsError(`${name} must be an integer between ${min} and ${max}`)
  }
}

function validateResolved(settings: ResolvedBackupSettings): void {
  assertRange(settings.scheduleHours, 'Schedule hours', 1, 8760)
  assertRange(settings.retentionDays, 'Retention days', 1, 3650)
  assertRange(settings.localKeep, 'Local backups to keep', 1, 365)
  if (settings.s3Endpoint) {
    let url: URL
    try {
      url = new URL(settings.s3Endpoint)
    } catch {
      throw new BackupSettingsError('S3 endpoint must be an absolute http or https URL')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new BackupSettingsError('S3 endpoint must use http or https')
    }
  }
  if (settings.s3Enabled) {
    if (!settings.s3Bucket)
      throw new BackupSettingsError('S3 bucket is required when offsite storage is enabled')
    if (!settings.s3AccessKeyId) {
      throw new BackupSettingsError('S3 access key ID is required when offsite storage is enabled')
    }
    if (!settings.s3SecretAccessKey) {
      throw new BackupSettingsError(
        'S3 secret access key is required when offsite storage is enabled',
      )
    }
  }
}

/**
 * Persists the merged backup configuration. The S3 secret is stored encrypted
 * with the installation encryption key and is never returned by the API.
 */
export function saveBackupSettings(
  db: AppDatabase,
  config: AppConfig,
  patch: BackupSettingsPatch,
  updatedBy: string | null,
  logger?: Logger,
): BackupSettingsDTO {
  const current = getEffectiveBackupSettings(db, config, logger)
  const next: ResolvedBackupSettings = { ...current }
  if (patch.scheduleHours !== undefined) next.scheduleHours = patch.scheduleHours
  if (patch.retentionDays !== undefined) next.retentionDays = patch.retentionDays
  if (patch.localKeep !== undefined) next.localKeep = patch.localKeep
  if (patch.s3Enabled !== undefined) next.s3Enabled = patch.s3Enabled
  if (patch.s3Endpoint !== undefined) next.s3Endpoint = cleanOptional(patch.s3Endpoint)
  if (patch.s3Region !== undefined) next.s3Region = cleanOptional(patch.s3Region)
  if (patch.s3Bucket !== undefined) next.s3Bucket = cleanOptional(patch.s3Bucket)
  if (patch.s3AccessKeyId !== undefined) next.s3AccessKeyId = cleanOptional(patch.s3AccessKeyId)
  if (patch.s3Prefix !== undefined) next.s3Prefix = normalizePrefix(patch.s3Prefix)
  if (patch.s3VirtualHostedStyle !== undefined) {
    next.s3VirtualHostedStyle = patch.s3VirtualHostedStyle
  }
  if (patch.s3SecretAccessKey !== undefined) {
    if (patch.s3SecretAccessKey === null) {
      next.s3SecretAccessKey = null
    } else {
      const trimmed = patch.s3SecretAccessKey.trim()
      if (trimmed) next.s3SecretAccessKey = trimmed
    }
  }
  validateResolved(next)

  const stored: StoredBackupSettings = {
    scheduleHours: next.scheduleHours,
    retentionDays: next.retentionDays,
    localKeep: next.localKeep,
    s3Enabled: next.s3Enabled,
    s3Endpoint: next.s3Endpoint,
    s3Region: next.s3Region,
    s3Bucket: next.s3Bucket,
    s3AccessKeyId: next.s3AccessKeyId,
    s3Prefix: next.s3Prefix,
    s3VirtualHostedStyle: next.s3VirtualHostedStyle,
  }
  const now = Date.now()
  const encryptedSecret = next.s3SecretAccessKey
    ? encryptJson({ secret: next.s3SecretAccessKey }, config.encryptionKey)
    : null
  db.transaction((tx) => {
    tx.insert(appSettings)
      .values({ key: SETTINGS_KEY, value: stored, updatedAt: now, updatedBy })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: stored, updatedAt: now, updatedBy },
      })
      .run()
    if (encryptedSecret) {
      tx.insert(appSettings)
        .values({ key: SECRET_KEY, value: encryptedSecret, updatedAt: now, updatedBy })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value: encryptedSecret, updatedAt: now, updatedBy },
        })
        .run()
    } else {
      tx.delete(appSettings).where(eq(appSettings.key, SECRET_KEY)).run()
    }
  })
  logger?.info('backup.settings.saved', { fields: Object.keys(patch) })
  return getBackupSettings(db, config, logger)
}
