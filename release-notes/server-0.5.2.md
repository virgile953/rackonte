# Rackonte Server 0.5.2

Server 0.5.2 completes the Windows onboarding and localized Windows installer fixes from 0.5.1. No database migration is required; protocol/API `v1` and schema `0018_latency_rollup_transport` are unchanged.

## Fixed

- `deploy/scripts/install-rackonte.ps1` (and therefore the publicly served `GET /install.ps1`) resolves the ACL owner SID directly from the ACL object (`GetOwner(SecurityIdentifier)`) instead of relying on a localized account-name lookup. This fixes the `SetOwner`/owner verification failure seen on French Windows while applying protected ACLs to `%TEMP%\rackonte-install-*`. The installer still fails closed with an actionable error if an owner SID cannot be resolved and retains the dynamic actual-owner translation fallback only as a last resort.
- SYSTEM-context installs (Windows 11/Server environments where `GetTempPath()` returns a shared `C:\Windows\SystemTemp`) now use a protected dedicated `%ProgramData%\Rackonte\InstallerTemp` work root instead of refusing the install. Interactive elevated PowerShell installs continue using the user's `%TEMP%` when it is not a shared system directory.
- Includes all Server 0.5.1 improvements: native PowerShell onboarding command with safe unique temp download/cleanup (Windows PowerShell 5.1 and PowerShell 7+), well-known SID ACLs (`S-1-5-18` SYSTEM, `S-1-5-32-544` Administrators, deterministic `RackonteAgent` service SID), fail-closed owner/ACL validation and localization-compatible uninstall command documentation/UI.

## Compatibility

- Server `0.5.2`; Agent `0.9.1+` (Agent `0.9.3` includes the related Windows service account localization fixes); protocol `1`/API `v1` unchanged.
- No new database migration; existing Linux and Windows agents remain compatible.

## Upgrade instructions

- Back up the SQLite database first. Update to `0.5.2` through the native coordinator, Docker Compose or Dokploy as usual; no schema migration runs. Restart workers with the same release.
- Verify `/api/v1/health` reports `0.5.2` and anonymously fetch `/install.ps1`; confirm it matches `deploy/scripts/install-rackonte.ps1` and contains `GetOwner(SecurityIdentifier)` plus `S-1-5-18`/`S-1-5-32-544`. Verify the Windows onboarding page shows the native PowerShell command.

## Rollback considerations

- Roll back to `0.5.0` or `0.5.1` without a database restore because the schema is unchanged. Keep the pre-upgrade backup. Agents already installed with the fixed script/Agent `0.9.3` remain valid.
