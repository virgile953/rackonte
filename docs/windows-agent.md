# Windows agent installation and service guide

This guide covers the native Windows Rackonte agent (`monitoring-agent.exe`),
including the PowerShell installer, native service management, diagnostics,
logs, enrollment, uninstall and the local trust model.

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

Paste the following native PowerShell command into an elevated Windows
PowerShell 5.1 or PowerShell 7+ session; the enrollment token is entered at a
hidden prompt (or supplied from a protected file for unattended installs):

```powershell
$p = Join-Path ([System.IO.Path]::GetTempPath()) ('install-rackonte-' + [guid]::NewGuid().ToString('N') + '.ps1'); try { Invoke-WebRequest -UseBasicParsing -Uri 'https://monitoring.example.com/install.ps1' -OutFile $p -ErrorAction Stop; if (-not (Test-Path -LiteralPath $p -PathType Leaf) -or (Get-Item -LiteralPath $p).Length -le 0) { throw 'Installer download failed or returned an empty file.' }; & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p -ServerUrl 'https://monitoring.example.com' } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
```

The command is native PowerShell rather than `powershell -Command "…"`, so
`$p`, `$env` variables and paths are not expanded by the parent shell. It
downloads to a fresh unique temporary file, stops on HTTP/download errors
(`-ErrorAction Stop`) or an empty file, and removes the temporary file in
`finally`; a failed download never executes a stale `install-rackonte.ps1`
left in `%TEMP%`. The child `powershell.exe -File` invocation applies
`-ExecutionPolicy Bypass` only to the downloaded installer process, so it works
with the default execution policy in both Windows PowerShell 5.1 and
PowerShell 7+ without changing machine policy.

The onboarding UI generates the same command with the configured server URL and
an optional `-AgentUrl` for split listener deployments; its uninstall command is
also native PowerShell (`& (Join-Path ... 'monitoring-agent.exe') service
uninstall --purge`).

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

| Parameter                   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-ServerUrl`                | HTTPS origin of the Rackonte server. `http` is accepted only for loopback development hosts. TLS validation is never disabled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `-AgentUrl`                 | Optional agent ingress origin (`https`/`wss`; `http`/`ws` only for loopback development hosts) used for the agent enrollment `--server-url` and persisted `serverUrl` on fresh installs. Defaults to `-ServerUrl`. Use this for split-listener deployments where the app listener serving metadata/download/health differs from the agent ingress listener; existing enrolled configuration preserves its local `serverUrl` on re-run.                                                                                                                                                                   |
| `-EnrollmentTokenFile`      | Protected file containing the single-use enrollment token. It must not be a reparse point, must disable ACL inheritance, and may grant allow ACEs only to SYSTEM, Administrators or the current user.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `-ArtifactPath`             | Offline `monitoring-agent.exe` path. Requires either `-ReleaseMetadataPath` (signed metadata verified against the embedded official key) or an explicit `-ArtifactSha256`.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `-ArtifactSha256`           | Optional expected SHA-256; must match signed metadata when both are given.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `-ReleaseMetadataPath`      | Local signed release manifest or signed release-catalog envelope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `-ReleaseMetadataUrl`       | Optional metadata URL override; must use HTTPS (loopback HTTP allowed) and match `-ServerUrl` origin when supplied (the token is never sent cross-origin).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `-ReleasePublicKey`         | Optional additional trusted Ed25519 public key PEM (inline or file path) for custom/private signed builds. Validated public keys are persisted atomically to the protected admin-managed `trusted-release-keys.pem` under the install directory and retained on later upgrades when the parameter is omitted; the embedded official key is always retained.                                                                                                                                                                                                                                              |
| `-Version`                  | Exact version to select from signed metadata.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `-ConfigPath`               | Optional configuration path (default `%ProgramData%\Rackonte\Agent\agent.json`). New dedicated custom parent directories are created with trusted owner Administrators and a restricted ACL (SYSTEM/Administrators full control; agent read/execute only, never agent-writable). Existing custom directories under shared Program Files/ProgramData must already have that protected/trusted-owner ACL and are never rewritten in place; OS/system subtrees (`Windows`, `System32`, `SysWOW64`, drive roots) are refused and `service install` rejects insecure custom parents with an actionable error. |
| `-Uninstall`                | Run the installed agent's `service uninstall`. Add `-Purge` to delete local configuration and data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `-RecoverIdentity`          | Explicit credential recovery for an existing enrolled installation: preserves the existing config (including `serverUrl`) and local settings, and runs `monitoring-agent.exe enroll --replace-identity` with a machine-bound recovery token on stdin. Requires an existing enrolled config and token; rejects installations without one.                                                                                                                                                                                                                                                                 |
| `-AllowLocalSystemFallback` | Explicit administrator opt-in allowing the agent service `RackonteAgent` to fall back to `LocalSystem` only when the least-privilege virtual service account cannot be registered. Without this switch installation fails with an actionable diagnostic; no silent elevation occurs.                                                                                                                                                                                                                                                                                                                     |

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
   DACLs using locale-independent well-known SIDs (`S-1-5-18` for SYSTEM and
   `S-1-5-32-544` for Built-in Administrators) and the deterministic service SID
   for `RackonteAgent`; no localized account names are resolved when applying
   ACLs. SYSTEM and Administrators retain full control; `NT SERVICE\RackonteAgent`
   receives only read/execute on `%ProgramFiles%\Rackonte\Agent` (the
   LocalSystem `RackonteAgentUpdater` helper is the sole executable writer) and
   on `agent.json` and its protected parent directory. Only the fixed
   ProgramData `logs`, `state`, `updates` and `cache` directories are
   agent-writable (without `WRITE_DAC`/`WRITE_OWNER`). The helper's private
   `.helper-state` directory under the install directory is writable only by
   SYSTEM and Administrators (the agent has read/execute visibility, not write).
6. Preserves an existing enrolled configuration on re-run/upgrade. On a fresh
   install it runs `monitoring-agent.exe enroll --config ... --server-url <agent origin>`
   using `-AgentUrl` when supplied (otherwise `-ServerUrl`) and writes the token
   to the child process's stdin only. With `-RecoverIdentity`, it requires the
   existing enrolled config and instead runs `enroll --replace-identity --config ...`
   without rewriting `serverUrl`; credentials are replaced only after the server
   accepts the machine-bound recovery token.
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
These public installer/download routes are available on both the dashboard
listener and the agent ingress listener (same server process), so a single
`-ServerUrl` works for split-listener deployments; pass `-AgentUrl` when the
agent WebSocket/enrollment listener is published under a different origin or
port. The dashboard's install command includes `-AgentUrl` automatically when
the configured public agent URL differs from the public dashboard URL.

## Installed layout

| Purpose                         | Path                                                                                                                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Executable                      | `%ProgramFiles%\Rackonte\Agent\monitoring-agent.exe`                                                                                                                                                                                |
| Configuration                   | `%ProgramData%\Rackonte\Agent\agent.json`                                                                                                                                                                                           |
| Data directory                  | `%ProgramData%\Rackonte\Agent`                                                                                                                                                                                                      |
| Logs                            | `%ProgramData%\Rackonte\Agent\logs\agent.log` (rotated, bounded)                                                                                                                                                                    |
| State                           | `%ProgramData%\Rackonte\Agent\state`                                                                                                                                                                                                |
| Cache                           | `%ProgramData%\Rackonte\Agent\cache` (remote monitoring config cache)                                                                                                                                                               |
| Update staging/request/state    | `%ProgramData%\Rackonte\Agent\updates`, `state\update-request.json`, `state\update-state.json`                                                                                                                                      |
| Helper-private state/backups    | `%ProgramFiles%\Rackonte\Agent\.helper-state` (verified staged snapshot, known-good previous binary and metadata, rollback safety copy; SYSTEM/Administrators write only, agent read/execute but no write; reparse points rejected) |
| Custom release public keys      | `%ProgramFiles%\Rackonte\Agent\trusted-release-keys.pem` (optional admin-managed Ed25519 public keys; owner trusted, SYSTEM/Administrators write, agent read-only)                                                                  |
| Remote uninstall marker (fixed) | `%ProgramData%\Rackonte\Agent\state\uninstall-request`                                                                                                                                                                              |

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
`Anonymous`, `INTERACTIVE` or `NETWORK`, and that its owner is SYSTEM,
Administrators or TrustedInstaller (never the agent service account or a
standard user). The config file is read-only for `NT SERVICE\RackonteAgent`;
its parent directory is read/execute only (not agent-writable or
delete-capable), while `logs`, `state` (including update request/state and the
uninstall marker) and `updates` plus `cache` are agent-writable without
WRITE_DAC/WRITE_OWNER. Files created and owned by the agent virtual service
account are accepted inside those agent-writable directories; an agent-service
writer preserves its own accepted owner there, while privileged LocalSystem,
Administrator, installer or helper writers normalize agent-owned writable files
to a trusted SYSTEM/Administrators/TrustedInstaller owner with a protected ACL
(Windows rejects assigning the agent virtual service SID as owner from
LocalSystem/admin tokens). Read-only config/install paths require a trusted
owner and also repair agent-owned files to a trusted principal.
Writes go to a protected temporary file in the same
protected directory, are forced to disk, then replace the target with
`ReplaceFileW`/`MoveFileEx` and bounded retries. The updater/helper fails
closed if the protected local configuration is missing, unreadable, insecure
or malformed instead of bypassing `localRestrictions`. Linux keeps
`/etc/monitoring-agent/agent.json` (0600) and
`/var/lib/monitoring-agent` byte-compatible.

## Platform boundaries and optional dependencies

The agent opens no inbound port; allow outbound HTTPS/WebSocket to the server
and DNS as required. Docker Desktop, Tailscale, iperf3, NVIDIA drivers and
LibreHardwareMonitor are never installed or downloaded automatically.

| Capability                                                                                  | Windows behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU, memory, disk I/O, network, filesystems, processes, services, system/hardware inventory | Supported through native APIs. CPU reports a real primed first sample rather than a fake zero; disk I/O prefers `IOCTL_DISK_PERFORMANCE` and falls back to locale-independent PDH English `PhysicalDisk(*)` counters when the ioctl is denied/unsupported, exposing read/write Bps, split read/write IOPS and latency, activity % and queue length; missing permission is reported as unavailable rather than fabricated zeros (migration `0017_windows_disk_metrics`). Elevated install adds the agent virtual service SID to the local `Performance Monitor Users` group (`S-1-5-32-558`, localized name resolved by SID) so the least-privilege account can read performance counters; if group membership cannot be granted, disk I/O reports an actionable unavailable state and no silent elevation occurs. Disk/filesystem/network optional metadata (`name`, `description`, `mac`, `mtu`, `label`, commit used/limit/peak) are additive fields omitted when unavailable (migration `0016_telemetry_windows_metadata`). Process snapshots keep the image basename for protected/exiting processes instead of dropping them. |
| GPU                                                                                         | Native inventory when available; optional `nvidia-smi` metrics from trusted locations/`PATH`. Missing tooling reports unavailable, not zeros.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Temperatures                                                                                | Best effort from an existing trustworthy provider (LibreHardwareMonitor WMI). Arbitrary ACPI zones are rejected; no provider reports `missing-dependency`, never 0 °C.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Docker                                                                                      | Uses `\\.\pipe\docker_engine` via the shared Docker HTTP API (Docker Desktop or compatible engine). Stopped/unavailable/access denied is reported explicitly; no named-pipe/TCP permission changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Tailscale                                                                                   | Discovers `tailscale.exe` in trusted install locations/`PATH`; status/inventory/peers/addresses work without an interactive session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| iPerf3 speedtests                                                                           | Admin-installed `iperf3.exe` in a trusted location/`PATH` or local `iperf3Path`. Runs hidden in a kill-on-close Windows Job Object so children cannot outlive cancel/timeout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| OS package updates                                                                          | **Unsupported on Windows in this phase.** `updates` reports `supported=false`, `reason=unsupported-platform`, and `refresh_updates` is rejected; it is never reported as zero pending or fully patched. Windows Update is separate from agent updates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Linux-only operations                                                                       | apt/OS package updates, systemd actions, SSH provisioning/actions and `/proc`-specific controls are not presented as available for Windows; the server enforces capability/platform rules.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Services                                                                                    | Native SCM read-only inventory mapped to the existing service schema (`systemd` collector key). No arbitrary service start/stop or remote shell command is exposed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## Services

Two native Windows services run the same installed executable:

| Service                | Display name             | Account                                              | Purpose                                                                    |
| ---------------------- | ------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------- |
| `RackonteAgent`        | `Rackonte Agent`         | `NT SERVICE\RackonteAgent` (virtual service account) | Monitoring agent. Description: `Rackonte infrastructure monitoring agent`. |
| `RackonteAgentUpdater` | `Rackonte Agent Updater` | `LocalSystem`                                        | Privileged update/uninstall helper that watches fixed protected paths.     |

Both services use automatic startup and configure SCM recovery actions
(restart after failure with 5 s, 15 s, 60 s delays, reset after 24 h). Recovery
applies to failures/non-zero exits only: graceful stop, update and uninstall
exit with code 0 so intentional shutdowns never create restart loops.

If the virtual service account cannot be registered on a host, `service
install` fails with an actionable diagnostic by default. An administrator may
explicitly opt in with `monitoring-agent service install
--allow-localsystem-fallback` or installer `-AllowLocalSystemFallback`;
`service status` and `doctor` then report the elevated account and a warning.
No silent escalation from the virtual account to `LocalSystem` occurs. The
helper service intentionally runs as `LocalSystem` because only a privileged
service can replace the protected executable and remove services; its
registration grants SYSTEM/Administrators control and read/query access to
Authenticated Users and the agent virtual account, and it never executes
arbitrary commands from the agent.

The helper service runs continuously because the agent advertises
`agent_update.v1` and `self-uninstall` only while the helper is operational;
an unprivileged agent cannot start a stopped privileged service, and switching
to on-demand activation would require a different lifecycle/security design.

After registering/updating the agent service, elevated `service install` adds
the agent virtual service SID to the local `Performance Monitor Users` group
(fixed well-known SID `S-1-5-32-558`, resolved to its localized group name) so
optional physical-disk PDH fallback counters can be queried without elevating
the service itself. The action or already-member status is reported explicitly;
if membership cannot be granted `service install` emits a warning diagnostic and
continues (the disk I/O collector then reports an actionable
`permission-denied`/unavailable state). When an existing running service gains
membership for the first time, `service install` warns that a service restart
is required for the new group token to take effect; the installer stops/starts
the services in the correct order.

The helper service never accepts paths or commands from request files. It only
processes the fixed marker/request paths above. Remote uninstall is advertised
(`self-uninstall`) only when local policy permits remote management and the
helper service is installed, configured, not disabled, its binary exists, and
the fixed marker directory is protected from reparse points and broad access.
The helper re-checks `localRestrictions.disableRemoteManagement` from the
protected local configuration before acting and fails closed if the policy
cannot be verified.

Release signature trust always retains the embedded official Rackonte Ed25519
public key. Administrators may supply `-ReleasePublicKey` to the installer
(inline PEM or a PEM file containing up to 16 Ed25519 `PUBLIC KEY` blocks); the
installer validates the keys and atomically writes them to the protected,
trusted-owner, agent-read-only file
`%ProgramFiles%\Rackonte\Agent\trusted-release-keys.pem`. When omitted on an
upgrade/reinstall the existing admin-managed key file is validated
(owner/ACL/reparse and strict Ed25519 PEM) and both preserved and loaded for
metadata verification without repeating `-ReleasePublicKey`; official embedded
keys are always retained. The updater/agent loader treats a missing custom key file as
"embedded key only" but fails closed with an actionable error if an existing
custom file is malformed, contains extra/unsupported data or non-Ed25519 keys,
or is a reparse point / insecure ACL / untrusted owner. Uninstall removes the
custom key file with the install directory. Downloaded metadata can never
supply or replace trusted keys.

The helper service also performs secure agent updates and rollbacks. It only
accepts strict fixed-schema JSON requests from the protected state directory
(unknown fields, duplicate/case-variant keys and trailing data are rejected)
and never accepts arbitrary URLs, paths, commands or installer arguments. It
serializes updates and uninstalls through an exclusive lock, re-validates
protected paths/reparse points, the existing service and executable, snapshots
the verified artifact into `.helper-state`, and verifies its SHA-256, size,
version, platform/architecture and the Ed25519-signed release metadata
independently. It then stops `RackonteAgent` gracefully, verifies and preserves
the previous executable in `.helper-state`, replaces the binary atomically,
re-hashes the installed binary, persists `awaiting_confirmation` (clearing any
stale confirmation file first) before starting the service, restarts the
service, and verifies startup and server confirmation without deleting a
confirmation the restarted agent may already have written. The restarted agent
waits for any transient helper state (`installing`/`restarting`/`rolling_back`)
to settle before its first announcement, so the server receives
`awaiting_confirmation` (or the terminal rollback outcome) instead of racing a
`restarting` report; the server's hello-based confirmation and the agent's
retried fixed confirmation file let the helper poll/reconcile `awaiting_confirmation`
to `completed` or `rolled_back` within milliseconds (fast 100 ms confirmation
poll plus an immediate post-restart confirmation wait) without waiting for the
normal idle cadence. If a rapid follow-up update/rollback arrives while the
helper is still performing that local finalization, the agent releases the
update lock, waits a bounded interval for the helper to persist the terminal
state, and then accepts the new request; a matching active request retry stays
idempotently rejected. Confirmed local failure restores the previous executable
once from the integrity-checked backup; a transient server outage does not
trigger a rollback loop. Durable request/state/history files survive a reboot,
stale staging is cleaned up and interrupted operations are reconciled after
startup/reconnect. If server confirmation does not arrive within 15 minutes,
the update becomes durably failed without automatic rollback: the verified new
binary stays installed, the retained backup remains available for an explicit
administrator rollback, and later updates are unblocked. The retained backup
is integrity-checked before any restore; tampered or incomplete backups fail
closed. A compromised agent can still submit a fixed-schema request for a
newer signed release or an explicit rollback to the retained verified backup,
but it cannot request unsigned binaries, downgrades, arbitrary commands, paths
or URLs.

The agent advertises `agent_update.v1` only on Windows amd64 when the helper is
operational, the embedded/trusted release keys are available, fixed paths are
valid and `localRestrictions.disableRemoteManagement` is not set; `commands` is
also required. Updates are never automatic. Administrators use the existing
software-update/Agent views (`POST /api/v1/machines/:id/agent-update` for
update/rollback, or the `/api/v1/software-updates/agent-updates/*` job
endpoints), with fresh-session authorization, capability checks, operating-mode
rules, per-machine remote management (enabled by an administrator from the machine's
Agent tab; new machines default to disabled), audit logging and per-machine
conflict locking. On Windows, disabling per-machine remote management also
blocks agent commands and remote self-uninstall (local-only machine removal
remains available, leaving the agent installed). The agent downloads the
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
monitoring-agent service install [--allow-localsystem-fallback] [--config PATH]
monitoring-agent service start|stop|restart|status [--config PATH]
monitoring-agent service uninstall [--purge] [--config PATH]
monitoring-agent doctor [--json] [--config PATH]
monitoring-agent enroll [--server-url URL] [--replace-identity] [--config PATH]
```

- `--version` prints the version (and commit when available).
- `--check-config` validates the config and prints a non-sensitive summary.
- `run` (or no subcommand) runs in the foreground; Ctrl+C stops gracefully with
  reason `signal`. Linux keeps SIGTERM -> `service-stop` and SIGINT -> `signal`.
- `service install [--allow-localsystem-fallback]` copies the current
  executable to the install directory if needed, protects directories with
  restricted DACLs and trusted ownership, grants the virtual service account
  read-only access on install/config paths and scoped Modify (no
  `WRITE_DAC`/`WRITE_OWNER`) on logs/state/updates/cache, adds its SID to the
  local `Performance Monitor Users` group (warning if that fails),
  registers/updates both services, configures display names, description,
  automatic startup and recovery, and registers the `RackonteAgent` Windows
  Event Log source. It does not start services. It fails if the
  least-privilege virtual service account cannot be provisioned unless
  `--allow-localsystem-fallback` is explicitly supplied. A custom `--config`
  parent directory must already have a protected restricted DACL and trusted
  owner; untrusted pre-created paths are rejected.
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
  removes services/binary (and config/data with `--purge`) without a reboot.
  Cleanup removes agent-managed install leftovers (`monitoring-agent.exe.previous`,
  `.new`, Win32 `ReplaceFileW` `monitoring-agent.exe~RF*.TMP` orphans,
  atomic-write temporary files, custom release-key temporaries and all helper-state
  contents), retries transient file/directory locks after the services stop, and
  clears stale `PendingFileRenameOperations` entries for the managed install/data
  directories and config file so a reinstall is never deleted by a stale reboot
  entry. It never schedules the fixed installed binary path for reboot deletion;
  only its own validated temporary executable copy is scheduled if still present.
  If another process (for example antivirus) still locks the binary, uninstall
  reports an error and leaves the files for a clean retry instead of scheduling a
  destructive reboot delete. The installer's `-Uninstall` waits up to 45 seconds
  for cleanup to complete before reporting success.
- `enroll` reads the enrollment token from stdin only. Any `--token` /
  `--enrollment-token` argument is rejected. It refuses to overwrite an
  existing machine identity unless `--replace-identity` is explicitly given
  with a machine-bound recovery token; replacement requires an existing
  enrolled config, preserves local settings and `serverUrl`, rejects a server
  response for a different machine ID, saves through the protected config
  writer, clears the token, and never prints it.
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

| Symptom                                   | Check                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installer reports TLS error               | Server certificate chain/hostname and system trust store; `-ServerUrl` must be HTTPS (loopback excepted). No TLS bypass is provided.                                                                                                                                                                                                    |
| Signed metadata rejected                  | Server must serve signed manifest/catalog at `/api/v1/agents/release-manifest?...`; metadata must be signed by a key embedded in the script or passed explicitly via `-ReleasePublicKey`.                                                                                                                                               |
| Checksum mismatch                         | Token/version mismatch, truncated download or wrong artifact; create a fresh token and retry.                                                                                                                                                                                                                                           |
| Enrollment failed                         | Token expired/used, server URL wrong or machine pending approval. The token is sent only over stdin to the agent.                                                                                                                                                                                                                       |
| Service exits at startup                  | Run `monitoring-agent doctor --config ...`; inspect `%ProgramData%\Rackonte\Agent\logs\agent.log` and Event Viewer → Windows Logs → Application, source `RackonteAgent`.                                                                                                                                                                |
| `self-uninstall` missing                  | Helper service `RackonteAgentUpdater` not installed/disabled, marker directory ACL insecure, or `localRestrictions.disableRemoteManagement` is true.                                                                                                                                                                                    |
| `service uninstall` reports locked binary | Another process such as antivirus still holds the executable open; close it and rerun uninstall. Uninstall never schedules the fixed installed path for reboot deletion; the helper retries transient locks, removes install temp/backup leftovers, cleans stale pending reboot deletions and immediately removes the installed binary. |

## Remote self-uninstall

When an administrator deletes a machine in the dashboard and the agent
advertises `commands` and `self-uninstall`, the server sends `self_uninstall`.
The agent verifies local policy and the helper status and atomically writes the
protected marker `%ProgramData%\Rackonte\Agent\state\uninstall-request` with
`{requestId, requestedBy, requestedAt}`. The helper waits briefly for the
command acknowledgement, rejects and discards markers that are malformed,
contain unknown fields/path fields, or violate local policy, then launches a
protected temporary copy of the installed executable (SYSTEM/Administrators
only ACL, fixed internal flag accepting no paths or extra arguments, detached
process with sanitized environment and parent PID handoff). The updater
service exits cleanly so Windows unlocks the installed image; the temporary
helper re-validates the marker, fixed paths and local policy (failing closed if
policy config is missing), stops and deletes `RackonteAgent`, and removes the
event source. It preserves the durable marker, configuration, data, helper
state/backups and custom release key file until the installed binary is
removed. After binary removal succeeds (the point of no return), it deletes the
helper service entry so it cannot point at a missing binary, removes the
install directory (including helper state/backups, custom release keys and
installer leftovers), removes any custom `-ConfigPath` file outside the data
directory (and its empty dedicated parent directory), and only after all other
fallible cleanup succeeds purges configuration, data, logs, state, update
staging, cache and the marker. If the final data/marker purge fails, the marker
and policy config are restored so the temporary helper can retry. Stale pending
reboot deletions for managed install/data/config paths are cleared and only the
temporary helper copy is scheduled for deletion on next reboot. If binary
removal fails, the marker, config, data and helper service remain intact so the
helper can retry; the temporary helper retries transient cleanup failures a few
times while the marker exists, and launch failures keep the running helper loop
retrying without destructive work. No paths or commands from the marker are
ever executed.

Local `monitoring-agent service uninstall` keeps configuration/data by default
and removes both services and the binary; add `--purge` to delete local
configuration and data as well.

## Validation status

Validated on a real elevated Windows 11 Pro VM (VM 101, 8 logical CPUs, 8 GiB
RAM, PowerShell 5.1.26100.9444 and portable PowerShell 7.4.6, isolated throwaway
HTTPS development server) using the Windows `0.9.0` candidate build. The
comprehensive lifecycle run used candidate SHA-256
`6460bb5204fb013198d12b8e773a66d3bc2913cafd0950786050a1dc3ac4ef81`; the final
candidate SHA-256
`f4ac2d604b4d6c2ed09add0d2963a5b11294d316cf45e6fafa2c4fe9744c0357` adds the
Windows service-handler idle-CPU fix and was verified with the targeted checks
and full 30-minute soak below.

- Real online signed-metadata split-origin installs (`-ServerUrl` + `-AgentUrl`)
  passed on PowerShell 5.1 and 7.4.6, including issued-token rejection and
  idempotent reinstall with trusted custom release key replacement. Invalid
  token, truncated download, tampered artifact, malformed/missing metadata and
  unknown helper requests were rejected cleanly.
- Native `RackonteAgent` (virtual account, protected ACL/owner, Performance
  Monitor Users membership) and LocalSystem `RackonteAgentUpdater` services
  passed fresh install/enrollment, doctor, telemetry, centralized configuration,
  restart identity, stop/start, crash recovery, credential recovery
  (`--replace-identity`), and real PDH `diskio` samples (including split disk
  fields and queue length). GPU, Docker Engine and temperature providers absent
  from the VM were reported as actionable `missing-dependency` states without
  warning loops; `updates` remains `unsupported-platform`.
- Lifecycle passed installer upgrade/rollback, server-authorized update followed
  by an immediate explicit rollback without manual reconciliation, failed-update
  automatic rollback, local uninstall/reinstall/`--purge` cleanup, remote
  self-uninstall cleanup, purge-after-update with no `~RF*.TMP` or fixed-path
  pending-delete leftovers, and reboot autostart verification.
- Latency history returned live LAN and public ICMP/TCP rows (migration `0018`).
  iperf3 `3.22.2` real download/upload, cancellation and busy-server port
  fallback were exercised on the earlier validated candidate with the same
  speedtest code path; the final candidate verified optional-dependency
  availability and states. Tailscale was installed but required login, and no
  physical GPU was present.
- Mandatory strict 30-minute soak on the final candidate passed: 1,800.9 s
  requested duration (1,822.3 s harness run), 308 samples, 0 API or telemetry
  failures, 0 WebSocket reconnects/restarts, 0 lingering child processes, and
  log growth of 1,933 bytes. Agent CPU averaged **0.095%** of total machine
  capacity (max 0.437%); updater averaged 0.05% (max 0.163%). Agent working set
  28.2–39.73 MiB (private 57.57–64.93 MiB), handles 468→480, threads 23→21.
  Full per-sample and summary data are recorded in the VM report and
  `docs/benchmarks.md`. Earlier soak runs exposed a busy-spin defect in the
  Windows service handler (one core); it was fixed and the final soak confirmed
  idle CPU usage.

The GitHub Actions Windows workflow compiles and tests on `windows-latest` in
CI; the validation above was performed directly on the real Windows VM, not
inferred from CI.
