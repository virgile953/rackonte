# Known limitations and remaining backlog

This document distinguishes implemented behavior from unfinished work. Nothing below is silently
enabled or presented as complete.

## Known limitations

- **The TypeScript agent is retired.** Historical Bun releases remain in the signed manifest so
  existing installations stay verifiable, but the source is no longer maintained. The Go agent in
  `apps/agent` (`0.9.0`) is the only supported runtime on Linux (`amd64`/`arm64`) and Windows
  (`amd64`); see [`agent-migration.md`](agent-migration.md) and
  [`windows-agent.md`](windows-agent.md).
- **Docker monitoring is optional and not provisioned by default.** On Linux the agent can read the
  Docker API over a Unix socket; on Windows it uses Docker Desktop/compatible engine named pipe
  `\\.\pipe\docker_engine`. A read-only Linux socket mount is not truly read-only. The shipped
  systemd unit does not grant Docker access. Use a narrowly scoped socket proxy where needed; a
  production-ready proxy is not bundled.
- **Windows OS package updates are not collected.** Windows Update discovery/install is out of scope
  in this phase: the `updates` collector reports `supported=false` with reason
  `unsupported-platform`, never zero or fully patched, and `refresh_updates`/apply controls are
  rejected/disabled. Agent updates are separate.
- **Windows optional collectors depend on existing tools/providers.** GPU metrics need
  `nvidia-smi`, temperatures need an existing trustworthy provider such as LibreHardwareMonitor WMI
  (ACPI zones are rejected, never reported as 0 °C), Docker needs the named pipe, Tailscale/iPerf3
  need their executables in trusted locations/`PATH` or local `iperf3Path`. Nothing is installed or
  downloaded automatically; unavailable data is omitted with an explicit status.
- **Windows services are read-only inventory.** Native SCM services are mapped into the existing
  service schema without systemd-specific wording; arbitrary service start/stop and Windows
  equivalents of Linux-only actions are not exposed. SSH provisioning, apt/systemctl actions and
  `/proc` controls remain Linux-only and unavailable on Windows.
- **SMART health is reported as unavailable.** Implementing it requires a separate restricted helper
  and capability design; the agent does not run as root.
- **Centralized configuration requires an agent advertising `monitoring_config.v1`.** The server
  manages monitoring preferences (intervals, enabled collectors, monitored services, accounting
  interfaces) for opted-in machines with immutable revisions, previews, acks and rollback; legacy
  agents continue working with local configuration and are shown as unsupported with an upgrade
  recommendation. Centralized configuration never changes identity, credentials, server URL, TLS,
  local paths, buffering or permissions, and local restrictions in `agent.json` win (the agent
  reports a limited acknowledgement rather than silently clamping). Local
  `disableRemoteManagement` keeps an accepted cache only as inactive metadata and requires an
  explicit server snapshot after re-enabling. Reinstalling without preserving the agent data
  directory loses the cached remote overlay until the next reconnect. Preview fingerprints expire
  after 15 minutes and intentionally do not survive a server restart; clients must re-preview.
  Changes after a dirty browser edit are preserved as a visible conflict draft and require
  explicit reapply or reload. See [agent-configuration.md](agent-configuration.md).
- **Package update collection supports apt-based Ubuntu/Debian on Linux only.** Other Linux
  distributions report unavailable rather than zero; Windows reports unsupported-by-platform.
  Security-update counts rely on repository naming and are advisory.
- **Local network counters are not provider billing.** Quotas are estimates from OS counters; gaps,
  offloaded traffic, provider measurement points and free-tier rules can differ. Incomplete periods
  are flagged, never silently filled.
- **No per-service traffic attribution** (for example Jellyfin) is attempted without service-level
  measurements.
- **Linux agent updates and rollouts require SSH management; Windows uses the capability-gated
  helper transport.** Signed releases, per-machine update/reinstall/rollback and canary-first
  sequential rollouts are available in the UI. Machines without SSH need the Windows
  `RackonteAgentUpdater` helper and advertised `agent_update.v1` capability or a manual reinstall;
  only one operation per machine runs at a time.
- **Remote agent self-uninstall requires the installer-provided privileged helper.** On Linux this
  is `/usr/local/lib/rackonte-agent/uninstall-agent` plus `rackonte-agent-uninstall.path`; on Windows
  it is `RackonteAgentUpdater` and the protected fixed marker path. Manual installations without
  the helper, older agents without the `self-uninstall` capability, offline agents and agents with
  `localRestrictions.disableRemoteManagement` cannot self-remove. Deleting such a machine removes
  only the server record and local data; remove the agent manually if needed.
- **S3-compatible offsite backups are not implemented.** Local verified backups meet the core
  requirement; offsite storage is an enhancement.
- **Docker Compose provisioning worker** is an optional profile. It needs a bind-mounted dedicated key
  directory and a shared database volume; it is not a drop-in replacement for every Dokploy setup.
- **Browser notifications and email templates are minimal.** SMTP, Discord, Telegram and generic
  webhooks are implemented with persistent retries, but delivery depends on external services.
- **Read-only viewer role exists in the API/auth model**, but the UI does not hide every admin control
  for viewers; the server still enforces authorization. Improving UI affordances is on the backlog.
- **No multi-node central clustering or HA.** SQLite and one central process are deliberate.
- **No arbitrary remote execution or interactive terminal.** Service/container restart, package
  upgrade, reboot, backup and Wake-on-LAN actions exist only through the typed registry and exact
  per-machine allowlists. There is no free-form command field.
- **Speedtests measure an external iperf3 path by default.** The source agent runs iperf3 against
  Scaleway Vitry (`ping.online.net:5200`) or another configured provider; the agent host must have
  the `iperf3` binary installed. Public providers are shared infrastructure and may rate-limit
  repeated runs, and advertised capacity is not a guarantee. The legacy self-hosted HTTP target
  remains available via `mode=http` but is not exposed in the UI. See
  Multiple registry servers, port fallback and server fallback require a Go agent that advertises
  `speedtest-fallback` (source 0.6.0). Older agents receive a single-target payload. UDP is only
  available for explicitly configured UDP servers with a bitrate limit; the factory registry is TCP
  only. Lowest-latency selection uses stored history, not a pre-selection latency sweep across every
  candidate. Multiple registry servers, port fallback and server fallback are documented in
  [`speedtest.md`](speedtest.md).
- **The process view is deliberately bounded on both platforms.** It requires a supported agent
  (current Go agent `0.9.0`), shows up to 160 live processes, and persists at most 48 processes per
  machine per minute for the raw-retention window. It is an operational top view, not a complete
  process audit or per-thread breakdown. Linux reads `/proc`; processes owned by other users may
  expose only their comm name when the executable link is unreadable. Windows uses limited process
  information with image basenames and keeps the snapshot basename for protected/exiting
  processes rather than dropping them, without enabling debug privileges. CPU is top-style
  (100% = one logical core) and CPU-lazy is a 30-second exponential
  average. Process termination/actions are not implemented.
- **Process command privacy is intentional.** Only the executable basename and comm are collected.
  Arguments and environment variables are not read, so two processes with the same executable name
  cannot be distinguished by their full command line.
- **The tests cover critical domain behavior, not every UI path.** Playwright covers login, overview,
  machine detail and the process dialog, lifecycle actions/SSH tabs, fleet/latency surfaces, the
  speedtest panel, navigation, settings and mobile, plus centralized agent configuration profile
  editing/duplication/deletion, machine centralization/profile/override/rollback/local restore,
  concurrent dirty-draft conflict recovery, bulk preview/apply with unsupported machines and
  rejected/offline delivery states against simulated agents. Some destructive/rare flows (all
  profile deletion strategies and every viewer/fresh-session UI path) remain service-tested rather
  than browser-tested, and destructive provisioning against real remote hosts is not part of CI.
  The Go agent also has a local WebSocket integration test that runs a real speedtest command
  against bounded HTTP endpoints.

## Post-MVP backlog

1. Docker socket proxy packaging and least-privilege SMART helper.
2. Encrypted S3-compatible backup destination and restore verification job.
3. Viewer-specific UI (hide admin-only actions) and finer-grained RBAC.
4. Scheduled maintenance windows and approval workflows for fleet actions.
5. More distribution collectors (RPM/dnf, apk) and virtualization-specific inventory.
6. Per-interface accounting preview and a guided quota-group onboarding flow.
7. More comprehensive protocol fuzz/property tests and remote provisioning integration tests.
8. Optional multi-node ingestion/HA design if scale genuinely requires it; do not add it preemptively.

## Lifecycle and latency extension limitations

- The action registry is curated rather than a general remote-execution API. Adding an action requires
  a code change and review.
- Service/container discovery does not automatically authorize actions; an administrator must add an
  exact allowlist entry per machine.
- Wake-on-LAN needs an approved relay with `wol` capability and a reachable broadcast domain; the UI
  reports packet transmission separately from confirmed boot.
- Fleet rollouts are sequential and canary-first by design. There is no parallel wave scheduler.
  `deferredUntil` applies to SSH operations; deferred agent commands are rejected rather than
  silently ignored.
- Latency ICMP/Tailscale probing depends on the host tools/capabilities and Tailscale state. TCP probes
  measure connection establishment, not application latency. Public-target probing should only be used
  against infrastructure you control.
- Latency alerts and packet-loss alerts have no default thresholds enabled; tune them per environment.

## Performance follow-up limitations

- Existing raw network rows created before interface filtering remain until they age out under the
  24-hour raw retention window. New rows are limited to accounting and relevant physical/Tailscale
  interfaces.
- Retention and rollups run inside the single application process. The deletes are batched and
  indexed, but a very large one-off cleanup can still add latency; run a controlled maintenance
  window if a much larger database must be pruned.
- There is no Redis or multi-node ingestion tier. That is intentional for 5-20 machines; adding one
  requires a demonstrated scaling need.

## Release and update limitations (Phase 8C)

- Official distribution is configured for `virgile953/rackonte` (GitHub Releases, GHCR and
  Pages), but no production signing key, official release tag, package or Pages branch exists
  until the maintainer activates them. GitHub-side changes require maintainer approval.
- Native Linux coordinator-managed updates support unchanged database schema migrations with an
  explicit operator `dashboard-approved` policy. Migration-changing upgrades require the manual
  procedure. Local rehearsals use a process adapter; production systemd/polkit behavior must be
  validated on a disposable Linux host. The dashboard never mounts the Docker socket, executes
  Dokploy commands or stores Dokploy credentials; Compose and Dokploy receive discovery, release
  notes, immutable image digests and manual guidance only.
- Coordinator policy must be initialized explicitly on existing installations; they are not
  silently opted into privileged dashboard-approved updates. Live key provisioning, Pages
  enabling, container push and first publication are documented remaining maintainer actions.
- "Update when next online" durable scheduled agent deployment and multi-node catalog/update
  coordination are not implemented.
- GitHub private vulnerability reporting, license selection and branch/environment protection
  review remain maintainer decisions; no license has been selected or changed.
- Automatic agent installation is disabled by default and automatic unattended fleet updates are not
  performed; rollouts reuse explicit administrator actions, canary support and existing provisioning
  policy. Windows agent updates are explicit, capability-gated (`agent_update.v1`), helper-based
  updates/rollbacks rather than automatic unattended updates; Linux retains SSH provisioning.
- Native Linux archives are runtime-dependent Bun >= 1.3 archives, not self-contained executables.
- Reproducibility is verified for Go agent binaries and normalized server archives with fixed
  toolchains and `SOURCE_DATE_EPOCH`; container image config digests and differing toolchain/base
  versions are not claimed byte-identical. SBOM covers dependency/manifests and Go module metadata
  without external SBOM tooling; container OS package SBOM coverage depends on the base image and is
  not claimed as complete.
- Windows Server 2016+ / Windows 10/11 `amd64` agents are supported; `arm64` Windows, Windows
  Update collection/installation, Kubernetes deployment, APT/RPM repository publication, generic
  remote shell and unattended production publication remain out of scope. Windows CI
  (`windows-latest`) and cross-builds exist. Real Windows 11 VM 101 validation passed native
  virtual-account service install/enrollment, online signed split-origin installs on PowerShell
  5.1 and 7.4.6, telemetry and PDH disk I/O (including Performance Monitor Users membership),
  centralized configuration, restart/stop/crash recovery, credential recovery, server-authorized
  update with rapid rollback, failed-update automatic rollback, upgrade/rollback, local and remote
  uninstall/reinstall/purge, reboot autostart, latency history, and optional-dependency states.
  A strict 30-minute final-candidate soak passed: agent CPU averaged 0.095% of total machine
  capacity, working set 27.7–68.6 MiB peak (36.2 MiB end), 468→480 handles, 23→21 threads, no
  API failures, reconnects, restarts, child processes, or meaningful log growth. On the VM,
  Docker Engine, a physical GPU and temperature providers were absent (reported as actionable
  `missing-dependency` states), Tailscale required login, and real iperf3 data transfer/cancel/
  busy-port fallback was exercised on the earlier validated candidate (same speedtest code path)
  rather than repeated on the final soak build. Windows `arm64` and Windows Update collection
  remain out of scope. Details are in `.agent-progress/phase-9.5-vm-report.md` and
  `docs/windows-agent.md`.
- No open-source license has been selected yet; Phase 8C maintainers must decide license, repository
  namespace/visibility, security reporting channel, signing key custody/rotation and release
  approval process before official publication.
