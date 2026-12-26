# Rackonte

Every server has a story.

See [existing installation migration](docs/migrating-to-rackonte.md) and [optional native updates](docs/server-updates.md).
Self-hosted infrastructure monitoring and fleet management.
One Bun process serves the REST API, two WebSocket endpoints and the compiled React frontend;
SQLite is the only datastore. Agents are standalone Go executables that push telemetry outbound
over Tailscale or HTTPS.

**Deployment:** single self-hosted Bun process; dashboard and agent ingress are separate listeners that
can be published under different hostnames. See [`docs/deployment.md`](docs/deployment.md).

## Racky mascot

Racky, the Rackonte raccoon, appears in the login experience, sidebar, empty states, software updates, backups and application error pages, with animated monitoring states, password-privacy eye covering and local reduced-motion/static/hidden preferences. The mascot is presentation-only and never determines health or performs operations. See [docs/frontend/racky.md](docs/frontend/racky.md) and run `bun run brand:generate` to rebuild derived branding assets.

## What is implemented

- Machine inventory with stable machine identities, enrollment tokens, approval and recovery.
- Standalone Go agents for Linux (`amd64`/`arm64`) and Windows (`amd64`), with native systemd or
  Windows service lifecycle, PowerShell installation, local telemetry buffering and reconnect.
- Real CPU, memory, filesystem, disk I/O, network, temperature, hardware, OS update (Linux apt),
  services, container (optional) and Tailscale collection, with native Windows collectors using
  platform APIs rather than per-sample PowerShell/WMI polling.
- Machine process view with CPU, CPU-lazy, resident memory, sorting, filtering and per-process
  CPU/memory history. Commands are executable names only; arguments and environments are never sent.
- Live dashboard over WebSocket, history over REST, time-series rollups and retention.
- First-class network accounting with per-interface counters, quotas, projections and gaps.
- Availability policies, incidents, alert rules, notification destinations (webhook, Discord,
  Telegram, SMTP) and synthetic HTTP/TCP/DNS/TLS monitors.
- Restricted SSH provisioning worker with host-key approval and a separate process.
- Controlled SSH machine actions with exact allowlists and typed confirmation.
- Manual per-machine iperf3 speedtests against external providers (default Scaleway Vitry) with
  live progress, source-machine selection and persisted history; see
  [`docs/speedtest.md`](docs/speedtest.md).
- Signed agent updates, explicit rollback and canary fleet rollouts.
- Distributed agent-to-agent latency matrix with Tailscale defaults.
- Local SQLite verified backups, agent releases, audit log, admin/viewer roles and TOTP 2FA.
- Bun tests, real-agent validation and Playwright browser tests.

The detailed architecture, security boundaries and limitations are in [`docs/`](docs/).

## Repository layout

```text
apps/server        Hono API, WebSocket hub, dashboard/agent listeners, provisioning worker
apps/web           React + Vite + TanStack frontend (shadcn/ui)
apps/agent         Go agent: supported runtime (`0.8.0`, stable, signed; Linux + Windows)
packages/protocol  Shared Zod protocol and DTO contracts
packages/database  Drizzle SQLite schema and migrations
packages/shared    Shared constants, formatting, time, redaction and crypto helpers
deploy             Docker, systemd, Caddy, Traefik, Tailscale and agent scripts
tests              Bun unit/integration tests and Playwright browser tests
docs               Deployment, architecture, security, backup, benchmark and limitation docs
```

## Quick start

Explore the dashboard without a real machine:

```bash
bun install
bun run demo
```

Demonstration mode uses an isolated `.demo/` database and a deterministic fictional fleet. It
prints the administrator credentials and the dashboard URL (`http://127.0.0.1:3100`). Remote
operations, provisioning, notifications, agent updates and public speedtests are disabled
server-side.

Develop from source:

```bash
bun install
bun run setup
bun run dev
```

`bun run setup` creates a local `.env`, generates development secrets, creates the data
directories and applies migrations. It is idempotent. Open <http://127.0.0.1:5173>; the API
listens on port 3000 and the agent ingress on 3001. Public registration is disabled.

Install for production: start with [docs/installation.md](docs/installation.md). The supported
paths are Docker Compose and native Linux with systemd, and each has a complete walkthrough.

## Release and distribution

Server and agent versions are independent (`version.json`). Official distribution is prepared for
the public repository `virgile953/rackonte`: GitHub Releases host immutable signed archives,
GitHub Container Registry hosts multi-architecture server images and GitHub Pages serves the signed
release catalog. Maintainer commands prepare/validate releases and GitHub Actions publish only
trusted tagged commits after signing and verification. No production release has been published
yet; activation requires provisioning the official signing key and enabling Pages as described in
[docs/release-publishing.md](docs/release-publishing.md). See also
[docs/maintainer-releases.md](docs/maintainer-releases.md), [docs/official-distribution.md](docs/official-distribution.md),
[docs/upgrading.md](docs/upgrading.md), [docs/server-updates.md](docs/server-updates.md) and
[docs/software-updates.md](docs/software-updates.md).

## Commands

```bash
bun run setup            # idempotent local configuration, secrets, directories, migrations
bun run dev              # API + Vite development servers
bun run demo             # isolated synthetic demonstration
bun run build            # production web + server bundles
bun run start            # run the built server
bun run typecheck        # every workspace
bun run lint
bun run format
bun run test             # Bun unit/integration tests
bun run test:go          # Go agent tests
bun run test:go:race     # Go race detector
bun run test:protocol    # cross-language JSON contract tests
bun run test:e2e         # Playwright
bun run check            # deterministic verification suite
bun run check:full       # check plus race detector and Playwright
bun run db:generate      # generate a Drizzle migration from schema changes
bun run db:migrate       # apply pending migrations
bun run agent:build      # Go agent release for linux amd64/arm64 + windows amd64
bun run release:build    # signed server + agent release set into isolated output
bun run release:dry-run  # preflight + ephemeral-test-key build and verification (no publication)
bun run release:verify   # verify checksums, signatures, metadata, SBOM and completeness
bun run release:rehearse # complete isolated local release/update rehearsal
bun run test:release     # release engineering and versioning tests
bun run test:docker:upgrade # two-version Docker upgrade preservation smoke test
bun run agent:dev        # run the agent against a local server
bun run seed:simulator   # seed a development database with simulated machines
```

The responsibilities of each verification command are documented in
[docs/development.md](docs/development.md#verification).

Agent artifacts and the release manifest are written to `artifacts/agent/`. The Go agent is the
supported release: `bun run agent:build` builds
Linux `amd64`/`arm64` and Windows `amd64`, marks them `stable`, preserves historical releases in the
manifest and Ed25519-signs it. In production the manifest must be signed;
see [docs/security.md](docs/security.md) and [apps/agent/README.md](apps/agent/README.md).
Hosts still running the retired TypeScript agent (0.3.0 or older) can follow
[docs/agent-migration.md](docs/agent-migration.md).

## Enroll a machine

1. Sign in as an administrator and open **Agent deployments → Manual**.
2. Create a short-lived, single-use enrollment token (auto-approve or pending approval).
3. Choose the target platform:
   - **Linux**: run the generated command as root on the target machine:

     ```bash
     curl -fsSL "https://monitoring.example.com/install.sh?token=enr_..." | sudo bash
     ```

     The agent starts under systemd as the unprivileged `monitoring-agent` user, enrolls outbound,
     and begins sending heartbeats and telemetry. The token cannot be reused.
   - **Windows**: in an elevated PowerShell session on Windows 10/11 or Server 2016+ (`amd64`),
     download and run the installer with the server URL and enter the enrollment token at the secure
     prompt:

     ```powershell
     $p = Join-Path $env:TEMP 'install-rackonte.ps1'
     Invoke-WebRequest -UseBasicParsing 'https://monitoring.example.com/install.ps1' -OutFile $p
     powershell -NoProfile -ExecutionPolicy Bypass -File $p -ServerUrl 'https://monitoring.example.com'
     ```

     The native `RackonteAgent` service installs with the privileged `RackonteAgentUpdater` helper.
     See [docs/windows-agent.md](docs/windows-agent.md) for unattended/offline options, service
     management, updates, rollback, permissions and troubleshooting.

SSH-based installation is available for Linux through **Agent deployments → SSH provisioning** after
an SSH host key has been explicitly approved; Windows agents are installed with the PowerShell
installer instead.

Uninstall and credential recovery commands are documented in
[docs/deployment.md](docs/deployment.md#agent-operations).

## Production

The supported deployment paths are Docker Compose or a dedicated Linux host with systemd and
Caddy/Traefik. The central application runs as a normal monitored machine with its own agent.
Start with [docs/installation.md](docs/installation.md), then follow
[docs/docker.md](docs/docker.md) or [docs/native-installation.md](docs/native-installation.md).
The full operational reference, including provisioning and signing, is in
[docs/deployment.md](docs/deployment.md).

## License

No license has been selected yet. Add a `LICENSE` file before accepting external contributions or
redistributing the project.

## Documentation

- [Installation overview](docs/installation.md)
- [Development and verification](docs/development.md)
- [Configuration reference](docs/configuration.md)
- [Centralized agent configuration](docs/agent-configuration.md)
- [Docker Compose](docs/docker.md)
- [Native Linux](docs/native-installation.md)
- [Windows agent](docs/windows-agent.md)
- [Agent installation](docs/agent-installation.md)
- [Architecture](docs/architecture.md)
- [Deployment reference](docs/deployment.md)
- [Operations runbook](docs/operations.md)
- [Agent protocol](docs/agent-protocol.md)
- [Agent compatibility policy](docs/agent-compatibility.md)
- [Versioning](docs/versioning.md)
- [Releases](docs/releases.md)
- [Release engineering](docs/release-engineering.md)
- [Software updates](docs/software-updates.md)
- [Racky mascot](docs/frontend/racky.md)
- [Update sources and offline operation](docs/update-sources.md)
- [Upgrading](docs/upgrading.md)
- [Rollback](docs/rollback.md)
- [Security](docs/security.md)
- [Backups and recovery](docs/backups.md)
- [Benchmarks](docs/benchmarks.md)
- [Limitations](docs/limitations.md)
