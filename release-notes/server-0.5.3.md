# Rackonte Server 0.5.3

Server 0.5.3 updates the standalone server-update maintenance page to match the Rackonte dashboard theme. No database migration is required; protocol/API `v1` and schema `0018_latency_rollup_transport` are unchanged.

## Improved

- The maintenance page served by the native update coordinator while the server is offline now uses the application's light/dark design tokens and theme handling (honors the dashboard's stored `monitoring-theme` preference and system color scheme), neutral card surfaces, blue primary progress bar/buttons, Rackonte branding and the same muted typography/status pills as the rest of the app.
- Existing progress behavior is preserved: live stage/title/detail text, percent and accessible progressbar, ordered preparation steps, status notices, elapsed timer, automatic reload when the server returns, and `/api/v1/update-progress` polling. Reduced-motion support is retained.
- The standalone maintenance page still applies its restrictive CSP (`default-src 'none'`) and requires no external assets or credentials.

## Compatibility

- Server `0.5.3`; Agent `0.9.1+` (Agent `0.9.3` recommended for the complete Windows localization fixes); protocol `1`/API `v1` unchanged.
- No new database migration; existing Linux and Windows agents remain compatible. Includes the Server 0.5.2 Windows installer/onboarding fixes and 0.5.1 changes.

## Upgrade instructions

- Back up the SQLite database first. Update to `0.5.3` through the native coordinator, Docker Compose or Dokploy as usual; no schema migration runs. Restart workers with the same release.
- Verify `/api/v1/health` reports `0.5.3` and `/api/v1/ready` is okay. During a test update the browser should briefly show the themed maintenance page with Rackonte branding, app light/dark colors and automatic reload. Confirm `/install.ps1` still matches `deploy/scripts/install-rackonte.ps1`.

## Rollback considerations

- Roll back to `0.5.0`, `0.5.1` or `0.5.2` without a database restore because the schema is unchanged. Preserve the pre-upgrade backup. The maintenance page is served by the coordinator built from the active release, so rolling back restores the previous standalone page.
