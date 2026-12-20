# Rackonte Server 0.3.2

## Added

- SSH deployment key management under **Deployments → SSH provisioning**. Administrators can
  generate an unencrypted Ed25519 deployment key in the provisioning worker or upload an existing
  unencrypted OpenSSH private key through the dashboard. Uploaded keys transit a one-way shared
  inbox (`PROVISIONING_KEY_INBOX_DIR`), are validated and installed by the provisioning worker with
  mode `0600` under `PROVISIONING_KEY_DIR`, and the handoff file is deleted afterward. SQLite stores
  only key metadata (filename, public key, fingerprint, type, source and timestamps); private key
  material is never logged, audited, stored in the database or returned by the API. Operator-managed
  drop-in key files remain supported.
- Native server-update maintenance progress page. While the native coordinator stops the
  application to update it, the coordinator serves an HTML progress page on the application
  listener with a progress bar, stage details, elapsed time and automatic reload once the new
  release is ready. API clients receive retryable `503 server_updating` responses with
  `Retry-After: 2`, and the progress feed is available at `GET /api/v1/update-progress`.

## Improved

- Native update SQLite backups, integrity checks and schema verification run in a low-priority
  child process so the coordinator remains responsive and can serve the maintenance page while
  large databases are backed up.
- The dashboard's native server-update controls and reconnect screen display the same maintenance
  progress bar and stage information instead of only a generic reconnecting message.
- Operations, configuration, Docker, systemd and secret documentation covers generated/uploaded
  SSH keys, the writable provisioner key directory, the upload inbox and separate key backups.

## Compatibility

- Server version `0.3.2` on the stable channel.
- Compatible with Rackonte Agent `0.8.0` and existing enrolled machine identities, credentials,
  local configuration and local restrictions. Agent protocol `1` and API `v1` are unchanged; no
  agent release is required.
- Database migration advances from `0011_software_updates` to `0012_provisioning_keys`, adding the
  metadata-only `provisioning_keys` table. Native, Docker and Dokploy deployments are supported.
- Native coordinator automatic activation is limited to releases with unchanged database
  migrations. Upgrading an existing `0.3.1` native installation from migration `0011` to `0012`
  therefore requires the manual native upgrade procedure; Docker Compose and Dokploy deployments
  can pin and redeploy the new version normally.

## Upgrade instructions

- Back up and verify SQLite before upgrading. Preserve existing environment configuration, secrets,
  trust keys, persistent volumes and the provisioner SSH key directory, and retain the previous
  `0.3.1` archive/image and coordinator backup for rollback. Private SSH keys are not part of SQLite
  backups; back up the key directory separately.
- Native installations upgrading from `0.3.1`: stop the provisioner and application units, retain
  the configuration and key directories, replace only the application files with the verified
  `0.3.2` release, start the application (which applies migration `0012_provisioning_keys` at
  startup), verify `/api/v1/ready`, health version `0.3.2`, login and telemetry, then start the
  matching provisioner. The native coordinator rejects migration-changing releases for automatic
  activation; follow the documented manual native upgrade procedure for this transition.
- Docker Compose and Dokploy installations should pin the verified `0.3.2` image and redeploy,
  preserving volumes and worker profiles, then verify readiness, version, telemetry and release
  inventory. On native and Docker deployments using SSH provisioning, ensure the provisioner key
  directory is writable by the provisioner user and that the shared upload inbox directory is
  accessible to the server and provisioner.
- After upgrading, generated or uploaded deployment keys must have their public key added to target
  `authorized_keys` with only the sudo rights required for provisioning actions.

## Rollback considerations

- This release applies database migration `0012_provisioning_keys`. Keep the verified pre-upgrade
  SQLite backup and previous `0.3.1` archive/image. To roll back after migration `0012` has been
  applied, stop the server, restore the pre-upgrade `0011` database backup, then start the retained
  `0.3.1` release. Never start an older application against the newer schema.
- Provisioning key files under `PROVISIONING_KEY_DIR` are independent of the SQLite backup. Retain
  them across upgrades and rollbacks; lost or replaced keys must be reissued and reauthorized on
  target machines.
- Agent rollback is independent: retain the previous verified agent artifact and use the existing
  agent rollout rollback workflow, which preserves machine identity, local configuration and
  buffered data.
