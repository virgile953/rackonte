# Agent protocol

The Bun server and the Go agent exchange JSON over two channels:

- **HTTP** for enrollment (`POST /api/v1/agents/enroll`) and artifact download.
- **WebSocket** for every message after enrollment (`/ws/agent`).

The agent always connects outbound. The server never dials an agent.

`packages/protocol/src` is the TypeScript source of truth for validation. The Go types
in `apps/agent/internal/protocol` mirror the wire shape. `bun run test:protocol` builds
server messages through the real TypeScript constructors and Zod encoder, decodes those
bytes with the real Go decoder, and validates real Go-serialized agent messages with the
Zod schemas. Checked-in fixtures remain as stable regression inputs.

## Versioning

Three numbers describe a deployment:

| Value            | Location                                                                    | Meaning                            |
| ---------------- | --------------------------------------------------------------------------- | ---------------------------------- |
| Server version   | `version.json` → `server`                                                   | Application release.               |
| Agent version    | `apps/agent/internal/buildinfo/version.go`                                  | Agent software release.            |
| Protocol version | `packages/shared/src/constants.ts`, `apps/agent/internal/protocol/types.go` | Wire compatibility. Currently `1`. |

The enrollment request and the announcement both carry `protocolVersion`. A server that
does not speak the announced version rejects enrollment with HTTP `409` and
`protocol_mismatch`, or closes an announcement with a fatal `protocol_mismatch` error
(WebSocket close code `4006`). The message names both versions.

Protocol version is not the agent version. A patch or feature release of the agent keeps
protocol `1` unless the wire contract itself changes.

Capabilities are advertised separately in the announcement:

```json
{
  "type": "announce",
  "protocolVersion": 1,
  "agentVersion": "0.9.0",
  "capabilities": [
    "commands",
    "latency",
    "speedtest",
    "speedtest-fallback",
    "wol-relay",
    "monitoring_config.v1",
    "platform.windows"
  ]
}
```

Capabilities describe optional feature support. They never grant authorization. The
server still checks the session role, machine state and its own configuration before
asking an agent to do anything. Unknown capabilities are ignored. An omitted
`capabilities` field means "legacy agent": the server may use only behaviour that
protocol version 1 made mandatory and must not assume optional features are present.

## Message inventory

All timestamps are Unix milliseconds. Byte counters are cumulative integers. Rates are
bytes per second. CPU, memory and disk percentages are `0..100`.

### Agent to server

| Type                 | Producer | Consumer          | Purpose                                                                                                                                               |
| -------------------- | -------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `announce`           | agent    | realtime hub      | Identity, protocol version, capabilities, collectors and interfaces. First message of every session.                                                  |
| `heartbeat`          | agent    | realtime hub      | Liveness and uptime.                                                                                                                                  |
| `telemetry`          | agent    | telemetry service | One snapshot. Accepted for completeness; the Go agent sends batches.                                                                                  |
| `telemetry_batch`    | agent    | telemetry service | 1–120 sequence-numbered snapshots.                                                                                                                    |
| `inventory`          | agent    | telemetry service | Hardware and OS inventory.                                                                                                                            |
| `containers`         | agent    | telemetry service | Docker container state, optional.                                                                                                                     |
| `services`           | agent    | telemetry service | Linux systemd unit or Windows SCM service state (same Service shape; Windows is read-only).                                                           |
| `updates`            | agent    | telemetry service | Pending OS updates (Linux apt; Windows marks updates unsupported and never sends fabricated zero counts).                                             |
| `collector_status`   | agent    | machines service  | Availability, optional `supported`/`reason` (unsupported-platform, disabled, missing-dependency, etc.) and last error per collector.                  |
| `processes`          | agent    | telemetry service | Bounded process sample (160 entries maximum). Commands are executable names only.                                                                     |
| `shutdown`           | agent    | realtime hub      | Graceful stop reason.                                                                                                                                 |
| `command_result`     | agent    | commands service  | Result of a server command.                                                                                                                           |
| `latency_report`     | agent    | latency service   | Directed probe measurements.                                                                                                                          |
| `speedtest_progress` | agent    | speedtest service | Phase, progress, throughput and attempt history.                                                                                                      |
| `config_applied`     | agent    | realtime hub      | Truthful result of applying/rejecting a versioned `monitoringConfig` snapshot (revision, digest, status, reason code, limitations, effective config). |

### Server to agent

| Type           | Producer         | Consumer | Purpose                                                                                                         |
| -------------- | ---------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `hello_ok`     | realtime hub     | agent    | Accepted announcement, server time, legacy collector config and optional versioned `monitoringConfig` snapshot. |
| `ack`          | realtime hub     | agent    | Acknowledges a sequence number.                                                                                 |
| `config`       | realtime hub     | agent    | Legacy live collector configuration update plus optional versioned `monitoringConfig` snapshot.                 |
| `error`        | realtime hub     | agent    | Protocol or authentication error; `fatal` closes the session.                                                   |
| `revoked`      | realtime hub     | agent    | Credential revoked; the agent stops.                                                                            |
| `command`      | commands service | agent    | Refresh, latency, speedtest, self-uninstall or capability-gated `agent_update` command with a deadline.         |
| `latency_plan` | latency service  | agent    | Directed probe targets and schedule.                                                                            |

### HTTP

| Message             | Direction      | Notes                                                                                                                       |
| ------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Enrollment request  | agent → server | Token, hostname, OS, optional platform, arch, agent version, protocol version, optional boot id.                            |
| Enrollment response | server → agent | Machine id, credential, status (`online` or `pending`), protocol version and a reserved config object (currently empty).    |
| Release manifest    | server → agent | Token-gated signed release metadata envelope (`GET /api/v1/agents/release-manifest?platform=windows&arch=amd64`).           |
| Agent download      | server → agent | Token-gated OS/arch/version-selected artifact (`GET /api/v1/agents/download?platform=...&arch=...`, token header or query). |

## Optional and unknown fields

- Zod object schemas are non-strict: unknown fields are stripped, not rejected. This lets
  a newer producer add optional fields without breaking an older consumer.
- Go uses `encoding/json`, which ignores unknown fields by default.
- Required fields are required in both runtimes. A missing required field is rejected.
- `null` and an absent optional field are not interchangeable. The TypeScript schemas
  distinguish `nullable` from `optional`, and the Go types use pointers for nullable
  values. Existing agents must keep sending the documented shape.
- Unknown message _types_ are rejected. Do not send a new type to an old server or agent
  and expect it to be ignored.
- Platform-specific unknown collector keys are not introduced: Windows and Linux share the 13
  collector keys. Platform-unsupported collectors are reported with `supported=false` and a
  `reason`, and old servers that send all-13 snapshots are tolerated as no-ops for unsupported keys.

## Units and precision

- Timestamps: Unix milliseconds (`int64` in Go, safe integer in JavaScript).
- Durations: milliseconds unless a field name says `Seconds`.
- Throughput: Mbps for speedtest results, bytes per second for interface and disk rates.
- Cumulative counters: unsigned-byte semantics stored in signed 64-bit integers.
- JSON has no integer type. Go `int64` counters above `Number.MAX_SAFE_INTEGER`
  (9,007,199,254,740,991) lose precision when parsed by JavaScript. A byte counter would
  need to exceed 9 PB to reach that boundary, so the current representation is retained.
  Do not convert counters to `float64` or strings without a protocol version change.
- Network counter resets are detected by the server by comparing consecutive snapshots;
  the wire format simply carries the raw cumulative value.

## Bootstrap order

1. Agent posts the enrollment request over HTTP.
2. Server returns a credential. The agent persists it before connecting.
3. Agent opens the WebSocket and sends `announce`.
4. Agent advertises optional capabilities in its announcement. Centralized configuration uses
   `monitoring_config.v1`.
5. Server validates protocol version, machine identity and credential, then replies `hello_ok`.
   Legacy `config` stays `{}`; for capable agents, `monitoringConfig` carries the latest complete
   desired snapshot (managed or local-removal mode). Agents without the capability keep local
   defaults.
6. Agent applies any supplied legacy config or versioned snapshot, acknowledges snapshots with
   `config_applied`, starts collection loops and begins telemetry.
7. Server acknowledges sequenced messages with `ack`. Telemetry batches are acknowledged with the
   highest sequence number in the batch.

## Contract fixtures

```
packages/protocol/fixtures/
├── agent-configuration-catalog.json   TS/Go collector catalog cross-check
├── server/
│   ├── ws/       server→agent WebSocket messages (checked in)
│   └── http/     enrollment response (checked in)
```

`apps/agent/internal/protocol/contract_test.go` emits representative agent→server
messages from the real Go structs into a temporary directory and parses server messages
with the real Go decoder. `scripts/protocol-test.ts` builds the server→agent messages
with the production constructors in `packages/protocol/src/server-messages.ts`, encodes
them through `ServerToAgentMessageSchema`, and asks Go to decode the results. In the
other direction it validates the emitted agent messages with `AgentMessageSchema`, the
enrollment request with `EnrollmentRequestSchema`, and the remaining checked-in server
fixtures with `ServerToAgentMessageSchema` and `EnrollmentResponseSchema`.

Run it with:

```bash
bun run test:protocol
```

The Go emitter is opt-in through `CONTRACT_AGENT_OUT`; a plain `go test ./...` skips it,
so the Go suite stays read-only on a developer workstation.

## Adding or changing a message

Adding an optional field:

1. Add it as optional or nullable to the Zod schema.
2. Add a pointer or `omitempty` field to the Go struct.
3. Add or extend a fixture.
4. Run `bun run test:protocol`.
5. Document the field and its unit in this file.

Adding a message type:

1. Add the schema and include it in the discriminated union.
2. Add the Go type and, for server→agent messages, a case in `ParseServerMessage`.
3. Add fixtures in both directions.
4. Make consumers tolerate the type being absent from older peers.
5. Run the protocol and Go test suites.

Breaking changes (removing a field, changing a unit, changing a numeric representation,
renaming a type) require a new protocol version and a compatibility window. Never change
the meaning of an existing field in place.

## Live configuration

### Versioned snapshots (`monitoring_config.v1`)

Agents supporting centralized configuration advertise the optional capability
`monitoring_config.v1` in `announce`. The server adds an optional `monitoringConfig` object to
`hello_ok` and `config` only when the capability is present; the legacy `config` object remains `{}`.

Snapshot schema version 1 is strict and complete:

- `schemaVersion`: `1`
- `mode`: `managed` or `local`
- `revision`: monotonically increasing integer (`>= 1` for managed; `0` for local removal)
- `generation`: opaque generation identifier (1–64 characters)
- `digest`: lowercase 64-character hex SHA-256 over the canonical `{mode, config}` payload
- `config`: complete monitoring configuration for managed mode (`intervals` with all 14 keys,
  `enabledCollectors`, `monitoredServices`, `accountingInterfaces`), or `null` for local mode

The digest is used for equality/reconciliation only, not authentication. There are no partial
snapshots. Incremental client-side merges are not used for this path.

The agent replies with `config_applied` after validation, persistence where required, and runtime
application or rejection. It includes `type`, `seq`, `bootId`, `sessionId`, `schemaVersion`,
`revision`, `generation`, `digest`, `appliedAt`, `status` (`applied`, `limited`, `rejected`),
`reasonCode`, optional `limitations`, optional `effectiveConfig` and reported
`supportedCollectors`/`activeCollectors`. Reason codes are `applied`, `unchanged`,
`invalid_config`, `unsupported_schema_version`, `unsupported_collector`, `invalid_interval`,
`local_restriction`, `blocked_local`, `stale_revision`, `revision_conflict`, `invalid_digest`,
`persistence_failure` and `invalid_snapshot`. Limitation codes are
`collector_blocked_by_local_restriction` and `interval_raised_to_local_minimum`.

Validation rejects out-of-bounds intervals rather than silently clamping; locally enforced
restrictions may reduce a snapshot and produce a `limited` acknowledgement with the effective
reported values. Precedence rules reject a lower revision in the same generation
(`stale_revision`) and a different digest for an already seen revision (`revision_conflict`);
duplicate identical snapshots are idempotent. When the agent rejects a stale or conflicting
snapshot, it sends a second `config_applied` message describing its actually active state (its
revision, generation, digest, effective config, limitations and collectors) using the existing
schema. Current servers treat a higher reported revision as `agent_ahead_of_server` /
`out-of-sync`; historical servers ignore the unknown revision. No new wire fields or message types
are required for this reconciliation.

Local `disableRemoteManagement` rejects managed snapshots with `blocked_local` across startup
cache restoration, duplicate delivery and new snapshots. The server sends the latest desired
snapshot on reconnect and never queues obsolete revision chains; repeated equivalent acks,
synchronized reconnects and capability reports are no-ops with no state write. See
[agent-configuration.md](agent-configuration.md) for the full lifecycle.

The `command` union additionally includes `self_uninstall` and `agent_update`. `self_uninstall` is sent only to agents advertising `commands` and `self-uninstall`; Linux writes the protected root-watched marker file, Windows writes the fixed protected marker consumed by the `RackonteAgentUpdater` helper, and the agent returns `{requested:true}`. `agent_update` is sent only to Windows agents advertising `commands` and `agent_update.v1` under the software-update authorization policy; its strict payload references an approved release/artifact and never carries arbitrary URLs, paths or commands. Agents without the relevant helper or with `disableRemoteManagement` neither advertise the capability nor execute the command. The server treats the acknowledgement as the
point after which it revokes credentials and removes the machine record.

### Legacy partial `config` messages

For backward compatibility the Go agent still applies legacy `config` messages without restarting
when no versioned snapshot is present:

- Collector intervals: positive values are merged; zero or negative values are ignored
  individually and leave the previous interval in place. Local `minimumIntervalMs` values
  are always raised to the local minimum, and unknown/platform-unsupported keys are dropped.
- Enabled collectors: a present list replaces the local list, including explicit `[]`,
  then is filtered through the local `allowedCollectors` allowlist.
- Monitored services and accounting interfaces: a present list replaces the local value.
- Docker and update collection: a present boolean toggles the feature independently unless
  the local collector allowlist blocks that collector, in which case the local restriction wins.

Updates are compared semantically with the running configuration; equal effective settings do not
restart collection. When an update changes something, the previous collection generation is
cancelled and waited for before the new generation starts, so stateful collectors cannot overlap.

The server sends an empty legacy `config` object to agents without `monitoring_config.v1`, so they
keep local defaults and are not marked synchronized for centralized configuration. A restart is
required when the local configuration file identity fields change (server URL, credentials, data
directory), because those values are read at process start; those values are never sent over the
live configuration channel.
