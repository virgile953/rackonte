# Rackonte Server 0.3.6

Server 0.3.6 adds configurable backup scheduling and retention, optional S3-compatible offsite backup storage, and a backup settings page in the dashboard. Database migration `0013_backup_s3` adds offsite tracking columns to the backups table; agent version `0.8.0` and agent protocol `1` are unchanged from 0.3.5.

## Added

- Optional S3-compatible offsite storage for verified SQLite backups. When enabled, each verified backup is uploaded to the configured bucket after local verification. Upload failures are recorded on the backup row and raise a warning incident without failing the local backup; offsite objects are retained as the long-term archive.
- Configurable backup schedule, retention window and local keep count. The `BACKUP_SCHEDULE_HOURS`, `BACKUP_RETENTION_DAYS`, `BACKUP_LOCAL_KEEP` and `BACKUP_S3_*` environment variables remain supported as defaults.
- Backup and offsite storage settings in **Settings → Backups** and through `GET/PATCH /api/v1/settings/backups`. Environment values apply until settings are saved; once saved, the stored database configuration takes precedence over environment defaults. Changing the schedule reschedules the running backup timer without restarted services.
- The S3 secret access key is write-only, encrypted at rest with `ENCRYPTION_KEY`, and never returned by the API. Backups UI and API expose only whether a secret is configured.
- Database migration `0013_backup_s3` adds nullable `s3_key` and `s3_error` columns to `backups`.

## Fixed

- Backup completion and pruning use the effective saved schedule, retention and local keep settings instead of only startup environment values.

## Compatibility

- Channel: stable
- Database migration: `0013_backup_s3` (new from 0.3.5; additive nullable columns)
- Agent protocol: 1 (unchanged); agent version remains `0.8.0`
- API: `v1` (unchanged)
- Existing `BACKUP_*` environment variables keep working; no configuration change is required unless you want offsite uploads.

## Upgrade instructions

1. Create and verify a SQLite backup before upgrading, as with every server release.
2. Native Rackonte installations: 0.3.5 → 0.3.6 applies additive migration `0013_backup_s3` on startup. Use the dashboard-approved coordinator with a pre-upgrade backup and restart, then confirm `/api/v1/ready` and check **Settings → Backups**.
3. To configure offsite uploads, open **Settings → Backups** as a fresh administrator and save the schedule, retention and S3 destination, or set `BACKUP_S3_*` environment defaults before rollout. Keep the target bucket private because backup snapshots are plain SQLite files containing inventory and authentication data.
4. Docker Compose and Dokploy installations: pin the `0.3.6` server image tag, preserve persistent data volumes and backup directories, and redeploy normally.
5. Manual native archive upgrades remain supported: verify the release archive/checksums, stop `rackonte-provisioner.service` and `rackonte.service`, replace only application files under `/opt/rackonte/releases/0.3.6` and update `/opt/rackonte/current`, then start `rackonte.service` and verify `/api/v1/health` version `0.3.6`, `/api/v1/ready`, login and telemetry before starting the provisioner and updater services.

## Rollback considerations

- Migration `0013_backup_s3` only adds nullable columns to `backups`; still restore the pre-upgrade backup if rolling back and preserve any saved backup settings or offsite archive references.
- Rolling back to 0.3.5 stops automatic offsite uploads and removes the backup settings UI, but existing local backups remain usable. Offsite objects already uploaded are not deleted.
- Preserve `/etc/rackonte/rackonte.env`, `/var/lib/rackonte/`, `/var/lib/rackonte/backups/`, `/var/lib/rackonte-updater/` backups and `/etc/rackonte/ssh-keys/` across upgrades and rollbacks. Database backups do not include private SSH keys.
