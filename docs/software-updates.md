# Software updates

The Software updates dashboard (`Settings → Software updates`) provides discovery, compatibility,
verified artifact caching, installation-specific server upgrade guidance and entry points into the
existing agent deployment workflows. Existing **Agent versions** (releases, fleet, rollouts) and
**Agent deployments** remain responsible for execution and history. Supported native Linux
coordinator installations can prepare, review, backup, install, verify and recover server releases
through the independent coordinator; Docker Compose and Dokploy remain guidance-only. The
application never mounts the Docker socket or requires Docker/Dokploy credentials.

## Components

Backend domain modules live in `apps/server/src/services/software-updates/`: `service.ts` façade,
`settings.ts`, `discovery.ts`, `catalog.ts`, `compatibility.ts`, `downloads.ts`, `errors.ts`; pure
contracts/DTOs live in `packages/shared` and `packages/protocol`; persistence is the additive
migration `0011_software_updates` (`software_update_settings`, `release_catalog_cache`,
`release_catalog_entries`, `artifact_downloads`). Existing `agent_releases` remains the canonical
deployed-release inventory; verified downloaded agent artifacts register there through
`AgentReleaseService.registerVerifiedArtifact` instead of creating a competing release inventory.

## Release sources and settings

Sources: `local` (operator supplied signed artifacts under `AGENT_ARTIFACTS_DIR`), `http`
(configured signed catalog URL), `official` (official builds with embedded distribution identity,
catalog URL and trusted public keys, or explicitly configured by the operator via
`OFFICIAL_RELEASE_SOURCE_URL` / `RELEASE_CATALOG_PUBLIC_KEY`), and `offline` mode. Development
builds, forks and installations without official configuration never silently contact the official
service. With no source configured an installation monitors normally and explains how to configure
one. No placeholder domain is contacted.

Settings: discovery enabled, offline mode, active source, source URL/name, server/agent channels
(`stable` or `beta`), automatic checks, check interval (5–10080 minutes), automatic verified
artifact download, cache retention (1–20 releases per component/architecture). New official
installations default to official source, stable channels, automatic checks enabled (6 hour
interval with scheduling jitter and bounded exponential backoff), automatic downloads disabled,
automatic installation disabled, retention 3. Existing installations preserve their configured
preferences; unsigned/custom/development defaults stay local with automatic checks disabled until
configured. Built-in environment precedence:
`UPDATE_SOURCE_URL` forces the HTTP source, `UPDATE_OFFLINE` forces offline; these show as
environment overrides. Trusted signing keys are operator-controlled through
`RELEASE_CATALOG_PUBLIC_KEY` (fallback `AGENT_SIGNING_PUBLIC_KEY`/`AGENT_SIGNING_PRIVATE_KEY` env for
signing scripts) and cannot be edited in the dashboard. Changing preferences never initiates a
deployment. Settings use optimistic concurrency (`expectedVersion`) and preserve dirty browser
drafts across live refreshes with explicit conflict resolution.

Discovery is consolidated in the monitoring server: manual checks and optional scheduled checks,
request timeout, bounded response size (1 MiB) and redirects (3), conditional HTTP requests with
ETag/Last-Modified, last verified catalog preserved on provider failure/offline, structured
diagnostics, and no startup blocking. Browsers and individual agents do not contact release
infrastructure. Errors never disable monitoring, authentication, history or local deployments.

## Compatibility and eligibility

`compatibility.ts` is a pure resolver evaluated separately from deployment eligibility. Update
states include `up_to_date`, `update_available`, `newer_version_installed`, `prerelease_installed`,
`unsupported_architecture`, `unsupported_platform`, `server_update_required`,
`agent_update_required`, `incompatible_protocol`, `artifact_unavailable`, `artifact_not_downloaded`,
`verification_failed`, `manual_installation_required` and `update_management_disabled`. It checks
installed and available versions, platform (`linux` or `windows`) and architecture (`amd64` or
`arm64`; Windows is `amd64` only), channel semantics, minimum server version, protocol range,
artifact availability and verification status. Linux updates deploy through SSH provisioning when
provisioning mode is enabled. Windows updates require the `agent_update.v1` capability, the separate
`RackonteAgentUpdater` helper and per-machine remote management; managed and provisioning modes
permit that capability-gated helper route without SSH, while monitoring mode disables it. A
compatible update on an offline or unmanaged machine is still shown as an update available;
deployment eligibility separately reports reasons such as monitoring-only operating mode,
provisioning disabled, update management disabled, incompatible release, verified artifact not
cached, offline, manual installation required or active deployment conflict. No automatic downgrade
is recommended.

## Verified artifact cache

The persistent cache is `ARTIFACT_CACHE_DIR` (default `DATA_DIR/artifact-cache`) and is mounted as a
separate named volume from read-only operator artifacts. Download states: `available`, `queued`,
`downloading`, `verifying`, `ready`, `failed`, `removed`. Operations: bounded concurrency (2),
duplicate-download prevention, cancellation, retry with bounded attempts (5), temporary `.tmp`
files cleaned on failure, startup recovery marking interrupted downloads failed, disk-space check
with safety margin, bounded timeout, redirect/size safety, progress reporting, atomic rename after
checksum/size verification, and periodic file integrity reconciliation (missing/modified cached
files fail verification and are never treated as ready). Database status alone is not trusted when
the file disappears or changes.

Retention protects operator-supplied read-only files, pinned releases, active rollout/provisioning
references, active deployment jobs and known rollback targets, and never automatically deletes the
only available rollback artifact. Administrators can inspect usage, pin/unpin, remove eligible
cached artifacts after a consequence confirmation, enforce retention and import local signed
artifacts offline. Import validates the complete signed set and fails without replacing previous
verified releases.

## Dashboard

Tabs: **Overview** (server version, latest compatible server, channel, agent counts, cache usage,
last check, release verification failure alerts, actions), **Server** (installed version, available
version, commit, installation method, migration, release notes, operator actions, backup
recommendation, rollback notes, Docker Compose / Dokploy / Native Linux / development instructions),
**Agents** (search, sorting, filters by installed version/architecture/state/eligibility, multi-select,
authoritative preview with targets, architecture distribution, required artifacts and rollback
targets, canary selection, start rollout through existing `RolloutService`), **Releases & cache**
(component/version/channel/source/architecture/size/status/verification/rollback, detail dialog,
download/cancel/retry/verify/pin/remove, import/retention, release-level selected-architecture
download and explicit no-deployment notice, per-user reminder/skip controls) and **Update settings**
(explicit save, conflict draft table). Release notes use a restricted safe Markdown renderer (no
HTML/active content). The navbar update menu shows the count of distinct actionable releases (not
machines), release rows with review/remind actions, last checked time, discovery unavailable/stale,
failed downloads/deployments and incompatible counts without contacting external sources from the
browser.

## Permissions, audit and demonstration

Viewer access is read-only for version availability, release details and inventory. Admin actions
(download/import/remove/pin/check/settings/preview) and fresh-session admin actions
(settings, import, download control, pin, remove, retention, apply rollout) reuse centralized
authorization; route policies are in `tests/route-policy.ts` and covered by route inventory tests.
Audit records source/channel/settings changes, manual checks, downloads/cancellation/removal,
pinning, imports, retention enforcement, verification failures and rollout creation, without
logging source credentials or authorization headers. Routine scheduled discovery does not create
audit noise.

Demonstration mode (`DEMO_MODE=true`) provides synthetic release scenarios (server update, up-to-date
and outdated agents, offline/manual/unsupported cases, cached verified release, failed simulated
download, rollout history) and disables real discovery and real downloads through
`assertExternalExecutionAllowed`/explicit demo guards. No external binary is downloaded or executed.

## Tests and rehearsal

`tests/software-updates.test.ts` covers the resolver, settings validation/precedence/conflicts,
discovery against the loopback mock repository, conditional 304, downloads, duplicates,
verification failures, interruption/restart recovery, retention, offline local import, demo isolation
and viewer/admin authorization. `tests/e2e/software-updates.spec.ts` covers browser discovery,
release notes, Docker Compose/Dokploy instructions, downloads, verification success/failure,
channels/offline, filtering/preview/canary rollout, viewer and fresh-session boundaries and demo
mode. `bun run release:rehearse` runs the complete isolated local release rehearsal. Release
catalog/artifact format and offline source details are in [update-sources.md](update-sources.md),
and server/agent upgrade procedures are in [upgrading.md](upgrading.md).

## Mixed Linux and Windows fleets

Releases and machine eligibility are keyed by platform and architecture. Windows machines appear
with their friendly OS label and support only explicitly available Windows `amd64` artifacts;
Linux SSH provisioning and update workers never target Windows machines. Servers may hold sparse
platform coverage (for example Linux `amd64`/`arm64` plus Windows `amd64`), and compatibility
recommendations never offer an artifact for the wrong OS. Windows agents with `agent_update.v1` can
be targeted through the capability-gated helper update transport described in
[agent-updates.md](agent-updates.md); agents without it remain manual-installation only.

Select a target version, preview the selected machines, review each platform and release,
choose an eligible canary and confirm. Only eligible machines receive jobs. The server
recalculates the fingerprint with installed version, release identity, artifact checksums,
architecture, eligibility and active work. A change requires a new preview. Each job persists
its architecture-specific inventory ID. The rollout has one canary across all architectures.
With stop-on-failure enabled, workers cannot lease a second target before canary success.
A failed job pauses continuation. Review agent health before retrying failed jobs. Workers record a
rollout as completed when its final job succeeds; a failed final job leaves the rollout paused for
retry or cancellation. Cancellation leaves completed work intact. If assembly is interrupted,
cancel incomplete work before re-previewing. Per-machine job results remain in Agent versions.

The compatible recommendation can be older than the newest channel release. Review its server
and protocol blockers. A cached older file is inventory only. Machine rollback requires a
reported previous version, matching platform and protocol, a verified artifact and management
eligibility. Preserve operator-supplied signed manifests and the artifacts they reference.

See [server updates](server-updates.md) for native scheduling, recovery and provider limitations.
