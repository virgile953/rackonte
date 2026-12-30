# Rackonte Server 0.5.5

Server 0.5.5 adds an optional authenticated MCP server at `/mcp` for AI agents such as ChatGPT connectors and OpenCode, plus migration `0019_mcp_oauth` for OAuth clients, authorization codes and tokens. Protocol/API `v1` and existing agent compatibility are unchanged.

## Added

- Streamable HTTP MCP endpoint (POST `/mcp`, JSON-RPC 2.0, stateless) enabled with `MCP_ENABLED=true`.
- Static bearer token authentication (`MCP_API_TOKEN`, `MCP_TOKEN_ROLE=admin|viewer`) for OpenCode and automation.
- OAuth 2.1 authorization-code flow with dynamic client registration, PKCE S256, consent through the dashboard login/OIDC session, hashed client secrets/codes/tokens, 1-hour access tokens, rotating 30-day refresh tokens and token revocation. Protected-resource and authorization-server metadata are served under `/.well-known/`.
- Tools: `list_machines`, `get_machine_details` (hardware/system inventory, interfaces, services, containers, updates, events), `get_logs` (events/operations, admin audit scope), `get_machine_usage` (current CPU/memory/storage/disks/network/GPU plus 5 minute, 30 minute, 1 hour and 6 hour averages), `list_backups`, `create_backup`, `create_enrollment_token` and `refresh_latency_probes`.
- OAuth/admin sessions inherit the user role and admin 2FA requirement; every tool call is audited as `mcp.tool.called`; mutating tools are blocked in demonstration mode.
- Login page preserves a safe `next` path so OAuth authorization returns to the consent screen after password, TOTP or OIDC sign-in.

## Compatibility

- Server `0.5.5`; Agent `0.9.1+` (Agent `0.9.3` recommended); protocol `1`/API `v1` unchanged.
- Database migration `0019_mcp_oauth` adds `mcp_oauth_clients`, `mcp_oauth_codes` and `mcp_oauth_tokens` tables only; existing data is untouched.

## Upgrade instructions

- Back up the SQLite database and environment file first. Update to `0.5.5` through the native coordinator, Docker Compose or Dokploy as usual; migration `0019_mcp_oauth` applies at startup and no existing tables are rewritten.
- To enable the MCP server, set `MCP_ENABLED=true`, optionally `MCP_API_TOKEN`/`MCP_TOKEN_ROLE`, ensure `APP_URL` is the public HTTPS origin, and restart. Verify `/api/v1/health` reports `0.5.5`, `/mcp` returns `401` with `WWW-Authenticate` when unauthenticated, and `/.well-known/oauth-protected-resource` advertises `<APP_URL>/mcp`.

## Rollback considerations

- Roll back to `0.5.4` only with a pre-upgrade backup restore or accept leaving the additive `mcp_oauth_*` tables in place; older servers ignore them. Preserve the pre-upgrade backup and environment file. Set `MCP_ENABLED=false` to disable the endpoint without reverting the migration.
