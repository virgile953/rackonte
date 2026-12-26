# Rackonte Agent 0.9.0

Agent 0.9.0 adds native Windows (`amd64`) support alongside Linux `amd64`/`arm64`; protocol `1`/API `v1` unchanged.

## Added

- Native `monitoring-agent-windows-amd64.exe` shares the `agent.json` schema and protocol `1` contract with Linux; Linux paths/systemd are unchanged.
- Windows services `RackonteAgent` (default `NT SERVICE\RackonteAgent`) and `RackonteAgentUpdater` (LocalSystem helper). CLI adds `service install|start|stop|restart|status|uninstall [--purge]`, `doctor [--json]`, stdin-only `enroll`, `--check-config`, `--version`.
- Native Windows collectors: CPU, memory, disk I/O, network, filesystems, processes, hardware and read-only SCM services (existing `systemd` key). Disk I/O uses `IOCTL_DISK_PERFORMANCE` with locale-independent PDH `PhysicalDisk(*)` fallback and split read/write IOPS, latency, activity and queue length. Additive metadata covers interface details, filesystem labels and commit memory (migrations `0016`, `0017`).
- Collector states add `supported`/`reason` codes. Windows supports every key except `updates`; unavailable collectors report explicit reasons without fabricated zeros or warning loops.
- Optional integrations: native ICMP latency, iPerf3 in kill-on-close Job Objects, Docker named pipe, Tailscale discovery, optional `nvidia-smi` GPU and best-effort LibreHardwareMonitor WMI temperatures. Nothing is auto-installed.
- Protected `agent.json` ACLs, atomic replacement, hidden children, rotated redacted logs, Event Log source `RackonteAgent` and secret-free doctor output.
- Capability-gated `agent_update.v1` and `self_uninstall`: strict requests, Ed25519 metadata plus SHA-256/size/version/platform/arch checks, helper-only verified snapshots/backups, single local-failure restore, confirmation-timeout handling and explicit rollback. Remote management is off by default.
- Signed `/install.ps1` installer validates TLS, signed metadata and checksums, installs protected services (LocalSystem fallback requires explicit opt-in), enrolls via stdin and preserves identity/configuration. No Authenticode signature is claimed; release tooling, not the installer, validates PE32+ structure.

## Compatibility and limitations

- Targets: Linux `amd64`/`arm64`, Windows `amd64`; protocol `1`; API `v1`. Windows requires Server `0.5.0+` and migration `0017_windows_disk_metrics`; existing protocol-1 Linux agents remain compatible.
- Windows OS package updates are unsupported (`updates`: `supported=false, reason=unsupported-platform`). Windows ARM64, Linux apt/systemd/SSH actions and arbitrary service control are unavailable. SMART is unavailable; GPU/temperature/Docker/Tailscale/iPerf3 require existing providers or executables.
- Remote Windows update/rollback/self-uninstall require the operational helper, capabilities, per-machine remote management and local policy allowing remote management.
- Validation/limitations are in `docs/windows-agent.md` and `docs/limitations.md`. Verify the released checksum before rollout.

## Upgrade and rollback

- Linux: deploy signed `0.9.0` artifacts via rollout or SSH provisioning; identity, credentials and configuration are preserved.
- Windows: install on Server `0.5.0+` with the signed installer or upgrade via `agent_update.v1`; preserve `%ProgramData%\Rackonte\Agent\agent.json` and verify `monitoring-agent.exe --version` reports `0.9.0` and matches the signed checksum.
- Enable per-machine remote management only where needed; keep `localRestrictions.disableRemoteManagement` for local-only control. Confirm telemetry, collector states, services, logs and optional integrations in the dashboard and `monitoring-agent doctor`.
- Retain verified Linux `0.8.0` and prior Windows `0.9.x` artifacts. Linux can roll back via rollout; Windows requires a retained verified Windows release or signed reinstall. Rolling back removes remote Windows update/self-uninstall while local monitoring continues.
