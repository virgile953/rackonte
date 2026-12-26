# Agent release acquisition and deployment

Agent releases are discovered by the Rackonte server through the configured signed catalog. The
server displays the changelog, compatibility, protocol requirements, architecture distribution,
affected machine count and required download sizes. Monitoring agents and browsers never contact
GitHub/release infrastructure.

## Download is separate from deployment

Reviewing an agent release and selecting **Download selected architectures** creates/reuses
artifact download records, downloads the exact selected artifacts with real progress, verifies
size and SHA-256, and registers verified artifacts into `AgentReleaseService` (the existing agent
release inventory). The UI states explicitly:

> Downloading this release will not update any machines.

No machine is modified by downloading. Per-architecture readiness is shown independently; partial
failure of one architecture does not hide ready architectures. Repeated downloads are idempotent
and an existing version identity is never silently replaced with different content. Additional
architectures can be downloaded later from the same release details.

## Deployment and rollback

Deployment remains in the existing **Agents** / **Agent deployments** / **Agent versions**
workflows. The compatibility table shows each machine's installed version, latest compatible
upstream/downloaded version, architecture, online state, protocol compatibility, eligibility
reasons and update/rollback actions. Administrators can preview and deploy to one selected
machine, selected compatible machines, or a canary/batch fleet rollout using the existing
provisioning/rollout services with preview fingerprints, fresh-session authorization, SSH host
policies, allowlists and deployment history. Offline or incompatible machines are never silently
modified; "update when next online" is not implemented (requires a separate safe durable
authorization design) and is documented as a limitation. Rollback uses retained verified previous
artifacts and reports terminal job outcomes after agent reconnect and version verification.

## Windows agents (`agent_update.v1`)

Windows machines do not use the SSH update transport. When a Windows agent has
an operational `RackonteAgentUpdater` helper, remote management is not disabled
locally, trusted release keys are available and the `commands` capability is
present, it advertises `agent_update.v1`. The server selects this transport only
for capable Windows targets and keeps Linux SSH deployments unchanged. A
Windows machine without the capability is not updated remotely; the dashboard
reports the missing capability and points to the signed PowerShell installer.

Administrators update or roll back a Windows agent through the existing Agent
tab (`POST /api/v1/machines/:id/agent-update` with `releaseId`, `action` and
`previousReleaseId`) or through the dedicated jobs API:
`GET/POST /api/v1/software-updates/agent-updates/jobs`,
`POST .../jobs/:id/reconcile` and `POST .../rollback`. These mutations require
an administrator with a fresh session, enforce operating-mode, online,
management and capability rules, reject downgrades and missing retained
rollback targets, and record audit transitions. Windows rollback is always a
distinct `agent.rollback` operation using the retained previous release;
`agent.reinstall` is rejected (use the installer).

A job progresses through `pending`, `downloading`, `verifying`, `installing`,
`restarting`, `awaiting_confirmation`, and terminal `completed`, `failed`,
`rolling_back` or `rolled_back` states. The agent downloads approved metadata
and the artifact from machine-bound, short-lived authenticated endpoints using
its machine credential, verifies the Ed25519-signed metadata and SHA-256/size,
stages the file in the protected update directory and hands a fixed request to
the updater helper. The helper stops the agent gracefully, replaces the binary
only after independent verification, verifies restart/health and server
confirmation, and restores the previous executable once on confirmed failure.
Transient server outages do not trigger rollback loops; durable state is
reconciled after reconnect or reboot. Updates are explicit and never automatic.
See [Windows agent](windows-agent.md) for paths, permissions and manual
recovery.

## Reminders and skipped versions

Per-user preferences are stored without a new schema migration (application settings keyed per
user). Users can remind tomorrow, remind in 7 days or skip a release; skipping is per user, keeps
history and manual installation available, never suppresses newer versions or security notices.
Installation-wide update policy remains administrator-controlled. The navbar indicator counts
distinct actionable releases (server release + distinct agent versions), not every affected
machine, and shows downloaded/outdated/failed/incompatible/discovery states separately.
