import type { BackupSettingsDTO } from '@monitoring/protocol'

export interface BackupDraft {
  scheduleHours: string
  retentionDays: string
  localKeep: string
  s3Enabled: boolean
  s3Endpoint: string
  s3Region: string
  s3Bucket: string
  s3AccessKeyId: string
  s3SecretAccessKey: string
  s3Prefix: string
  s3VirtualHostedStyle: boolean
}

export function toDraft(settings: BackupSettingsDTO): BackupDraft {
  return {
    scheduleHours: String(settings.scheduleHours),
    retentionDays: String(settings.retentionDays),
    localKeep: String(settings.localKeep),
    s3Enabled: settings.s3Enabled,
    s3Endpoint: settings.s3Endpoint ?? '',
    s3Region: settings.s3Region ?? '',
    s3Bucket: settings.s3Bucket ?? '',
    s3AccessKeyId: settings.s3AccessKeyId ?? '',
    s3SecretAccessKey: '',
    s3Prefix: settings.s3Prefix,
    s3VirtualHostedStyle: settings.s3VirtualHostedStyle,
  }
}

function parseInteger(value: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(value.trim())) throw new Error(`${name} must be a whole number`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}`)
  }
  return parsed
}

function optionalText(value: string): string | null {
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

export function validateBackupDraft(draft: BackupDraft, secretConfigured: boolean): string | null {
  try {
    parseInteger(draft.scheduleHours, 'Schedule hours', 1, 8760)
    parseInteger(draft.retentionDays, 'Retention days', 1, 3650)
    parseInteger(draft.localKeep, 'Local backups to keep', 1, 365)
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid numeric setting'
  }
  const endpoint = draft.s3Endpoint.trim()
  if (endpoint) {
    try {
      const url = new URL(endpoint)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return 'S3 endpoint must use http or https'
      }
    } catch {
      return 'S3 endpoint must be an absolute http or https URL'
    }
  }
  if (draft.s3Enabled) {
    if (!draft.s3Bucket.trim()) return 'S3 bucket is required when offsite storage is enabled'
    if (!draft.s3AccessKeyId.trim()) {
      return 'S3 access key ID is required when offsite storage is enabled'
    }
    if (!draft.s3SecretAccessKey.trim() && !secretConfigured) {
      return 'S3 secret access key is required when offsite storage is enabled'
    }
  }
  return null
}

export function buildPatch(draft: BackupDraft): Record<string, unknown> {
  return {
    scheduleHours: Number(draft.scheduleHours),
    retentionDays: Number(draft.retentionDays),
    localKeep: Number(draft.localKeep),
    s3Enabled: draft.s3Enabled,
    s3Endpoint: optionalText(draft.s3Endpoint),
    s3Region: optionalText(draft.s3Region),
    s3Bucket: optionalText(draft.s3Bucket),
    s3AccessKeyId: optionalText(draft.s3AccessKeyId),
    s3Prefix: draft.s3Prefix.trim(),
    s3VirtualHostedStyle: draft.s3VirtualHostedStyle,
    ...(draft.s3SecretAccessKey.trim()
      ? { s3SecretAccessKey: draft.s3SecretAccessKey.trim() }
      : {}),
  }
}
