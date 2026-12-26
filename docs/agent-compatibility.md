# Agent compatibility policy

This document states what the server promises to existing agents and what an agent
promises to existing servers. It only covers behaviour that is exercised by tests or
implemented in both runtimes.

## Supported versions

| Component                | Supported now                                                                                               | Verification                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Agent protocol           | `1`                                                                                                         | `bun run test:protocol`, Go integration tests                                                                                |
| Go agent                 | `0.9.x` on Linux `amd64`/`arm64` and Windows `amd64` (protocol 1); published `0.5.x`–`0.8.x` are Linux only | Go unit/integration tests; runtime contract tests both directions; native Windows CI and VM validation track Windows support |
| Retired TypeScript agent | `0.3.0` (protocol 1)                                                                                        | Migration path only; no longer built or shipped                                                                              |
| Server                   | Current release on this branch (`0.5.0`)                                                                    | Bun tests, Playwright, contract tests                                                                                        |

Windows support requires server `0.5.0` or newer and agent `0.9.0` or newer. Linux agents using
protocol `1` (including published `0.5.x`–`0.8.x` releases) remain compatible with server `0.5.0`;
older servers (`0.3.6` and earlier) ignore or lack Windows platform fields, Windows artifact
routes/installer and `agent_update.v1` job transport, so they do not support Windows machines or
Windows updates.

A protocol version is an integer. This branch speaks protocol `1` only. There is no
negotiation range: an agent that announces any other version is rejected. A future
protocol version must add a negotiated range and document the transition before an
agent or server ships it.

## Older agent, newer server

Within protocol `1`, an agent may omit optional fields and capabilities. The server must:

- Accept unknown optional fields (Zod strips them, Go ignores them). Optional `platform`, `CollectorState.supported`/`reason`, additive telemetry fields (memory commit, filesystem label, network friendly name/description/MAC/MTU, disk live read/write Bps, split IOPS/latency and queue length) and `Announcement.agentUpdate` follow this rule; absent `supported` means true and absent `platform` is derived from legacy OS fields (Linux fallback).
- Accept an announcement without `capabilities` and treat it as a legacy agent.
- Keep mandatory telemetry, heartbeat, ack and inventory behaviour working.
- Refuse optional operations whose capability is absent, with a clear error rather
  than a silent failure.
- Never infer a capability from an agent version string alone.

An agent older than protocol `1` is rejected at enrollment with HTTP `409` and
`protocol_mismatch`, or at the WebSocket handshake with a fatal `protocol_mismatch`
error and close code `4006`. The error message names both versions.

## Newer agent, older server

A newer agent that still speaks protocol `1` must not require a new server field to
perform mandatory collection. It may advertise new capabilities, but it must tolerate
the server ignoring them. It must not send a new message type unless the server has
advertised support for it; protocol `1` has no server capability advertisement, so a
new message type is a breaking change.

## Unknown fields and message types

- Unknown object fields are ignored by both runtimes.
- Unknown message types are rejected. The server sends a non-fatal `invalid_message`
  error; the Go agent rejects an unknown server message instead of guessing.
- Unknown capabilities are ignored by the server. They never grant permissions.

## Graceful degradation

Optional features must degrade independently:

| Missing capability     | Expected behaviour                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `commands`             | Dashboard shows operations as unavailable; no command is queued.                                   |
| `latency`              | Latency matrix omits the machine or marks it unavailable; telemetry continues.                     |
| `speedtest`            | Speedtest start is refused with an actionable message; other features continue.                    |
| `speedtest-fallback`   | The server still starts a test but does not expect a fallback attempt log.                         |
| `wol-relay`            | Wake-on-LAN relay actions are unavailable.                                                         |
| `platform.windows`     | Informational only; identifies a Windows agent, never grants permissions.                          |
| `monitoring_config.v1` | Server keeps legacy empty config; agent retains local defaults.                                    |
| `agent_update.v1`      | Windows helper update/rollback actions are unavailable; existing Linux SSH updates are unaffected. |

The backend enforces these checks. Disabled dashboard controls are a convenience, not
the security boundary.

## Live configuration

The agent-side implementation applies configuration without restarting:

- Collector intervals: positive values are merged; zero or negative values are ignored
  individually and leave the previous interval in place. A message containing only invalid
  intervals is rejected as a whole.
- Enabled collectors: a present list is replaced, not merged. An explicit empty list
  disables the optional collectors; an absent list leaves the local list unchanged.
- Monitored services and accounting interfaces: a present list replaces the local value,
  including an explicit empty list.
- Docker and update collection: a present boolean toggles the feature independently.

An update is compared semantically with the running configuration. Equal intervals,
equivalent list contents in any order, and equal booleans are a no-op: they do not write
new configuration and do not restart collection. Duplicate list entries remain
significant. Unknown collector names are retained but have no effect, which keeps newer
server updates compatible with older agents.

When an update does change something, the previous collection generation is cancelled and
waited for before the new generation starts. A running stateful collector therefore cannot
overlap its replacement. Old loops also exit on their next tick, so repeated updates do not
accumulate collectors. Heartbeat, snapshot and latency loops are restarted together with
the collectors. A shutdown waits for the same loop group to finish.

The current server publishes centralized configuration only to agents advertising the optional
`monitoring_config.v1` capability, using `monitoringConfig` snapshots in `hello_ok`/`config` and
`config_applied` acknowledgements. Agents without the capability continue receiving the legacy
empty config object, keep local settings and are reported as unsupported rather than synchronized.
Reconnect sends the latest desired snapshot only; older revisions are never replayed. A restart is
required when the local configuration file identity/server/credential/data-directory values change,
because those values are read at process start; those values are never sent over the live
configuration channel. See [agent-configuration.md](agent-configuration.md).

The compatibility guarantee also covers local ownership: a current agent with
`disableRemoteManagement` keeps its complete local monitoring configuration across startup, cache
restoration, reconnect and duplicate delivery, and does not reactivate an inactive cached overlay
without an explicit server snapshot. When rejecting a stale/conflicting snapshot, the current agent
sends an additional existing-schema `config_applied` report of its active state; previous servers
ignore the unknown revision while current servers surface `out-of-sync`/agent-ahead for deliberate
generation renewal. Previous agents continue receiving only the legacy empty config and are never
marked synchronized or sent versioned snapshot fields.

Remote machine deletion uses the optional `self-uninstall` capability (Linux systemd path helper or Windows updater helper marker). Only agents that advertise it
(and have the installer-provided root helper, with local `disableRemoteManagement` not set) receive
the `self_uninstall` command; older agents and locally restricted agents never receive it and the
server keeps the machine until an administrator explicitly chooses local-only deletion. Adding the
command kind is wire-compatible because it is a method value under the existing `command` message
schema, not a new message type.

## Upgrade and rollback

1. Enroll and run an agent only from the signed release manifest (see [release-signing.md](release-signing.md)).
2. The server verifies the artifact checksum and, in production, the Ed25519 signature.
3. A canary rollout updates a bounded set of machines first.
4. Rollback targets the previous release recorded for the machine.
5. Downgrading below protocol `1` is not supported.

## Migration from the TypeScript agent

The retired TypeScript agent identifies itself as `0.3.0` (or older) and has no Go
binary. Use [agent-migration.md](agent-migration.md). The short version:

1. Keep the machine id and credential if they are still valid.
2. Install the signed Go agent.
3. Verify `monitoring-agent --version` and `systemctl status monitoring-agent`.
4. Confirm telemetry in the dashboard.
5. Do not remove the old agent until the new one reports online.

Rollback restores the old unit and configuration. Telemetry buffered only in memory by
the old agent is lost; history already persisted on the server is not affected.

## Running historical compatibility checks

Both historical harnesses default to the locally available released baseline revision
`6fdb18e` and create an isolated temporary Git worktree for it. The temporary worktree is removed
after the run (including failures); your current working tree is never modified.

```bash
# Four compiled previous/current agent/server combinations over loopback.
# Current/current additionally verifies monitoring_config.v1 snapshot delivery,
# config_applied synchronization, remote cache persistence and reconnect recovery.
bun run test:compatibility

# Optional HTTP response comparison against a historical baseline:
bun run test:api-compat

# Explicit baseline selection remains supported:
bun run test:compatibility --baseline /path/to/baseline-worktree
bun run test:api-compat --baseline /path/to/baseline-worktree

# Or choose a different local revision for the temporary worktree:
bun run test:compatibility --baseline-revision <git-revision>
bun run test:api-compat --baseline-revision <git-revision>
```

Environment overrides `MONITORING_BASELINE_WORKTREE`, `MONITORING_BASELINE_REVISION`,
`API_COMPAT_BASELINE` and `API_COMPAT_BASELINE_REVISION` remain supported. A temporary worktree
installs its locked dependencies with `bun install --frozen-lockfile` when needed. An explicitly
supplied worktree must already have dependencies installed; the command reports the exact install
step if they are missing. A baseline revision that is not available locally produces an actionable
error suggesting an explicit worktree or fetching the required history.

## What is not promised

- No compatibility with protocol versions other than `1`.
- No support for the retired TypeScript agent as a running runtime.
- No automatic in-place migration.
- No downgrade path from a future protocol version.
- No guarantee that a custom unsigned build is accepted on a production server.

When a future release changes any of these points, this document and the contract
fixtures must change together.

## Release discovery compatibility

Software update compatibility is computed independently from deployment eligibility and from agent
protocol v1: installed/available versions, platform/architecture (`linux` amd64/arm64 or
`windows` amd64), channel semantics, minimum server version, protocol range, artifact
availability/verification and existing management eligibility are evaluated by a pure resolver.
Windows updates use the capability-gated helper transport in managed or provisioning mode; Linux
updates remain SSH provisioning only. Existing previous/current agent binaries and signed
manifests continue to verify and operate; no protocol version is incremented merely for software
version changes. See [software-updates.md](software-updates.md) and [versioning.md](versioning.md).
