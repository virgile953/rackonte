# Rackonte Server 0.3.5

Server 0.3.5 fixes duplicate rows in the latest telemetry view after agent reconnects and raises the systemd task limit in generated agent units so process collection remains stable on hosts with many processes. Database migration `0012_provisioning_keys` and agent version `0.8.0` are unchanged from 0.3.4.

## Fixed

- The latest snapshot bundle now scopes filesystem, disk I/O and network interface samples to the snapshot's exact observation time as well as its sequence. Previously, sequence numbers restarting per agent session could match older sessions and repeat rows in the dashboard's latest filesystem, block device and network tables.
- Generated and bundled agent systemd units now allow `TasksMax=256` (up from 64), and the provisioning installer unit includes `MemoryMax=256M` and `TasksMax=256`. This prevents agent restarts from Go runtime thread exhaustion (`newosproc`, errno 11) while collecting `/proc` on large hosts.

## Compatibility

- Channel: stable
- Database migration: `0012_provisioning_keys` (unchanged from 0.3.4)
- Agent protocol: 1 (unchanged); agent version remains `0.8.0`
- API: `v1` (unchanged)
- No configuration changes are required.

## Upgrade instructions

1. Create and verify a SQLite backup before upgrading, as with every server release.
2. Native Rackonte installations: 0.3.4 → 0.3.5 keeps the same database migration, so the existing dashboard-approved coordinator can install it normally with one backup and restart. After the server is updated, reload the machine detail view to confirm the duplicate latest telemetry rows are gone.
3. Existing agent installations on large hosts: check `TasksMax` in `/etc/systemd/system/monitoring-agent.service`. If it is below `256`, raise it to `TasksMax=256`, then run `systemctl daemon-reload` and `systemctl restart monitoring-agent`. Newly installed and provisioned agents receive the updated unit automatically.
4. Docker Compose and Dokploy installations: pin the `0.3.5` server image tag, preserve persistent data volumes and SSH key configuration, and redeploy normally.
5. Manual native archive upgrades remain supported: verify the release archive/checksums, stop `rackonte-provisioner.service` and `rackonte.service`, replace only application files under `/opt/rackonte/releases/0.3.5` and update `/opt/rackonte/current`, then start `rackonte.service` and verify `/api/v1/health` version `0.3.5`, `/api/v1/ready`, login and telemetry before starting the provisioner and updater services.

## Rollback considerations

- 0.3.5 does not add a database migration, so rolling back to 0.3.4 keeps the same schema; still preserve the pre-upgrade backup.
- The dashboard latest-telemetry fix and updated generator templates are the only server changes; rolling back restores the previous duplicate-row behavior for latest snapshots and the lower task limit for newly generated agent units.
- Preserve `/etc/rackonte/rackonte.env`, `/etc/rackonte/updater/`, `/var/lib/rackonte/`, `/var/lib/rackonte-updater/` backups and `/etc/rackonte/ssh-keys/` across upgrades and rollbacks. Database backups do not include private SSH keys.
