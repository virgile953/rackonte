# Privacy and data collection

This project is self-hosted monitoring software. It sends operational data only to the monitoring
server configured by the operator. It includes **no product analytics, usage telemetry, crash
reporting or maintainer call-home**. The maintainers do not receive any installation data.

## What is collected

Subject to enabled collectors and configuration, a monitoring agent reports:

- Host identity and OS metadata: hostname, machine ID, architecture, OS name/version, kernel, boot
  ID, agent version and uptime.
- Hardware and resource metrics: CPU usage, memory/swap, disks/filesystems usage and
  temperatures/GPU data where available, hardware inventory.
- Network interfaces, addresses, traffic counters and configured network accounting; latency probe
  results and speedtest results when enabled/triggered.
- Process metrics: PID, executable name/basename, state, thread count, CPU and memory usage.
  **Process arguments and environment variables are never read or collected** by the agent process
  collector on either platform (Linux `/proc/<pid>/cmdline` and `/proc/<pid>/environ` are not opened;
  Windows uses limited process information with image basenames and does not enable debug
  privileges); the command field is always the executable basename.
- Service and systemd status (configured/monitored units; Windows uses native Service Control
  Manager read-only inventory), optionally Docker/container metadata and stats when enabled
  (Linux Unix socket or Windows named pipe), package update availability on Linux (Windows Update
  collection is unsupported and reports no fabricated counts), and optional Tailscale status.
- On Windows, hardware/boot identity is read from native APIs and registry/SMBIOS/device inventory
  without serial numbers or system UUIDs; temperatures/GPU metrics use existing trusted local
  providers (`nvidia-smi`/LibreHardwareMonitor WMI) only when present. Installation credentials live
  under protected `%ProgramData%\Rackonte\Agent` ACLs; they are never transmitted by centralized
  configuration or logged.
- Collector status, logs/metrics needed for alerts, incidents and notifications.

The central server stores machine inventory, telemetry/rollups, availability, alerts/incidents,
notification configuration, centralized agent configuration defaults/profiles/revisions and delivery
state (monitoring preferences only; no credentials or local paths), users/sessions, audit events,
provisioning job metadata/output and settings in its SQLite database. Local agent configuration
files and their credentials are never uploaded by centralized configuration management. Notification integrations may send alert content (including
hostnames, metric values and rule messages) to destinations configured by an administrator.

## Default retention

Defaults are configurable in settings/environment (see [configuration.md](configuration.md)):

- Raw telemetry: 24 hours.
- One-minute rollups: 30 days.
- Fifteen-minute rollups: 90 days.
- Hourly rollups: 365 days.
- Availability events: 365 days.
- Synthetic monitor checks: 90 days.
- Database backups: 14 days, keeping the `BACKUP_LOCAL_KEEP` newest verified backups (default 3)
  as local files; older backups with an offsite copy keep their row and bucket object.

Retention workers delete expired rows; database backups expire according to backup retention.
Removing a machine cascades deletion of its telemetry, credentials, incidents and related records
from the active database; existing backups retain copies until they expire or are deleted by the
operator.

## Optional collection and disabling

- Agents accept `enabledCollectors` to restrict which collectors run (an explicitly empty list
  disables all collectors) and per-collector intervals. Platform-unsupported collectors (for example
  Windows OS updates) report `supported=false` with an explicit reason and never run or retry;
  unavailable optional providers are reported as status rather than fabricated zero values.
- In local ownership, Docker collection can be disabled (`dockerEnabled: false`, written by
  provisioning as the local-mode baseline); update checking can be disabled (`updatesEnabled: false`).
  In centralized mode, desired `enabledCollectors` enables or disables them unless the local
  `agent.json` sets an explicit `localRestrictions.allowedCollectors` opt-out. Docker monitoring may
  require access to a narrowly scoped socket proxy, never the host Docker socket.
- Network accounting interfaces, monitored services and speedtest/latency features are opt-in or
  configured by the operator. Speedtests are only run on explicit user request and can be disabled
  with `SPEEDTEST_ENABLED=false`; latency measurements use configured targets (`LATENCY_ENABLED=false`
  disables them).
- Synthetic monitors, notification destinations (webhook/SMTP), remote management and provisioning
  are optional configuration features; provisioning and management require explicit operating-mode
  selection. Demonstration mode uses synthetic data and blocks external side effects.
- SMART details are not collected; they are reported unavailable rather than granting broad
  privileges.

## External interactions

See [security-architecture.md](security-architecture.md) and [deployment.md](deployment.md) for the
trust model. External interactions occur only when configured:

- Notification delivery to administrator-configured webhook/SMTP destinations on alerts/tests.
- Synthetic monitor probes to explicitly configured URLs/targets.
- Explicitly triggered speedtests (provider/server registry is reference data only; no automatic
  bandwidth tests).
- Remote management SSH connections by the separate provisioning worker to allowlisted hosts.
- Public release/artifact downloads only when an administrator downloads/installs or verifies a
  release; the server does not periodically fetch external release manifests or contact vendors.
- Optional external health monitoring (for example a separate Uptime Kuma check) is operator-owned
  and outside the application.

## User data on the dashboard

The server stores administrator/viewer account records (name, email, role, password hash), session
records and audit events (login/logout, configuration and sensitive actions) needed for security
and accountability. Logs avoid unnecessary credentials and personal information; redaction applies
to logs, job output and diagnostics. There is no public registration and no tracking/analytics
cookies beyond the authentication session cookie.

## Contact

Privacy questions about a particular deployment should be directed to that installation's operator.
The open-source project itself does not operate a data-collection service.
