# Centralized agent configuration

Centralized agent configuration lets an administrator manage supported monitoring preferences for
the fleet from **Settings → Agent configuration** without editing per-machine files or restarting
agents unnecessarily. It is opt-in per machine: installations and existing machines remain locally
configured until an administrator explicitly centralizes them.

## Ownership boundary

| Category                                 | Examples                                                                                                                                                                      | Ownership                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Local installation configuration         | `serverUrl`, machine ID, credential, enrollment token, `dataDir`, TLS/CA settings, signing keys, local paths/sockets, permissions, resource ceilings, buffering and log level | Always local; never sent by or editable through the server                   |
| Centrally managed monitoring preferences | Collector intervals, enabled collectors, monitored systemd services, accounting interfaces                                                                                    | Central server when the machine is centrally managed; local file while local |
| Agent-reported state                     | Version, OS/architecture, supported/available/active collectors, last applied revision/time, limitations, rejection and effective configuration                               | Read-only report from the agent                                              |

The local `agent.json` file is never rewritten by the server or by the remote configuration layer.
The Go agent stores its accepted remote monitoring overlay separately in
`<dataDir>/monitoring-config-cache.json` (atomic write, mode `0600`, bound to the machine ID and
server URL). Returning a machine to local ownership sends a `mode: "local"` snapshot with no
configuration; the agent removes the remote influence and restores its original local monitoring
preferences, including edits made to `agent.json` while remote management was active.

### Ownership transitions

- **New installation:** starts local. An administrator can opt in with a preview from the machine's
  **Configuration** tab, or from the bulk workflow.
- **Existing machine:** starts local. Centralizing requires an explicit preview and confirmation;
  the server records a new revision and delivers the snapshot on the next connection.
- **Restart:** the agent restores a previously accepted managed snapshot from its cache before
  starting collection, after validating the cache binding, schema, digest and local restrictions.
- **Reinstall / re-enroll:** identity and local configuration are preserved by the installer; if the
  agent data directory is retained, the cache is restored. If the cache is lost, the server resends
  the latest desired snapshot when the supporting agent reconnects; the agent never pretends to be
  synchronized before acknowledging it.
- **Returning to local:** requires a preview. The server creates a new revision representing the
  ownership change; the agent acknowledges after restoring its local monitoring values.

## Inheritance and resolution

For a centrally managed machine the effective monitoring configuration is resolved deterministically
in this order:

1. Built-in defaults (catalog defaults for all 14 intervals and the 13 collectors)
2. Global defaults (**Settings → Agent configuration → Global defaults**)
3. The single assigned reusable profile (profiles cannot nest, so cycles are impossible)
4. Per-machine overrides
5. Locally enforced restrictions in `agent.json`

Omitted fields inherit from the previous layer. Explicit `false` and explicit empty arrays are
distinct from omission and replace inherited values. Array settings (`enabledCollectors`,
`monitoredServices`, `accountingInterfaces`) replace rather than extend. Resets are explicit
operations (`resetFields` for global/profile edits; override reset/inheritance reset per machine),
never ambiguous `null` values.

The resolver records field-level provenance (`built-in`, `global`, `profile`, `machine`, plus
agent-reported `local-config`/`local-restriction` and `unsupported` where relevant) for previews and
diagnostics. Full provenance is a dashboard/server concern; the agent receives a complete effective
snapshot and enforces local restrictions itself.

### Collector catalog

`packages/protocol/src/agent-configuration.ts` is the shared typed catalog, mirrored by the Go
protocol package and checked against a checked-in fixture by `bun run test:protocol`. It contains
only collectors implemented by the Go runtime: `cpu`, `memory`, `network`, `diskio`, `filesystem`,
`docker`, `systemd`, `temperature`, `hardware`, `updates`, `gpu`, `tailscale`, `processes`, plus the
`heartbeat` interval. Each entry carries display metadata, category, platform (`linux`), default
enabled state, default/min/max interval in milliseconds, configurable interval flag, dependencies,
resource impact and local permission notes.

Validation rejects values outside the per-field bounds with a typed issue; it never silently
clamps values. Local restrictions may override a remote value: for example, a permitted collector
list or minimum interval in `agent.json` can block a collector or raise an interval. The agent
applies the locally allowed result and acknowledges `status: "limited"` with explicit limitation
codes (`collector_blocked_by_local_restriction`, `interval_raised_to_local_minimum`) and the
effective configuration it applied. The dashboard shows the limitation rather than reporting a
plain synchronized state.

### Heartbeat and availability

The managed `heartbeat` interval is bounded to 5–60 seconds. Availability evaluation combines the
machine's configured unreachable/offline thresholds with the effective heartbeat interval so a
legitimate slower heartbeat does not falsely mark an agent unreachable or offline:
`unreachable = max(configured unreachable, 2 * heartbeat + 2s)`,
`offline = max(configured offline, 3 * heartbeat + 5s, unreachable + 1s)`. The same effective
windows drive machine collection summaries, availability transitions and configuration previews.

## Persistence and revisions

Migration `0010_agent_configuration.sql` adds four SQLite tables:

- `agent_configuration_defaults`: global defaults singleton with typed JSON settings and optimistic
  version.
- `agent_configuration_profiles`: reusable named profiles with typed JSON settings and version.
- `agent_configuration_machines`: per-machine ownership, profile assignment, overrides, desired
  revision/generation/digest/config, last applied state, reported support, and delivery/retry state.
- `agent_configuration_revisions`: immutable snapshots (machine, revision, generation, mode,
  digest, schema version, effective config, previous revision/digest, source/action, actor,
  profile reference, reason, timestamp). `(machine_id, revision)` is unique.

Changes that affect a managed machine create a new monotonically increasing desired revision for
that machine; metadata-only profile edits (name/description) and equivalent overrides that do not
change the effective digest do not create revisions. Resolution uses the generation identifier
plus revision and a canonical SHA-256 digest over `{mode, config}`. A generation stays stable until
an administrator explicitly renews it (for example to resolve an out-of-sync/agent-ahead machine);
ordinary revisions never silently reset generation precedence. The digest establishes equality and
reconciliation only; it is not an authentication mechanism.

Rollback resolves the historical snapshot and creates a **new** revision with the restored
effective configuration, even when the restored configuration equals the current one; existing
revisions are never rewritten or reused, and shared profiles are never mutated by a rollback.
Revision retention is bounded per machine while always preserving the current desired, last applied
and last failure revisions; pruning is set-based in bounded chunks. Configuration snapshots contain
no secrets.

All mutations validate first, resolve affected machines, persist row changes and revisions inside
an SQLite transaction, commit, and only then publish over WebSocket. WebSocket operations are never
performed inside a SQLite transaction. Pending desired state is durable, so a crash or restart
recovers delivery from the database rather than from an in-memory queue.

Optimistic concurrency requires an explicit `expectedVersion` on defaults, profile update/delete,
machine configuration/reset/retry and rollback mutations. Omitting it returns
`409 version_required`; a mismatched version returns `409 version_conflict` with the current
version. Bulk apply binds the per-machine versions and action in its preview fingerprint instead.

Previews return a server-issued fingerprint and expiry (15 minutes). The server keeps a bounded
in-memory registry of issued fingerprints; applying a global/profile/machine/bulk/ownership/rollback
plan requires the matching fingerprint and returns `409 stale_preview` if the resolved plan changed
or `409 preview_expired` if the preview expired or the server restarted. Client-supplied
timestamps are never trusted and no preview rows are persisted. Normal heartbeats, acknowledgements
and delivery-status updates do not change the preview fingerprint; configuration, assignment,
version, capability and target changes do. Global/profile/bulk apply with required previews
requires a previously issued preview fingerprint.

The dashboard keeps the original baseline, latest server snapshot and current draft separate. A
clean background refresh updates the form, while a dirty draft is preserved across live updates,
marked stale and shows a conflict notice with original/latest/draft values, explicit reapply or
discard/reload actions, disabled stale apply and a before-unload warning. Reapply drops only
conflicting fields to the latest server value and keeps non-conflicting edits for a new preview.
The same conflict notice is used by machine overrides, global defaults and profile editing.

Deleting a profile that is assigned to machines returns an impact summary and requires one explicit
strategy: reassign to another profile, return assigned machines to global defaults, or preserve the
profile's settings as machine overrides.

## Protocol and delivery

Supporting agents advertise the optional capability `monitoring_config.v1` in their announcement.
The server adds an optional `monitoringConfig` snapshot to `hello_ok` and `config` messages only for
capable agents; the legacy `config` object remains `{}` so older agents keep their local defaults.

Snapshot schema version 1 contains `schemaVersion`, `mode` (`managed`/`local`), `revision`,
`generation`, `digest`, and `config` (complete effective monitoring configuration, or `null` for a
local-mode removal). A snapshot is always complete; there is no partial snapshot merge.

Agents reply with `config_applied` containing schema version, revision, generation, digest,
application timestamp, status (`applied`, `limited`, `rejected`), a stable reason code
(`applied`, `unchanged`, `invalid_config`, `unsupported_schema_version`, `unsupported_collector`,
`invalid_interval`, `local_restriction`, `blocked_local`, `stale_revision`, `revision_conflict`,
`invalid_digest`, `persistence_failure`, `invalid_snapshot`), optional limitations, and the
effective configuration/reported collectors. A truthful acknowledgement is sent only after the
agent validates, persists where required and applies (or rejects) the snapshot; writing bytes to a
socket is not an acknowledgement. Acks are independent from telemetry acknowledgements.

Delivery state per machine includes `local`, `pending`, `delivering`, `awaiting-ack`,
`synchronized`, `pending-reconnect`, `rejected`, `out-of-sync`, `unsupported` and `limited`.
Offline machines may be synchronized at an older revision or pending a newer desired revision; the
UI displays distinct ownership, desired and applied states. Reconnect sends only the latest desired
snapshot, never an obsolete chain of revisions. A fresh connection still receives the latest
snapshot for cache repair when already synchronized or previously rejected, but preparing or
confirming that reconnect does not rewrite or degrade synchronized/limited/rejected state.
Duplicate snapshots and duplicate acks are idempotent and no-op processing avoids database writes
and dashboard events when nothing changed. Same-generation lower revisions and conflicting digests
at the same revision are rejected; a same-revision digest conflict reported by an agent is surfaced
as `out-of-sync` with failure code `revision_conflict`. Stale acks cannot mark a newer desired
revision applied.

When an agent rejects a stale or conflicting snapshot, it also reports its actually active
configuration state using the existing `config_applied` schema (revision, generation, digest,
effective configuration, limitations and collector lists). This allows a server restored from an
older backup to learn that the agent is ahead and mark the machine `out-of-sync`
(`agent_ahead_of_server`) without requiring a new protocol message or discarding the newer agent
cache. Historical servers simply ignore the unknown revision. An administrator resolves the
discrepancy by renewing the generation and resending through the previewed retry flow.

Delivery uses one bounded retry timer and exponential backoff with a finite attempt limit. Transport
timeouts mark the machine `out-of-sync` after exhaustion; permanent rejections are retained with
their reason code and are not resent in a timer loop. They can recover through reconnect/cache
repair, a new desired revision, capability/local-policy change, or explicit manual retry; renewing
the generation is available for out-of-sync/agent-ahead recovery.

Legacy agents without the capability continue enrollment, authentication, heartbeat, telemetry,
inventory and reconnect unchanged. They are marked `unsupported` for configuration management with
an upgrade recommendation and are never sent unsupported snapshot/ack types or reported as
synchronized.

## Go agent behavior

The Go agent validates snapshot schema version, generation/revision format, digest and monitoring
configuration (including all bounds and known collectors) before applying. Local restrictions in
`agent.json` are authoritative:

```json
{
  "localRestrictions": {
    "allowedCollectors": ["cpu", "memory", "network"],
    "minimumIntervalMs": { "cpu": 20000 },
    "disableRemoteManagement": false
  }
}
```

Local ownership policy is resolved consistently on every path. When remote management is disabled
locally, managed snapshots (including duplicate delivery of a previously accepted revision, new
revisions and startup cache restoration) are rejected with `blocked_local`, and the complete local
monitoring configuration remains active across offline startup, restart and reconnect. A valid
managed cache is retained as inactive metadata (`inactive: true`) for reconciliation, never
applied automatically; disabling or changing local ownership never writes the local `agent.json`
and never loses identity, credentials or enrollment state. Re-enabling remote management requires
an explicit server snapshot before the cached overlay can become active again. Locally allowed
collectors/interval minimums are applied without silent clamping and reported as a limited
acknowledgement, and the agent reports its actual active state after rejecting stale/conflicting
snapshots. In managed mode the resolved `enabledCollectors` list activates or stops Docker and
update collectors; legacy top-level `dockerEnabled`/`updatesEnabled` values in `agent.json` are
only the local-mode baseline restored when ownership returns to local. An explicit
`localRestrictions.allowedCollectors` list remains authoritative and can still block `docker` or
`updates`, which is reported as `collector_blocked_by_local_restriction`. Setting
`localRestrictions.disableRemoteManagement: true` also treats remote self-uninstall as remote
management: the agent stops advertising the `self-uninstall` capability, rejects the command
locally and requires an operator to remove it manually or delete only the server-side record.

To enable Docker collection from the dashboard, edit the desired `enabledCollectors` in the
relevant profile, global defaults or machine overrides, use the **Enable Docker collection**
bulk action on the Overview page for selected managed machines, or click **Enable Docker
collection…** on a machine's Configuration tab to preview and apply the override. These
actions change desired configuration only; they cannot override a local allowlist in
`agent.json`.

Accepted managed snapshots are persisted atomically before runtime application; if persistence
fails the agent reports `persistence_failure` and keeps the last working configuration. The cache is
validated on startup and ignored safely if corrupt or bound to a different machine/server, falling
back to local configuration. If the effective monitoring behavior is unchanged, applying a snapshot
does not restart collection loops; when intervals/collectors change, the existing generation
cancellation/start mechanism is reused so old and new loops never overlap. Disabled collectors stop
and are not reported as zero metrics. Identity, credentials, URL, TLS, buffer and path settings are
never modified by remote snapshots.

## HTTP API and permissions

All endpoints are under `/api/v1/agent-configuration` (machine configuration/revision routes under
`/api/v1/machines/:id/configuration`). They include:

- Catalog, overview and defaults: `GET /collectors`, `GET /catalog`, `GET /overview`,
  `GET /defaults`, `POST /defaults/preview`, `PATCH /defaults`.
- Profiles: `GET /profiles`, `POST /profiles`, `POST /profiles/preview`, `GET /profiles/:id`,
  `POST /profiles/:id/preview`, `PATCH /profiles/:id`, `POST /profiles/:id/duplicate`,
  `GET /profiles/:id/deletion-impact`, `DELETE /profiles/:id`.
- Bulk actions: `POST /bulk/preview` and `POST /bulk/apply` support set-mode, profile assignment,
  override updates/reset, retry and `enable-collector` (`collector`, e.g. `docker`).
- Machine configuration: `GET /machines/:id/configuration`,
  `POST /machines/:id/configuration/preview`, `PATCH /machines/:id/configuration`,
  `POST /machines/:id/configuration/reset`, `POST /machines/:id/configuration/retry`,
  `POST /machines/:id/configuration/rollback/preview`,
  `POST /machines/:id/configuration/rollback`,
  `GET /machines/:id/configuration/revisions`,
  `GET /machines/:id/configuration/revisions/:revision`.
- Bulk: `POST /bulk/preview`, `POST /bulk/apply`.

Viewers with a valid session may read non-sensitive configuration, effective settings, status and
history. Administrators may preview/create/edit/delete profiles, edit overrides, preview/apply
machine changes, retry and rollback previews. Fresh-session administrator requirements apply to
global defaults updates, profile deletion, rollback/save mutations and bulk apply; the central
policy in `apps/server/src/security/permissions.ts` and `tests/route-policy.ts` is canonical.
Monitoring-only installations allow authorized administrators to manage agent monitoring
configuration without enabling SSH/provisioning management. Mutations write audit events with
actor, target, affected count, versions/revisions and outcome, without embedding full configuration
documents or secrets; delivery retries and heartbeats do not flood the audit log.

Demonstration mode allows these configuration mutations only against synthetic simulated machines
through the simulated delivery path, with external publishing guarded by
`assertExternalExecutionAllowed`; no real agent is contacted. Non-production simulator-enabled test
servers also route only `machines.simulated` machines through that deterministic simulated adapter,
while the production guard and execution assertion remain in force. The demo seed includes shared
profiles, per-machine overrides, an offline pending machine, a rejected revision, a local machine
and an unsupported legacy agent.

## Upgrade and rollback notes

The migration is additive and preserves existing machine identities, credentials, settings,
telemetry and local configuration. Older servers simply do not send `monitoringConfig`; newer
agents keep local behavior when no snapshot arrives. Restoring an older database that lacks newer
configuration state does not overwrite a newer agent cache: the agent rejects stale generations and
the server detects agent-ahead state as out-of-sync. Rollback of application code retains the new
tables harmlessly.

## Server and dashboard structure

The backend keeps `service.ts` as a composition facade over focused modules under
`apps/server/src/services/agent-configuration/`: `state.ts` (machine state and DTO assembly),
`planner.ts` (authoritative effective/rollback planning), `writer.ts` (plan authorization and
transactional revision writes), `catalog-reads.ts`, `profiles.ts`, `global-defaults.ts`,
`profile-deletion.ts`, `machine-operations.ts`, `bulk-operations.ts`, `revisions.ts`,
`previews.ts` (bounded expiry registry), `delivery.ts` (single-timer delivery, reconciliation and
ack state machine), `mappers.ts`, `resolver.ts`, `helpers.ts`, `common.ts` and `types.ts`.
Preview and apply share the same planner; multi-machine writes own one SQLite transaction and
publish only after commit.

The dashboard feature is split into `features/agent-configuration/machine/` cards/dialogs,
`hooks/` draft/bulk helpers, and `overview/` summary/filter/table/bulk components.
`use-configuration-draft` owns baseline/latest/draft/stale state so live query refreshes cannot
discard dirty input. Use `bun run benchmark:configuration` for configuration-specific performance
measurements; see `docs/benchmarks.md`.

## Troubleshooting

- `409 preview_expired`: generate a fresh preview; edits are preserved. Previews intentionally do
  not survive a server restart.
- `409 version_required` / `version_conflict`: reload the latest record and reapply or review the
  preserved draft.
- `out-of-sync` with `agent_ahead_of_server`: the agent is running a newer revision than this
  server (often after database restore). Review the discrepancy and renew the generation to
  reconcile; the server does not silently overwrite the agent.
- `rejected` with `blocked_local`: local `disableRemoteManagement` is authoritative. Fix local
  intent on the agent before retrying; the server cannot override it. The same restriction blocks
  remote self-uninstall and hides the `self-uninstall` capability; delete only the local record or
  remove the agent manually.
- `limited`: the agent applied the revision subject to local restrictions; inspect applied
  limitations and effective configuration.
- `pending-reconnect`: desired state is durable; the agent receives only the latest snapshot when it
  reconnects.

## Compatibility verification

`bun run test:compatibility` builds previous and current agents and runs the previous/current
agent × previous/current server matrix over loopback. For current server + supporting agent it
publishes a managed snapshot, waits for a synchronized acknowledgement, verifies the persisted
remote cache and unchanged local `agent.json`, and verifies reconciliation after server restart.
Legacy agents are verified as telemetry-capable but `unsupported` for centralized configuration;
previous servers are verified to ignore the capability and continue legacy behavior.
