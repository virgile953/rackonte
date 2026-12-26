# Rackonte Server 0.4.0

Server 0.4.0 adds per-backup row actions in the dashboard: retry a failed backup, upload an existing backup to the configured S3 offsite storage, copy its checksum or file path, and delete a backup record together with its local file and offsite object. No database migration is required; agent version `0.8.0` and agent protocol `1` are unchanged from 0.3.6.

## Added

- Backup row actions in **Settings → Backups**: a per-row menu to retry a failed backup, sync a backup that has no offsite copy to S3, copy the backup checksum or file path, and delete a backup. Every action requires an administrator with a fresh session.
- `POST /api/v1/backups/:id/retry` re-runs a failed backup after clearing its partial file; only failed backups can be retried and a running backup blocks the action.
- `POST /api/v1/backups/:id/sync` uploads an existing verified backup to the configured offsite storage and records the resulting `s3_key` on the backup row.
- `DELETE /api/v1/backups/:id` removes the backup record, its local SQLite file and, when an offsite copy exists, the offsite object; deletion fails closed when offsite storage is configured but unreachable.

## Compatibility

- Channel: stable
- Database migration: `0013_backup_s3` (unchanged from 0.3.6; no new migration)

## Upgrade instructions

- Upgrade in place by replacing the release and restarting the service. The upgrade adds no database migration, so no database backup is required, although taking a fresh backup beforehand remains recommended. Docker Compose and Dokploy installations follow the same image update procedure as 0.3.6.

## Rollback considerations

- Roll back by pointing the installation at the previous 0.3.6 release and restarting; the database schema is unchanged, so no database restore is needed. Backups deleted through the new row-action menu also lose their offsite object, so keep at least one offsite copy before deleting.
