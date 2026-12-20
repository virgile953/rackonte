# Rackonte Server 0.3.1

## Improved

- Release quality checks derive current server and agent versions from `version.json` instead of
  hardcoded release versions, so preparing a new server or agent release does not break test
  fixtures before publication.

## Fixed

- Native server updates no longer remain blocked by stale completed agent rollouts. Provisioning
  workers now record a rollout as completed when its final job succeeds (and keep failed rollouts
  paused for retry or cancellation), startup and polling reconciliation repair legacy terminal
  rollouts, and coordinator preflight blocks only rollouts that still have unfinished jobs.
- Retrying a failed rollout now requeues paused continuation jobs so multi-machine rollouts can
  finish instead of leaving unfinished work behind.

## Compatibility

- Server version `0.3.1` on the stable channel.
- Compatible with Rackonte Agent `0.8.0` and existing enrolled machine identities, credentials,
  local configuration and local restrictions. Agent protocol `1` and API `v1` are unchanged.
- Database migration remains `0011_software_updates`; there is no new schema migration. Native,
  Docker and Dokploy deployments are supported.
- Includes the machine deletion and agent self-uninstall changes introduced in `0.3.0`.

## Upgrade instructions

- Back up and verify SQLite before upgrading, preserve existing environment configuration,
  secrets, trust keys and persistent volumes, and keep the previous server archive/image and
  coordinator backup for rollback.
- Native coordinator installations can stage, review and approve the signed `0.3.1` release through
  the existing approved-update workflow. If an older coordinator reports an active rollout, open
  **Agent versions → Rollouts** to reconcile or cancel it before retrying preflight. Docker and
  Dokploy deployments should pin the new server image version and verify `/api/v1/ready`,
  authentication, machine telemetry and release inventory after replacement.
- After upgrading the server, update agents to `0.8.0` and install the updated helper on hosts that
  should support remote self-uninstall.

## Rollback considerations

- This release adds no database migration, but retain a verified pre-upgrade SQLite backup as with
  any upgrade. If a rollback is required, stop the server, restore the backup when needed and
  start the retained `0.3.0` or `0.2.1` archive/image.
- Agent rollback is independent: retain the previous verified agent artifact and use the existing
  agent rollout rollback workflow, which preserves machine identity, local configuration and
  buffered data. Rolling back the server does not remove agents' installed uninstall helpers.
