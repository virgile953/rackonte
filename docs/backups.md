# Backup and recovery

## What is backed up

The SQLite database contains machine inventory, credentials (hashed), encrypted notification
secrets, historical telemetry, incidents, provisioning metadata, users/sessions and settings. Treat
every backup as a secret.

**Backups are not encrypted at rest.** They are plain SQLite snapshots protected only by filesystem
permissions and host access controls. The backup directory is created/restricted to mode `0700` and
new backup files are mode `0600`, but anyone who can read the file or copy it off the host can read
the database contents. Encrypted notification settings inside the snapshot still require the
original `ENCRYPTION_KEY` to decrypt; everything else is readable. Store copies on encrypted
storage and restrict access accordingly.

Backups are created with SQLite `VACUUM INTO`, not by copying a live database file while ignoring its
WAL. Each snapshot is opened read-only and checked with `PRAGMA integrity_check`; a SHA-256 checksum,
size and verification status are recorded. Integrity failure marks the backup failed and raises a
critical incident.

- Default location: `BACKUP_DIR` (for example `/var/lib/monitoring/backups`).
- Default schedule: `BACKUP_SCHEDULE_HOURS` (24 hours); retention `BACKUP_RETENTION_DAYS`.
- Manual backups: **Settings → Backups → Create backup**, or `POST /api/v1/backups`.
- Configuration can also be saved in the UI (**Settings → Backups → Backup and offsite storage
  settings**); see [Configuring backups](#configuring-backups). Saved database values override
  environment defaults.
- The `BACKUP_LOCAL_KEEP` newest verified backups (default 3) are always kept as local files, even
  when older than retention.
- Verified backups outside the keep window with a successful offsite copy lose their local file but
  keep their database row as the index for restoring from the bucket. Backups without an offsite
  copy are only dropped once older than `BACKUP_RETENTION_DAYS`, since the local file is their only
  copy.
- Automatic cleanup only removes verified backups recorded in the database; unrecognized files in
  the backup directory are never deleted.

Backups are stored locally in `BACKUP_DIR` and optionally copied to an S3-compatible bucket.
Offsite storage is best-effort and never mandatory for restore: local backups remain the restore
source. Uploads are **not** client-side encrypted — the snapshot is a plain SQLite file, so the
bucket must be private and access-restricted.

## Configuring backups

Backup schedule, retention, local keep window and S3 destination are configurable from
**Settings → Backups** by a fresh administrator session, or through
`PATCH /api/v1/settings/backups`.

- **Environment as defaults:** `BACKUP_*` environment variables provide the initial configuration
  for every field. They are read at startup and are used as long as no backup settings have been
  saved in the database.
- **Database overrides environment:** the first successful save stores the merged configuration in
  `app_settings`. From then on the stored configuration replaces the environment defaults
  entirely, including when environment variables change later. Saving the schedule updates the
  running scheduler without a server restart.
- **Write-only S3 secret:** the UI/API never returns `BACKUP_S3_SECRET_ACCESS_KEY`. GET responses
  only report `s3SecretAccessKeyConfigured`. The secret is encrypted with `ENCRYPTION_KEY` before
  being stored in SQLite. Leave the secret field blank when saving to keep the existing effective
  secret; sending `null` for `s3SecretAccessKey` clears it (disable offsite storage first).
- **Migration-free:** settings live in the existing `app_settings` JSON table; no database migration
  is required and existing persisted settings from earlier versions remain untouched.
- The UI shows whether effective values come from environment defaults or saved database settings.

## Optional S3 offsite storage

When offsite storage is enabled (`BACKUP_S3_ENABLED=true` or the corresponding saved UI setting),
each verified backup is uploaded to the configured bucket after verification. An upload failure never fails the local backup: it is recorded on the backup row
(`s3_error`), shown in **Settings → Backups** and raises a warning incident. Offsite objects are
kept as the long-term archive: pruning frees the local file of backups outside the keep window but
never deletes the bucket object, and the database row remains so the backup stays restorable from
the bucket.

| Variable                         | Purpose                                                    |
| -------------------------------- | ---------------------------------------------------------- |
| `BACKUP_S3_ENABLED`              | Enable offsite upload (`false` by default).                |
| `BACKUP_S3_BUCKET`               | Target bucket (required when enabled).                     |
| `BACKUP_S3_ACCESS_KEY_ID`        | Access key (required when enabled).                        |
| `BACKUP_S3_SECRET_ACCESS_KEY`    | Secret key (required when enabled).                        |
| `BACKUP_S3_ENDPOINT`             | Custom endpoint for S3-compatible providers; omit for AWS. |
| `BACKUP_S3_REGION`               | Region; required by some providers, optional for AWS.      |
| `BACKUP_S3_PREFIX`               | Optional key prefix, normalized to end with `/`.           |
| `BACKUP_S3_VIRTUAL_HOSTED_STYLE` | Use virtual-host addressing; path-style is the default.    |

Objects are named `<prefix><local file name>` (for example `backups/monitoring-2026-12-26T….sqlite`).
Demonstration mode blocks the upload at the execution boundary. Client-side encryption of the
snapshot is a documented future enhancement; until then rely on a private bucket and server-side
encryption.

## Backup row actions

Each row in **Settings → Backups** has an actions menu button on the right. It appears when the row
is hovered or focused, opens from the keyboard, and stays visible on narrow/touch layouts. The menu
offers quick actions and admin-only maintenance:

- **Copy checksum** and **Copy path** for verified backups.
- **Sync to cloud** (or **Retry cloud upload** after a failed upload) for a verified local backup
  without an offsite copy when S3 storage is configured. The action uploads the existing file and
  records the object key; a failed upload is recorded on the row and reported to the user.
- **Retry backup** for a failed local backup. It reruns the backup worker in place for the same row
  and destination, replacing any partial file, then verifies and uploads it again.
- **Delete backup** after confirmation. It removes the local file, the database row, and any
  recorded offsite object. If the offsite object cannot be deleted (for example S3 is no longer
  configured or refuses the delete), nothing is removed and the error is reported.

Administrative mutations require a fresh administrator session and are audited:

- `POST /api/v1/backups/:id/retry` — retry a failed backup (`backup.retried`).
- `POST /api/v1/backups/:id/sync` — manually upload a verified backup (`backup.synced`).
- `DELETE /api/v1/backups/:id` — delete a backup and its offsite copy (`backup.deleted`).

Demonstration mode still allows local backup creation, local retry and local deletion; offsite sync,
offsite upload and offsite deletion remain blocked at the execution boundary.

## Verify a backup

```bash
sha256sum /var/lib/monitoring/backups/<file>.sqlite
sqlite3 /var/lib/monitoring/backups/<file>.sqlite 'PRAGMA integrity_check;'
```

The dashboard also shows checksum and verification status.

The automated test suite restores a synthetic backup into a fresh temporary SQLite path, verifies
`integrity_check`, and reads back machine/credential rows. The same procedure applies to a real
backup before overwriting the production database.

## Restore after central server failure

1. Stop the application and provisioning worker:
   `sudo systemctl stop monitoring-provisioner monitoring`
2. Preserve the current database and WAL for forensics:
   `sudo cp -a /var/lib/monitoring/monitoring.sqlite* /var/lib/monitoring/failed-$(date +%s)/`
3. Choose a verified backup. Copy it to `DATABASE_PATH` and ensure the service account owns it:

   ```bash
   sudo install -o monitoring -g monitoring -m 0600 backup.sqlite /var/lib/monitoring/monitoring.sqlite
   sudo rm -f /var/lib/monitoring/monitoring.sqlite-wal /var/lib/monitoring/monitoring.sqlite-shm
   ```
4. Start only the central service, verify `/api/v1/ready`, sign in and inspect machines/history.
5. Start the provisioner. Machines reconnect automatically and resume heartbeats; buffered agent
   telemetry may arrive late and will be stored with observation timestamps. It cannot overwrite
   newer live state.
6. Confirm the backup scheduler and alert delivery work.

Never start the old and new databases against the same data directory.

## Restoring on a replacement VPS

1. Provision the OS, users, directories and runtime as in [deployment.md](deployment.md).
2. Restore the latest verified database before first start.
3. Restore `/etc/monitoring/monitoring.env` from your secret store. The same `BETTER_AUTH_SECRET`
   preserves user sessions; the same `MACHINE_TOKEN_PEPPER` preserves agent credential validation;
   the same `ENCRYPTION_KEY` preserves notification secrets. If a secret was lost, expect to
   re-enroll agents, sign in again or re-enter notification credentials.
4. Install the same or a newer agent release manifest and signing public key.
5. Set DNS/Tailscale to the new host, start the service and verify agent reconnections.
6. Revoke and reissue SSH deployment keys if the host was compromised.

Machines do **not** need to be re-enrolled if the database and pepper are restored. Their
credentials remain valid and they retain their identity across the server replacement.

## Database corruption

If SQLite reports corruption:

1. Stop the service immediately.
2. Try a verified backup first. This is the reliable recovery path.
3. Preserve the corrupt files. Do not run `VACUUM` or write to them before copying.
4. As a last resort, open a copy and run `PRAGMA integrity_check`, `.recover` or `sqlite3 .dump`
   depending on the failure, then rebuild a new database and validate migrations and foreign keys.
5. Re-enroll machines whose credentials cannot be recovered. Historical data that cannot be
   recovered is lost; never fabricate missing history.

## Credential rotation

- **Machine credential:** create a recovery enrollment token bound to the machine, rerun the agent
  installer with recovery enabled (Linux `recover=1` on `/install.sh` or `enroll
  --replace-identity`; Windows `-RecoverIdentity`), then confirm the old credential is revoked. The
  installer refuses recovery without an existing enrolled configuration and preserves the existing
  machine identity and local configuration.
- **Dashboard sessions:** revoke sessions in Better Auth/admin tooling; rotate TOTP if compromise is
  suspected.
- **SSH keys:** generate/upload or place a new deployment key under `PROVISIONING_KEY_DIR`, update
  target `authorized_keys`, then remove the old key. Private keys are not included in SQLite backups
  (only filename/public-key/fingerprint metadata is); back up the key directory separately and
  reissue/reauthorize keys if lost.
- **Application secrets:** `BETTER_AUTH_SECRET` invalidates sessions; `MACHINE_TOKEN_PEPPER`
  invalidates all machine credentials (plan a fleet re-enrollment); `ENCRYPTION_KEY` invalidates
  stored notification credentials.

## Monitoring the monitor

The central service cannot reliably alert on its own outage. Maintain an independent external check,
such as an existing Uptime Kuma instance, against the public/private health endpoint and dashboard.
That external service is optional to the application runtime but required for credible
self-monitoring.

See [Rackonte server updates](server-updates.md) for the native coordinator (default for Rackonte native layouts), approval policy, backup ownership and recovery limits.
