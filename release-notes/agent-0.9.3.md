# Rackonte Agent 0.9.3

Agent 0.9.3 fixes Windows helper path validation for drive-qualified paths and includes the Windows localization compatibility improvements from Agent 0.9.2. Protocol `1` and Linux behavior are unchanged.

## Fixed

- Windows updater/helper path validation (`rejectReparsePath`) now keeps the root separator when walking a drive volume (`C:\...`) instead of constructing a drive-relative path such as `C:Users`. This prevents false `path component is not a directory` failures for protected helper files, update state, rollback, and uninstall on Windows temp/profile paths and fixes the Windows Go test suite.
- Includes Agent 0.9.2's locale-independent Windows service account checks: Windows agent, `RackonteAgentUpdater` helper and diagnostics recognize `LocalSystem` and `RackonteAgent` virtual accounts by SID (`S-1-5-18` and the deterministic service SID), and trusted owner checks use the derived service SID without localized name lookups. Server `0.5.1+` provides the related `/install.ps1` well-known SID ACL fix and native PowerShell onboarding command.

## Compatibility

- Stable; protocol `1`; Linux `amd64`/`arm64` unchanged; Windows `amd64`.
- Compatible with Server `0.5.0+`; use Server `0.5.1+` for the Windows onboarding/localization fixes.

## Upgrade instructions

- Deploy Agent `0.9.3` through the signed release artifacts and normal Windows helper/installer upgrade path; existing machine identity and local configuration are preserved. Verify `RackonteAgent` (virtual service account), `RackonteAgentUpdater` (LocalSystem), fresh telemetry and `doctor` diagnostics.
- On Windows, re-run the Server `0.5.1+` onboarding command/installer to validate protected ACLs, upgrade/rollback and uninstallation on localized Windows.

## Rollback considerations

- Roll back to the retained verified Agent `0.9.2` or `0.9.1` artifact through the supported helper/installer path; identity and configuration are preserved. Server `0.5.1` remains compatible with both.
