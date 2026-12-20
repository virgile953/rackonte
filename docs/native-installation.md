# Native Linux installation (systemd)

This walkthrough installs the dashboard, API and agent ingress as a normal systemd service on a
Linux host. Docker users should follow [docker.md](docker.md).

Supported hosts: Ubuntu 24.04 LTS or Debian 12 on x86-64 or ARM64. Other modern Linux
distributions work with equivalent service and package commands, but are not part of the tested
matrix.

## 1. Packages and accounts

```bash
sudo apt update
sudo apt install -y curl unzip openssl
curl -fsSL https://bun.sh/install | bash   # installs Bun for the deployment user
```

Install Bun system-wide if systemd must execute it outside a login shell, for example to
`/usr/local/bin/bun`, or set an absolute path in the unit.

Create the unprivileged service account and directories:

```bash
sudo useradd --system --home /var/lib/monitoring --shell /usr/sbin/nologin monitoring
sudo install -d -o monitoring -g monitoring -m 2770 /var/lib/monitoring
sudo install -d -o monitoring -g monitoring -m 0700 /var/lib/monitoring/backups
sudo install -d -o root -g monitoring -m 0750 /etc/monitoring
sudo install -d -o monitoring -g monitoring -m 0755 /opt/monitoring/artifacts/agent
```

The service must be able to write `DATABASE_PATH`, `BACKUP_DIR`, `DATA_DIR` and
`AGENT_ARTIFACTS_DIR`. Do not run it as root.

## 2. Install and build

```bash
sudo install -d -o monitoring -g monitoring /opt/monitoring
sudo -u monitoring git clone <repository> /opt/monitoring
cd /opt/monitoring
sudo -u monitoring bun install --frozen-lockfile
sudo -u monitoring bun run build
```

A release tarball from `bun run package:deploy` can be unpacked instead of cloning. The build output
is `apps/server/dist/index.js` and `apps/web/dist/`.

## 3. Configuration

Create `/etc/monitoring/monitoring.env` from `.env.production.example` and edit it:

```bash
sudo cp /opt/monitoring/.env.production.example /etc/monitoring/monitoring.env
sudo chown root:monitoring /etc/monitoring/monitoring.env
sudo chmod 0640 /etc/monitoring/monitoring.env
sudo -e /etc/monitoring/monitoring.env
```

At minimum set:

```dotenv
NODE_ENV=production
APP_URL=https://monitoring.example.com
APP_PORT=3000
APP_BIND_HOST=127.0.0.1
AGENT_PUBLIC_URL=https://agents.example.com
AGENT_PORT=3001
AGENT_BIND_HOST=127.0.0.1
DATA_DIR=/var/lib/monitoring
DATABASE_PATH=/var/lib/monitoring/monitoring.sqlite
BACKUP_DIR=/var/lib/monitoring/backups
STATIC_DIR=/opt/monitoring/apps/web/dist
AGENT_ARTIFACTS_DIR=/opt/monitoring/artifacts/agent
AGENT_LATEST_VERSION=0.7.0
BETTER_AUTH_SECRET=<independent 48+ character secret>
MACHINE_TOKEN_PEPPER=<independent 48+ character secret>
ENCRYPTION_KEY=<independent 48+ character secret>
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=<at least 12 characters>
DASHBOARD_PUBLIC=false
TRUSTED_PROXIES=127.0.0.1,::1
LOG_LEVEL=info
```

Generate each secret with `openssl rand -base64 48`; never reuse one. Production startup rejects a
weak auth secret or an HTTP `APP_URL` unless `ALLOW_INSECURE_HTTP=true` is deliberately set for an
evaluation installation. Remove `ADMIN_PASSWORD` after the first administrator exists if preferred.

The bind addresses are local sockets. `APP_URL` and `AGENT_PUBLIC_URL` are the externally advertised
origins that browsers and agents use. See the terminology table in
[deployment.md](deployment.md#terminology).

## 4. Migrations and service

Migrations run automatically at startup. Install the unit from the repository:

```bash
sudo cp /opt/monitoring/deploy/systemd/monitoring.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now monitoring
sudo systemctl status monitoring
curl -fsS http://127.0.0.1:3000/api/v1/ready
```

If `apps/server/dist` is missing, `bun run build` was not run as the deployment user or the unit's
`ExecStart` path does not match the installation directory. Inspect:

```bash
journalctl -u monitoring -n 100 --no-pager
```

The unit runs with `ProtectSystem=strict`, a writable `/var/lib/monitoring`, a memory limit and a
30-second stop timeout. Adjust paths in the unit only if the installation directory differs from
`/opt/monitoring`.

## 5. Reverse proxy and HTTPS

The dashboard and agent ingress are separate listeners:

- `monitoring.example.com` → `127.0.0.1:3000` (also `/ws/dashboard`)
- `agents.example.com` → `127.0.0.1:3001` (also `/ws/agent`)

Use [`deploy/caddy/Caddyfile`](../deploy/caddy/Caddyfile) or the Traefik examples. WebSocket upgrade
support and a timeout of at least 60 seconds are required. Forward `X-Forwarded-Proto` and
`X-Real-IP` only from trusted proxies, and list those proxy addresses in `TRUSTED_PROXIES`.

For a Tailscale-only deployment, bind Caddy or Traefik to the tailnet address, keep
`DASHBOARD_PUBLIC=false`, and do not publish ports 3000/3001 publicly. Tailscale is optional; the
application works over HTTPS without it.

## 6. First-run checks

1. Sign in and enable TOTP under **Settings → Authentication**.
2. Confirm **Settings → General** shows the configured public URL.
3. Enroll the monitoring host itself; see [agent-installation.md](agent-installation.md).
4. Add and test a notification destination.
5. Create and verify a backup.
6. Configure retention and alert rules for your fleet.

## 7. Agent artifacts and signing

Build the agent on the server or a trusted build host:

```bash
openssl genpkey -algorithm ed25519 -out /etc/monitoring/agent-signing-private.pem
openssl pkey -in /etc/monitoring/agent-signing-private.pem -pubout \
  -out /etc/monitoring/agent-signing-public.pem
AGENT_SIGNING_PRIVATE_KEY=/etc/monitoring/agent-signing-private.pem \
  bun run agent:build
```

Copy `artifacts/agent/` to `AGENT_ARTIFACTS_DIR`, set `AGENT_SIGNING_PUBLIC_KEY` to the public PEM
and `AGENT_LATEST_VERSION` to the built version. Keep the private key offline; the server verifies
manifests and never needs it. Unsigned manifests are accepted only outside production.

## 8. Optional provisioning worker

Provisioning is a separate systemd service with its own account and SSH keys. It is disabled by
default. Follow [deployment.md](deployment.md#3-restricted-ssh-provisioning-worker-optional) for
accounts, key permissions, host-key approval, the database-sharing drop-in and the unit
installation. Set `OPERATING_MODE=managed` (SSH operations) or `OPERATING_MODE=provisioning`
(installs, agent updates and rollbacks) in `monitoring.env`/`provisioner.env`, with
`PROVISIONING_ALLOWED_HOSTS` configured (or opt-in `PROVISIONING_TAILSCALE_DISCOVERY=true` with the
`tailscale` CLI executable by both server and provisioner accounts); legacy
`PROVISIONING_ENABLED=true` maps to `provisioning`.
Do not start the worker in `monitoring` mode.

## 9. Upgrade and rollback

```bash
sudo systemctl stop monitoring
sudo -u monitoring git -C /opt/monitoring pull --ff-only
sudo -u monitoring bun install --frozen-lockfile
sudo -u monitoring bun run build
sudo systemctl start monitoring
sudo systemctl status monitoring
```

Back up the database before an upgrade. Migrations are forward-only; a rollback uses the previous
application version with the pre-upgrade database backup, not a reverse migration.

## 10. Uninstall

Stop and disable the service first:

```bash
sudo systemctl disable --now monitoring
sudo rm /etc/systemd/system/monitoring.service
sudo systemctl daemon-reload
```

Keep `/var/lib/monitoring` if you may reinstall. Removing it permanently deletes the database,
backups and agent artifacts. The application user and `/etc/monitoring/monitoring.env` can be
removed after the data has been archived.

## Prebuilt native archives

Prebuilt native server archives (`monitoring-server-linux-amd64.tar.gz` and
`monitoring-server-linux-arm64.tar.gz`) are supported distribution artifacts alongside systemd
templates. Archives are runtime-dependent and require Bun >= 1.3 on the host; they are not standalone
executables. They include the compiled server, provisioning worker, backup worker, compiled frontend,
migrations, deployment templates, environment example and version metadata, but no databases,
secrets, local environment files, private keys or backups. Verify `checksums.txt`, signatures and
metadata with the release verification command before extracting; keep persistent `DATA_DIR`,
`DATABASE_PATH`, `BACKUP_DIR` and `ARTIFACT_CACHE_DIR` outside the application directory. Upgrade
procedure and rollback backup requirement are documented in [upgrading.md](upgrading.md) and
[rollback.md](rollback.md). Official archives are published as immutable GitHub Release assets for
`server-v<version>` after activation of the repository signing identity; local and private signed
releases remain supported.

See [Rackonte server updates](server-updates.md) for the native coordinator (default for Rackonte
native layouts), operator policy (`manual` or `dashboard-approved`), backup ownership and recovery
limits. `deploy/scripts/setup-coordinator.sh` installs the service identities/permissions and can
initialize an explicit policy with `RACKONTE_COORDINATOR_POLICY=dashboard-approved`; existing
installations keep their operator configuration unless they explicitly migrate. Run
`bun run update:doctor` before changing policy or coordinator trust files.
