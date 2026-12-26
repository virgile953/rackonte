# Rollback and compatibility

## Server rollback

Database migrations are additive, applied in order at startup, and never edited or renumbered.
There is no automatic downgrade path for the server. If an upgrade applied a newer migration, an
older server must not be started automatically against the newer database. Restore the verified
pre-upgrade SQLite backup first, then start the older server image/archive from a trusted source.
Keep the backup used for this procedure until the upgrade is confirmed healthy.

Docker Compose rollback: stop the stack, restore the pre-upgrade database backup into the persistent
data volume (or restore the backup file through the documented backup procedure), pin the previous
`MONITORING_VERSION`, and start the previous image. Native Linux rollback: for coordinator-managed
unchanged-schema failures, and for an allowed migration upgrade whose migration has not yet
committed, the coordinator attempts one compatible application rollback and reports `recovered`
(not success), preserving the pre-upgrade backup. Once a database migration has committed, an
older release is not started automatically: migration-changing or `intervention_required`
situations require the manual procedure: stop the service, restore the backup to `DATABASE_PATH`,
replace the application directory with the previous verified archive, and start the service.
Dokploy rollback follows the platform's previous deployment/image tag and requires the same backup
restoration when schema migrations ran. The Software updates dashboard never performs automatic
server replacement outside the narrow native coordinator lifecycle nor Docker socket/Dokploy
actions.

## Agent rollback

Agent updates preserve the previous binary/artifact references where supported and expose rollback
through provisioning/rollout on Linux or the constrained Windows `agent_update.v1` helper (which
retains a verified helper-only backup and requires explicit admin rollback authorization). The verified cache protects artifacts required
by active rollouts, active provisioning jobs, pinned releases and known rollback targets, and does
not automatically remove the only available rollback artifact. Rollback availability is shown in
release inventory and deployment previews. Operator-supplied read-only artifacts are never deleted.
Unsupported rollback states are reported explicitly; failures cannot masquerade as successful
updates. An agent rollback preserves machine identity, enrollment credentials, local configuration
and centrally managed configuration state like an update does.

## Compatibility

Protocol v1 remains the wire contract; server and agent versions are independent. Existing previous
and current signed agent manifests remain verified by the legacy signature bytes
(`JSON.stringify(releases)`); the release catalog uses an independent versioned signed envelope.
Supported private deployments can keep using operator-owned signing keys and local/private release
sources without official project infrastructure.

See [Rackonte server updates](server-updates.md) for the native coordinator (default for Rackonte native layouts), approval policy, backup ownership and recovery limits.
