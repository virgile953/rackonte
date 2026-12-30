# MCP server

Rackonte can expose an authenticated Model Context Protocol (MCP) endpoint at `/mcp` so AI agents
such as ChatGPT connectors and OpenCode can inspect and operate the installation. The server is
disabled by default (`MCP_ENABLED=false`).

The endpoint speaks Streamable HTTP JSON-RPC 2.0 (POST `/mcp`, single requests and batches). It is
stateless and does not offer an SSE stream; `GET /mcp` returns `405 Method Not Allowed` so clients
fall back to POST. Both a static bearer API token and OAuth 2.1 with dynamic client registration and
PKCE (S256) are supported.

## Configuration

| Variable         | Type   | Default | Notes                                                                                              |
| ---------------- | ------ | ------- | -------------------------------------------------------------------------------------------------- |
| `MCP_ENABLED`    | bool   | `false` | Enable `/mcp` and the OAuth discovery/authorization endpoints.                                     |
| `MCP_API_TOKEN`  | secret | unset   | Optional static bearer token for OpenCode/automation. Minimum 16 characters; use 32+ random bytes. |
| `MCP_TOKEN_ROLE` | enum   | `admin` | Role granted by the static token: `admin` or `viewer`.                                             |

The MCP endpoint is reachable from non-private addresses when `MCP_ENABLED=true` (it is
credential-gated). The OAuth consent flow uses the dashboard login page; set `DASHBOARD_PUBLIC=true`
behind a trusted HTTPS reverse proxy when ChatGPT or remote OpenCode instances need to sign in from
the public internet. In production `APP_URL` must be the public HTTPS origin so OAuth metadata
advertises the right endpoints.

Generate an API token with `openssl rand -base64 36` and place it in the server environment:

```dotenv
MCP_ENABLED=true
MCP_API_TOKEN=<random-secret>
MCP_TOKEN_ROLE=admin
```

## OpenCode configuration

Add a remote MCP server entry to your OpenCode configuration (`opencode.json`):

```json
{
  "mcp": {
    "rackonte": {
      "type": "remote",
      "url": "https://monitoring.vbarbera.com/mcp",
      "enabled": true,
      "headers": {
        "Authorization": "Bearer <MCP_API_TOKEN>"
      }
    }
  }
}
```

Use a `viewer` token for read-only agents, or an OAuth token from a viewer account. Keep the token
out of shared configuration and repositories.

## ChatGPT connector

1. Enable MCP and set `APP_URL` to the public HTTPS URL (`https://monitoring.vbarbera.com`).
2. In ChatGPT, add a custom connector/MCP server with URL `https://monitoring.vbarbera.com/mcp`.
3. ChatGPT discovers `/.well-known/oauth-protected-resource` and
   `/.well-known/oauth-authorization-server`, registers itself through
   `/api/mcp/oauth/register`, and opens `/api/mcp/oauth/authorize`.
4. Sign in with an administrator or viewer account (password, TOTP or configured OIDC/Authentik),
   review the consent page and click **Allow access**. The resulting access token is short-lived
   (1 hour); a refresh token is valid for 30 days and rotated on use. Tokens can be revoked from the
   OAuth client or by calling `/api/mcp/oauth/revoke`.

MCP OAuth tokens inherit the authorizing user's role and admin 2FA requirement, not the static
token role. A viewer OAuth token can call read tools but cannot create tokens, backups or latency
refreshes. If `twoFactorRequiredForAdmins=true`, administrator OAuth tokens require the user to have
2FA enabled.

## Tools

| Tool                      | Minimum role | Purpose                                                                                                                                                                   |
| ------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_machines`           | viewer       | List machines with status, platform, addresses, resource rates, tags and incident counts; filter by status/category/provider/tag/search.                                  |
| `get_machine_details`     | viewer       | Full machine detail by id, display name or hostname: hardware/system inventory, interfaces, services, containers, software updates, events and operations.                |
| `get_logs`                | viewer/admin | `scope=events` (events + operation history), `scope=operations`, `scope=audit` (admin), or `scope=all` (admin). Optional machine, action, since/before and limit filters. |
| `get_machine_usage`       | viewer       | Current CPU, memory, storage/filesystems, disks, network and GPU usage plus averages and CPU/temperature ranges for the last 5 minutes, 30 minutes, 1 hour and 6 hours.   |
| `list_backups`            | viewer       | Backup states with status, timestamps, size, checksum, trigger, error and offsite copy status.                                                                            |
| `create_enrollment_token` | admin        | Create a single-use enrollment token (optional `autoApprove`, TTL and recovery binding) and return ready-to-run install commands.                                         |
| `create_backup`           | admin        | Start a manual verified SQLite backup. Defaults to background mode (`wait=false`) and returns a pending record; poll `list_backups` for status.                           |
| `refresh_latency_probes`  | admin        | Queue `agent.latency_refresh` for one online machine and return the operation job.                                                                                        |

Usage averages are computed from raw telemetry snapshots retained for `RAW_RETENTION_HOURS`
(default 24 hours, covering the six-hour window). Missing samples yield `null` averages and a lower
`sampleCount`.

## Security

- Static API tokens and OAuth tokens are server-side credentials; the static token is compared in
  constant time and OAuth access/refresh tokens, authorization codes and dynamic client secrets are
  stored hashed. Raw tokens are returned only once and never logged.
- OAuth requires PKCE S256, exact registered redirect URIs (HTTPS outside loopback), short-lived
  authorization codes and rotating refresh tokens. Dynamic registration only accepts safe redirect
  URIs and the `authorization_code`/`refresh_token` grants.
- Every tool call is audited as `mcp.tool.called` with the actor, credential kind, role and outcome;
  mutating tools also write the same domain audit event (`enrollment_token.created`,
  `backup.created`, `operation.create`). Secrets and raw enrollment tokens are never included in
  audit details.
- Mutating tools are rejected in demonstration mode with `demo_mode`. Latency refreshes still pass
  through the central management/provisioning policy and machine capability checks; backups and
  tokens require the administrator role and the configured admin 2FA policy.
- `MCP_API_TOKEN` is a powerful operator credential; rotate it like any other secret and do not
  reuse `BETTER_AUTH_SECRET` or `MACHINE_TOKEN_PEPPER` for it.
