# Rackonte Agent 0.9.2

Agent 0.9.2 improves Windows localization compatibility for service identity diagnostics and checks. Protocol `1` and Linux behavior are unchanged.

## Fixed

- Windows agent, privileged `RackonteAgentUpdater` helper and service diagnostics recognize `LocalSystem` and the `RackonteAgent` virtual service account by resolving observed SCM account names to the well-known SYSTEM SID (`S-1-5-18`) and deterministic service SID (`S-1-5-80-…`), not only hardcoded English spellings. This keeps helper/service warnings and checks correct on French and other localized Windows installations while preserving least-privilege enforcement and explicit LocalSystem fallback opt-in.
- Trusted owner/account SID validation no longer resolves the fixed `NT SERVICE\RackonteAgent` name through localized account lookups; it uses the derived service SID. Performance Monitor Users membership continues to resolve the localized group name from `S-1-5-32-558`.
- Installer/onboarding changes ship with Server `0.5.1`: the Windows onboarding command is native PowerShell (safe paste in Windows PowerShell 5.1 and PowerShell 7+, unique temp download with failure cleanup), and the served `/install.ps1` uses well-known SIDs (`S-1-5-18`, `S-1-5-32-544`) for ACLs. Windows installation requires Server `0.5.0+`; use Server `0.5.1+` for the localization and onboarding fixes.

## Compatibility

- Stable; protocol `1`; Linux `amd64`/`arm64` behavior unchanged; Windows `amd64` only.
- Compatible with Server `0.5.0+`; Server `0.5.1+` provides the fixed `/install.ps1` and onboarding command.

## Upgrade instructions

- Deploy Agent `0.9.2` through signed release artifacts and normal Windows helper/installer upgrades; preserve existing machine identity and local configuration. Verify Windows services `RackonteAgent` (virtual service account) and `RackonteAgentUpdater` (LocalSystem), fresh telemetry and `doctor` diagnostics.
- On localized Windows, re-run the Server `0.5.1+` `/install.ps1` (or native onboarding command) to verify protected ACLs/ownership, upgrade/rollback and uninstallation.

## Rollback considerations

- Roll back to the retained verified Agent `0.9.1` artifact through the supported helper/installer rollback path; identity and configuration are preserved. Server `0.5.1` remains compatible with Agent `0.9.1`.
