# Update troubleshooting

Start with `bun run release:doctor` on a maintainer workstation and `bun run update:doctor` on a
native installation. Both are read-only and never print private key or secret values.

## Discovery shows unavailable or stale

- Confirm the active/effective source, last success time, last error and environment overrides in
  Settings → Software updates. Official source requires an official build (embedded distribution
  URL + public keys) or explicit `OFFICIAL_RELEASE_SOURCE_URL` and trusted public key.
- Check DNS/TLS/proxy access from the server process only; agents and browsers never fetch the
  catalog. 1 MiB response limit, 10 second timeout and 3 redirects apply; production requires HTTPS
  unless explicitly allowed for tests. Failed checks back off exponentially bounded to 24 hours.
- Preserve a previously verified catalog during outages; offline mode stops remote requests.
  A stale catalog is labelled and is not shown as "up to date".
- Signature failures: verify the catalog JSON is the exact signed envelope, the key matches
  `RELEASE_CATALOG_PUBLIC_KEY` or embedded official keys, and the key is active. During key
  rotation both old and new public keys may be trusted until old signatures are retired.

## Native coordinator staging or installation blocked

- `update:doctor` reports layout, ownership, socket mode, database WAL/SHM access, policy,
  systemd units and polkit presence. The coordinator must run as `rackonte-updater`; app user needs
  group access to `/run/rackonte-updater/control.sock`; `/etc/rackonte/updater` is operator-owned
  and must not be writable by the application.
- Dashboard-approved mode requires `/etc/rackonte/updater/policy.json` with
  `mode: "dashboard-approved"`, allowed channels, trusted catalog URL/file and an operator-owned
  public key file. Errors are returned with specific causes (catalog/signature/architecture/
  migration/storage/active jobs). Unchanged-schema activation is always supported;
  migration-changing releases require the explicit `"allowDatabaseMigrations": true` policy option
  (or a manual approval with `"recovery": "manual-restore"`). The migration folder must be
  strictly additive: existing journal entries/SQL files cannot be edited or removed. After a
  migration commits, automatic rollback is refused and the pre-upgrade backup must be restored
  manually with the previous release.
- Coordinator preflight blocks only while provisioning jobs or rollout work is unfinished. Workers
  record terminal rollout state when the final job succeeds or fails, and a stale completed rollout
  no longer blocks server updates. If a paused or failed rollout with unfinished jobs blocks
  staging, open **Agent versions → Rollouts** and retry or cancel it; opening that list also
  reconciles stale completed rollouts on older servers.
- Expired/stale plans require preparing and reviewing again. Only one update may run; duplicate
  ids are idempotent. A missed scheduled window fails closed. If health verification fails, one
  compatible rollback is attempted and reported as `recovered`, not success; failures of recovery
  enter `intervention` and require operator inspection of journal and backups.
- Server restart during update: keep the browser open or reopen it; persisted operation history
  reloads after reconnect. If unavailable for a prolonged time, inspect
  `journalctl -u rackonte-updater.service` and `journalctl -u rackonte.service`; do not restart an
  older release against a newer schema.

## Agent releases

Downloading a release never deploys it. Use Agent updates preview to see eligibility reasons
(offline, monitoring-only mode, provisioning disabled, incompatible protocol, artifact not ready or
active deployment conflict). Partial architecture download failure is shown per architecture;
retry or download the missing architecture from release details. Rollback requires a verified
retained previous artifact and a compatible server protocol.

On Windows, native SSH agent updates are not available. Windows agents advertise a separate
`agent_update.v1` capability only when the installed `RackonteAgentUpdater` helper is operational and
local remote management is enabled; update/rollback commands are limited to approved platform/arch
artifacts and independently verify signed metadata plus SHA-256 inside the helper. If the capability
is absent, check the helper service, the protected state/update directories, and
`localRestrictions.disableRemoteManagement` in `%ProgramData%\Rackonte\Agent\agent.json`. Missing
`agent_update.v1` never removes the ability to install a signed release locally with
`install-rackonte.ps1`.

## Publication failures

Official tags fail closed if signing secret is absent/untrusted, notes are missing/unresolved,
tag/version mismatch, commit is not on the trusted default branch, verification fails or catalog
signature check fails. No publication occurs before those gates. If asset upload succeeded but
catalog publication failed, the previous catalog remains valid; re-run the workflow/tag after
fixing the cause—existing assets are compared byte-for-byte and not overwritten. Never replace
immutable artifacts under an existing version; publish a new version or revoke explicitly.
