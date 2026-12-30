# Changelog

Rackonte maintains independent server and agent component versions. Release notes for each version
are canonical under [`release-notes/`](release-notes/) and are reused by GitHub Releases, the signed
release catalog and the in-app software update dialogs. See
[`docs/versioning.md`](docs/versioning.md) and [`docs/releases.md`](docs/releases.md).

This file records implementation milestones rather than replacing per-release notes.

## Unreleased

- Authenticated MCP server at `/mcp` for ChatGPT connectors (OAuth 2.1 dynamic client registration,
  PKCE, consent through the dashboard session, refresh/revocation) and OpenCode (static bearer token
  or OAuth), with tools for machine listing/details/usage averages, logs, enrollment tokens, backups
  and latency refreshes. Adds migration `0019_mcp_oauth`.
- Optional environment-configured OIDC single sign-on (Authentik-compatible) with
  discovery-based ID token verification, login-page provider discovery, account linking,
  optional signup provisioning and group-to-role mapping.
- Native Windows agent support (Phase 9): Go agent builds for Windows `amd64` (CGO-free) alongside
  Linux `amd64`/`arm64`, with native collectors for CPU, memory/commit/pagefile, volumes, physical
  disks, network adapters, processes (limited info, no debug privileges), read-only Windows services
  (SCM), native hardware/OS inventory, best-effort GPU/temperature providers, Docker named pipe,
  Tailscale and native ICMP latency; Windows Update collection is explicitly unsupported and reports
  `supported=false`/`unsupported-platform` instead of zeros. Adds native Windows service lifecycle
  (`RackonteAgent`, restricted virtual service account, `RackonteAgentUpdater` helper), foreground
  mode, stdin-only enrollment, `doctor`, protected ProgramData ACLs/atomic config replacement and a
  signed-release PowerShell installer served at `/install.ps1`. Protocol/DB/server support adds
  optional `platform`, collector `supported`/`reason`, platform-aware release catalog/download/
  software-update selection, signed release-manifest endpoint, centralized configuration filtering
  for platform-unsupported collectors, optional Windows commit/pagefile, volume-label,
  adapter MAC/MTU/description persistence (migration `0016_telemetry_windows_metadata`),
  platform-aware dashboard/onboarding UI, and the
  capability-gated `agent_update.v1` Windows helper update/rollback transport with durable state
  and remote uninstall through the same constrained helper. Windows CI job and opt-in VM harness
  are included; real Windows VM results are recorded separately.
- Official release preparation/validation/doctor/catalog/publication workflows for the public
  `virgile953/rackonte` repository, including fail-closed signing, multi-architecture GHCR images,
  GitHub Pages signed catalog and anonymous post-publication verification.
- Official distribution metadata embedding, default discovery for official installations,
  conditional discovery with overlap protection/backoff/staleness, multi-key signature trust,
  release revocation, per-user reminders/skipped versions and safe Markdown release notes.
- Release-level agent architecture acquisition separate from deployment, distinct-release navbar
  update menu, and native coordinator `dashboard-approved` policy with independent catalog/artifact
  verification and expiring installation plans.
- Rehearsal, tests and operational documentation for release lifecycle, catalogs, signing,
  troubleshooting and installation migration.
