# Agent installation and lifecycle

The Go agent in `apps/agent` is the only supported agent runtime. It is a single static binary for
Linux (`amd64`, `arm64`) and Windows (`amd64`); it does not need Bun, Node, Go or the .NET runtime
on the monitored machine. See [agent-migration.md](agent-migration.md) if a machine still runs the
retired TypeScript agent (`0.3.0` or older). Linux installation and lifecycle are described below;
for Windows use the PowerShell installer and native service workflow in
[windows-agent.md](windows-agent.md).

## Supported systems

- Linux kernel with systemd, `x86_64`/`amd64` or `aarch64`/`arm64`; or Windows 10/11 or Windows
  Server 2016+ (`amd64`), PowerShell 5.1 or 7+ with an elevated session for installation.
- On Linux a systemd service account is created by the installer; root is only needed for
  installation. On Windows the installer registers the native `RackonteAgent` service (virtual
  `NT SERVICE\RackonteAgent` account where available) and elevated `RackonteAgentUpdater` helper.
  Windows onboarding generates a native PowerShell command for elevated Windows PowerShell 5.1 or
  PowerShell 7+; it downloads `/install.ps1` to a fresh temp file and only runs it after a
  successful download. Windows ACLs and identity checks use well-known SIDs so localized Windows
  installations (for example French) work without English account names.
- `iperf3`/`iperf3.exe` is required only on machines that run speedtests; Windows also accepts a
  local `iperf3Path` and searches trusted locations/`PATH`. It is never auto-downloaded.
- Docker monitoring is optional. Linux installer access is disabled by default and never grants
  Docker socket access automatically; Windows accesses the Docker Desktop/compatible engine named
  pipe when available and never changes permissions.
- Windows OS package updates are unsupported in this phase (`updates` reports
  `unsupported-platform`, never zero); Linux apt collection remains available.

The agent connects outbound to the agent ingress. It does not need an inbound port, SSH or a
Tailscale connection, although Tailscale is supported when present.

## Install with an enrollment token

1. Sign in as an administrator.
2. Open **Agent deployments → Manual**.
3. Choose the architecture and whether the machine should be auto-approved or require approval.
4. Create a short-lived, single-use token and run the generated command as root on the target:

   ```bash
   curl -fsSL "https://monitoring.example.com/install.sh?token=enr_..." | sudo bash
   ```

The installer:

- detects `amd64` or `arm64` and rejects other architectures;
- downloads the agent from the configured artifact directory through the dashboard origin;
- verifies the SHA-256 checksum advertised by the download endpoint;
- creates the `monitoring-agent` service account and `/var/lib/monitoring-agent`;
- writes `/etc/monitoring-agent/agent.json` with mode `0600`;
- installs `/etc/systemd/system/monitoring-agent.service` and starts it;
- installs the root self-uninstall helper at
  `/usr/local/lib/rackonte-agent/uninstall-agent` and its
  `rackonte-agent-uninstall.path`/`.service` units. The path unit watches
  `/var/lib/monitoring-agent/uninstall-request`; the agent itself remains
  unprivileged and can only write that marker.

The token is consumed on enrollment and cannot be reused. If the machine requires approval, it
appears as **Pending** until an administrator approves it in the dashboard. No agent data is
accepted before approval.

## What the agent does on first start

1. Exchanges the enrollment token for a machine ID and machine credential.
2. Stores the identity under `/var/lib/monitoring-agent` and removes the enrollment token from its
   configuration.
3. Opens a WebSocket to the agent ingress and announces its version, protocol version, collected
   capabilities and hardware summary.
4. Buffers telemetry locally when the server is unreachable and replays it on reconnect, within the
   configured buffer limit.

The agent advertises `monitoring_config.v1` and accepts centralized snapshots for collector
intervals, enabled collectors, monitored services and accounting interfaces from the dashboard
(**Settings → Agent configuration**). Machines start locally configured and become centrally managed
only after an explicit administrator opt-in preview. Accepted remote overlays are cached separately
from `/etc/monitoring-agent/agent.json` (which is never rewritten); local restrictions in
`agent.json` remain authoritative and may produce a limited acknowledgement. Legacy `config`
messages retain their partial-merge behavior, and agents without the capability stay on local
configuration. See [agent-configuration.md](agent-configuration.md).

## Verify the installation

```bash
sudo systemctl status monitoring-agent
sudo journalctl -u monitoring-agent -n 100 --no-pager
monitoring-agent --version
```

`monitoring-agent --version` prints `monitoring-agent-go <version>`. The dashboard machine page
shows the reported agent version, protocol version, capabilities and last heartbeat.

If the machine stays pending, approve it in the dashboard. If it is offline, check DNS/firewall
access to `AGENT_PUBLIC_URL`, the systemd journal and the token's expiry. Do not paste credentials
into a support request.

## Manual installation and local builds

A release download requires a valid token because it is delivered by the server. For a local build:

```bash
bun run agent:build
scp artifacts/agent/monitoring-agent-go-<version>-linux-amd64 root@host:/usr/local/bin/monitoring-agent
```

Then create `/etc/monitoring-agent/agent.json` manually.

```json
{
  "serverUrl": "https://agents.example.com",
  "enrollmentToken": "enr_...",
  "dataDir": "/var/lib/monitoring-agent",
  "dockerEnabled": false,
  "updatesEnabled": true,
  "bufferLimit": 720,
  "logLevel": "info"
}
```

`dockerEnabled` and `updatesEnabled` in this local file are the local-mode baseline and are
restored if a centrally managed machine returns to local ownership. Centralized desired
`enabledCollectors` can enable Docker/update collection unless `localRestrictions.allowedCollectors`
explicitly excludes a collector. Set ownership `monitoring-agent:monitoring-agent` and mode `0600`,
install the unit from `deploy/systemd/monitoring-agent.service`, then start it. A locally built agent is not a signed
release; it cannot be delivered through the signed update flow unless the manifest is signed with
the installation's key. See [deployment.md](deployment.md#agent-artifacts-and-signing).

## Updates and rollback

Administrators can update, reinstall or roll back an agent from the machine page. Linux updates are
dispatched as controlled operations through the provisioning/SSH path and a signed release manifest.
Windows agents advertise `agent_update.v1` only when the installed `RackonteAgentUpdater` helper is
operational and local remote management is permitted; the server then offers signed helper-based
update/rollback transport without SSH. The server additionally requires per-machine remote
management (enabled by an administrator from the machine's Agent tab; new machines default to
disabled) for Windows helper updates, rollback, agent commands and remote self-uninstall. The
server verifies the manifest before offering a release. A canary-first fleet rollout pauses between
Linux provisioning targets when configured; eligible Windows helper update jobs are dispatched
immediately and independently of the Linux canary.

Machines without a supported transport can be reinstalled manually with a fresh token (on Windows,
the PowerShell installer preserves existing identity/configuration and uses signed metadata). Local
buffered telemetry is kept unless the data directory is removed.

## Credential recovery

If a machine credential is lost or compromised:

1. Revoke the credential from the machine page (administrators only).
2. Create a recovery token in **Agent deployments → Manual** and bind it to the existing machine.
3. Rerun the installer with recovery enabled:
   - Linux: fetch `/install.sh?token=<RECOVERY_TOKEN>&recover=1` (or run
     `monitoring-agent enroll --replace-identity --config /etc/monitoring-agent/agent.json` with
     the token on stdin). The installer requires an existing enrolled config and preserves it.
   - Windows: run `install-rackonte.ps1 -RecoverIdentity` (with `-ConfigPath` when using a custom
     config). The existing config and `serverUrl` are preserved; an explicit `-ServerUrl` /
     `-AgentUrl` is only required when the existing config has no `serverUrl`.
     The machine ID and history are preserved because recovery is bound to the existing machine. The
     server rejects a recovery token presented with a different requested machine ID
     (`409 identity_mismatch`).

The old credential stops working immediately. Never copy a credential between machines.

## Uninstall

### Delete from the dashboard

An administrator with a fresh session can delete a machine from its detail page. The default
action sends an authenticated `self_uninstall` command to the agent only when it advertises the
`commands` and `self-uninstall` capabilities. On Linux the agent writes
`/var/lib/monitoring-agent`'s protected `uninstall-request` marker; the root path unit invokes the
uninstall helper after a short delay so the command acknowledgement can be delivered. On Windows it
writes the fixed protected marker processed by the `RackonteAgentUpdater` helper; the helper accepts
no paths or commands from the marker. In both cases the helper stops and removes the service(s),
binary and privileged helper files, then purges local configuration/data/logs/state. After the
acknowledgement the server revokes the credential, disconnects the socket and deletes the machine
and all local machine data. See [machine-identity.md](machine-identity.md#revocation-removal-and-re-enrollment).

If the agent is offline, runs an older release without `self-uninstall`, or has
`localRestrictions.disableRemoteManagement: true` in `agent.json`, the server refuses remote
uninstall. The dialog then offers **Delete locally only** (`DELETE /api/v1/machines/:id` with
`{"force":true}`), which removes all server-side data but leaves the installed agent on the host
for manual removal. `disableRemoteManagement` also prevents the agent from advertising the
capability and rejects remote uninstall locally.

### Manual uninstall

The script removes the service, binary, symlinks, helper and path units. Keep identity and buffered
data:

```bash
sudo deploy/scripts/uninstall-agent.sh
```

Remove everything, including the service account and local state:

```bash
sudo deploy/scripts/uninstall-agent.sh --purge
```

Purging is irreversible. The server-side machine history remains until it is deleted from the
dashboard or API. To re-enroll after a purge, create a new token. On Windows use
`monitoring-agent.exe service uninstall` (keeps local config/data) or `--purge`; see
[windows-agent.md](windows-agent.md).

## Troubleshooting

| Symptom                                       | Check                                                                                           |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Installer reports an unsupported architecture | `uname -m`; only amd64 and arm64 are built.                                                     |
| Checksum verification fails                   | The download was truncated or the artifact changed; recreate the token and retry.               |
| Machine stays pending                         | Approve it in the dashboard; pending machines cannot submit telemetry.                          |
| Agent reconnects repeatedly                   | Agent ingress URL, TLS certificate, firewall, server logs for `protocol_mismatch` or `revoked`. |
| Protocol mismatch                             | Update the agent to a version listed in [agent-compatibility.md](agent-compatibility.md).       |
| Speedtest unavailable                         | `iperf3` is missing, speedtests are disabled, or the agent predates the speedtest capability.   |
| Service exits at startup                      | Validate `/etc/monitoring-agent/agent.json`; the journal names the invalid field.               |

Do not disable TLS verification or weaken the unit's sandbox to work around a connection problem.
Fix the origin, certificate or firewall instead.

## Release discovery and verified updates

Agents continue to install and update through the existing enrollment/signed-release mechanism.
Operators can additionally configure a local operator artifact directory or a configured signed
HTTP release catalog in **Settings → Software updates** to discover compatible releases, download
and verify artifacts into the persistent cache, preview eligible machines and start the existing
rollout workflow. Monitoring-only installations can inspect versions and obtain verified artifacts
for manual installation without acquiring remote management capabilities. Offline installations can
import signed releases from the read-only operator artifact directory. See
[software-updates.md](software-updates.md), [update-sources.md](update-sources.md) and
[upgrading.md](upgrading.md).

See [Rackonte migration](migrating-to-rackonte.md) for the service aliases and retained agent identity paths.
