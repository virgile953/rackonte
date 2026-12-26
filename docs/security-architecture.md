# Security architecture and trust model

This document describes the components of the monitoring platform, the
credentials each one holds, and the boundaries between **monitoring** and
**management**. It reflects the implementation; see
[`security.md`](./security.md) for day-to-day hardening guidance,
[`permissions.md`](./permissions.md) for the operation matrix, and
[`privacy.md`](./privacy.md) for collected data.

## Design principles

1. **Monitoring is the default.** A new installation starts in
   `OPERATING_MODE=monitoring`. Telemetry, inventory, history, accounting,
   availability and alerts work without SSH, provisioning or host privileges.
2. **Management is opt-in and explicit.** Remote operations, SSH provisioning
   and agent updates require a management-capable operating mode.
3. **Authorization is not availability.** "Who may ask" is decided by the
   central permission policy. "Can it happen right now" (agent offline, worker
   stopped, host key missing) is a separate reason code. The two are never
   conflated.
4. **Backend enforcement is mandatory.** The dashboard uses permission
   information for usability only. Every HTTP route, WebSocket handler, worker
   and service boundary enforces its own decision.
5. **Least privilege per process.** The monitoring server does not need SSH
   keys or root. SSH work happens only in the separate provisioning worker
   process, using explicitly referenced credentials.
6. **Demonstration mode is isolated by construction.** Every external side
   effect passes through a demonstration execution guard and a default-deny HTTP
   mutation allowlist.

## Components and ownership

| Component                                                                           | Responsibilities                                                                                                                                                                                                                                                                                                                                                                                                 | Credentials held                                                                                                                                                                                                  | Can initiate external interaction                                                                                                      | Can request admin operations                                                                                                                           | Modifies persistent state                                                                                | Privilege expectation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Viewer** (dashboard user)                                                         | Read monitoring data, settings and operation history                                                                                                                                                                                                                                                                                                                                                             | Short-lived Better Auth session cookie (`monitoring.*`)                                                                                                                                                           | No (browser only talks to the dashboard listener)                                                                                      | No; read-only                                                                                                                                          | No                                                                                                       | Unprivileged browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Administrator** (dashboard user)                                                  | Configure the installation, machines, alerts, notifications, backups, releases and (when enabled) management                                                                                                                                                                                                                                                                                                     | Same session cookie; may enroll TOTP                                                                                                                                                                              | No directly; actions go through the server/worker                                                                                      | Yes, subject to role, session freshness, operating mode, demonstration and availability checks                                                         | Indirectly, through authenticated server APIs                                                            | Unprivileged browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Monitoring server** (`apps/server`, dashboard listener)                           | HTTP API, dashboard WebSocket, authentication, telemetry ingestion, rollups, alerts, notifications dispatch, synthetic monitors, commands/outbox, static dashboard                                                                                                                                                                                                                                               | `BETTER_AUTH_SECRET`, machine token pepper, encryption key, notification/SMTP/webhook secrets stored in SQLite/settings, agent signing public key                                                                 | Yes: notifications, webhooks, SMTP, synthetic HTTP probes, speedtest coordination, agent command delivery                              | Evaluates and records admin requests; does not execute SSH itself                                                                                      | Yes: SQLite, artifact metadata, audit log, backups requests                                              | Unprivileged user. No final SSH private key access, no root, no Docker socket; transient upload handoff only                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Agent ingress** (second listener in the same process)                             | Public health, enrollment (`POST /api/v1/agents/enroll`), agent WebSocket `/ws/agent`, ticket-gated speedtest byte transfer and machine-authenticated agent update metadata/artifact downloads; the separate dashboard listener serves signed-release metadata/download (`/api/v1/agents/release-manifest`, `/api/v1/agents/download`) and generic installer scripts (`/install.ps1`, token-gated `/install.sh`) | Machine credentials (`mch_…`) and enrollment tokens (`enr_…`) presented by agents; validates hashes                                                                                                               | Receives agent connections only; speedtest transfers are bound to server-issued tickets                                                | Cannot request admin operations                                                                                                                        | Yes: enrollment, machine identity, credential use, telemetry and command results through server services | Same process as server; binds `AGENT_BIND_HOST`/`AGENT_PORT`                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Monitoring agent** (`apps/agent`, Go binary)                                      | Collects host/container/service/process/network telemetry, executes an explicit allowlist of agent commands, optional latency probes and speedtest data transfer                                                                                                                                                                                                                                                 | Machine credential in protected config file: Linux `/etc/monitoring-agent/agent.json` (mode `0600`, owned by service user) or Windows `%ProgramData%\Rackonte\Agent\agent.json` (restricted DACL, atomic replace) | Connects outbound to the agent ingress; optional speedtest and latency traffic; optional Docker/systemd reads                          | Executes only server-commanded allowlisted actions; cannot initiate management operations on its own                                                   | Only its own local state/config if updates enabled; sends telemetry to server                            | Runs as dedicated least-privilege account: Linux `monitoring-agent` system user, Windows `NT SERVICE\RackonteAgent` virtual account with restricted ProgramData ACLs (installer falls back to LocalSystem only with explicit warning where the virtual account cannot be provisioned). Windows file/service replacement and remote uninstall run through the separate constrained `RackonteAgentUpdater` helper; optional collectors follow documented capabilities and missing capabilities never authorize actions |
| **Provisioning worker** (`provisioner.ts`, separate process, manual/systemd)        | Executes queued install, update, rollback and SSH management jobs; host-key verification; operation allowlist; fixed commands only                                                                                                                                                                                                                                                                               | Database access, writable SSH key directory (`PROVISIONING_KEY_DIR`) containing generated/uploaded/operator keys, temporary upload handoff inbox validation, knowledge of approved host keys                      | Yes: outbound SSH to allowlisted hosts only                                                                                            | Claims only already-authorized queued jobs; revalidates configuration, machine management state, host-key approval, target allowlists and cancellation | Yes: job steps/status, machine metadata, maintenance suppressions                                        | Separate OS process. May hold SSH key access; runs only when `managementEnabled` (managed/provisioning mode). Never started in demo mode                                                                                                                                                                                                                                                                                                                                                                             |
| **Backup worker** (`backup-worker.ts`, short-lived child)                           | Creates a consistent SQLite backup, runs integrity check and checksum, reports result                                                                                                                                                                                                                                                                                                                            | Read access to SQLite database; writes backup directory                                                                                                                                                           | No network interaction                                                                                                                 | Not applicable; spawned by backup service                                                                                                              | Writes backup files only                                                                                 | Child of server with same user; no extra credentials                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Local database** (SQLite)                                                         | Source of truth for machines, credentials hashes, sessions, telemetry, incidents, jobs, settings, audits                                                                                                                                                                                                                                                                                                         | File permissions on `dataDir`                                                                                                                                                                                     | No                                                                                                                                     | No                                                                                                                                                     | Yes, by server/worker/backup worker                                                                      | Owner-only permissions recommended                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Artifact storage** (`artifacts/agent`)                                            | Agent binaries, `manifest.json`, optional detached Ed25519 signature                                                                                                                                                                                                                                                                                                                                             | Manifest + artifacts; signing private key never stored here                                                                                                                                                       | No                                                                                                                                     | No                                                                                                                                                     | Updated by operator/build release process; server reads and verifies                                     | Operator-controlled directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Notification integrations** (webhook, SMTP, providers)                            | Deliver alerts and test notifications                                                                                                                                                                                                                                                                                                                                                                            | Destination URLs, tokens, SMTP credentials stored in settings                                                                                                                                                     | Yes, only when triggered by alerts or explicit tests and never in demo mode                                                            | Configured by administrators                                                                                                                           | No inbound state changes                                                                                 | Outbound network clients from server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **External monitoring providers** (synthetic monitors, speedtest servers/providers) | HTTP/TCP monitoring probes and user-triggered throughput measurement                                                                                                                                                                                                                                                                                                                                             | User-configured target URLs/endpoints; speedtest server registry                                                                                                                                                  | Yes: synthetic checks on schedule, speedtests only on explicit user trigger, never in demo mode                                        | Configured by administrators; speedtest run is admin action                                                                                            | Store check results/metrics                                                                              | Outbound clients/agent transfer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Demonstration mode** (`DEMO_MODE=true`)                                           | Synthetic demonstration installation                                                                                                                                                                                                                                                                                                                                                                             | Separate/demo data directory expected; no real credentials required                                                                                                                                               | No: external execution guard throws `demo_mode`; agent listener blocks `/ws/agent` and speedtest transfer; HTTP mutations default-deny | Mutation allowlist only; management/provisioning disabled                                                                                              | Yes, synthetic/local demo state only                                                                     | Development/test only; forbidden in production                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Trust boundaries

```
 Browser (viewer/admin)             Untrusted network                Monitored machines
        │                                  │                                  │
        ▼                                  ▼                                  ▼
 Dashboard ingress  ◄──── dashboard TLS/reverse proxy ────►  Agent ingress
 (dashboard listener)                                      (agent listener)
        │                                                       │
        └─────────────── Monitoring server process ─────────────┘
                     │          │            │
          reads/writes SQLite   │            └── outbound: notifications, SMTP,
                     │          │                webhooks, synthetic probes
                     │          └── backup worker child process
                     ▼
             Provisioning worker (separate process, optional)
                     │
                     └── outbound SSH using named keys to allowlisted hosts
```

- **Dashboard ingress** terminates user sessions. Sessions are Better Auth
  sessions stored in SQLite; cookies are `HttpOnly`, `SameSite=Lax`,
  `Secure` in production and prefixed `monitoring`. There is no public
  registration. A private-network gate rejects non-private clients unless
  `DASHBOARD_PUBLIC=true` or a trusted reverse proxy supplies a trusted client
  IP.
- **Agent ingress** is a separate listener. Agents authenticate with machine
  credentials (`mch_`) over the WebSocket upgrade or bearer header; only
  enrollment tokens (`enr_`) authorize enrollment/download. A credential is
  hashed with the configured pepper before storage; only a prefix is shown in
  the UI. Machine credential revocation or deletion closes the active socket
  and rejects reconnects.
- **Provisioning boundary** is a process boundary. The monitoring server only
  writes validated job rows and agent commands. It cannot read SSH private keys
  or open SSH connections. The provisioning worker claims jobs and rechecks
  configuration, machine management flags, approved host key, allowed host
  list, authorization allowlists, cancellation state and demo mode at execution
  time. Credentials are referenced by name (`credentialRef`); private key
  contents are never stored in the database or returned by the API.
- **Artifact boundary** is filesystem-based. Release metadata is read from
  `manifest.json`; when signing is configured, Ed25519 signatures over the
  canonical manifest release list are verified against the configured public
  key before any artifact is accepted. Artifacts are verified by SHA-256
  checksum before upload/install. Private signing keys stay outside the
  application host unless the operator chooses otherwise.
- **Notification and probe boundary** consists of outbound connections made
  only by the monitoring server when features are enabled and configured.
  Demonstration mode blocks all of them through
  `assertExternalExecutionAllowed`.

## Monitoring versus management

| Capability                                                                  | Owner                   | Monitoring-only (`OPERATING_MODE=monitoring`, default)  | Managed (`OPERATING_MODE=managed`) | Provisioning (`OPERATING_MODE=provisioning`) |
| --------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------- | ---------------------------------- | -------------------------------------------- |
| Enrollment and telemetry                                                    | Server + agent          | Yes                                                     | Yes                                | Yes                                          |
| Inventory, history, network accounting, alerts, notifications               | Server + agent          | Yes                                                     | Yes                                | Yes                                          |
| Synthetic monitors and explicitly configured diagnostics                    | Server                  | Yes                                                     | Yes                                | Yes                                          |
| Agent commands (allowlisted refresh/inventory actions)                      | Agent via command queue | No (`management_disabled`)                              | Yes                                | Yes                                          |
| SSH machine operations (service/container/backup/system actions, WOL relay) | Provisioning worker     | No                                                      | Yes                                | Yes                                          |
| SSH provisioning (install), agent update/rollout, rollback                  | Provisioning worker     | No                                                      | No (`provisioning_disabled`)       | Yes                                          |
| Speedtests                                                                  | Server + agent transfer | Yes if `SPEEDTEST_ENABLED=true` (explicit user trigger) | Yes                                | Yes                                          |

`PROVISIONING_ENABLED=true` is retained as a legacy input: when
`OPERATING_MODE` is not set it selects provisioning mode. Explicit conflicting
configuration (`OPERATING_MODE=managed` plus `PROVISIONING_ENABLED=true`) is a
configuration error rather than a silent choice. Existing installations that
set `PROVISIONING_ENABLED=true` therefore keep provisioning enabled. Existing
installations that did not set it previously relied on management features
without an explicit switch; they must set `OPERATING_MODE=managed` or
`OPERATING_MODE=provisioning` to retain those features (see
[`configuration.md`](./configuration.md)).

In monitoring-only mode the server requires no SSH keys, no provisioning
configuration and no host privileges. Management endpoints remain visible only
as read-only/disabled information where applicable, and denied requests return
stable reason codes such as `management_disabled`, `provisioning_disabled`,
`machine_management_disabled`, `agent_offline`, `agent_capability_missing`,
`host_key_not_approved`, `host_not_allowed`, `target_not_authorized`,
`sudo_unavailable` or `demo_mode`.

See `docs/machine-identity.md` for enrollment, recovery and credential
revocation details, and `docs/limits.md` for request, WebSocket, telemetry and
job bounds.

## Authorization model

- Roles remain `admin` and `viewer`. Viewers read operational state. Admins
  perform configuration and management operations.
- Sensitive operations require a **fresh session** (created less than 24 hours
  ago, `reauth_required` otherwise; invalid timestamps fail closed). The central
  policy in `apps/server/src/security/permissions.ts` owns user access,
  demonstration, operating-mode, machine-operation and management-configuration
  decisions.
- When `twoFactorRequiredForAdmins` is enabled in persisted authentication
  settings, administrators without TOTP enrollment receive
  `two_factor_required` (HTTP 403) on administrator endpoints. The check runs
  before freshness evaluation; viewers and `/api/v1/auth/me` stay accessible so
  the administrator can enroll.
- HTTP route classification is canonical in `tests/route-policy.ts` and
  verified by route inventory and runtime authorization tests.
- Domain services, workers and WebSocket handlers call the same central policy;
  they do not duplicate ad-hoc permission rules.
- Denied requests do not mutate application state. Tests assert that no machine
  configuration change, operation job, provisioning job or audit side effect
  occurs when a request is denied.
- WebSocket dashboard sessions are authenticated at connection time. Identity
  and role changes, logout and credential revocation are covered by session
  revalidation and client teardown (see [`security.md`](./security.md)).

## Demonstration isolation

`DEMO_MODE=true` combines:

- a config guard that rejects demonstration mode in production;
- a default-deny HTTP mutation allowlist (`apps/server/src/http/demo-mode.ts`);
- `assertExternalExecutionAllowed` at every execution boundary (service,
  worker, WebSocket, scheduler) covering agent commands, connectivity probes,
  enrollment, machine operations, notification delivery, provisioning,
  speedtests, synthetic monitors and Wake-on-LAN;
- disabled agent WebSocket and speedtest transfer routes;
- separate data directory expectations and safe reset tooling documented in
  [`development.md`](./development.md).

## Known scope boundaries

- Centralized agent configuration is opt-in and limited to monitoring preferences (intervals,
  enabled collectors, monitored services, accounting interfaces) for agents advertising
  `monitoring_config.v1`. Identity, credentials, URL/TLS, paths, buffering and permissions remain
  local-only; the local `agent.json` file is never rewritten. Publishing is guarded by
  `assertExternalExecutionAllowed` in demonstration mode and mutable only by authorized
  administrators. See [agent-configuration.md](agent-configuration.md).
- There is no general-purpose remote shell or arbitrary command execution.
  Management operations are explicit action IDs with parameter validation and
  allowlists.
- There is no built-in TLS termination in the Bun server; production
  deployments should terminate TLS at a reverse proxy and keep the application
  listener private or loopback-bound.
- Backups are not encrypted by the application; see [`backups.md`](./backups.md).
- Secret ownership and rotation are inventoried in [`secrets.md`](./secrets.md); collected monitoring data and retention are described in [`privacy.md`](./privacy.md); outbound interactions are listed in [`external-interactions.md`](./external-interactions.md).

## Release artifacts

Release metadata validation, Ed25519 signature verification, checksum/size checks and signing key ownership are documented in [release-signing.md](release-signing.md).

See [Rackonte server updates](server-updates.md) for the native coordinator (default for Rackonte native layouts), approval policy, backup ownership and recovery limits.
