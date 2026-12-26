# Windows agent installation and service guide

This is the draft operator guide for the native Windows Rackonte agent
(`monitoring-agent.exe`). It covers the PowerShell installer, native service
management, diagnostics, logs, enrollment, uninstall and the local trust model.

## Supported systems

- Windows 10, Windows 11, Windows Server 2016 or newer, `amd64` only initially.
- Windows PowerShell 5.1 or PowerShell 7+.
- An elevated (Administrator) PowerShell session for install, upgrade and
  uninstall. The running agent service itself does not require an interactive
  desktop session.
- Outbound HTTPS/WebSocket connectivity to the Rackonte agent ingress. No
  inbound port, NSSM, WinSW, Bun, Node or Go runtime is needed on the host.

Rackonte authenticates the Windows binary with Ed25519 signed release metadata
plus SHA-256 integrity. No Microsoft Authenticode signature or certificate is
claimed or required.

## Install with an enrollment token

Fetch the generic public installer from the server and run it with the server
URL; the enrollment token is entered at a hidden prompt (or supplied from a
protected file for unattended installs):

```powershell
$p = Join-Path $env:TEMP 'install-rackonte.ps1'
Invoke-WebRequest -UseBasicParsing 'https://monitoring.example.com/install.ps1' -OutFile $p
powershell -NoProfile -ExecutionPolicy Bypass -File $p -ServerUrl 'https://monitoring.example.com'
```

Or run the repository copy directly:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy\scripts\install-rackonte.ps1 `
  -ServerUrl 'https://monitoring.example.com'
```

The `-ExecutionPolicy Bypass` argument applies only to that PowerShell process
so the downloaded script can start; the installer never calls
`Set-ExecutionPolicy` or edits execution-policy registry settings.

Never put an enrollment token in a command line, URL query or log. The
installer accepts:

| Parameter              | Purpose                                                                                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-ServerUrl`           | HTTPS origin of the Rackonte server. `http` is accepted only for loopback development hosts. TLS validation is never disabled.                                                                                 |
| `-EnrollmentTokenFile` | Protected file containing the single-use enrollment token. The file must not grant read access to `Everyone`, `BUILTIN\Users`, `Authenticated Users` or `Anonymous`.                                           |
| `-ArtifactPath`        | Offline `monitoring-agent.exe` path. Requires either `-ReleaseMetadataPath` (signed metadata verified against the embedded official key) or an explicit `-ArtifactSha256`.                                     |
| `-ArtifactSha256`      | Optional expected SHA-256; must match signed metadata when both are given.                                                                                                                                     |
| `-ReleaseMetadataPath` | Local signed release manifest or signed release-catalog envelope.                                                                                                                                              |
| `-ReleaseMetadataUrl`  | Optional metadata URL override; must use HTTPS (loopback HTTP allowed) and match `-ServerUrl` origin when supplied (the token is never sent cross-origin).                                                     |
| `-ReleasePublicKey`    | Optional additional trusted Ed25519 public key PEM (inline or file path) for custom/private signed builds.                                                                                                     |
| `-Version`             | Exact version to select from signed metadata.                                                                                                                                                                  |
| `-ConfigPath`          | Optional configuration path (default `%ProgramData%\Rackonte\Agent\agent.json`). Existing custom parent directory ACLs are left untouched; create it with restricted Administrators/SYSTEM/agent access first. |
| `-Uninstall`           | Run the installed agent's `service uninstall`. Add `-Purge` to delete local configuration and data.                                                                                                            |

What the installer does:

1. Requires elevation, Windows 10/11 or Server 2016+ and `amd64`.
2. Validates `-ServerUrl` and checks trusted TLS connectivity to
   `/api/v1/health` before any token is requested.
3. Downloads signed release metadata (`GET /api/v1/agents/release-manifest?platform=windows&arch=amd64`
   by default, with the enrollment token sent only in the
   `X-Rackonte-Enrollment-Token` header) and verifies the Ed25519 signature over the exact
   canonical signed payload (`JSON.stringify(releases)` for the legacy manifest
   or `JSON.stringify(payload)` for the release-catalog envelope) against the
   embedded official public key(s) from `config/official-release-keys.json`.
4. Selects the newest stable `windows/amd64` agent entry (or the requested
   `-Version`), downloads that exact signed version from
   `/api/v1/agents/download?platform=windows&arch=amd64&version=...` with the
   token in the header, checks the optional `x-checksum-sha256` header against
   signed metadata, verifies size and SHA-256, and re-verifies the staged
   binary inside the protected install directory before replacing anything.
5. Creates protected directories with inheritance disabled and restricted
   DACLs. SYSTEM and Administrators retain full control; `NT SERVICE\RackonteAgent`
   receives only read/execute on `%ProgramFiles%\Rackonte\Agent` (the
   LocalSystem `RackonteAgentUpdater` helper is the sole executable writer) and
   Modify on its ProgramData config/log/state/update directories.
6. Preserves an existing enrolled configuration on re-run/upgrade. On a fresh
   install it runs `monitoring-agent.exe enroll --config ... --server-url ...`
   and writes the token to the child process's stdin only.
7. Registers and starts the native services `RackonteAgent` and
   `RackonteAgentUpdater`, runs `doctor` to verify connectivity, and reports
   diagnostics.
8. On partial failure it stops the services, restores the previous binary (or
   removes a fresh install's service/binary/config), restarts previously
   running services and exits non-zero.

On re-run/upgrade, another enrollment token is needed only to download the new
artifact from the token-gated download endpoint; the existing machine identity
and local configuration are not overwritten. An offline upgrade with an
existing enrolled configuration needs no token.

The installer never changes execution policy, never disables TLS validation,
never disables Defender/UAC/firewall and never downloads remote scripts for
`Invoke-Expression`.

Server contract for signed metadata: the server's enrollment module must
serve the signed legacy agent manifest (`manifest.json` contents, including
signature) or the signed release-catalog envelope at
`GET /api/v1/agents/release-manifest?platform=windows&arch=amd64`, gated by the
same enrollment token as `/api/v1/agents/download` (accepting
`X-Rackonte-Enrollment-Token`). The signed metadata must cover the artifact
served by `/api/v1/agents/download` for the same platform/arch (and version).

## Installed layout

| Purpose                         | Path                                                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| Executable                      | `%ProgramFiles%\Rackonte\Agent\monitoring-agent.exe`                                           |
| Configuration                   | `%ProgramData%\Rackonte\Agent\agent.json`                                                      |
| Data directory                  | `%ProgramData%\Rackonte\Agent`                                                                 |
| Logs                            | `%ProgramData%\Rackonte\Agent\logs\agent.log` (rotated, bounded)                               |
| State                           | `%ProgramData%\Rackonte\Agent\state`                                                           |
| Update staging/request/state    | `%ProgramData%\Rackonte\Agent\updates`, `state\update-request.json`, `state\update-state.json` |
| Remote uninstall marker (fixed) | `%ProgramData%\Rackonte\Agent\uninstall-request`                                               |

The configuration file uses the same JSON schema as the Linux agent, with
platform-appropriate defaults for paths and installed dependencies. Local-only
fields (including `localRestrictions`, `allowInsecureTls` and `iperf3Path`) are
never remotely editable. `iperf3Path` is an optional explicit path to
`iperf3.exe` (maximum 1024 characters, no NUL/CR/LF) for hosts where the tool is
installed outside trusted locations or `PATH`; when unset, trusted Program Files
locations and `PATH` are searched, and a missing executable produces an
actionable error instead of downloading one. On
Windows the loader verifies that the file has a protected, restricted DACL that
does not grant access to `Everyone`, `BUILTIN\Users`, `Authenticated Users`,
`Anonymous`, `INTERACTIVE` or `NETWORK`; writes go to a protected temporary file
in the same directory, are forced to disk, then replace the target with
`ReplaceFileW`/`MoveFileEx` and bounded retries. Linux keeps
`/etc/monitoring-agent/agent.json` (0600) and
`/var/lib/monitoring-agent` byte-compatible.

## Platform boundaries and optional dependencies

The agent opens no inbound port; allow outbound HTTPS/WebSocket to the server
and DNS as required. Docker Desktop, Tailscale, iperf3, NVIDIA drivers and
LibreHardwareMonitor are never installed or downloaded automatically.

| Capability                                                                                  | Windows behavior                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU, memory, disk I/O, network, filesystems, processes, services, system/hardware inventory | Supported through native APIs. CPU reports a real primed first sample rather than a fake zero; disk/filesystem/network optional fields (`name`, `description`, `mac`, `mtu`, `label`, commit used/limit/peak) are additive fields omitted when unavailable and persisted by the server when reported (migration `0016_telemetry_windows_metadata`). |
| GPU                                                                                         | Native inventory when available; optional `nvidia-smi` metrics from trusted locations/`PATH`. Missing tooling reports unavailable, not zeros.                                                                                                                                                                                                       |
| Temperatures                                                                                | Best effort from an existing trustworthy provider (LibreHardwareMonitor WMI). Arbitrary ACPI zones are rejected; no provider reports `missing-dependency`, never 0 °C.                                                                                                                                                                              |
| Docker                                                                                      | Uses `\\.\pipe\docker_engine` via the shared Docker HTTP API (Docker Desktop or compatible engine). Stopped/unavailable/access denied is reported explicitly; no named-pipe/TCP permission changes.                                                                                                                                                 |
| Tailscale                                                                                   | Discovers `tailscale.exe` in trusted install locations/`PATH`; status/inventory/peers/addresses work without an interactive session.                                                                                                                                                                                                                |
| iPerf3 speedtests                                                                           | Admin-installed `iperf3.exe` in a trusted location/`PATH` or local `iperf3Path`. Runs hidden in a kill-on-close Windows Job Object so children cannot outlive cancel/timeout.                                                                                                                                                                       |
| OS package updates                                                                          | **Unsupported on Windows in this phase.** `updates` reports `supported=false`, `reason=unsupported-platform`, and `refresh_updates` is rejected; it is never reported as zero pending or fully patched. Windows Update is separate from agent updates.                                                                                              |
| Linux-only operations                                                                       | apt/OS package updates, systemd actions, SSH provisioning/actions and `/proc`-specific controls are not presented as available for Windows; the server enforces capability/platform rules.                                                                                                                                                          |
| Services                                                                                    | Native SCM read-only inventory mapped to the existing service schema (`systemd` collector key). No arbitrary service start/stop or remote shell command is exposed.                                                                                                                                                                                 |

## Services

Two native Windows services run the same installed executable:

| Service                | Display name             | Account                                              | Purpose                                                                    |
| ---------------------- | ------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------- |
| `RackonteAgent`        | `Rackonte Agent`         | `NT SERVICE\RackonteAgent` (virtual service account) | Monitoring agent. Description: `Rackonte infrastructure monitoring agent`. |
| `RackonteAgentUpdater` | `Rackonte Agent Updater` | `LocalSystem`                                        | Privileged update/uninstall helper that watches fixed protected paths.     |

Both services use automatic startup and configure SCM recovery actions
(restart after failure with 5 s, 15 s, 60 s delays, reset after 24 h). Recovery
applies to failures/non-zero exits only: graceful stop, update and uninstall
exit with code 0 so intentional shutdowns never create restart loops. If the
virtual service account cannot be registered on a host, `service install`
falls back to `LocalSystem` with an explicit warning and reports the account
used in `service status` and `doctor`.

The helper service never accepts paths or commands from request files. It only
processes the fixed marker/request paths above. Remote uninstall is advertised
(`self-uninstall`) only when local policy permits remote management and the
helper service is installed, configured, not disabled, its binary exists, and
the fixed marker directory is protected from reparse points and broad access.
The helper re-checks `localRestrictions.disableRemoteManagement` from the
protected local configuration before acting and fails closed if the policy
cannot be verified.

The helper service also performs secure agent updates and rollbacks. It only
accepts fixed-schema JSON requests from the protected state directory and never
accepts arbitrary URLs, paths, commands or installer arguments. It re-validates
protected paths/reparse points, the existing service and executable, verifies
the staged artifact's SHA-256, size, version, platform/architecture and the
Ed25519-signed release metadata independently, then stops `RackonteAgent`
gracefully, preserves the previous executable, replaces the binary atomically,
restarts the service and verifies startup and server confirmation. Confirmed
local failure restores the previous executable once; a transient server outage
does not trigger a rollback loop. Durable request/state/history files survive a
reboot, stale staging is cleaned up and interrupted operations are reconciled
after startup/reconnect.

The agent advertises `agent_update.v1` only on Windows amd64 when the helper is
operational, the embedded/trusted release keys are available, fixed paths are
valid and `localRestrictions.disableRemoteManagement` is not set; `commands` is
also required. Updates are never automatic. Administrators use the existing
software-update/Agent views (`POST /api/v1/machines/:id/agent-update` for
update/rollback, or the `/api/v1/software-updates/agent-updates/*` job
endpoints), with fresh-session authorization, capability checks, operating-mode
rules, audit logging and per-machine conflict locking. The agent downloads the
approved artifact and signed metadata over authenticated machine-bound
`/api/v1/agent-updates/:requestId/{metadata,artifact}` endpoints using its
machine credential (no query token), independently verifies them, and reports
durable helper state through commands and the announcement for server
reconciliation. Rollback requires a distinct authorized operation targeting a
retained previous release. Linux continues to use its existing SSH update
transport; Windows downloads also remain available through the signed release
manifest/installer flow for manual installation or recovery.

## CLI reference

```text
monitoring-agent [--config PATH] [--version] [--check-config]   # foreground default
monitoring-agent run [--config PATH]
monitoring-agent service install|start|stop|restart|status|uninstall [--purge] [--config PATH]
monitoring-agent doctor [--json] [--config PATH]
monitoring-agent enroll [--server-url URL] [--config PATH]
```

- `--version` prints the version (and commit when available).
- `--check-config` validates the config and prints a non-sensitive summary.
- `run` (or no subcommand) runs in the foreground; Ctrl+C stops gracefully with
  reason `signal`. Linux keeps SIGTERM -> `service-stop` and SIGINT -> `signal`.
- `service install` copies the current executable to the install directory if
  needed, protects directories with restricted DACLs, grants the virtual
  service account read/execute on install paths and Modify on data paths,
  registers/updates both services, configures display names, description,
  automatic startup and recovery, and registers the `RackonteAgent` Windows
  Event Log source. It does not start services.
- `service start` starts the helper and agent and waits for `running`.
- `service stop` stops the agent and helper gracefully and waits for `stopped`.
- `service restart` stops then starts both.
- `service status` reports `installed=true/false`, accurate state
  (`running`, `paused`, `start-pending`, `stop-pending`, `continue-pending`,
  `pause-pending`, `stopped`), account and details; exit code is non-zero when
  the agent service is not installed.
- `service uninstall [--purge]` requires elevation, stops and removes both
  services and the event source, and removes the installed binary. It keeps
  local configuration and data unless `--purge` is given. When invoked from the
  installed executable, the command copies itself to a temporary executable,
  launches that copy detached (`DETACHED_PROCESS`), and exits so Windows unlocks
  the installed image. The helper waits for the original process to exit, then
  removes services/binary (and config/data with `--purge`) without a reboot; it
  schedules only its own temporary executable for deletion on reboot. The
  installer's `-Uninstall` waits up to 45 seconds for cleanup to complete before
  reporting success. If another process (for example antivirus) still locks the
  binary, deletion is scheduled for the next reboot with
  `MoveFileEx(MOVEFILE_DELAY_UNTIL_REBOOT)`.
- `enroll` reads the enrollment token from stdin only. Any `--token` /
  `--enrollment-token` argument is rejected. It refuses to overwrite an
  existing machine identity, saves the returned identity through the protected
  config writer, clears the token, and never prints it.
- On Linux `service status` reads the historical systemd unit state; other
  `service` actions report that systemd/`deploy/scripts/uninstall-agent.sh`
  must be used.

## Windows service control

`monitoring-agent.exe` detects when it was started by the Service Control
Manager (`svc.IsWindowsService()`). The agent service reports `StartPending`,
then `Running` once the runtime is started (accepting Stop and Shutdown). Stop
and Shutdown send `StopPending`, cancel the context, stop the runtime with
shutdown reason `service-stop` (delivering the protocol `shutdown` message when
connected) and exit cleanly. The helper service reports the same states and
exits cleanly after processing an uninstall marker.

Child processes launched by the agent (Docker, Tailscale, iperf3, nvidia-smi,
etc.) are configured with `HideWindow` and `CREATE_NO_WINDOW` so no console
flashes appear from the non-interactive service session.

## Logging

- Foreground mode keeps the existing JSON-lines stdout/stderr behavior on both
  platforms.
- Windows service mode writes redacted JSON lines to the protected rotating
  file `%ProgramData%\Rackonte\Agent\logs\agent.log` (5 MiB active, up to 3
  archived files, ~20 MiB bound) and emits corresponding entries to the
  Windows Application Event Log under source `RackonteAgent` (event IDs 100
  info, 101 warning, 102 error). If the event source is unavailable the file
  sink still works and a warning is recorded.
- Log fields whose names contain `token`, `credential`, `password`,
  `passphrase`, `secret`, `authorization`, `cookie`, `privatekey`, `api_key` or
  `apikey` are redacted, including nested maps/lists. Credentials and tokens are
  never logged by the agent or installer.

## Doctor

`monitoring-agent doctor [--json]` prints machine-readable or human-readable
diagnostics without secrets:

- agent version/commit, platform, architecture, OS product/version/build/kernel;
- configuration path, validity and sanitized `serverUrl` (userinfo/query
  stripped);
- `RackonteAgent` and `RackonteAgentUpdater` installed/state/account;
- enrollment state (`enrolled`, `credentialConfigured`,
  `enrollmentTokenPending`, `remoteManagementDisabled`, machine ID) — never the
  credential or token values;
- server connectivity to `/api/v1/health`, including explicit TLS trust errors
  and whether the local config opted into `allowInsecureTls`;
- per-collector configuration summary (`enabled`/`disabled`/`unsupported`
  with reason) without running unavailable collectors or requiring Docker,
  Tailscale or iperf3;
- availability/path of `docker`, `tailscale` and `iperf3`;
- permission checks (config mode on Linux, protected ACL on Windows, data/log
  directory access);
- config/data/log/state/update/install locations.

Exit codes: `0` config valid and server reachable; `1` configuration
missing/invalid; `2` connectivity or TLS trust failure. Warnings such as an
uninstalled service, a missing optional dependency or a disabled collector do
not fail doctor.

## Logs and troubleshooting

| Symptom                                   | Check                                                                                                                                                                                                                         |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installer reports TLS error               | Server certificate chain/hostname and system trust store; `-ServerUrl` must be HTTPS (loopback excepted). No TLS bypass is provided.                                                                                          |
| Signed metadata rejected                  | Server must serve signed manifest/catalog at `/api/v1/agents/release-manifest?...`; metadata must be signed by a key embedded in the script or passed explicitly via `-ReleasePublicKey`.                                     |
| Checksum mismatch                         | Token/version mismatch, truncated download or wrong artifact; create a fresh token and retry.                                                                                                                                 |
| Enrollment failed                         | Token expired/used, server URL wrong or machine pending approval. The token is sent only over stdin to the agent.                                                                                                             |
| Service exits at startup                  | Run `monitoring-agent doctor --config ...`; inspect `%ProgramData%\Rackonte\Agent\logs\agent.log` and Event Viewer → Windows Logs → Application, source `RackonteAgent`.                                                      |
| `self-uninstall` missing                  | Helper service `RackonteAgentUpdater` not installed/disabled, marker directory ACL insecure, or `localRestrictions.disableRemoteManagement` is true.                                                                          |
| `service uninstall` says binary scheduled | Another process such as antivirus still holds the executable open; close it or wait for the scheduled deletion on next reboot. Uninstall from the installed binary normally uses a temporary copy and removes it immediately. |

## Remote self-uninstall

When an administrator deletes a machine in the dashboard and the agent
advertises `commands` and `self-uninstall`, the server sends `self_uninstall`.
The agent verifies local policy and the helper status and atomically writes the
protected marker `%ProgramData%\Rackonte\Agent\uninstall-request` with
`{requestId, requestedBy, requestedAt}`. The helper waits briefly for the
command acknowledgement, rejects and discards markers that are malformed,
contain unknown fields/path fields, or violate local policy, then stops and
deletes `RackonteAgent`, removes the event source, purges configuration, data,
logs, state and update staging, schedules removal of the installed binary and
deletes its own service entry before exiting cleanly. No paths or commands from
the marker are ever executed.

Local `monitoring-agent service uninstall` keeps configuration/data by default
and removes both services and the binary; add `--purge` to delete local
configuration and data as well.

## Validation status

Validated on a real elevated Windows 11 VM (VM 101, PowerShell 5.1, isolated
throwaway dev server) with the final Windows build: isolated foreground
start/connectivity/stop (no default product directories created), native
`RackonteAgent`/`RackonteAgentUpdater` service installation, enrollment, doctor,
telemetry, centralized configuration change, service/inventory/filesystem/
network/process collection, optional Docker/Tailscale/iPerf3 states, GPU and
temperature `missing-dependency` reporting without warning loops, invalid
update/artifact rejection, upgrade and rollback, and clean uninstall/reinstall
plus `--purge` removal without reboot.

Recorded caveats from that VM run: `diskio` on the virtual storage driver under
the restricted service account reported `permission-denied` (actionable
unavailable state, no fabricated disk samples); the 30-minute soak was not
completed (only a 20-second diagnostic run, reported in the VM report); remote
self-uninstall, online signed-metadata install, real iperf3 speedtests and a
physical GPU were not exercised there. The native Windows CI job validates
build/unit/installer parsing on `windows-latest`; local Linux runs only
cross-compile and compile Windows tests.
