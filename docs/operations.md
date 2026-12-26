# Operations runbook

## Health and readiness

- Liveness: `GET /api/v1/health` on the application listener (and on the agent listener for a
  standalone check).
- Readiness: `GET /api/v1/ready` verifies SQLite is reachable and returns database size/page stats.
- A 200 liveness response does not prove agents are connected. Check the Overview or
  `GET /api/v1/overview`.

Never put the health endpoints on the public internet without authentication unless you accept
revealing that the service exists. `/api/v1/ready` requires a session unless requested from a trusted
private address under the default private dashboard gate.

## Logs

Structured JSON is written to stdout/stderr and collected by systemd/Docker. Useful events:
`agent.connected`, aggregation/retention summaries, provisioning step updates, backup failures,
notification failures and HTTP errors. Secrets and PEMs are redacted before logging. Adjust with
`LOG_LEVEL=debug` temporarily; revert to `info` afterwards.

```bash
sudo journalctl -u monitoring -f
sudo journalctl -u monitoring-provisioner -f
sudo journalctl -u monitoring-agent -f
```

## Agent lifecycle

- **Pending:** token did not auto-approve. Approve the machine in the UI/API.
- **Offline / unreachable:** check the agent unit, `/etc/monitoring-agent/agent.json`, DNS/Tailscale
  reachability to the agent hostname, TLS trust and the credential. Do not expect the central server
  to know why a host disappeared; the UI reports last observation only.
- **Credential revoked:** create an identity-recovery token bound to the same machine, rerun the
  installer with recovery enabled (Linux: `install.sh?token=<RECOVERY_TOKEN>&recover=1`; Windows:
  `-RecoverIdentity` on an existing enrolled install), and confirm the new session replaces the old
  one. The agent CLI equivalent is `monitoring-agent enroll --replace-identity --config <path>`
  with the recovery token on stdin; it preserves the existing machine identity and configuration.
- **Version update:** a controlled update is initiated per machine, verifies the signed release
  metadata and artifact checksum, installs, restarts and verifies heartbeat/version. On Linux the
  provisioning worker replaces the binary atomically and restores `.previous` on failure. On Windows
  the capability-gated privileged helper installs from an immutable verified snapshot, restores its
  backup once on local failure, and supports explicit rollback until the new version is confirmed.
  The current signed `stable` release is the Go agent `0.9.0` with Linux amd64/arm64 and Windows
  amd64 targets. Older entries remain available only as history.

Agent config changes for collector intervals and monitored services can be applied live. CPU/memory
snapshot interval and heartbeat interval changes require an agent restart (known limitation).

### Process view

- The machine **Processes** tab requires a current Go agent (the latest signed release is `0.9.0`).
  If it is empty on an older agent, update the agent; the rest of the machine telemetry remains
  valid.
- Verify the agent reports the `processes` collector as available. Linux hides some other users'
  executable links; the UI then shows the `/proc` comm name instead.
- The table refreshes every five seconds while the machine is online. Process history is sampled once
  per minute and only for a bounded CPU/memory top set, so a short-lived process may have no chart.
- Commands are executable names only by design. There is no process termination or arbitrary process
  control; use the typed service/container actions or an administrative shell outside this platform.

## Availability and alerts

- Unreachable after `UNREACHABLE_AFTER_SECONDS` (default 20 s) and offline after
  `OFFLINE_AFTER_SECONDS` (60 s) describe current presence. They do not by themselves open an
  incident.
- An availability incident opens only after authenticated heartbeat silence reaches the machine's
  **Standard resolution time** (default 300 s, editable per machine). There is no second additive
  grace period, so an outage that recovers inside the window does not alert.
- A machine-unavailable incident opens at one severity below the configured rule severity until
  silence reaches twice the standard window; it then escalates to the configured severity and adds an
  `escalated` event to the timeline.
- On-demand/development machines are expected to be offline and do not raise availability incidents.
- Maintenance mode suppresses new incidents for that machine and is ended automatically when
  `maintenanceUntil` passes.
- Acknowledge incidents to record operator awareness; resolve manually only when the condition is
  genuinely gone. Automatic recovery resolves the same condition key. Resolved conditions are not
  reused to reopen an incident; this prevents a manually resolved incident from returning while the
  machine is online.
- Notification jobs retry with backoff and retain delivery status. Test destinations before relying
  on them.

## Provisioning

1. Use **Deployments → SSH provisioning → Generate key** or **Upload key**, or add a dedicated
   deployment key file under `PROVISIONING_KEY_DIR` with mode 0600 and ownership of the provisioner
   user (never a personal key). Authorize the displayed public key in the target's
   `authorized_keys`.
2. Add the target to `PROVISIONING_ALLOWED_HOSTS` or enable `PROVISIONING_TAILSCALE_DISCOVERY` and
   refresh the host list from **Deployments → SSH provisioning** or the machine SSH management form
   (the list also polls automatically).
3. Scan the host key and compare the fingerprint with an independent source before approving it.
4. Queue the installation. Watch persistent steps over WebSocket/Jobs. Success requires authenticated
   enrollment and the first valid telemetry snapshot; SSH success alone is not enough.
5. If a job is interrupted, the worker recovers leases after expiry. Retry is safe/idempotent. Cancel
   is honored between steps and cannot interrupt an in-flight SSH command; cancelling a queued job
   completes immediately and releases its maintenance suppression.
6. The worker re-evaluates operating mode, demonstration mode, host allowlist, host-key approval,
   current machine SSH configuration, target authorization and sudo availability immediately before
   execution. If any changed after queueing, the job fails closed with a stable reason code (for
   example `management_disabled`, `provisioning_disabled`, `host_not_allowed`,
   `host_key_not_approved`, `management_changed`, `target_revoked`, `sudo_unavailable`). Job
   completion and failure are recorded in the audit log by the provisioner.

For a machine without SSH, use a manual enrollment token and the generated install command. The token
is short-lived and single-use; it is removed from the agent config after successful enrollment.

## Controlled actions and fleet updates

- Configure remote management only with a dedicated deployment identity and a host fingerprint
  compared against an independent source. Enabling management does not grant any action by itself.
- Services, containers and backups must be explicitly authorized per machine. Container targets are
  immutable ids, not names.
- A reboot, shutdown, stop or package update requires confirmation; high-risk actions require typing
  the action id. The machine is temporarily suppressed from availability alerts while the action runs.
- To roll out an agent, open **Agent versions → Fleet**, select a signed release, preview eligibility
  and start a canary-first rollout. Offline machines are deferred by default; failed canaries pause
  the rollout. Use **Retry failed** only after correcting the cause.
- Explicit rollback requires `agentPreviousVersion` and a matching retained signed release. If it is
  absent, update the machine normally instead.

## Latency matrix

Add approved pairs under **Network → Connectivity** (or the API). A target address must already be
present in the target machine's inventory, and Tailscale transport requires a tailnet address. ICMP
may be unavailable in restricted containers; use TCP or Tailscale ping. Stale, unsupported and
unconfigured pairs are rendered distinctly. Latency and packet-loss alert rules ship disabled.

## Database maintenance and growth

- WAL is checkpointed on shutdown and bounded by autocheckpoint. Monitor
  **Settings → Backups** / `GET /api/v1/system/storage` for database, WAL and table sizes.
- Aggregation watermarks prevent duplicate rollups after restart. Raw data is deleted only when
  lower-resolution aggregates are persisted.
- `incremental_vacuum` runs during retention; a full `VACUUM` requires stopping the service and
  ensuring free disk space.
- If the disk fills, stop ingestion/retention, free space, verify integrity, and restore a backup if
  necessary. Never delete the database while the service is running.

## Upgrade procedure

1. Take a verified manual backup.
2. Read release notes and check protocol compatibility.
3. Build web/server and the signed Go agent release in a staging/CI environment:
   `AGENT_SIGNING_PRIVATE_KEY=/path/to/agent-private.pem bun run agent:build`. This preserves
   historical releases in `artifacts/agent/manifest.json`, marks the Go binaries `stable` and signs
   the manifest. The legacy TypeScript agent source is retired; see
   [`agent-migration.md`](agent-migration.md).
4. Install the new server, run migrations at startup, verify `/api/v1/ready`.
5. Roll out agents one at a time; verify reconnection and telemetry.
6. Keep the previous agent release available for rollback.

The database schema is migrated forward automatically. Downgrades are not supported; restore a
backup instead.

## Certificate and proxy checks

- Caddy handles certificates automatically; Traefik users must configure their resolver.
- Verify WebSocket upgrades through the proxy (`/ws/dashboard` and `/ws/agent`) and that proxy
  timeouts are longer than the agent's heartbeat/reconnect window.
- Keep `TRUSTED_PROXIES` limited to the actual proxy addresses.
- Test from outside and inside Tailscale separately: an internal success does not prove public
  reachability, and vice versa.

## Emergency contacts and recovery

- Keep the external monitor (for example Uptime Kuma) independent of the monitoring VPS.
- Store the database backups, `.env`, and agent signing public key in separate secure locations.
- Follow [backups.md](backups.md) for central server loss, corruption, VPS replacement, secret rotation
  and identity recovery.
