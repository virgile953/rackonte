# Rackonte server upgrades

Start in **Settings → Software updates**. Discovery, automatic catalog refresh, automatic verified
downloads and installation have separate controls. An offline or failed check can leave a stale
verified catalog. Confirm the last successful check and operator release notes. Compose, Dokploy,
legacy/development/unknown installations use manual guidance. Native Rackonte installations include
the coordinator by default; no public project registry or signing key is assumed.

## Manual providers

- **Compose**. Verify a backup and retain the previous image. Keep the existing project name,
  networks, environment file, database volume, backup volume, artifact mounts and enabled profiles.
  Save MONITORING_IMAGE and MONITORING_VERSION in the existing Compose interpolation file.
  Remove conflicting shell overrides. The production template joins repository and tag with a colon.
  Confirm the resolved image and compare its digest to a trusted release record where available.
  Use the original Compose options with `docker compose pull`, `docker compose up -d` and
  `docker compose ps`. Recreate previously enabled workers with the same image.
- **Dokploy**. Open the configured DEPLOYMENT_ADMIN_URL or use the provider console. Save the
  approved immutable image reference in the application configuration. Preserve volume mounts,
  ingress, environment and worker configuration. Redeploy explicitly. Dokploy's
  [registry guidance](https://docs.dokploy.com/docs/core/applications/going-production)
  describes tag-specific triggering. Rackonte does not send webhooks, retain provider tokens or
  assume provider acceptance proves readiness.
- **Legacy native, development or unknown**. Follow [upgrading](upgrading.md) and the existing
  service manager. Keep a verified copy of the previous release, secrets and persistent data.

Check /api/v1/ready, /api/v1/health version, login, telemetry, expected migrations and worker
health. On failure preserve the failed database including WAL state and the pre-upgrade backup.
Review newer writes before authorizing a restore. Never start an older application against
incompatible migrations. See [rollback](rollback.md).

## Native coordinator (default for Rackonte native layouts)

The central server and fleet agents do not run privileged host control themselves. Only a fresh
administrator session may submit or cancel a request. Monitoring mode is sufficient. Demo cannot
contact the socket. A native installation using `/opt/rackonte`, `/var/lib/rackonte/monitoring.sqlite`
and `INSTALLATION_METHOD=native-linux` uses the coordinator automatically; set
`RACKONTE_UPDATER=disabled` only to return to manual instructions.

### Coordinator-managed staging and installation-level policy

Operators choose one installation-level policy in operator-owned `/etc/rackonte/updater/policy.json`
(root-owned, group-readable by `rackonte-control`; never writable by the application):

```json
{
  "schemaVersion": 1,
  "mode": "dashboard-approved",
  "allowedChannels": ["stable"],
  "catalogUrl": "https://virgile953.github.io/rackonte/release-catalog.json",
  "trustedKeyFiles": ["public.pem"],
  "allowDatabaseMigrations": false,
  "planTtlMinutes": 30
}
```

`mode` is `disabled`, `manual` or `dashboard-approved`. `allowDatabaseMigrations` defaults to
`false`, keeping migration-changing upgrades manual. Set it to `true` (for setup, pass
`RACKONTE_ALLOW_DATABASE_MIGRATIONS=true`) to let the coordinator apply additive, forward-only
database migrations automatically after creating and verifying the pre-upgrade backup. Existing
installations without a policy file keep legacy `manual` behavior with `approval.json`; they are
never silently opted into dashboard-approved updates. New installs can opt in during setup with
`RACKONTE_COORDINATOR_POLICY=dashboard-approved deploy/scripts/setup-coordinator.sh`, which
initializes `public.pem` from the release's embedded official public keys only when explicitly
requested. A custom/private installation supplies its own operator-owned `public.pem` (or
`trustedKeyFiles`) and catalog URL.

In `dashboard-approved` mode the dashboard does not supply paths, URLs, shell commands, service
names or public keys. A fresh administrator session requests staging for a specific release
identity (`releaseId`, `version`, digest and host architecture) through a narrow coordinator
operation. The coordinator independently loads the operator policy/trusted keys, fetches/verifies
the signed catalog, checks allowed channel/revocation/architecture/protocol/database
migration/active workers and provisioning/rollouts, downloads the exact artifact over HTTPS (HTTP
allowed only for explicit loopback tests), verifies size and SHA-256, rejects unsafe archive
paths/links/file types, validates the extracted release layout and migrations, and stores the
archive in coordinator-owned state with an expiring installation plan (stable id, creation/expiry,
target digest, schema/state fingerprint, preflight checks). Reviewing the plan and confirming
requires a fresh admin session; revalidation rejects expired/stale plans, changed digest/version,
revocation, installation changes or conflicting operations. The existing lifecycle then creates a
verified SQLite backup, atomically activates, starts and verifies health/readiness/version/database,
and performs one compatible rollback reported as `recovered` (not success). When
`allowDatabaseMigrations` is enabled, the target release migrations must be a strict forward
extension of the installed migration journal and SQL files (existing migrations are never modified
or removed); the server applies them at startup, and the coordinator verifies the complete target
migration hash/timestamp ledger before reporting `completed`. If verification fails after a
migration commits, automatic rollback is refused (`intervention`) and the operator restores the
verified backup manually with the previous release; no database restore occurs automatically.

Legacy `manual` mode remains supported: stage signed `release-catalog.json`, archive and trusted
`public.pem` in `/etc/rackonte/updater` and write `approval.json` with the exact release identity.
Manual approval files are never expanded into broader privileges. Coordinator-managed staging is
a real local implementation verified with process adapters and isolated tests; verify systemd
service behavior, permissions and power-loss interruption on a disposable Linux host before
relying on it in production. The coordinator itself is upgraded from release files only while no
update operation is active; keep its journal/state compatible and preserve state across upgrades.

### Legacy manual approval workflow

This remains a constrained staging feature: local rehearsals use real local Bun bundles and SQLite
with a process adapter; verify host service policy, permissions, power-loss recovery and schema
handling in staging. Supported installations use Linux AMD64 or ARM64, Bun 1.3 or later, GNU tar,
diff, systemd, one application process, one SQLite database, protocol 1 and stable forward releases
with no manual actions. For unchanged migrations the coordinator requires identical migration files;
for migration-changing releases it requires the same opt-in policy option or a manual approval with
`"recovery": "manual-restore"`, validates that migrations only extend the existing journal without
editing/removing prior files, and verifies the target migration ledger after startup. An optional
`rackonte-provisioner.service` may run for SSH provisioning; the coordinator stops it before the
application, restarts it only after the new version passes readiness, and rejects unfinished
provisioning jobs or rollout work during preflight. Use `workers: true` in approval metadata when
the worker is enabled. Treat credential transitions and uncertain downgrade paths as manual; if a
migration commits and post-start verification fails, automatic rollback is refused and the
verified backup must be restored manually. Unattended automatic installation is not supported;
automatic checks remain separate from administrator-approved installation.

1. Prepare /opt/rackonte/releases with a verified release unpacked under its exact version and
   /opt/rackonte/current pointing to that directory. Use deploy/systemd/rackonte.service and
   /etc/rackonte/rackonte.env. Keep the service identity unprivileged. Set DATA_DIR to
   /var/lib/rackonte and DATABASE_PATH to /var/lib/rackonte/monitoring.sqlite. Remove stale
   MONITORING_VERSION and build metadata overrides; the running version is read from the release
   `version.json`/`RELEASE.json` under current. Confirm the running version.
2. Releases include the coordinator bundle at `lib/rackonte-updater.js`, the systemd units and the
   polkit rule `deploy/polkit/50-rackonte-updater.rules`. `deploy/scripts/setup-coordinator.sh`
   creates the service identities/groups, directories, installs the units/policy and enables them;
   set `BUN_BIN` when Bun is not `/usr/bin/bun`. The updater service runs
   `/opt/rackonte/current/lib/rackonte-updater.js` by default (an independent copy is optional).
   Give the app user supplementary membership in `rackonte-control` for socket access only. The
   updater owns the release tree via systemd `ReadWritePaths=/opt/rackonte` and private state
   `/var/lib/rackonte-updater`. Provide read/traverse access to release files and scoped ACL
   access to the database directory (`rwx`), database and WAL/SHM files (`rw-`) with matching default
   ACLs for new WAL/SHM files, and include `/var/lib/rackonte` in the updater unit's
   `ReadWritePaths` under `ProtectSystem=strict`. SQLite readonly connections in WAL mode still need
   directory write access to create missing WAL/SHM sidecars after a clean shutdown; without the
   ACLs or sandbox path coordinator backup and compatibility checks fail with
   `SQLITE_READONLY_DIRECTORY` or `unable to open database file`. Verify read
   access across restarts without making secrets world-readable. Treat the coordinator as a trusted
   database reader. The supplied polkit rule grants only start and stop of `rackonte.service` and
   `rackonte-provisioner.service` to `rackonte-updater`; do not grant general systemctl, sudo or
   Docker access. Use one coordinator per host. Override paths/services only when required:
   `RACKONTE_ROOT`, `RACKONTE_DATABASE_PATH`, `RACKONTE_UPDATER_STATE_DIR`,
   `RACKONTE_UPDATER_SOCKET`, `RACKONTE_UPDATER_INBOX`, `RACKONTE_HEALTH_URL`,
   `RACKONTE_SERVICE`, `RACKONTE_PROVISIONER_SERVICE`, `RACKONTE_SYSTEMCTL`. For a non-loopback
   listener set `RACKONTE_HEALTH_URL` to the local listener used by the proxy. While the
   application service is stopped, the coordinator temporarily binds a maintenance listener on the
   host and port from `RACKONTE_HEALTH_URL` (default `http://127.0.0.1:3000`) and releases it
   before starting the application again.
3. For legacy `manual` policy (or no policy file), stage the signed release-catalog.json, matching
   native archive and independently trusted public.pem in /etc/rackonte/updater. Only the operator
   may write here. Review the exact release,
   runtime, free space, worker state, protocol, schema and recovery path before writing
   approval.json. Set `workers` to true when the provisioner worker is enabled. Set `recovery` to
   `"unchanged-schema"` when migrations are identical or `"manual-restore"` when the target changes
   migrations and you accept that automatic rollback requires a manual backup restore after the
   migration commits. The following illustrates its fields. Replace the digest with the exact 64
   lowercase hexadecimal characters from the verified artifact. The approval is local operator
   policy in addition to the Ed25519 catalog signature.

```json
{
  "from": "0.1.1",
  "target": "0.1.2",
  "digest": "replace-with-verified-sha256",
  "migration": "0011_software_updates",
  "workers": true,
  "recovery": "unchanged-schema",
  "protocol": 1,
  "manualActions": false
}
```

4. Start the coordinator unit and check `systemctl status rackonte-updater.service`. No updater
   opt-in environment variable is required for the native Rackonte layout; the server detects and
   uses the socket by default. Ensure the
   dashboard's trusted source advertises the same target and digest. In **Server** review the
   approved update, release notes, interruption and recovery limits. Confirm immediately or
   choose a future local time. The coordinator stores the absolute time, actor, immutable digest
   and version. The start window closes 15 minutes after that time. A missed window fails.
   Use **Cancel scheduled update** before preparation. Remove approval.json to revoke pending
   authorization. At execution the coordinator rechecks the administrator role and ban flag,
   approval, signature, digest, storage, migration journal and active jobs. The local coordinator
   can continue scheduled work when the dashboard is down. No session credentials are stored.
5. The coordinator prepares the release before stopping the service. It compares migrations
   (requiring identical files unless database migrations are explicitly allowed, in which case only
   additive forward migrations are accepted), then stops the application and serves a temporary
   maintenance page for browser navigations
   and a `GET /api/v1/update-progress` JSON endpoint while maintenance is active. Other requests
   receive `503 server_updating` with `retry-after: 2`; responses carry the
   `x-rackonte-maintenance: 1` header so the dashboard can recognise the maintenance listener.
   The page polls progress every second, shows the current stage and progress bar, and reloads
   automatically once the application responds again. It exposes no session credentials or
   secrets.
   The coordinator runs the private SQLite `VACUUM INTO` backup and its integrity/schema
   verification in a separate low-priority worker process, keeping the maintenance listener
   responsive during multi-minute backups. The backup is named with the request UUID and
   `.sqlite` suffix in coordinator state. Ordinary retention never deletes these files. Keep
   them through recovery and remove only after explicit operator review. Back up environment
   files and encryption keys separately. Activation uses an atomic symlink rename and stops the
   maintenance listener before starting the new release. Success requires expected health
   version, protocol, reachable database and either the unchanged schema fingerprint or, for an
   allowed migration upgrade, the complete target migration hash/timestamp ledger applied at
   startup. During checks, and during one compatible application recovery, the maintenance page
   reports the current stage (including rollback and recovered states) until the application is
   reachable again. If a migration has already committed, an older release is not started
   automatically; the update enters `intervention` and database restore remains manual.
6. If the dashboard is unavailable, inspect `journalctl -u rackonte-updater.service`,
   `journalctl -u rackonte.service`, the current symlink and the updates and transitions tables
   in /var/lib/rackonte-updater/history.db using a read-only SQLite client. Preserve these files.
   Unexpected termination during activation requires intervention. Stop the coordinator, verify
   the actual schema, backup and installed version, select the last compatible release manually,
   then verify readiness. An intervention record blocks new updates. Return to manual management
   until the incident is resolved. Preserve the journal before provisioning new coordinator state.
   Failed or recovered targets may leave staged directories. Inspect them before retrying.
7. To disable assistance explicitly, cancel any pending work, wait for terminal status, set
   RACKONTE_UPDATER=disabled in the server environment, stop and disable rackonte-updater.service,
   restart the application and verify monitoring. The release bundle can be upgraded only between
   operations when using an independent copy.

### Notifications

Opt in through RACKONTE_UPDATE_DESTINATIONS (comma-separated enabled destination IDs) and
RACKONTE_UPDATE_EVENTS (comma-separated available, agent-available, approaching, preparing, completed, failed,
recovering, recovered, intervention; notification jobs deduplicate by stable release/request identity). Existing delivery policy applies. The application polls
once per minute and deduplicates by request or available version and destination. The approaching
window is one hour. Reconciliation covers up to 100 recent events, with a 24-hour lookback for
transitions. Messages can be delayed while the server is down. An external monitor is still
needed for a prolonged outage. The payload includes the target version, never a backup or key.
