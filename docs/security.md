# Security architecture

This application is a privileged infrastructure control plane. Compromise of the dashboard or the
server host is serious. The following boundaries are intentional.

## Dashboard authentication

- Better Auth with secure, HTTP-only, `SameSite=Lax` session cookies (the `Secure` flag is always
  set in production), origin/CSRF checks and rate limiting. `APP_URL` must be the public origin;
  configure `TRUSTED_ORIGINS` and `TRUSTED_PROXIES` when behind a reverse proxy.
- Public registration disabled. The first administrator is bootstrapped from environment variables
  only while the user table is empty. Startup never reapplies bootstrap credentials or overwrites an
  existing administrator, and passwords are never logged or audited.
- Optional OpenID Connect single sign-on (for example Authentik) uses OIDC discovery, PKCE and
  verified ID tokens. The callback is `APP_URL/api/auth/callback/<providerId>`. Existing local
  accounts are linked by matching verified email; automatic account creation is off by default
  (`OIDC_ALLOW_SIGNUP=false`). When `OIDC_ADMIN_GROUPS` is set, group membership from the verified
  profile is synced to the local `admin`/`viewer` role on each SSO sign-in; when unset, local roles
  are not changed by SSO. The client secret stays in server environment configuration and is never
  included in API responses or logs.
- Sessions default to 7 days with renewal after 24 hours. Administrators can configure 1–365 days
  in **Settings → Authentication**; the new lifetime applies to newly issued sessions after a server
  restart. Session cookies are validated against SQLite on every request with the Better Auth cookie
  cache disabled, so sign-out, session deletion, role changes and bans take effect immediately.
- Dashboard WebSocket connections carry the session id. The server revalidates the session, user
  role and ban state on every dashboard message and every five seconds, and disconnects matching
  sockets on logout. The dashboard clears user-scoped query caches and live buffers on logout,
  identity change and session invalidation.
- TOTP two-factor authentication is supported. The UI supports enrollment, verification with an
  authenticator code or one-time backup code, and removal with password confirmation. Recovery codes
  are shown once and must be stored offline. Administrators can require 2FA for all administrator
  API access in **Settings → Authentication** (takes effect immediately; non-compliant admins
  receive `403 two_factor_required` until they enroll).
- Administrator and read-only viewer roles. Sensitive operations also require a session younger than
  24 hours (`reauth_required`); the dashboard displays a reauthentication banner prompting sign-out
  and sign-in. See `docs/permissions.md` for the route and action matrix.
- Optional MCP server (`MCP_ENABLED=true`) authenticates `/mcp` with a static bearer token
  (`MCP_API_TOKEN`, role `MCP_TOKEN_ROLE`) or OAuth 2.1 authorization-code flow with dynamic client
  registration, PKCE S256, short-lived access tokens, rotating refresh tokens, hashed token/code
  storage, consent through the dashboard session and role/2FA checks matching dashboard accounts.
  Tool calls are audited; demo mode blocks mutating tools. See `docs/mcp.md`.
- A private-network gate rejects dashboard/API requests from non-private addresses when
  `DASHBOARD_PUBLIC=false`. Health, token-gated agent enrollment, downloads and credential-gated MCP
  endpoints are exempt.

Recommended: keep the dashboard on Tailscale, require 2FA for admins, and do not publish the agent
hostname broadly.

Administrators can change their own password from **Settings → Authentication**.
The Better Auth endpoint requires the current password, enforces the configured minimum length and
revokes other sessions after a successful change. The UI does not store the password or write it to
logs. Use a unique passphrase rather than reusing a password from another service.

## Agent authentication

- Each machine gets a unique high-entropy `mch_` credential; only its SHA-256+pepper hash is stored.
- Credentials are scoped to one machine and cannot access `/api/v1` dashboard endpoints.
- Revocation takes effect immediately (including credential rotation during recovery): active
  agent connections are closed with code `4003`, and
  new connections or messages using the revoked credential are rejected.
- Enrollment tokens are `enr_` values, single-use, short-lived (60 s–24 h), stored hashed, optional
  auto-approval, and can be bound to one machine for recovery.
- Unknown agents do not become trusted machines. Manual tokens without auto-approval create a
  pending machine that an administrator must approve.
- Agent local configuration is written mode 0600 and contains only its own credential and server URL.
- Full lifecycle (creation, approval, recovery, rotation, removal) is documented in
  `docs/machine-identity.md`.

## Agent hardening

The supported agent is the Go implementation in `apps/agent`. It uses the same `monitoring-agent`
service account, service unit and hardening as the retired TypeScript agent. Agent release manifests are Ed25519-signed and the server only syncs releases whose
metadata, size and checksum match the signed manifest; the signed Go release is the default
download. See [release-signing.md](release-signing.md) for trust categories, key custody,
rotation and local custom builds.

The agent configuration and its parent directory are owned by the `monitoring-agent` user with
`0600`/`0700` permissions so the agent can atomically persist its credential after enrollment. It is
the only host path outside the agent data directory writable by the service; systemd `ReadWritePaths`
allows only `/var/lib/monitoring-agent` and `/etc/monitoring-agent`.

The agent runs as `monitoring-agent`, never root. The systemd unit sets `NoNewPrivileges`,
`ProtectSystem=strict`, `ProtectHome`, empty capabilities, a restricted address-family list, a
memory limit and only the two scoped writable paths above. It opens no inbound socket.

Expensive or privileged collectors are optional and fail independently. Docker metrics are disabled
in provisioning defaults because read-only access to a Docker socket is not read-only in effect. If
container monitoring is required, use a narrowly scoped socket proxy that exposes only container
inspect/list/stats endpoints, grant the agent access to that proxy socket, and keep the rest of the
agent hardened. Do not mount the host Docker socket into the central application.

SMART details are currently reported as unavailable rather than obtained by granting broad root
capabilities to the agent.

## SSH provisioning

- A separate process and Unix service account, no inbound listener.
- Explicit `PROVISIONING_ALLOWED_HOSTS` allowlist (exact names or `*.suffix`), optionally extended
  by opt-in `PROVISIONING_TAILSCALE_DISCOVERY` peers from a fresh read-only `tailscale status --json`
  snapshot; discovery fails closed when the command fails, the backend stops, or the cache is stale.
  Host-key fingerprint approval remains mandatory.
- Dedicated credential references resolve only to files below `PROVISIONING_KEY_DIR`; path traversal
  is rejected. Generated and uploaded keys are validated and materialized there only by the
  provisioning worker.
- Strict host-key checking is always enabled. A scanned fingerprint must be approved by an
  administrator before jobs may use it. `UserKnownHostsFile` is a per-job file containing only the
  approved key; global known hosts are disabled for the job.
- Arguments are structured, commands are fixed by the worker, and user input is validated (no shell
  interpolation or arbitrary command endpoint).
- Jobs are time-bounded, leased, retryable, cancellable, audited and only succeed after authenticated
  telemetry arrives.
- The browser-facing app never executes the worker, reads the final key directory, or stores private
  keys. Browser uploads pass transiently through the server into a one-way shared inbox; only the
  provisioner validates and installs them. In Docker the provisioner is a separate profile mounting
  the writable key directory, shared data/inbox and database.
- SSH machine operations and wake-on-LAN require `OPERATING_MODE=managed`; the provisioning worker
  itself is a separate process. Install, agent update and rollback jobs additionally require
  `OPERATING_MODE=provisioning`. New installations default to `monitoring`, where management and
  provisioning are disabled. Workers re-check mode, machine management state, host-key approval,
  target allowlists and job cancellation before executing queued work.

## Operating modes and centralized policy

`OPERATING_MODE` selects `monitoring` (default), `managed` or `provisioning`. The legacy
`PROVISIONING_ENABLED=true` value maps to `provisioning` when `OPERATING_MODE` is unset.
Authorization decisions for dashboard access, demonstration restrictions, management configuration,
machine operations and provisioning are centralized in `apps/server/src/security/permissions.ts`,
which returns typed decisions with stable reason codes such as `management_disabled`,
`provisioning_disabled`, `agent_offline`, `host_key_not_approved` and `demo_mode`. Authorization is
evaluated separately from machine availability. Denied requests fail before changing persistent
state. See `docs/security-architecture.md` and `docs/permissions.md`.

## Application hardening

- Zod validation on every mutation and protocol message.
- WebSocket origin and session validation; separate private agent ingress.
- Message byte limits (512 KiB agent, 64 KiB dashboard), per-connection rate limits, bounded buffers
  and slow-client disconnection.
- Sensitive values (credentials, enrollment tokens, notification secrets, PEMs) are redacted from
  logs and API DTOs. Notification config is encrypted at rest with AES-256-GCM.
- Security headers and CSP in production; API responses are `no-store`.
- Static file serving rejects path traversal.
- SSRF protections for notifications and synthetic monitors: metadata endpoints are blocked,
  redirects are revalidated hop by hop, and private targets require explicit monitor authorization.
- Dependency auditing with `bun audit`; update dependencies deliberately and run the full test suite.
- Secret ownership, storage and rotation are inventoried in [`secrets.md`](./secrets.md). Collected
  data categories and retention are documented in [`privacy.md`](./privacy.md). Permission roles,
  freshness and operating-mode rules are detailed in [`permissions.md`](./permissions.md), and
  vulnerability reporting expectations are in [`../SECURITY.md`](../SECURITY.md). External interactions
  and how to disable them are inventoried in [`external-interactions.md`](./external-interactions.md).

Report a suspected compromise by rotating `BETTER_AUTH_SECRET`, `MACHINE_TOKEN_PEPPER` and
`ENCRYPTION_KEY` only with a recovery plan: changing the pepper invalidates all machine credentials
and the encryption key makes stored notification secrets unreadable. Revoke machine credentials,
revoke sessions, rotate SSH keys and restore from a known-good backup where necessary.

## Reverse proxy trust

`TRUSTED_PROXIES` must list only loopback or the actual proxy addresses. Forwarded headers from
untrusted clients are ignored by the client-IP logic. Never expose the Bun listeners directly to the
public internet; bind them to loopback and let Caddy/Traefik terminate TLS.

## Remote actions

- The dashboard process has no SSH client path and receives no private keys. Only the isolated
  provisioning worker opens SSH connections, using a dedicated credential directory and strict host
  key checking with an ephemeral known-hosts file pinned to the approved fingerprint.
- Every target must be in `PROVISIONING_ALLOWED_HOSTS` or a fresh opt-in Tailscale discovery peer;
  every operation must exist in the typed action registry; service/container/backup targets require
  a second exact authorization record.
- Commands are fixed templates with validated arguments (unit names, immutable container ids,
  UUIDs). There is no arbitrary command, shell, SCP path or interactive terminal endpoint.
- Reboot/shutdown/stop actions require typed confirmation and create maintenance suppression.
- Management host changes clear fingerprint approval, sudo state and capability history.
- Agent commands travel over the authenticated agent socket and are scoped to one machine and a
  short expiry. They cannot be used to run arbitrary commands.
- Agent releases must carry a valid Ed25519 manifest signature, checksum and protocol/architecture
  compatibility. Updates verify a new session and telemetry and retain a rollback path.
