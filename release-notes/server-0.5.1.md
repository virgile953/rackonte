# Rackonte Server 0.5.1

Server 0.5.1 fixes Windows onboarding and localized Windows installation issues. No database migration is required; protocol/API `v1` and the schema (`0018_latency_rollup_transport`) are unchanged.

## Fixed

- The Windows onboarding command is now native PowerShell that can be pasted into an elevated Windows PowerShell 5.1 or PowerShell 7+ session without the parent shell expanding `$p` or `$env` variables. It downloads `/install.ps1` to a fresh unique temp file, stops on HTTP/download errors or an empty file, and removes the temp file in `finally`; a failed download never runs a stale installer. The uninstall command is also native PowerShell.
- `deploy/scripts/install-rackonte.ps1` (and therefore the publicly served `GET /install.ps1`) uses well-known SecurityIdentifier SIDs instead of localized account names: `S-1-5-18` for SYSTEM, `S-1-5-32-544` for Built-in Administrators, and the deterministic virtual service SID for `RackonteAgent`. ACL ownership, protected directories/files, enrollment token ACL validation, custom release keys, upgrades/rollback and uninstallation keep the same restricted permissions on French and other localized Windows installations.
- Go Windows agent, privileged helper and service diagnostics resolve service account names against SIDs (LocalSystem `S-1-5-18` and the derived `RackonteAgent` service SID) rather than assuming English account strings. Performance Monitor Users membership already resolves the localized group name from `S-1-5-32-558`.

## Compatibility

- Server `0.5.1`; Agent `0.9.1` (or newer `0.9.x`); protocol `1`/API `v1` unchanged.
- No new database migration; existing Linux and Windows agents remain compatible.

## Upgrade instructions

- Back up the SQLite database before upgrading. Update the server to `0.5.1` through the native coordinator, Docker Compose or Dokploy as usual; no schema migration runs. Restart workers with the same release.
- Verify `/api/v1/health` reports `0.5.1` and anonymously fetch `/install.ps1` to confirm it contains `S-1-5-18`/`S-1-5-32-544` and no `NTAccount` name resolution. Verify the onboarding page shows the native PowerShell command for Windows.
- Browser caches may retain the previous dashboard bundle until reload; the new server serves the updated web bundle.

## Rollback considerations

- Roll back to `0.5.0` without a database restore because the schema is unchanged. Retain the pre-upgrade backup anyway. Windows hosts already installed with the fixed script remain valid; keep the previous `/install.ps1` only if an operator deliberately needs the old server behavior.
