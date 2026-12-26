# Upgrading servers and agents

## Before upgrading

1. Open **Settings → Backups** and create and verify a SQLite backup. Database migrations are
   additive and run at server startup but rollback of an older server against a newer schema is not
   supported.
2. Check **Settings → Software updates** for the installed version, latest compatible version for the
   selected channel, release notes, database migration implications, required operator actions,
   installation-specific instructions and rollback requirements.
3. Read [releases.md](releases.md) and ensure the target image/archive is from a trusted signed release
   source. Official public artifacts will be published through `virgile953/rackonte` after GitHub
   activation; locally built, private-mirror and operator-signed releases remain supported.

## Windows release compatibility (Server 0.5.0 / Agent 0.9.0)

Native Windows support ships in Rackonte Server `0.5.0` and Agent `0.9.0` (published immutable
`server@0.3.6`, `server@0.4.0` backup row-actions and `agent@0.8.0` catalog entries remain
Linux-only and are not rewritten). Windows machines require Server `0.5.0` or newer (additive
migrations `0014`–`0017`, latest `0017_windows_disk_metrics`) and Agent `0.9.0` or newer. Older
servers do not support Windows platform claims, Windows artifact download/metadata routes,
`/install.ps1` or the `agent_update.v1` update transport. Existing Linux agents using protocol `1`
(including `0.5.x`–`0.8.x`) remain compatible with Server `0.5.0`; Linux agent `0.9.0` binaries
upgrade through the existing rollout/SSH workflow. Back up the database before upgrading the server
and verify the final signed `0.9.0` Windows binary checksum before fleet rollout.

## Docker Compose upgrade

Use `deploy/docker/compose.production.yaml` with prebuilt images (no source build required). Pin the
target image/version in the deployment environment, keep persistent named volumes for database,
backups and verified artifact cache, and keep operator artifacts mounted read-only:

```bash
# 1. Create and verify a backup in the dashboard (Backups page).
# Save MONITORING_IMAGE and MONITORING_VERSION in the existing project .env file.
# Preserve project name, file, volumes and existing profiles. Verify the digest.
docker compose -f deploy/docker/compose.production.yaml pull
docker compose -f deploy/docker/compose.production.yaml up -d
docker compose -f deploy/docker/compose.production.yaml ps
```

The dashboard listener and agent ingress stay separate listeners; the optional provisioning worker
uses the same versioned application image with a separate process/entrypoint and read-only artifact
access. Do not mount the Docker socket or run privileged containers. Migrations run at server
startup and readiness is reported by `/api/v1/ready`. Worker startup should follow database
migrations; workers are optional and ordinary monitoring needs no SSH keys. Verify `/api/v1/ready`,
authentication, machine identities, configuration revisions, release inventory and artifact cache
after replacement. The local development workflow (`deploy/docker/compose.yaml`, image
`monitoring:local`, local build context) remains supported.

## Dokploy upgrade

Dokploy remains a deployment-platform wrapper around a container image and persistent volume.
Update the application image tag to the target version in Dokploy, keep the persistent volume at
`/var/lib/monitoring` and the read-only operator artifact mount at
`/opt/monitoring/artifacts/agent`, create a backup first, then trigger redeploy using Dokploy's
existing UI/API. If configured, `DEPLOYMENT_ADMIN_URL` provides a direct link from the Software
updates server panel; the monitoring dashboard never executes Dokploy commands, stores Dokploy
credentials or needs a Docker socket. Native archives are not used for Dokploy; use the container
image.

## Native Linux upgrade

Supported Rackonte native installations can update directly from **Settings → Software updates →
Server** when the independent coordinator uses the operator-owned `dashboard-approved` policy:
review the independently verified signed release and installation plan, then confirm now or schedule
within the approved window. The coordinator creates and verifies a SQLite backup, stops workers and
the server, activates the release atomically, restarts, and checks health/readiness/version/schema,
with one compatible rollback attempt reported as recovery rather than success. Migration-changing
releases remain manual by default; set `"allowDatabaseMigrations": true` in the coordinator policy
(or `RACKONTE_ALLOW_DATABASE_MIGRATIONS=true` when initializing policy) to allow additive
forward-only migrations automatically. Existing migrations must remain byte-identical, the server
applies new migrations at startup, and the coordinator verifies the target migration ledger. If a
migration commits and verification then fails, automatic rollback is refused and the verified
backup must be restored manually with the previous release; see [rollback.md](rollback.md).
Existing installations with only `approval.json` continue to work; migration-changing manual
approvals require `"recovery": "manual-restore"`. See [server-updates.md](server-updates.md) for the
one-time policy migration.

For manual native upgrades (or coordinator disabled), deployment uses a runtime-dependent prebuilt
archive (requires Bun >= 1.3; not a standalone executable). Obtain a verified archive and metadata,
validate checksums/signatures, back up the database, stop the service, replace the application
directory while preserving `DATA_DIR`, `DATABASE_PATH`, `BACKUP_DIR`, `ARTIFACT_CACHE_DIR`,
configuration/env and read-only artifacts, then start and verify:

```bash
sha256sum -c checksums.txt
tar -xzf monitoring-server-linux-amd64.tar.gz
sudo systemctl stop monitoring
# Replace application files only; keep persistent data, env and artifact directories.
sudo systemctl start monitoring
sudo systemctl status monitoring
curl -fsS http://127.0.0.1:3000/api/v1/ready
```

Run the provisioning and backup workers as their own services/processes using the same release
version; keep migrations ordered before worker startup.

## Agent updates

Existing signed release inventory, per-machine update/reinstall/rollback and canary-first rollout
use SSH provisioning for Linux machines. Windows machines use the capability-gated
`agent_update.v1` helper transport in managed or provisioning mode when remote management is
enabled. Software updates adds discovery, compatibility, artifact preparation and preview entry
points. A machine can be updated through:

- **Software updates → Agents**: filter/select eligible machines, review the authoritative preview
  (target versions, architecture distribution, eligible/offline/unsupported/manual/up-to-date
  machines, required verified artifacts, rollback targets), choose a canary, start the existing
  rollout workflow and follow progress in **Agent versions → Rollouts**.
- **Agent versions**: existing release/fleet/rollout views for single or multiple machines, pause/
  resume/cancel/retry-failed and supported rollback.
- **Manual update**: machines without SSH management (or monitoring-only installations) remain
  visible with accurate reasons; download a compatible verified artifact and update manually using
  the existing agent installation procedure. The dashboard does not implement privileged agent
  self-update on Linux or automatic unattended fleet updates; Windows agents explicitly advertise
  `agent_update.v1` only when the native updater helper is operational and local policy allows it.

Successful update verification uses the existing authenticated agent session and fresh telemetry;
artifact transfer/service restart alone is not success. Machine identity, enrollment credentials,
local configuration, centrally managed configuration/revision state, local restrictions and buffering
are preserved. Offline/disconnect/worker-restart/server-restart/missing-artifact/verification-failure
outcomes stay explicit and observable; destructive retries are not automatic.

## Rollback

Application rollback after a newer schema migration requires restoring the pre-upgrade SQLite backup
before starting the older server image/archive. Do not start an older server automatically against
an incompatible newer schema. Agent rollback uses retained signed artifacts and the existing rollout
rollback controls where supported; the verified cache protects active and known rollback artifacts
from removal. See [rollback.md](rollback.md).

See [Rackonte server updates](server-updates.md) for the native coordinator (default for Rackonte native layouts), approval policy, backup ownership and recovery limits.
