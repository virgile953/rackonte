# Rackonte Server 0.5.4

Server 0.5.4 adds optional, environment-configured OpenID Connect (OIDC) single sign-on for Authentik and other compatible identity providers. No database migration is required; protocol/API `v1` and schema `0018_latency_rollup_transport` are unchanged.

## Added

- Configurable OIDC login through `OIDC_*` environment variables (`OIDC_ENABLED`, `OIDC_PROVIDER_ID`, `OIDC_DISPLAY_NAME`, `OIDC_DISCOVERY_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_SCOPES`, `OIDC_ALLOW_SIGNUP`, `OIDC_ADMIN_GROUPS` and `OIDC_GROUPS_CLAIM`). Authentication remains disabled by default so existing installations are unchanged.
- The login page discovers enabled providers from the public `GET /api/v1/auth/providers` endpoint and offers a single sign-on button alongside the existing email/password form. OIDC callback errors are shown on the login page.
- Existing local accounts can link by matching verified email address; optional new-user provisioning is controlled by `OIDC_ALLOW_SIGNUP`. When `OIDC_ADMIN_GROUPS` is set, the configured group claim maps matching users to `admin` and other OIDC users to `viewer` on each sign-in.
- Documentation and environment templates describing provider setup, callback URLs and secret handling for self-hosters.

## Security

- ID token signature verification is required using the provider's discovery metadata, and the OIDC client secret is server-side only and never returned to the browser or logs.

## Compatibility

- Server `0.5.4`; Agent `0.9.1+` (Agent `0.9.3` recommended); protocol `1`/API `v1` unchanged with one additive public authentication endpoint.
- No new database migration; existing Linux and Windows agents remain compatible.

## Upgrade instructions

- Back up the SQLite database and environment file first. Update to `0.5.4` through the native coordinator, Docker Compose or Dokploy as usual; no schema migration runs. Restart workers with the same release.
- To enable single sign-on, register an OIDC application with authorization-code flow and the redirect URI `<APP_URL>/api/auth/callback/<OIDC_PROVIDER_ID>`, then set the `OIDC_*` variables and restart the server. Password login remains available unless separately restricted by the identity provider.
- Verify `/api/v1/health` reports `0.5.4`, `/api/v1/ready` is okay, and `/api/v1/auth/providers` lists the configured provider on the login page.

## Rollback considerations

- Roll back to `0.5.3` without a database restore because the schema is unchanged. Preserve the pre-upgrade backup and environment file. Disabling `OIDC_ENABLED` and restarting restores password-only authentication; local users provisioned through OIDC remain in the database.
