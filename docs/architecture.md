# Architecture

## Server composition

`apps/server/src/index.ts` owns the process lifecycle: it starts the two Bun listeners, the
in-process workers and the shutdown sequence. `apps/server/src/app.ts` composes Hono middleware and
domain route modules; routes validate and authorize a request, then call an owning service.

```text
dashboard listener :3000          agent ingress :3001
  /api/v1/*  /ws/dashboard          /ws/agent  /speedtest/*  /api/v1/agents/enroll
        │                                  │
        └──────────────┬───────────────────┘
                       ▼
             Hono app + auth middleware
                       ▼
        modules/<domain>/routes.ts  (HTTP shape, policy)
                       ▼
        services/<domain>.ts + services/<domain>/
             (decisions, persistence, lifecycle)
                       ▼
     packages/database (Drizzle schema) ── SQLite WAL
```

Domain modules are deliberately thin. Cross-domain reads that need a stable shape live in a named
view service (`services/monitoring-views.ts`, `telemetry/history-reads.ts`) rather than inside a
route. The allowed dependency direction is `modules → services → packages/database`; packages never
import application code, and the web app never imports server or database modules. `bun run
quality:check` enforces the boundary and circular-import rules.

`apps/server/src/context.ts` composes the service graph once. Services receive the database, logger
and configuration explicitly; they are not global singletons. Shared helpers stay small and
domain-neutral in `packages/shared` and `packages/protocol`.

## Process model

Two listeners run from one Bun process:

| Listener      |          Default | Purpose                                                                               |
| ------------- | ---------------: | ------------------------------------------------------------------------------------- |
| Application   | `127.0.0.1:3000` | React frontend, `/api/v1`, Better Auth, `/ws/dashboard`                               |
| Agent ingress | `127.0.0.1:3001` | authenticated enrollment proxy, `/ws/agent`, legacy one-time `/speedtest/*` transfers |
| Provisioner   |      no listener | optional privileged worker for SSH provisioning and agent installation                |

The dashboard listener never accepts agent sockets and the agent listener serves no dashboard
assets. A reverse proxy maps them to separate hostnames; Tailscale ACLs can restrict agent ingress
to machines tagged as monitored. `apps/server/src/provisioner.ts` is a second, optional process
that shares SQLite and the enrollment service but has no HTTP listener. It is the only component
that opens SSH connections. Speedtest servers, global settings, per-machine defaults and snapshots
are persisted in SQLite and owned by the speedtest domain, not by a separate service.

The monitoring host runs the same agent as every other machine; there is no special local-only
telemetry path.

### Agent runtime

`apps/agent` is the supported agent runtime. It is a protocol-compatible Go implementation of the
original TypeScript agent, is built as a static Linux binary for `amd64` and `arm64` and a native
Windows `amd64` executable, speaks protocol v1, and uses the same `agent.json` format. Native
Windows support includes native service lifecycle, collectors, a constrained privileged updater
helper and the `monitoring_config.v1` capability for centrally managed agent configuration;
`speedtest-fallback` remains available for automatic port/server fallback.

Collectors run in independent goroutines with hard deadlines, and filesystem collection filters
`/proc/self/mounts` before statfs, skipping NFS/CIFS/SMB/FUSE-remote mounts. This keeps heartbeat and
WebSocket handling alive when a NAS mount is unavailable; see
[`apps/agent/README.md`](../apps/agent/README.md) for parity and remaining differences.

The agent accepts both legacy `config` messages and versioned `monitoringConfig` snapshots for
centrally managed monitoring preferences. Legacy partial updates still apply a semantic diff, while
versioned snapshots are validated, persisted separately from the local file and acknowledged with
`config_applied`; unchanged effective behavior does not restart collectors. Local `agent.json`
remains authoritative for identity, credentials, URL/TLS and local restrictions, and its monitoring
preferences are restored when a machine returns to local ownership. See
[agent-configuration.md](agent-configuration.md). Local `agent.json` identity changes still require
a restart.

`deploy/systemd/monitoring-agent.service` starts whichever signed binary is installed at
`/usr/local/bin/monitoring-agent`, so hosts that previously ran the TypeScript agent keep the same
unit and configuration file after migrating.

## Data flow

```text
Linux /proc /sys / sysfs or Windows native APIs/PDH/WMI ──► collectors ──► agent buffers ──► WSS /ws/agent
                                                            │
                 enrollment, authentication, sequence dedupe │
                                                            ▼
                                      TelemetryService ──► SQLite (WAL)
                                                            │
                rollups, retention, availability, alerts     ├──► /ws/dashboard
                network delta accounting                     └──► REST history/overview
```

- Agents always connect outbound. They expose no listener.
- Machine credentials are independent from dashboard sessions and cannot call admin APIs.
- The server uses receipt time for connectivity and the observation time for history. Late samples
  are stored but cannot overwrite newer live state.
- Telemetry is buffered in a bounded agent queue and acknowledged over the socket. Sequence numbers
  and a unique `(machine, session, sequence)` constraint make retries idempotent.
- Process lists travel as a separate bounded report rather than widening every telemetry snapshot.
  The agent reads `/proc/<pid>/stat` and resolves an executable basename only; command-line
  arguments and environment variables are never read or transmitted. Reports update an in-memory live
  snapshot, the durable JSON snapshot is throttled, and one-minute history keeps the busiest and
  largest processes. PID reuse is disambiguated by process start time.

### WebSocket lifecycle

Agent and dashboard sockets have separate owners in
[`apps/server/src/realtime.ts`](../apps/server/src/realtime.ts) and its `realtime/` modules. Each
socket is registered by identity, replaced sessions end the previous socket, and cleanup is guarded
so an old connection cannot remove a newer session. Sends are bounded: a slow client that accumulates
more than 1.5 MB is closed with a retryable code instead of growing an unbounded queue. Agent frames
are rate-limited and JSON-validated before dispatch. Dashboard subscriptions are removed on close,
and shutdown closes every socket and waits for the service lifecycle.

The browser owns one dashboard connection in `hooks/use-live.tsx`, independent of component renders.
Components subscribe to the data they render; navigation does not open per-page sockets. Live samples
are bounded per machine, duplicate timestamps replace the previous point, and late messages for a
different machine are ignored.

## Shared protocol

`packages/protocol` contains versioned Zod schemas for agent→server, server→agent, dashboard
messages and DTOs. `PROTOCOL_VERSION` is 1. Incompatible agents receive a fatal
`protocol_mismatch` error; they do not get silently degraded.

Cross-language behaviour is tested at runtime in both directions. Server messages are built with the
production constructors in `packages/protocol/src/server-messages.ts` and serialized through
`encodeServerMessage`, which validates the payload with Zod before `JSON.stringify`; deterministic
output is decoded by the real Go `ParseServerMessage`. Agent messages serialized from the real Go
structs are validated by the TypeScript schemas. `bun run test:protocol` runs both directions, and
checked-in fixtures remain as regression anchors. Message semantics, units and evolution rules are
in [agent-protocol.md](agent-protocol.md); the supported-version policy is in
[agent-compatibility.md](agent-compatibility.md).

Agent announcement carries the persistent machine ID, hostname, versions, boot/session IDs, OS,
architecture, collectors, interfaces, optional Tailscale information and a capability list
(`commands`, `latency`, `speedtest`, `speedtest-fallback`, `wol-relay`, `monitoring_config.v1`).
Capabilities describe
optional support and never replace server-side authorization. The server rejects an announcement
whose machine ID does not match the authenticated credential.

## Compatibility verification

Compatibility is checked at three levels:

- `tests/route-policy.ts` classifies every HTTP endpoint and `tests/route-inventory.test.ts` (part of
  `bun run test`) fails when a new route has no policy. `bun run test:api-compat --baseline <tree>`
  compares representative HTTP responses between an isolated historical worktree and the current
  application.
- `bun run test:protocol` exercises the runtime TypeScript serializer against the Go decoder and
  the Go emitter against the Zod schemas.
- `bun run test:compatibility` builds the pre-refactoring Go agent from a temporary worktree at
  `6c6c90c/apps/agent-go` (or an explicit `--baseline` worktree) and the current agent, then runs all four previous/current agent/server combinations against temporary
  databases and loopback ports. It verifies enrollment, credential authentication, telemetry,
  reconnection with the same machine identity, capability detection, managed snapshot delivery and
  acknowledgement for supporting agents, legacy behavior without the capability, cache persistence,
  reconnect reconciliation and graceful shutdown.

Database migrations are append-only. `packages/database/migrations` is the durable history; services
read and write their own tables through Drizzle and never edit applied migrations. Historical
compatibility is limited to the protocol v1 surface documented in
[agent-compatibility.md](agent-compatibility.md); unknown capabilities grant no permissions.

## Configuration ownership

Runtime environment configuration is parsed once in `apps/server/src/config.ts` and the documented
template is `.env.example`. Dashboard preferences and application settings live in `app_settings` and
are owned by the settings service. Speedtest configuration is owned by the speedtest domain
(`speedtest-settings.ts` and `services/speedtest/`), including server registry, defaults, ports and
machine overrides. Agent-local configuration lives in `/etc/monitoring-agent/agent.json`; the server
does not rewrite it remotely. Centralized monitoring preferences use the opt-in
`monitoring_config.v1` capability and immutable revisions in the four
`agent_configuration_*` tables (migration 0010). The server code is split into a thin
`AgentConfigurationService` facade plus focused planning, transactional writing, preview,
profile, bulk, revision, delivery and catalog modules under
`apps/server/src/services/agent-configuration/`. Previews and apply share the planner; previews
are server-issued, expire after 15 minutes and are stored only in a bounded in-memory registry.
Mutations require optimistic versions, transactions own all multi-machine writes and publish only
after commit. Local agent restrictions, including `disableRemoteManagement`, are authoritative on
every Go runtime path (startup cache, reconnect, duplicate and new snapshots). See
[agent-configuration.md](agent-configuration.md).

## Machine identity

- The machine ID is a server-generated UUID stored in `/etc/monitoring-agent/agent.json` and in the
  agent data directory. Hostname, IP and MAC are descriptive only.
- The boot ID comes from `/proc/sys/kernel/random/boot_id`; the session ID is fresh per agent start.
- Rebooting changes the boot ID; restarting the agent changes the session ID. Both are recorded and
  visible in availability events.
- Re-enrollment with a recovery token rotates the machine credential while keeping the identity.
- A duplicate persistent identity connecting with a different credential is rejected explicitly
  instead of silently merging machines.
- Deleting a machine asks an agent advertising `commands` and `self-uninstall` to remove itself
  through the installer-provided root path unit, then revokes credentials and deletes all
  machine-scoped rows in one local transaction (including non-cascading rollups, jobs and tokens).
  Local-only deletion is explicit (`force: true`) and leaves the host agent untouched.

## Database

Drizzle ORM over `bun:sqlite`, with WAL, foreign keys, a 5 second busy timeout and prepared
statements. Timestamps are integer epoch milliseconds (Better Auth tables use Date for compatibility).

Main groups:

- Identity and inventory: `machines`, `machine_credentials`, `enrollment_tokens`,
  `machine_inventory`, `machine_collectors`, `agent_sessions`, `availability_events`.
- Telemetry: grouped `telemetry_snapshots` rows (one row per observation, not one row per scalar),
  `filesystem_samples`, `disk_io_samples`, `network_interface_samples`, `network_interfaces`,
  `network_state`, `telemetry_rollups`.
- Processes: `process_states` for the latest bounded live list and `process_samples` for one-minute
  per-process CPU/memory history. History is limited to a bounded CPU/memory top set, not every PID.
- Accounting: `network_usage_hourly`, `network_usage_daily`, `provider_quota_groups`,
  `provider_quota_members`.
- Monitoring: `containers`, `services`, `synthetic_monitors`, `monitor_checks`.
- Response: `alert_rules`, `incidents`, `incident_events`, `notification_destinations`,
  `notification_jobs`, `notification_logs`.
- Management: `provisioning_jobs`, `ssh_host_keys`, `agent_releases`, `audit_events`,
  `app_settings`, `backups`.

Telemetry uses wide rows with min/max/avg/last/count rollups. Cumulative network counters are never
averaged; deltas are attributed to hourly UTC buckets using elapsed time. A boot/session change, a
counter decrease or a long gap resets state and marks the affected usage incomplete instead of
fabricating a traffic spike.

Raw 5-second rows are deleted only after the 1-minute rollup watermark covers their cutoff, and each
higher resolution follows the same rule. Daily usage and daily rollups are retained indefinitely by
default.

## Background jobs

In-process loops start in `index.ts` and stop during shutdown; the provisioner is the only privileged
separate process.

| Work                        | Cadence   | Owner                                               |
| --------------------------- | --------- | --------------------------------------------------- |
| Availability thresholds     | 5 s       | `services/availability.ts`                          |
| Alert evaluation            | 15 s      | `services/alerts.ts`                                |
| Notification delivery       | 5 s       | `services/notifications.ts`                         |
| Synthetic monitors          | 5 s       | `services/monitors.ts`                              |
| Aggregation                 | 60 s      | `services/aggregation.ts`                           |
| Retention and vacuum        | hourly    | `services/retention.ts`                             |
| Agent command dispatch      | event     | `services/agent-commands.ts`                        |
| Latency plan refresh        | scheduled | `services/latency.ts`                               |
| Speedtest progress/timeouts | scheduled | `services/speedtest.ts`                             |
| Backups                     | scheduled | `services/backups.ts`                               |
| SSH provisioning jobs       | leased    | `services/provisioning/worker/` in `provisioner.ts` |

Aggregation is 1m from raw, then 15m, 1h, 1d with restart-safe watermarks. Retention is
rollup-gated deletion, checkpoint and incremental vacuum. Backups are verified `VACUUM INTO`
snapshots. Provisioning leases one persistent job at a time, renews its lease, recovers stale running
jobs and is cancellable between steps. Demonstration mode disables every external worker at its
execution boundary.

## Frontend

React 19 with TanStack Router, Query, Table and Charts, plus official shadcn/ui components. Query keys
and invalidation factories live in `apps/web/src/lib/api.ts`; pages and feature panels use those
factories rather than raw arrays, and mutations invalidate only the affected domain. The dashboard
receives an authoritative snapshot after each WebSocket reconnect, then applies incremental events.
Historical queries use a resolution chosen from the requested range. Live samples are kept in
bounded per-machine rings and rendered only by subscribed components. History responses bucket every
series onto one shared timeline and insert null points for missing runs of three or more buckets, so
charts show a line break for an unavailable period instead of joining across it. Missing samples are
gaps, never zeroes. Leading and trailing absence is not invented. The machine Processes tab polls a
bounded latest-process snapshot and loads one-minute
per-process history on demand; it deliberately does not broadcast the full process list to every
dashboard client. Chart x-axis labels use the browser's local timezone to match tooltips, percentage
charts use an explicit 0-100 domain instead of autoscaling microscopic changes, percent values are
rounded to two decimals, and the y-axis gutter is reserved so labels do not clip.

## Demonstration execution model

Demonstration mode runs a real server against an isolated `.demo/` database and synthetic machines.
Read-only dashboard behaviour is fully available, as are local-only mutations: authentication,
preferences, incident and alert bookkeeping, local inventory metadata, quotas and local database
backups. HTTP mutations are denied by default unless the path is on that explicit local-only list,
so a newly added route cannot silently become available in a demonstration.

HTTP filtering alone is not the security boundary. Every external side effect checks the
demonstration flag immediately before executing: agent commands and dispatch, SSH provisioning and
host scans, the privileged provisioning worker, machine operations, Wake-on-LAN, speedtests and
connectivity probes, synthetic monitor checks, notification tests and delivery, enrollment, and
rollouts. The agent ingress listener refuses agent WebSocket sessions and speedtest transfer paths.
The simulator seeds machines through a dedicated simulated-enrollment path that is unavailable to
the public enrollment route and only works while the simulator is enabled.

## Deliberate non-goals

No PostgreSQL, Redis, Kubernetes, Next.js, Cloudflare-specific services, microservices, container
execution, interactive shells or arbitrary remote command API are used.

## Management actions and fleet updates

The browser never holds SSH credentials and the HTTP process never executes SSH. An administrator
configures a management target (host, port, account, credential reference, network) and separately
approves its host fingerprint. A typed action registry defines the only commands the isolated
provisioning worker may run. Service and container targets must also exist in the machine-specific
authorization table; backups must reference an allowlisted root-owned systemd unit/timer. Risky
actions create a short-lived maintenance suppression so their own restart/disconnect does not raise
an availability incident.

Agent updates require a signed, checksum-verified release compatible with the machine architecture and
protocol. The worker preserves a previous binary, installs atomically, verifies a new authenticated
session and telemetry, and fall back to the previous binary if verification fails. Explicit rollback
uses a retained signed release plus the same verification path. Fleet rollouts are sequential,
canary-first, defer offline machines, stop on failure and persist job/rollout state.

## Distributed latency

Agents may receive an approved latency plan containing directional source/target pairs. Each target
is a literal address that belongs to the target machine inventory, with an allowed transport
(tailscale, LAN, private, public) and method (ICMP, TCP or Tailscale ping). The source probes on a
configurable interval with bounded offset/jitter, reports RTT min/avg/max, jitter, loss and
path information, and never receives credentials for another agent. The server deduplicates raw
observations, keeps the newest current cell, rolls data up to 5m/1h/1d, and renders a directional
matrix. Missing/stale pairs are shown as such rather than fabricated as healthy.

## Release and software update architecture

Release engineering is isolated in Bun/TypeScript scripts (`scripts/lib/release*.ts`,
`scripts/lib/sbom.ts`, `scripts/release-cli.ts`, `scripts/release-rehearsal.ts`) and shares semantic
version and catalog contracts through `packages/shared/src/semver.ts` and
`packages/shared/src/releases.ts`. `version.json` owns independent server/agent/API/protocol/
migration/schema versions; runtime build information is exposed at authenticated
`/api/v1/system/build-info`. Signed agent manifests preserve the historical Ed25519 bytes; release
catalogs use a versioned signed envelope.

Software updates lives in `apps/server/src/services/software-updates/` (settings, discovery,
catalog validation, pure compatibility resolver, verified artifact cache, service façade) with thin
routes in `apps/server/src/modules/software-updates/routes.ts` and additive persistence migration
`0011_software_updates`. Verified agent artifacts register into the existing canonical
`AgentReleaseService`/`agent_releases` inventory and deployment execution reuses `RolloutService`,
provisioning jobs, SSH management metadata, policy checks and audit. The web UI is a dedicated
`apps/web/src/features/software-updates/` feature under `Settings → Software updates`; existing
Agent versions/deployments views remain the operational execution/history surfaces. Container
distribution uses one versioned image with explicit worker entrypoints, a separate writable cache
volume and a read-only operator artifact mount, without Docker socket access or privileged mode.
See [software-updates.md](software-updates.md), [release-engineering.md](release-engineering.md)
and [docker.md](docker.md).
