# Configuration reference

The server reads configuration from environment variables at startup. `createConfig` in
`apps/server/src/config.ts` is the single construction path; invalid values stop startup with an
actionable message instead of falling back silently.

Environment variables are resolved in this order:

1. `bun run setup` and `bun run demo` write a local env file (`.env` and `.demo/demo.env`).
2. The process environment, including variables loaded by Bun from the nearest `.env` file.
3. Built-in defaults for optional settings.

Persisted user preferences (dashboard settings, alert rules, speedtest registry) live in SQLite and
take precedence over installation defaults. Changing a default here never overwrites a value an
administrator already saved. A fresh database is seeded from the installation configuration; an
existing database keeps its stored values.

Values marked **sensitive** must never be committed, logged or copied into an image layer.

## Core application

| Variable               | Type   | Default                 | Notes                                                                  |
| ---------------------- | ------ | ----------------------- | ---------------------------------------------------------------------- |
| `NODE_ENV`             | enum   | `development`           | `development`, `test` or `production`.                                 |
| `APP_URL`              | URL    | `http://localhost:3000` | Public dashboard origin used by Better Auth and trusted origins.       |
| `ALLOW_INSECURE_HTTP`  | bool   | `false`                 | Allows an `http://` `APP_URL` in production. Evaluation installs only. |
| `LOG_LEVEL`            | enum   | `info`                  | `debug`, `info`, `warn` or `error`.                                    |
| `METRICS_ENABLED`      | bool   | `false`                 | Reserved; no metrics endpoint is exposed by the current server.        |
| `AGENT_LATEST_VERSION` | string | `0.9.0`                 | Version label used when a machine does not report one.                 |

## HTTP listeners

The dashboard/API listener and the agent ingress are separate sockets. Bind addresses are internal;
the public origins are advertised to browsers and agents.

| Variable           | Type   | Default                | Notes                                                    |
| ------------------ | ------ | ---------------------- | -------------------------------------------------------- |
| `APP_BIND_HOST`    | string | `127.0.0.1`            | Dashboard/API bind address. Use `0.0.0.0` in containers. |
| `APP_PORT`         | int    | `3000`                 | Must differ from `AGENT_PORT`.                           |
| `AGENT_BIND_HOST`  | string | `127.0.0.1`            | Agent ingress bind address.                              |
| `AGENT_PORT`       | int    | `3001`                 | Must differ from `APP_PORT`.                             |
| `AGENT_PUBLIC_URL` | URL    | derived from `APP_URL` | Origin agents use for enrollment and WebSocket upgrades. |

## Storage

`DATA_DIR`, `BACKUP_DIR` and the database parent directory must be writable by the application user;
`AGENT_ARTIFACTS_DIR` is read-only from the server's perspective and must be readable/traversable
(ownership can be root with mode 0755). The isolated provisioner process validates only the paths it
uses and does not require access to `BACKUP_DIR`. Existing paths are checked for the expected
file/directory type at startup.

| Variable              | Type | Default                    | Notes                                                    |
| --------------------- | ---- | -------------------------- | -------------------------------------------------------- |
| `DATA_DIR`            | path | `<repo>/data`              | State root; contains the database and known hosts.       |
| `DATABASE_PATH`       | path | `<data>/monitoring.sqlite` | SQLite file. Create it with migrations, never by hand.   |
| `BACKUP_DIR`          | path | `<data>/backups`           | Verified local SQLite backups.                           |
| `BACKUP_S3_ENABLED`   | bool | `false`                    | Optional S3-compatible offsite copy of verified backups. |
| `STATIC_DIR`          | path | `<repo>/apps/web/dist`     | Compiled dashboard. Missing build returns 503.           |
| `AGENT_ARTIFACTS_DIR` | path | `<repo>/artifacts/agent`   | Agent binaries and `manifest.json`.                      |

## Authentication and first administrator

| Variable               | Type   | Required               | Notes                                                                                                                                                                                              |
| ---------------------- | ------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`   | secret | production             | At least 32 characters. Signs dashboard sessions. Never reuse another secret.                                                                                                                      |
| `MACHINE_TOKEN_PEPPER` | secret | recommended            | Peppers hashed agent credentials. Falls back to `BETTER_AUTH_SECRET` when unset; set a distinct value so secrets can be rotated independently. Changing it invalidates existing agent credentials. |
| `ENCRYPTION_KEY`       | secret | recommended            | Encrypts stored integration secrets. Falls back to `BETTER_AUTH_SECRET` when unset; set a distinct value before storing secrets. Changing it can make existing encrypted settings unreadable.      |
| `ADMIN_EMAIL`          | email  | first start            | Used only while the user table is empty.                                                                                                                                                           |
| `ADMIN_PASSWORD`       | secret | first start            | Minimum 12 characters. Remove after the first administrator exists if you prefer.                                                                                                                  |
| `DASHBOARD_PUBLIC`     | bool   | no (default false)     | Allow non-private dashboard clients. Enable only behind a trusted TLS proxy.                                                                                                                       |
| `TRUSTED_ORIGINS`      | list   | no                     | Extra CSRF/auth origins, comma-separated. `APP_URL` is always accepted. The Vite development origins (`localhost:5173`, `127.0.0.1:5173`) are added only outside production.                       |
| `TRUSTED_PROXIES`      | list   | `127.0.0.1,::1`        | Proxies whose forwarding headers are trusted.                                                                                                                                                      |
| `OIDC_ENABLED`         | bool   | no (default false)     | Enable OpenID Connect single sign-on. Password sign-in remains available.                                                                                                                          |
| `OIDC_PROVIDER_ID`     | string | `oidc`                 | Lowercase identifier used in the callback path: `APP_URL/api/auth/callback/<id>`.                                                                                                                  |
| `OIDC_DISPLAY_NAME`    | string | `Single sign-on`       | Label shown on the sign-in button.                                                                                                                                                                 |
| `OIDC_DISCOVERY_URL`   | url    | when enabled           | OpenID Connect discovery document; HTTPS in production.                                                                                                                                            |
| `OIDC_CLIENT_ID`       | string | when enabled           | Client ID registered in the identity provider.                                                                                                                                                     |
| `OIDC_CLIENT_SECRET`   | secret | when enabled           | Client secret registered in the identity provider. Server-only; never returned by the API.                                                                                                         |
| `OIDC_SCOPES`          | list   | `openid,profile,email` | Requested scopes. Add the identity provider's groups scope/claim when using role mapping.                                                                                                          |
| `OIDC_ALLOW_SIGNUP`    | bool   | `false`                | Automatically create viewer accounts on first SSO sign-in. When false, existing local accounts with matching verified emails are linked.                                                           |
| `OIDC_ADMIN_GROUPS`    | list   | empty                  | Groups mapped to the `admin` role. When set, every SSO sign-in syncs the role (matching groups → admin, everyone else → viewer). When empty, local roles are left unchanged.                       |
| `OIDC_GROUPS_CLAIM`    | string | `groups`               | Claim in the ID token/userinfo response containing group names.                                                                                                                                    |
| `MCP_ENABLED`          | bool   | `false`                | Enable the authenticated MCP server at `/mcp` and its OAuth endpoints. See [mcp.md](mcp.md).                                                                                                       |
| `MCP_API_TOKEN`        | secret | unset                  | Optional static bearer token for OpenCode/automation; minimum 16 characters.                                                                                                                       |
| `MCP_TOKEN_ROLE`       | enum   | `admin`                | Role granted by the static MCP token: `admin` or `viewer`.                                                                                                                                         |

OpenID Connect providers such as Authentik, Keycloak or Dex are configured through OIDC discovery. Set
`OIDC_ENABLED=true`, the discovery URL, client ID/secret, and register
`<APP_URL>/api/auth/callback/<OIDC_PROVIDER_ID>` as the redirect URI in the identity provider. The
provider must include `openid` and a verified email claim. Existing local accounts are linked by
matching verified email (the provider must be trusted, which Rackonte configures for the single
configured OIDC provider). `OIDC_ALLOW_SIGNUP` controls automatic account creation; otherwise an
administrator must create the user first. The local password login remains available for
break-glass access unless users are disabled or have no credential account.

Dashboard sessions default to 7 days, renew after 24 hours, and use HTTP-only cookies (`Secure`
in production). Better Auth's cookie cache is disabled so logout, session revocation, role changes
and bans apply immediately. Persisted **Settings → Authentication** values:

- `twoFactorRequiredForAdmins` blocks administrator API access with `403 two_factor_required` until
  the administrator enrolls TOTP. It takes effect immediately.
- `sessionExpiryDays` (1–365) sets the lifetime of newly issued sessions and applies after a server
  restart. Existing sessions retain their original expiry.

Sign-out revokes the session and closes matching dashboard WebSocket connections. Dashboard
WebSockets and active agent connections are also closed when sessions or machine credentials are
revoked.

### MCP server

Set `MCP_ENABLED=true` to expose the authenticated MCP endpoint at `APP_URL/mcp` for ChatGPT
connectors (OAuth 2.1 with PKCE) and OpenCode (static bearer token or OAuth). `MCP_API_TOKEN` is
optional and grants `MCP_TOKEN_ROLE` (`admin` by default; set `viewer` for read-only automation).
ChatGPT OAuth tokens inherit the authorizing dashboard user's role. See [mcp.md](mcp.md) for the
tool list, OpenCode configuration snippet, OAuth endpoints and security notes.

## Backups and retention

| Variable                | Type | Default | Notes                                                             |
| ----------------------- | ---- | ------- | ----------------------------------------------------------------- |
| `BACKUP_SCHEDULE_HOURS` | int  | `24`    | Interval between automatic verified backups.                      |
| `BACKUP_RETENTION_DAYS` | int  | `14`    | Backups older than this are pruned.                               |
| `BACKUP_LOCAL_KEEP`     | int  | `3`     | Newest backups kept as local files; see [backups.md](backups.md). |
| `BACKUP_S3_*`           | —    | —       | Optional offsite copy; see [backups.md](backups.md).              |

Backup schedule, retention, local keep and S3 destination can also be saved as administrator
settings in **Settings → Backups** (`PATCH /api/v1/settings/backups`). The `BACKUP_*` variables
above are defaults: they apply until backup settings are saved in the database, and the stored
configuration takes precedence afterward. The S3 secret is write-only, encrypted with
`ENCRYPTION_KEY` at rest, and never returned by the API. See [backups.md](backups.md#configuring-backups).
| `RAW_RETENTION_HOURS` | int | `24` | Raw telemetry retention. |
| `ROLLUP_1M_RETENTION_DAYS` | int | `30` | One-minute rollups. |
| `ROLLUP_15M_RETENTION_DAYS` | int | `90` | Fifteen-minute rollups. |
| `ROLLUP_1H_RETENTION_DAYS` | int | `365` | Hourly rollups. |
| `AVAILABILITY_RETENTION_DAYS` | int | `365` | Availability events. |
| `MONITOR_CHECK_RETENTION_DAYS` | int | `90` | Synthetic monitor checks. |
| `SPEEDTEST_RETENTION_DAYS` | int | `365` | Speedtest history. |

## Latency measurements

| Variable                        | Type | Default | Notes                                |
| ------------------------------- | ---- | ------- | ------------------------------------ |
| `LATENCY_ENABLED`               | bool | `true`  | Schedules distributed latency plans. |
| `LATENCY_INTERVAL_SECONDS`      | int  | `60`    | Clamped to 30–3600.                  |
| `LATENCY_RAW_RETENTION_HOURS`   | int  | `24`    | Raw measurements.                    |
| `LATENCY_5M_RETENTION_DAYS`     | int  | `30`    | Five-minute rollups.                 |
| `LATENCY_HOURLY_RETENTION_DAYS` | int  | `90`    | Hourly rollups.                      |
| `LATENCY_DAILY_RETENTION_DAYS`  | int  | `365`   | Daily rollups.                       |

Tailscale is optional. When it is not installed, machines simply report no Tailscale metadata and
latency targets must use explicit addresses.

## Speedtests

Speedtests execute `iperf3` on the monitored machine. The server only selects a target and validates
the request; disabling this feature does not affect telemetry.

| Variable                         | Type | Default    | Notes                                          |
| -------------------------------- | ---- | ---------- | ---------------------------------------------- |
| `SPEEDTEST_ENABLED`              | bool | `true`     | Expose the speedtest API and UI.               |
| `SPEEDTEST_BASE_URL`             | URL  | derived    | Origin used for the legacy HTTP transfer mode. |
| `SPEEDTEST_DURATION_SECONDS`     | int  | `10`       | Clamped to 3–30.                               |
| `SPEEDTEST_DOWNLOAD_DURATION_MS` | int  | `6000`     | Clamped to 2000–12000.                         |
| `SPEEDTEST_UPLOAD_DURATION_MS`   | int  | `5000`     | Clamped to 2000–12000.                         |
| `SPEEDTEST_MAX_DOWNLOAD_BYTES`   | int  | `67108864` | Clamped to 1 MiB–256 MiB.                      |
| `SPEEDTEST_MAX_UPLOAD_BYTES`     | int  | `8388608`  | Clamped to 1 MiB–64 MiB.                       |
| `SPEEDTEST_LATENCY_PROBES`       | int  | `6`        | Clamped to 3–10.                               |
| `SPEEDTEST_TIMEOUT_MS`           | int  | `30000`    | Clamped to 10000–60000.                        |

Server registries, ports and per-machine defaults are managed in **Settings → Speedtests** and are
stored in SQLite.

## Centralized agent configuration

Monitoring preferences (collector intervals, enabled collectors, monitored services and accounting
interfaces) can be managed per machine from **Settings → Agent configuration** and are stored in
SQLite with immutable revision history. They are not configured through server environment
variables. Local installation values in `/etc/monitoring-agent/agent.json` (server URL, credentials,
identity, TLS, data directory, buffering, log level and paths) are never remotely editable and the
file is never rewritten by the server. Optional local restrictions in `agent.json` remain
authoritative:

```json
{
  "localRestrictions": {
    "allowedCollectors": ["cpu", "memory", "network"],
    "minimumIntervalMs": { "cpu": 20000 },
    "disableRemoteManagement": false
  }
}
```

In local ownership, top-level `dockerEnabled` and `updatesEnabled` configure the local baseline
(provisioning templates write `dockerEnabled: false`). In centralized managed mode, the resolved
`enabledCollectors` list controls Docker/update collection; explicit
`localRestrictions.allowedCollectors` remains the local opt-out and produces a
`collector_blocked_by_local_restriction` limitation. When returning to local ownership the
saved local values are restored unchanged.

Accepted centralized overlays are cached separately in `<dataDir>/monitoring-config-cache.json`.
When `localRestrictions.disableRemoteManagement` is true, managed snapshots and cached overlays are
not applied: startup and offline runs use the complete local monitoring configuration, and a valid
managed cache is retained only as inactive metadata (`inactive: true`). Re-enabling remote
management does not silently reactivate that cache; an explicit server snapshot is required. The
local `agent.json` file, identity and credentials are never rewritten by this process. The same
`disableRemoteManagement` flag also disables remote self-uninstall (the agent does not advertise
`self-uninstall` and rejects the command); remove the agent manually or use local-only deletion.
See [`agent-configuration.md`](agent-configuration.md) for inheritance, bounds, cache behavior,
delivery states, permissions, preview expiry/concurrency and upgrade notes.

## Operating mode and SSH management (optional)

New installations default to **monitoring-only**: telemetry, inventory, history, network
accounting, alerts and notifications work, while agent commands, SSH operations and provisioning
are disabled.

| Variable               | Type | Default      | Notes                                                                                                                                                                                               |
| ---------------------- | ---- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPERATING_MODE`       | enum | `monitoring` | `monitoring`, `managed` or `provisioning`. See the table below.                                                                                                                                     |
| `PROVISIONING_ENABLED` | bool | `false`      | Legacy compatibility input. When `OPERATING_MODE` is unset, `true` selects `provisioning`. An explicit non-provisioning `OPERATING_MODE` with `PROVISIONING_ENABLED=true` is a configuration error. |

| Mode                   | Management (agent commands, SSH operations, WOL) | Provisioning worker (install, agent update, rollback) |
| ---------------------- | ------------------------------------------------ | ----------------------------------------------------- |
| `monitoring` (default) | Disabled                                         | Disabled                                              |
| `managed`              | Enabled                                          | Disabled                                              |
| `provisioning`         | Enabled                                          | Enabled                                               |

The separate provisioning process is started only in a management-capable mode; it still exits when
provisioning is not enabled. Existing private installations that used remote operations without any
flag must set `OPERATING_MODE=managed` (or `provisioning`) after upgrading. Installations that
already set `PROVISIONING_ENABLED=true` keep provisioning enabled through the compatibility mapping.

SSH provisioning runs in a separate worker with no HTTP listener; the dashboard server never opens
SSH connections, reads the final key directory, or persists private keys. It only writes transient
browser upload handoff files to the shared key inbox.

| Variable                           | Type | Default                    | Notes                                                                                                                                 |
| ---------------------------------- | ---- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `PROVISIONING_ALLOWED_HOSTS`       | list | empty (deny all)           | Static exact hosts or `*.suffix` wildcards. Kept separate from discovered hosts.                                                      |
| `PROVISIONING_TAILSCALE_DISCOVERY` | bool | false                      | Opt-in automatic discovery from fixed `tailscale status --json`; discovered peers are accepted only while the snapshot is fresh.      |
| `PROVISIONING_TAILSCALE_BIN`       | path | `tailscale`                | Tailscale CLI binary used for read-only discovery. Set an absolute path when the service `PATH` is minimal.                           |
| `PROVISIONING_KEY_DIR`             | path | `/etc/monitoring/ssh-keys` | Worker-owned writable SSH key directory (generated, uploaded and operator drop-in keys).                                              |
| `PROVISIONING_KEY_INBOX_DIR`       | path | `<data>/key-inbox`         | One-way handoff for browser-uploaded keys; `0640` files in a `0770` directory consumed/deleted by the worker, never stored in SQLite. |
| `PROVISIONING_KNOWN_HOSTS_DIR`     | path | `<data>/known-hosts`       | Approved host keys.                                                                                                                   |
| `PROVISIONING_ARTIFACTS_DIR`       | path | `<repo>/artifacts/agent`   | Agent artifacts to install.                                                                                                           |

Host keys must be approved explicitly before a job can run. Keep the key directory readable only by
the worker account. When `PROVISIONING_TAILSCALE_DISCOVERY=true`, both server and provisioner refresh
`tailscale status --json` in the background (the worker also refreshes before each job), list peers
in the SSH host selector, and accept peer DNS names, hostnames and IPv4 addresses while the cached
snapshot is fresh (10 s refresh interval, 2 min fail-closed stale limit). Failed or stopped Tailscale
status falls back to `PROVISIONING_ALLOWED_HOSTS` only; host-key fingerprint approval is still
required. `managed` mode enables SSH machine operations and Wake-on-LAN but not installing or
updating agents; `provisioning` mode additionally enables agent install/update/rollback jobs.

## Agent release signing

| Variable                   | Type | Default | Notes                                                |
| -------------------------- | ---- | ------- | ---------------------------------------------------- |
| `AGENT_SIGNING_PUBLIC_KEY` | PEM  | empty   | Ed25519 public key used to verify release manifests. |

Production installs should configure a verification key and sign manifests. When
`AGENT_SIGNING_PUBLIC_KEY` is unset, development/test environments accept unsigned local manifests
with a warning while production logs an error and rejects them. The corresponding private key
belongs only to the release builder and must never be stored in the repository or image. See
[`security.md`](./security.md) and [`agent-compatibility.md`](./agent-compatibility.md) for signing
ownership.

## Development, testing and demonstration

| Variable            | Type | Default | Notes                                                            |
| ------------------- | ---- | ------- | ---------------------------------------------------------------- |
| `SIMULATOR_ENABLED` | bool | `false` | Allows the simulator seeder and synthetic machines.              |
| `DEMO_MODE`         | bool | `false` | Disables remote operations in the API and shows the demo banner. |

`bun run demo` manages these values in `.demo/demo.env`; do not set them in a normal installation.
`SIMULATOR_LOOP` is read only by `scripts/seed-simulator.ts` when it is invoked directly.

## Configuration mistakes

Startup fails with a `ConfigError` naming the variable when a URL, port, directory, log level or
password is invalid. `bun run setup` checks the same rules before creating a local installation.

## Release and software update configuration

| Variable                                                                                                                                                      | Purpose                                                                                    | Default                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------ |
| `ARTIFACT_CACHE_DIR`                                                                                                                                          | Persistent verified artifact cache directory                                               | `DATA_DIR/artifact-cache`            |
| `RELEASE_CATALOG_PUBLIC_KEY`                                                                                                                                  | Trusted Ed25519 public key PEM or file path for signed release catalogs                    | fallback `AGENT_SIGNING_PUBLIC_KEY`  |
| `UPDATE_SOURCE_URL`                                                                                                                                           | Environment override forcing a configured signed HTTP catalog URL                          | unset                                |
| `UPDATE_SOURCE_NAME`                                                                                                                                          | Display name for environment-forced source                                                 | hostname                             |
| `UPDATE_OFFLINE`                                                                                                                                              | Environment override forcing offline update mode                                           | `false`                              |
| `UPDATE_ALLOW_INSECURE_HTTP`                                                                                                                                  | Test-only override permitting HTTP release sources (production otherwise requires HTTPS)   | `false`                              |
| `OFFICIAL_RELEASE_SOURCE_URL`                                                                                                                                 | Explicit official release source override (official builds embed the official catalog URL) | unset (embedded for official builds) |
| `DEPLOYMENT_ADMIN_URL`                                                                                                                                        | Optional link for Dokploy/installation administration guidance                             | unset                                |
| `INSTALLATION_METHOD`                                                                                                                                         | Guidance mode: `docker-compose`, `dokploy`, `native-linux`, `development`, `unknown`       | inferred dev/unknown                 |
| `MONITORING_VERSION`, `MONITORING_BUILD_COMMIT`, `MONITORING_BUILD_TIMESTAMP`, `MONITORING_BUILD_CHANNEL`, `MONITORING_RELEASE_ID`, `MONITORING_VERSION_FILE` | Build metadata populated by packaged releases; development values when absent              | `version.json` / development         |

Environment source/offline settings take precedence over dashboard-managed update preferences and
are reported as overrides; trusted signing keys are never editable in the dashboard. Changing update
preferences never starts a deployment. See [update-sources.md](update-sources.md) for source behavior and [versioning.md](versioning.md) for build metadata.

See [Rackonte server updates](server-updates.md) for the native coordinator (default for Rackonte native layouts), approval policy, backup ownership and recovery limits.

## Native coordinator configuration

Native Rackonte layouts (`/opt/rackonte`, `/var/lib/rackonte/monitoring.sqlite`, `INSTALLATION_METHOD=native-linux`) use the coordinator by default. Set `RACKONTE_UPDATER=disabled` to force manual guidance. Optional overrides for non-default paths/services: `RACKONTE_ROOT`, `RACKONTE_DATABASE_PATH`, `RACKONTE_UPDATER_STATE_DIR`, `RACKONTE_UPDATER_SOCKET`, `RACKONTE_UPDATER_INBOX`, `RACKONTE_HEALTH_URL` (default `http://127.0.0.1:3000`), `RACKONTE_SERVICE` (default `rackonte.service`), `RACKONTE_PROVISIONER_SERVICE` (default `rackonte-provisioner.service`) and `RACKONTE_SYSTEMCTL` (default `/usr/bin/systemctl`).
