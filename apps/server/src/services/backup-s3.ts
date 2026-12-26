/** Minimal S3 connection fields shared by AppConfig and stored backup settings. */
export interface BackupS3Config {
  backupS3Enabled: boolean
  backupS3Bucket?: string | undefined
  backupS3Endpoint?: string | undefined
  backupS3Region?: string | undefined
  backupS3AccessKeyId?: string | undefined
  backupS3SecretAccessKey?: string | undefined
  backupS3VirtualHostedStyle: boolean
}

/**
 * Optional S3-compatible offsite storage for verified backups.
 *
 * Uploads are best-effort: a failed upload never fails the local backup.
 * Backups are plain SQLite snapshots containing inventory and authentication
 * material, so the target bucket must be private. See docs/backups.md.
 */
export interface BackupS3Uploader {
  /** Upload the local file at `filePath` to object `key`. */
  upload(key: string, filePath: string): Promise<void>
  /** Delete object `key`. */
  remove(key: string): Promise<void>
}

export function createBackupS3Uploader(config: BackupS3Config): BackupS3Uploader | null {
  if (!config.backupS3Enabled || !config.backupS3Bucket) return null
  const client = new Bun.S3Client({
    bucket: config.backupS3Bucket,
    accessKeyId: config.backupS3AccessKeyId,
    secretAccessKey: config.backupS3SecretAccessKey,
    ...(config.backupS3Region ? { region: config.backupS3Region } : {}),
    ...(config.backupS3Endpoint ? { endpoint: config.backupS3Endpoint } : {}),
    virtualHostedStyle: config.backupS3VirtualHostedStyle,
  })
  return {
    async upload(key: string, filePath: string): Promise<void> {
      await client.write(key, Bun.file(filePath))
    },
    async remove(key: string): Promise<void> {
      await client.delete(key)
    },
  }
}
