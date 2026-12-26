# Deployment

## 1. Prerequisites

- Ubuntu 24.04 LTS or Debian 12 (x86-64 or ARM64), 1 vCPU / 1 GB RAM minimum.
- Bun 1.3+.
- A domain name, and Caddy or Traefik for HTTPS.
- Tailscale on the monitoring host and on monitored machines (recommended).
- OpenSSH client only on the **provisioning worker**, never exposed to the browser.

The default operating mode is `OPERATING_MODE=monitoring` (monitoring only). It needs no SSH
client, no SSH keys, no provisioning worker, and no administrative host privileges. Outbound network
access is used for configured notifications, synthetic monitors and optional speedtests; inbound
access is limited to the dashboard and agent ports, with a persistent directory for SQLite, backups
and artifacts. It does not require PostgreSQL, Redis, Kubernetes, Cloudflare or another SaaS.

Management and provisioning are separate opt-ins:

| Mode           | Management worker | SSH provisioning / updates                                                                   | Typical installation                                                       |
| -------------- | ----------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `monitoring`   | Off               | Off                                                                                          | Telemetry, alerts, dashboards, read-only use                               |
| `managed`      | On                | Off (Windows helper updates allowed when per-machine remote management and capability allow) | Adds allowlisted remote operations and Windows helper updates/rollbacks    |
| `provisioning` | On                | On                                                                                           | Adds SSH installs, Linux updates and rollbacks plus Windows helper updates |

### Terminology

| Term                     | Meaning                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Dashboard URL            | Externally advertised base URL of the web UI (`APP_URL`).                                                    |
| Dashboard listener       | Local socket the Bun server binds for the UI and REST API (`APP_BIND_HOST:APP_PORT`).                        |
| Agent public URL         | Externally advertised base URL agents enroll against and connect to (`AGENT_PUBLIC_URL`).                    |
| Agent ingress listener   | Local socket the second Bun server binds for agent enrollment and WebSockets (`AGENT_BIND_HOST:AGENT_PORT`). |
| Data directory           | Writable state root (`DATA_DIR`); contains the SQLite database and known-hosts state.                        |
| Database path            | SQLite file (`DATABASE_PATH`), normally inside the data directory.                                           |
| Backup directory         | Verified SQLite backups (`BACKUP_DIR`).                                                                      |
| Agent artifact directory | Signed agent binaries and `manifest.json` (`AGENT_ARTIFACTS_DIR`).                                           |

`*_BIND_HOST` values are internal addresses. `APP_URL` and `AGENT_PUBLIC_URL` are externally
reachable origins; a reverse proxy terminates TLS and forwards to the bind addresses. Keep the
dashboard and agent ingress on separate hostnames (or ports) so agent traffic can be firewalled
independently.

## 2. Systemd installation (standalone VPS)

Create service accounts and directories:

```bash
sudo useradd --system --home /var/lib/monitoring --shell /usr/sbin/nologin monitoring
sudo useradd --system --user-group --create-home --home /var/lib/monitoring-provisioner \
  --shell /usr/sbin/nologin monitoring-provisioner
sudo install -d -o monitoring -g monitoring -m 2770 /var/lib/monitoring
sudo install -d -o monitoring -g monitoring -m 0700 /var/lib/monitoring/backups
sudo install -d -o root -g monitoring -m 0750 /etc/monitoring
sudo install -d -o monitoring-provisioner -g monitoring-provisioner -m 0700 /etc/monitoring/ssh-keys
sudo install -d -o monitoring-provisioner -g monitoring-provisioner -m 0700 \
  /var/lib/monitoring-provisioner/known-hosts
```

Install the release under `/opt/monitoring` (tarball from `bun run package:deploy` or a git
checkout), then build it as the deployment user:

```bash
cd /opt/monitoring
bun install --frozen-lockfile
bun run build
```

Create `/etc/monitoring/monitoring.env` from `.env.production.example`. At minimum:

```dotenv
NODE_ENV=production
APP_URL=https://monitoring.example.com
APP_PORT=3000
APP_BIND_HOST=127.0.0.1
AGENT_PORT=3001
AGENT_BIND_HOST=127.0.0.1
AGENT_PUBLIC_URL=https://agents.example.com
DATA_DIR=/var/lib/monitoring
DATABASE_PATH=/var/lib/monitoring/monitoring.sqlite
BACKUP_DIR=/var/lib/monitoring/backups
AGENT_ARTIFACTS_DIR=/opt/monitoring/artifacts/agent
AGENT_LATEST_VERSION=0.9.0
STATIC_DIR=/opt/monitoring/apps/web/dist
BETTER_AUTH_SECRET=<48+ random chars>
MACHINE_TOKEN_PEPPER=<48+ random chars>
ENCRYPTION_KEY=<48+ random chars>
ADMIN_EMAIL=you@example.com
ADMIN_PASSWORD=<at least 12 characters>
OPERATING_MODE=monitoring
DASHBOARD_PUBLIC=false
TRUSTED_PROXIES=127.0.0.1,::1
LOG_LEVEL=info
```

`OPERATING_MODE=monitoring` is the recommended default for a new internet-visible installation.
Legacy `PROVISIONING_ENABLED=true` without `OPERATING_MODE` is mapped to `provisioning` at startup;
an explicit non-provisioning `OPERATING_MODE` combined with `PROVISIONING_ENABLED=true` is rejected.
The selected mode is logged at startup and shown in **Settings → General**.

Generate independent secrets with `openssl rand -base64 48`. Never reuse one value. The server
refuses to start in production without a strong auth secret and an HTTPS `APP_URL`, unless
`ALLOW_INSECURE_HTTP=true` is deliberately set.

Set ownership and install the units:

```bash
sudo chown root:monitoring /etc/monitoring/monitoring.env
sudo chmod 0640 /etc/monitoring/monitoring.env
sudo cp deploy/systemd/monitoring.service /etc/systemd/system/
# Needed only when the provisioner shares the SQLite WAL:
sudo install -d /etc/systemd/system/monitoring.service.d
sudo cp deploy/systemd/monitoring-db-sharing.conf \
  /etc/systemd/system/monitoring.service.d/provisioning-db.conf
sudo systemctl daemon-reload
sudo systemctl enable --now monitoring
curl -fsS http://127.0.0.1:3000/api/v1/ready
```

Migrations run automatically at startup. The first administrator is created from the environment
only when the user table is empty. Remove `ADMIN_PASSWORD` from the environment after bootstrap if
you prefer, but keep the remaining secrets.

### Agent artifacts and signing

The supported agent is the Go implementation in `apps/agent`. Build all three targets (Linux `amd64`/`arm64` and Windows `amd64`) on a Linux host with Go 1.27+:

```bash
openssl genpkey -algorithm ed25519 -out /etc/monitoring/agent-signing-private.pem
openssl pkey -in /etc/monitoring/agent-signing-private.pem -pubout -out /etc/monitoring/agent-signing-public.pem
AGENT_SIGNING_PRIVATE_KEY=/etc/monitoring/agent-signing-private.pem bun run agent:build
```

`bun run agent:build` compiles the Go agent for Linux `amd64`/`arm64` and Windows `amd64`, updates
`artifacts/agent/manifest.json` as `stable`, preserves historical releases already in that manifest
(including the Bun `0.1.0`–`0.3.0` history), and signs the manifest. The legacy TypeScript agent
source has been retired; see [`agent-migration.md`](agent-migration.md).

Copy `artifacts/agent/` to `AGENT_ARTIFACTS_DIR` and set `AGENT_SIGNING_PUBLIC_KEY` to the public
PEM and `AGENT_LATEST_VERSION=0.9.0`. Production release sync rejects unsigned or invalid
manifests. Keep the private key offline; it is only needed when publishing a release.
See [release-signing.md](release-signing.md) for verification, rotation and custom signing keys.

## 3. Optional remote management

Remote management is explicitly opt-in and requires a separate worker process with narrowly scoped
SSH access. It is off in the default monitoring-only installation. Enable it only on installations
that need to execute allowlisted machine operations (service, container, backup, reboot/shutdown,
Wake-on-LAN and agent commands).

### 3.1 Enable managed operations

1. Set `OPERATING_MODE=managed` in `/etc/monitoring/monitoring.env` (or `provisioning` if installs
   and agent updates are also required). Both processes read this file; legacy
   `PROVISIONING_ENABLED=true` maps to `provisioning` only when `OPERATING_MODE` is unset.
2. Install and start the isolated `monitoring-provisioner` service below. It is the only component
   that opens SSH connections, reads the final key directory, or stores generated/uploaded private
   keys; the dashboard/server process never stores final keys and only writes transient upload
   handoff files to the shared inbox.
3. In **Deployments → SSH provisioning**, generate an Ed25519 deployment key or upload an unencrypted
   OpenSSH private key, or place a dedicated drop-in key in `PROVISIONING_KEY_DIR`. Authorize its
   public key on target machines for an account with only the sudo rights required by the enabled
   actions.
4. Add target hostnames to `PROVISIONING_ALLOWED_HOSTS` (exact names or `*.suffix`), or set
   `PROVISIONING_TAILSCALE_DISCOVERY=true` to discover peers from `tailscale status --json`, and
   approve each observed SSH host key fingerprint in the UI after comparing it with an independent
   source.
5. On each machine, explicitly enable remote management with host, port, username and credential
   reference. Enabling management does not grant actions by itself: service, container and backup
   targets must be explicitly authorized per machine. Container actions use immutable container ids,
   not names. Jobs requiring sudo fail closed when the machine is not observed to support
   passwordless sudo.

In `managed` mode the worker executes allowlisted SSH operations and Wake-on-LAN; installs, agent
updates and rollbacks remain disabled until `OPERATING_MODE=provisioning`.

### 3.2 Supported operations and least privilege

- Operations are fixed templates from `packages/provisioning/src/actions.ts`; there is no arbitrary
  shell, general-purpose terminal, SCP path or user-supplied command endpoint.
- Service and backup actions require an exact per-machine authorization; container actions require
  an exact immutable container id authorization; Wake-on-LAN requires a configured relay that is
  itself management-enabled with an approved host key.
- Reboot and shutdown require typed confirmation, are suppressed from availability alerts while
  running, and are only considered successful after the expected reconnection or disconnect is
  observed.
- SSH accounts should have passwordless sudo only if sudo-requiring actions are needed; otherwise
  configure `PasswordlessSudo=false` (or use an account without sudo) and those actions fail with
  `sudo_unavailable`. Do not grant unrestricted sudo to enable monitoring; a normal read-only
  monitoring installation needs none.
- The worker re-evaluates policy at execution time. If the mode, machine management settings,
  allowlist, host-key approval, target authorization, sudo availability or demo mode changed after a
  job was queued, the job fails closed with a stable reason code instead of executing.

### 3.3 Disable, revoke and audit

- **Disable management:** set `OPERATING_MODE=monitoring` (and stop/disable the provisioner), then
  restart the server. Mode changes do not delete machine configuration, authorization records or
  job history. Pending jobs fail closed with `management_disabled` or `provisioning_disabled` when
  the worker next evaluates them.
- **Revoke a target:** remove the machine's service/container/backup authorization, disable remote
  management for the machine, or remove its host from `PROVISIONING_ALLOWED_HOSTS` (or remove the
  peer from the tailnet when using Tailscale discovery). Pending jobs fail closed with
  `target_revoked`, `management_disabled` or `host_not_allowed`.
- **Revoke a host key:** remove the fingerprint approval; pending jobs fail with
  `host_key_not_approved` and the host must be rescanned and approved.
- **Revoke SSH credentials:** remove the key file from `PROVISIONING_KEY_DIR` (the worker removes
  stale metadata on its next sync; UI deletion is not implemented) and remove the public key from
  targets. Credential references never expose key material through the API.
- **Inspect history:** use **Machines → machine → Operations**, `GET /api/v1/machines/:id/operations`,
  `GET /api/v1/provisioning/jobs/:id`, or **Audit logs** (administrators). Job creation, cancellation,
  worker completion/failure and configuration changes are recorded with actor, action, target and
  timestamp; stored job output is redacted.

### 3.4 Optional provisioning worker (installs, updates, rollbacks)

If the dashboard reports **SSH provisioning is disabled on this server**, that is expected until all
of the following are true:

1. `OPERATING_MODE=provisioning` (or legacy `PROVISIONING_ENABLED=true` with no `OPERATING_MODE`) in
   the central environment.
2. The isolated `monitoring-provisioner` worker is installed, running and using the same database.
3. A generated, uploaded or drop-in deployment SSH private key exists under `PROVISIONING_KEY_DIR`
   and its public key is authorized on the target for a deployment account with narrowly scoped sudo
   rights.
4. The target hostname is present in `PROVISIONING_ALLOWED_HOSTS` or discovered from a fresh
   Tailscale status snapshot, and its observed host key has been explicitly approved in the UI.

Do not enable provisioning by copying a personal SSH key or by using a password login. Generate a
deployment-only key, authorize it on the target, then enable the worker. Enable it only on hosts that
need automatic installation:

Add the provisioning settings to the **central** `/etc/monitoring/monitoring.env` (both processes
read it). The worker unit also reads `/etc/monitoring/provisioner.env` for values unique to the
worker:

```dotenv
OPERATING_MODE=provisioning
PROVISIONING_ALLOWED_HOSTS=server1.example.com
PROVISIONING_TAILSCALE_DISCOVERY=false
# PROVISIONING_TAILSCALE_BIN=/usr/bin/tailscale
PROVISIONING_KEY_DIR=/etc/monitoring/ssh-keys
PROVISIONING_KEY_INBOX_DIR=/var/lib/monitoring/key-inbox
PROVISIONING_ARTIFACTS_DIR=/opt/monitoring/artifacts/agent
PROVISIONING_KNOWN_HOSTS_DIR=/var/lib/monitoring-provisioner/known-hosts
```

`/etc/monitoring/provisioner.env` only needs the worker-specific path when it differs from the
central value:

```dotenv
PROVISIONING_KNOWN_HOSTS_DIR=/var/lib/monitoring-provisioner/known-hosts
```

The two processes share SQLite. The provisioner runs as `monitoring-provisioner` with supplementary
group `monitoring`; the main unit uses the `monitoring-db-sharing.conf` drop-in (`UMask=0007`). Set
the data directory to mode `2770` and existing database/WAL/SHM files to `0660`. The backups
directory stays mode `0700` owned by `monitoring`. Do not weaken the database to world-readable.

Dedicated deployment keys live in `/etc/monitoring/ssh-keys/` (one file per credential reference,
owned by `monitoring-provisioner`, mode 0600, directory `monitoring-provisioner:monitoring-provisioner`
mode 0700). You can generate an Ed25519 key or upload an unencrypted OpenSSH private key from
**Deployments → SSH provisioning**, or place drop-in files there manually. OpenSSH rejects
group-readable private keys, so files must remain mode 0600. Add the corresponding public key from
the UI (or `.pub` file) to the deployment account on target machines with only the sudo rights
required for installation. The worker refuses hosts outside the allowlist, never disables host-key
verification, and requires an administrator-approved SSH fingerprint before a job can start. The
main web process never executes SSH and cannot read the final private key directory; browser uploads
write a temporary mode-0640 file into the shared `PROVISIONING_KEY_INBOX_DIR`, which the worker
consumes and deletes after installing the final mode-0600 key.

Start it:

```bash
sudo cp deploy/systemd/monitoring-provisioner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now monitoring-provisioner
sudo systemctl is-active monitoring monitoring-provisioner
```

If management and provisioning are disabled, do not start the worker. Keep `OPERATING_MODE=monitoring`
(and `PROVISIONING_ENABLED=false` if present).

## 4. Reverse proxy and DNS

Use the examples in `deploy/caddy/Caddyfile` or `deploy/traefik/`. The dashboard and agent ingress
must use different hostnames or ports:

- Dashboard: `monitoring.example.com` → `127.0.0.1:3000` (WebSocket `/ws/dashboard`).
- Agents: `agents.example.com` → `127.0.0.1:3001` (WebSocket `/ws/agent`).

Both need WebSocket upgrade support and timeouts of at least 60 seconds. Forward
`X-Forwarded-Proto` and `X-Real-IP`, and list the proxy address in `TRUSTED_PROXIES`; do not trust
forwarded headers from arbitrary clients.

### Private Tailscale-first deployment

Preferred: expose only the Tailscale interface and do not publish DNS publicly.

1. Put the server and administrators in the tailnet; apply `deploy/tailscale/grants.hujson` as a
   starting policy.
2. Point private DNS at the server's Tailscale IP, or use the MagicDNS name.
3. Use Caddy `tls internal` or a Tailscale-issued certificate (for a `*.ts.net` name) and bind the
   listener to the Tailscale address. A firewall should reject public 3000/3001/443.
4. Set `DASHBOARD_PUBLIC=false`. The application additionally rejects dashboard/API requests from
   non-private addresses unless explicitly made public.

Public HTTPS remains supported: set `DASHBOARD_PUBLIC=true`, rely on application authentication,
and keep `/ws/agent` on the separate agent hostname. Public access increases exposure and should be
a deliberate choice.

## 5. Docker and Dokploy

The image and Compose file are defined in `deploy/docker/`. A clean checkout builds a local image
without a registry; the complete walkthrough, including secrets, ports, persistence, upgrades and
the optional provisioning profile, is in [docker.md](docker.md).

For Dokploy, create a Compose application from `deploy/docker/compose.yaml`, set the same
environment variables, mount a persistent volume at `/var/lib/monitoring`, and add the agent
artifact directory if SSH provisioning is used. Do not mount `/var/run/docker.sock` into the
monitoring container. For Dokploy/Traefik labels, adapt
`deploy/traefik/docker-labels.yml` and keep the two hostnames separate.

## 6. First-run sequence

1. Sign in at the dashboard and enable TOTP under **Settings → Authentication**.
2. Confirm **Settings → General** shows the correct public URL.
3. Add a notification destination and use **Test**.
4. Enroll the monitoring host itself with an agent (manual install).
5. If needed, add provider quota groups and mark accounting interfaces per machine.
6. Configure important systemd services and alert rules.
7. Add a synthetic HTTPS monitor for the dashboard from an external Uptime Kuma instance.
8. Create and verify a backup before relying on the system.

## Agent operations

Deleting a machine from its dashboard page (fresh administrator session) asks the agent to
uninstall itself, removes the host service/config/data/service account through the installed
`rackonte-agent-uninstall.path` helper, and then deletes the machine and all its local data. Agents
that are offline, too old to advertise `self-uninstall`, or have
`localRestrictions.disableRemoteManagement: true` require explicit **Delete locally only**
(`DELETE /api/v1/machines/:id` with `{"force":true}`), which leaves the agent installed for manual
removal. See [agent-installation.md](agent-installation.md#uninstall).

Uninstall but keep identity/data:

```bash
sudo systemctl disable --now rackonte-agent-uninstall.path monitoring-agent.service
sudo rm -f /etc/systemd/system/monitoring-agent.service /etc/systemd/system/rackonte-agent.service \
  /etc/systemd/system/rackonte-agent-uninstall.path /etc/systemd/system/rackonte-agent-uninstall.service \
  /usr/local/bin/monitoring-agent /usr/local/bin/rackonte-agent
sudo rm -rf /usr/local/lib/rackonte-agent
sudo systemctl daemon-reload
```

Full uninstall including buffered data and the dedicated user:

```bash
sudo deploy/scripts/uninstall-agent.sh --purge
```

Reinstall or rotate credentials on a machine that cannot use SSH:

1. In **Agent deployments → Manual**, create a token with kind **recover** bound to the existing
   machine.
2. Rerun the installer with explicit recovery enabled: Linux uses
   `/install.sh?token=<RECOVERY_TOKEN>&recover=1` (or `monitoring-agent enroll --replace-identity
   --config /etc/monitoring-agent/agent.json` with the token on stdin); Windows uses
   `-RecoverIdentity` on the existing enrolled installation. The installer requires the existing
   configuration and preserves its identity, server URL and local settings; the agent receives a
   fresh machine credential and the server revokes previous credentials.
3. Confirm the machine returns to **Online** and the old token is marked used.

Existing machine credentials can also be revoked from the machine page (administrators only).

## Speedtest rollout

- Migration `0009` creates the external server registry, per-machine defaults and the extended
  speedtest history columns. It is applied automatically at startup.
- The factory registry is seeded once. Deleting a built-in is permanent until **Restore built-ins**
  or **Reset registry** is used in **Settings → Speedtests**.
- Global settings, per-machine overrides and the registry live in the database, not in environment
  variables. They apply to newly requested tests without restarting the server.
- Automatic port and server fallback requires a Go agent that advertises `speedtest-fallback`
  (0.6.0). Agents still on `0.5.0` receive the legacy single-target payload and run the test
  without fallback. The signed `0.6.3` release is published as `stable` for `amd64` and `arm64`
  and adds centralized agent configuration (`monitoring_config.v1`); set
  `AGENT_LATEST_VERSION=0.9.0` (the default in `.env.example`); agent 0.9.0 adds native Windows agent
  support alongside the existing Linux targets. Update the agents after publishing the signed release.
- The factory registry is TCP-only. UDP requires an explicitly configured UDP server and a maximum
  bitrate; never run recurring public bandwidth tests.

## Database and files

- `DATABASE_PATH`: SQLite database (WAL mode).
- `BACKUP_DIR`: verified local backups.
- `DATA_DIR`: agent buffer data only exists on monitored machines.
- `AGENT_ARTIFACTS_DIR`: release binaries and signed manifest.
- Static frontend: `STATIC_DIR` (defaults to the built web app).

The process handles SIGTERM/SIGINT, stops background jobs, closes WebSockets, checkpoints WAL and
closes SQLite. The systemd unit allows 30 seconds for this.
