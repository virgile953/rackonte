# Versioning and build information

`version.json` at the repository root is the authoritative version manifest. It separates
independently versioned components so a frontend change does not force a new agent build and an
agent collector fix does not force a server release.

| Component                                  | Owner                                                                                                | Current value                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------- |
| Monitoring server and dashboard            | `version.json` → `server`; builds/releases may override with an explicit version                     | `0.5.0`                         |
| Monitoring agent                           | `version.json` → `agent` and `apps/agent/internal/buildinfo/version.go` (kept in sync and validated) | `0.9.0`                         |
| REST API                                   | `version.json` → `api`                                                                               | `v1`                            |
| Agent protocol                             | `version.json` → `agentProtocol` and `@monitoring/shared` `PROTOCOL_VERSION`                         | `1`                             |
| Database migration lineage                 | `version.json` → `databaseMigration` and `packages/database/migrations`                              | `0018_latency_rollup_transport` |
| Release catalog / artifact manifest schema | `version.json` → `releaseCatalogSchema` / `releaseManifestSchema`                                    | `1`                             |

Server `0.5.0` and agent `0.9.0` are the first versions carrying native Windows support. Published
catalog entries `server@0.3.6`, `server@0.4.0` (backup row actions) and `agent@0.8.0` are immutable
Linux-only releases and their release notes are preserved unchanged; the Windows feature release
uses new component versions because catalog versions cannot be rewritten in place.

## Semantic versions

`@monitoring/shared/semver.ts` implements semantic version parsing, ordering, prerelease and build
metadata handling, release channels and component release tags. Versions are compared numerically
and by prerelease identifiers, never lexicographically: `0.9.9 < 0.10.0`,
`1.0.0-beta.2 < 1.0.0-beta.10`, `1.0.0-rc.1 < 1.0.0`, `1.0.0 < 1.0.1`.

Protocol and migration numbers change only when their contracts change, not when software versions
change.

## Preparation and validation

`bun run release:prepare <component> <bumpOrVersion>` updates `version.json` and, for the agent,
`apps/agent/internal/buildinfo/version.go` atomically (dry-run only reports the plan). The agent
version in `version.go` must always match `version.json`; `release:doctor`, `release:prepare` and
`bun run agent:build` fail on drift instead of silently producing a mismatched binary. Standalone
agent builds read the authoritative version from `version.json` and use channel classification from
the semantic version (stable releases use `stable`, prereleases use `beta`).

`release:doctor` and `release:prepare` also validate the migration journal
(`packages/database/migrations/meta/_journal.json`): every entry must parse with a contiguous `idx`,
tag and positive integer timestamp, timestamps must be strictly increasing, and timestamps more than
five minutes in the future are rejected as actionable clock/ordering errors.

## Release tags and channels

- Server tags: `server-v0.3.6`, `server-v0.4.0`, `server-v0.5.0`, `server-v0.5.1-beta.1`.
- Agent tags: `agent-v0.8.0`, `agent-v0.9.0`, `agent-v0.10.0-beta.1`.
- Channels: `stable` (stable releases and historical legacy semantics preserved), `beta` (prereleases,
  explicit opt-in) and `legacy` for existing legacy agent releases. Existing legacy artifacts are not
  reclassified as prereleases. Unknown channels are rejected.
- Stable installations do not receive beta releases unless the administrator explicitly opts in.
  Beta installations follow the selected channel; a newer installed prerelease is reported as
  `prerelease_installed` or `newer_version_installed`, not as a reason to downgrade.
- Local packaging accepts explicit `--component`, `--version` and `--channel` parameters and does
  not require a pushed Git tag. Official release builds require a clean working tree; local
  development dry runs are clearly marked non-official.

## Runtime build information

`apps/server/src/build-info.ts` exposes typed build information at authenticated
`GET /api/v1/system/build-info` and in the Software updates overview: application version, Git
commit, build timestamp, channel, release identifier, REST API version, agent protocol compatibility,
current database migration, manifest/catalog schema versions and installation method
(`docker-compose`, `dokploy`, `native-linux`, `development`, `unknown`).

Environment overrides used by built artifacts are `MONITORING_VERSION`, `MONITORING_BUILD_COMMIT`,
`MONITORING_BUILD_TIMESTAMP`, `MONITORING_BUILD_CHANNEL`, `MONITORING_RELEASE_ID`,
`MONITORING_VERSION_FILE` and `INSTALLATION_METHOD`. Development builds are never shown as verified
official releases. Public health endpoints do not expose environment details.
