# Rackonte Server 0.5.0

Server 0.5.0 adds native Windows (`amd64`) agent support while preserving Linux behavior/protocol `1`.
Windows hosts require Agent `0.9.0`; migrations `0014`–`0018` apply on upgrade.

## Added

- Platform identity (`0014_windows_agent_support`): `machines.platform`, enrollment/DTO fields,
  and collector `supported`/`reason`. Unsupported collectors such as `updates` are excluded from
  central config and never shown as zero/failed.
- Platform-aware signed releases for Linux `amd64`/`arm64` and Windows `amd64`: `.exe`/PE32+
  validation, legacy manifest signature preservation, required agent `protocolRange`, unique
  `(version, platform, arch)` identity.
- Windows acquisition: platform download route, enrollment-token header, manifest,
  `/install.ps1`, install info platforms, and platform-aware dashboard views.
- Mixed-fleet rollouts with platform/architecture eligibility and per-platform cache retention;
  canaries remain Linux-only.
- Secure Windows updates (`agent_update.v1`, `0015_agent_updates`): fresh-session admin job,
  reconcile and rollback routes with capability, operating-mode, remote-management, online/version
  and conflict checks plus audit. Capability-gated `self_uninstall` adds remote deletion; local
  deletion remains available.
- Telemetry metadata (`0016_telemetry_windows_metadata`), disk metrics (`0017_windows_disk_metrics`),
  and latency rollups by transport (`0018_latency_rollup_transport`).

## Security

Windows artifacts use Ed25519 signed catalog/legacy manifest, SHA-256 checksums and PE32+ structure
(no Authenticode claim). Updates/self-uninstall require capabilities, online state, authorization,
remote management and local policy; disabled mode and stale jobs fail closed with audit; replayed
completions are idempotent. Installer scripts never weaken TLS, execution policy, Defender, UAC or
firewall, or use `Invoke-Expression`.

## Compatibility

Stable; Server `0.5.0`, Agent `0.9.0`; protocol `1`/API `v1` unchanged. Linux protocol-`1`
agents `0.5.x`–`0.9.x` remain compatible. Windows requires Agent `0.9.0` and Server `0.5.0+`; older
servers lack Windows routes and reject Windows updates. Existing Linux releases work.

## Upgrade instructions

Create and verify a SQLite backup; restore it if verification fails. Native upgrades `0.3.6` →
`0.5.0` via coordinator or manually; startup applies migrations `0014`–`0018`, and
migration-changing releases require `allowDatabaseMigrations` or manual approval. Verify
`/api/v1/ready`, `/api/v1/health` version `0.5.0`, login. Docker Compose/Dokploy: pin
image `0.5.0`, preserve data, backups, artifact cache and operator artifacts, then redeploy.
Publish/verify signed Agent `0.9.0` artifacts (retain `0.8.0` Linux for rollback). Install Windows
hosts via `/install.ps1` and verify SHA-256/metadata. Manual archives: verify signatures, stop
provisioner/server, replace `/opt/rackonte/releases/0.5.0`, switch `/opt/rackonte/current`, and
start server.

## Known limitations

Windows is `amd64` only; OS package updates report `unsupported-platform`. Windows services are
read-only inventory; Linux apt/systemd/SSH actions remain unavailable. Optional
Docker/Tailscale/iPerf3/GPU/temperature integrations require existing tools and report unavailable
states. Remote Windows updates/rollback/self-uninstall require operational `RackonteAgentUpdater`,
enabled remote management and local policy; "update when next online" is not implemented.
Validation status is in `docs/windows-agent.md`; revalidate checksums.

## Rollback considerations

Migrations `0014`–`0018` preserve data; rolling back to `0.3.6` requires the pre-upgrade backup.
Preserve backups, artifact cache, operator artifacts, `/etc/rackonte/rackonte.env`, SSH keys and
updater state. Rolling back removes Windows APIs/UI while Linux monitoring continues; retained
Linux `0.8.0` and prior Windows `0.9.x` artifacts remain available per platform.
