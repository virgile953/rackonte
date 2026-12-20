# Rackonte Server 0.3.0

## Added

- Administrators with a fresh session can delete a machine from the dashboard with an explicit
  confirmation dialog. The default action asks the connected agent to uninstall itself and waits
  for its acknowledgement before revoking credentials, disconnecting the socket and removing the
  machine and all machine-scoped local data.
- The deletion workflow exposes an explicit local-only fallback (`DELETE /api/v1/machines/:id`
  with `{"force":true}`) for offline, unreachable, locally restricted or older agents that cannot
  self-uninstall. The agent stays installed on the host in that case.

## Improved

- Machine deletion now removes every machine-scoped record, including non-cascading latency
  rollups, provisioning jobs and enrollment token references, plus in-memory telemetry process
  state. Deletion audit records include whether the agent was uninstalled and whether local-only
  removal was used.
- Agent installation scripts and provisioning now install the root uninstall helper and
  `rackonte-agent-uninstall.path` unit used by the capability-gated `self_uninstall` command.
  Existing agents without that helper continue to work and remain deletable with local-only
  removal.

## Fixed

- No user-facing fixes are included in this release.

## Compatibility

- Server version `0.3.0` on the stable channel.
- Compatible with Rackonte Agent `0.8.0` and existing enrolled machine identities, credentials,
  local configuration and local restrictions. Agent protocol `1` and API `v1` are unchanged.
- Database migration remains `0011_software_updates`; there is no new schema migration. Native,
  Docker and Dokploy deployments are supported.
- Machine deletion by default requires an agent that advertises `commands` and `self-uninstall`.
  Older agents, offline agents and agents with `localRestrictions.disableRemoteManagement: true`
  reject or lack remote self-uninstall and require explicit local-only removal from the server.
- Existing hosts need the updated installer/provisioning flow (or manual helper installation) to
  receive the root uninstall helper; updating only the agent binary does not install it.

## Upgrade instructions

- Back up and verify SQLite before upgrading, preserve existing environment configuration,
  secrets, trust keys and persistent volumes, and keep the previous server archive/image and
  coordinator backup for rollback.
- Native coordinator installations can stage, review and approve the signed `0.3.0` release through
  the existing approved-update workflow. Docker and Dokploy deployments should pin the new server
  image version and verify `/api/v1/ready`, authentication, machine telemetry and release
  inventory after replacement.
- After upgrading the server, update agents to `0.8.0` and install the updated helper on hosts that
  should support remote self-uninstall.

## Rollback considerations

- This release adds no database migration, but retain a verified pre-upgrade SQLite backup as with
  any upgrade. If a rollback is required, stop the server, restore the backup when needed and
  start the retained `0.2.1` archive/image.
- Agent rollback is independent: retain the previous verified agent artifact and use the existing
  agent rollout rollback workflow, which preserves machine identity, local configuration and
  buffered data. Rolling back the server does not remove agents' installed uninstall helpers.
