# Rackonte Server 0.3.4

Server 0.3.4 adds opt-in automatic SSH target discovery from Tailscale, refreshes the host selector in the dashboard, and replaces the remaining hardcoded example hostname. Database migration `0012_provisioning_keys` and agent version `0.8.0` are unchanged from 0.3.3.

## Added

- Optional Tailscale peer discovery for SSH provisioning, enabled with `PROVISIONING_TAILSCALE_DISCOVERY=true` (default `false`). The server and provisioner run the fixed read-only command `tailscale status --json` without a shell, parse peer hostnames, MagicDNS names and IPv4 addresses, and exclude the local node. `PROVISIONING_TAILSCALE_BIN` overrides the CLI path when the service `PATH` is minimal.
- Discovered peers are accepted only while the discovery snapshot is fresh. Command failures, a stopped Tailscale backend or stale status fail closed and fall back to `PROVISIONING_ALLOWED_HOSTS`; approved SSH host-key fingerprints are still mandatory for every target. The provisioner refreshes discovery before claiming jobs and revalidates hosts at execution time.
- `GET /api/v1/provisioning/options` returns discovered hosts with source/online metadata and a Tailscale status summary, and supports `?refresh=1` to force a refresh. The server refreshes discovery in the background while enabled.
- The SSH provisioning form and machine SSH management form poll the host list automatically (15 seconds) and provide a **Refresh hosts** action. Online/offline discovered hosts are merged with the explicit allowlist without duplicating already configured entries.
- Replaced the hardcoded example hostname in both forms with the generic placeholder `host.example.com`.
- Updated configuration examples, deployment/security/operations/docker/native installation documentation, and added unit, route and Playwright coverage for discovery parsing, caching, fail-closed staleness, validation and UI refresh.

## Compatibility

- Channel: stable
- Database migration: `0012_provisioning_keys` (unchanged from 0.3.3)
- Agent protocol: 1 (unchanged); agent version remains `0.8.0`
- API: `v1` (unchanged)
- `PROVISIONING_TAILSCALE_DISCOVERY` defaults to `false`, so existing installations keep their current `PROVISIONING_ALLOWED_HOSTS` behavior until explicitly enabled.

## Upgrade instructions

1. Create and verify a SQLite backup before upgrading, as with every server release.
2. Native Rackonte installations: 0.3.3 → 0.3.4 keeps the same database migration, so the existing coordinator can install it normally. To enable discovery, add `PROVISIONING_TAILSCALE_DISCOVERY=true` (and optionally `PROVISIONING_TAILSCALE_BIN=/usr/bin/tailscale`) to `/etc/rackonte/rackonte.env`, ensure the `rackonte` and `rackonte-provisioner` accounts can execute `tailscale status --json`, then restart both services. Consider removing `*.tailnet.ts.net` wildcards from `PROVISIONING_ALLOWED_HOSTS` in favor of explicit hosts plus discovered peers.
3. Docker Compose and Dokploy installations: pin the `0.3.4` server image tag, preserve persistent data volumes and SSH key configuration, and redeploy normally. The container users need access to the `tailscale` CLI and tailnet socket to use discovery.
4. Manual native archive upgrades remain supported: verify the release archive/checksums, stop `rackonte-provisioner.service` and `rackonte.service`, replace only application files under `/opt/rackonte/releases/0.3.4` and update `/opt/rackonte/current`, then start `rackonte.service` and verify `/api/v1/health` version `0.3.4`, `/api/v1/ready`, login and telemetry before starting the provisioner and updater services.

## Rollback considerations

- 0.3.4 does not add a database migration, so rolling back to 0.3.3 keeps the same schema; still preserve the pre-upgrade backup.
- Removing the new environment variables disables discovery without affecting the static `PROVISIONING_ALLOWED_HOSTS` behavior.
- Preserve `/etc/rackonte/rackonte.env`, `/var/lib/rackonte/`, `/var/lib/rackonte-updater/` backups and `/etc/rackonte/ssh-keys/` across upgrades and rollbacks. Database backups do not include private SSH keys.
