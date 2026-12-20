# Rackonte Server 0.3.3

Server 0.3.3 adds opt-in automatic database migrations to the independent native update coordinator and preserves the existing unchanged-schema default. Database migration `0012_provisioning_keys` and agent version `0.8.0` are unchanged from 0.3.2.

## Added

- Opt-in native coordinator database migration support through the operator-owned policy field `"allowDatabaseMigrations": true`. The default remains `false`, so migration-changing releases continue to require manual upgrade unless explicitly enabled.
- `RACKONTE_ALLOW_DATABASE_MIGRATIONS=true` support when initializing coordinator policy with `deploy/scripts/setup-coordinator.sh`. Existing policy files are still preserved and must be updated explicitly.
- Manual approval recovery mode `"manual-restore"` for migration-changing releases when using legacy `approval.json` workflows.
- Forward-only migration validation: existing migration journal entries and SQL files must remain byte-identical, and new migrations must only be appended in order. Edited, renumbered or removed migrations are rejected before the server is stopped.
- Post-upgrade verification of the complete target migration ledger (migration hashes and timestamps) after the new server starts. If verification fails after a migration commits, automatic rollback is refused and the update enters `intervention`; the verified pre-upgrade SQLite backup must be restored manually with the previous release.
- Dashboard plan review now explains when a database migration will run automatically and when automatic rollback will no longer be available after it commits.

## Compatibility

- Channel: stable
- Database migration: `0012_provisioning_keys` (unchanged from 0.3.2)
- Agent protocol: 1 (unchanged); agent version remains `0.8.0`
- API: `v1` (unchanged)
- Native coordinator policy absent `allowDatabaseMigrations` defaults to `false`; existing policies remain valid and preserve unchanged-schema update behavior.

## Upgrade instructions

1. Create and verify a SQLite backup before upgrading, as with every server release.
2. Native Rackonte installations: 0.3.2 → 0.3.3 keeps the same database migration, so the existing dashboard-approved coordinator can install it normally with one backup and restart. After upgrading, add `"allowDatabaseMigrations": true` to `/etc/rackonte/updater/policy.json` only if you want future additive migration releases to install through the coordinator. Keep the policy file root-owned and readable only by `rackonte-control`; never make it writable by the application.
3. Docker Compose and Dokploy installations: pin the `0.3.3` server image tag, preserve persistent data volumes and SSH key configuration, and redeploy normally. Migrations run automatically at startup.
4. Manual native archive upgrades remain supported: verify the release archive/checksums, stop `rackonte-provisioner.service` and `rackonte.service`, replace only application files under `/opt/rackonte/releases/0.3.3` and update `/opt/rackonte/current`, then start `rackonte.service` and verify `/api/v1/ready`, `/api/v1/health` version `0.3.3`, login and telemetry before starting the provisioner and updater services.
5. If updating a future release with a changed migration, leave `allowDatabaseMigrations` disabled to review and perform the manual upgrade, or enable it to let the coordinator validate the forward-only migration set, create the verified backup and apply the migration at startup.

## Rollback considerations

- 0.3.3 does not add a database migration, so rolling back to 0.3.2 keeps the same schema; still preserve the pre-upgrade backup.
- For future releases that commit newer migrations, automatic rollback is available only before the migration commits. Once a migration has committed, an older release must not be started automatically against the newer schema: stop the server, restore the verified pre-upgrade SQLite backup, restore the previous release and start it, then verify readiness.
- Preserve `/etc/rackonte/rackonte.env`, `/var/lib/rackonte/`, `/var/lib/rackonte-updater/` backups and `/etc/rackonte/ssh-keys/` across upgrades and rollbacks. Database backups do not include private SSH keys.
