# Releases and distribution

## Release channels and lineage

Server and agent release lineages are independent and owned by `version.json`; see
[versioning.md](versioning.md). Existing agent lineage is preserved (current agent `0.9.0`, server
`0.5.0`; versions are not reset for branding). Published `0.3.6`/`0.8.0` catalog entries are
immutable Linux-only releases (`server@0.4.0` is the earlier backup row-actions release); Windows
support ships in `server@0.5.0` and `agent@0.9.0`. Channels
are `stable`, `beta` and historical `legacy`; prereleases require the beta channel and stable
installations do not opt into beta implicitly. Unknown channels fail validation.

## Building locally and verifying

Local builds remain supported. Distribution packaging does not require the original author's
filesystem layout, a pushed tag, a public registry or live GitHub releases:

- `bun run release:build --component all --out <dir>` builds signed server/agent artifacts.
- `bun run release:build:server --out <dir>` / `bun run release:build:agent --out <dir>` build one
  component.
- `bun run release:dry-run --out <dir>` performs protocol preflight and a full ephemeral-test-key
  build and verification without publishing.
- `bun run release:verify <dir> --key <public-key.pem>` verifies complete release sets.
- `bun run release:manifest --release <dir>` re-signs an existing catalog.
- `bun run release:rehearse` runs the complete isolated local lifecycle: ephemeral signing identity,
  builds, metadata/checksums/SBOM/signatures, verification, loopback mock release repository,
  isolated server, discovery, download/verification, simulated update workflow, identity and
  configuration preservation, rollback eligibility and cleanup.
- `bun run test:release` runs release engineering regression tests.

See [release-engineering.md](release-engineering.md), [maintainer-releases.md](maintainer-releases.md)
and [release-publishing.md](release-publishing.md) for layout, signing bytes, SBOM, reproducibility,
release preparation/publication workflows and GitHub activation. Official distribution targets the
public repository `virgile953/rackonte`: GitHub Releases, `ghcr.io/virgile953/rackonte` and
`https://virgile953.github.io/rackonte/release-catalog.json`. No official tag, image, Pages branch
or production signing key has been published yet; activation requires explicit maintainer approval.

## Installation artifacts

- Prebuilt production container images (multi-architecture linux/amd64 and linux/arm64) with a
  production Compose template `deploy/docker/compose.production.yaml` accepting
  `MONITORING_IMAGE`/`MONITORING_VERSION` and requiring no source build or repository checkout.
- Native Linux archives (`monitoring-server-linux-{amd64,arm64}.tar.gz`) including compiled server,
  provisioning worker, backup worker, frontend, migrations, templates, config example and version
  metadata. They require a compatible Bun >= 1.3 runtime and are not standalone executables.
- Signed agent binaries for linux/amd64, linux/arm64 and windows/amd64 (`monitoring-agent-windows-amd64.exe`)
  preserving existing installer/manifest compatibility; catalogs may use sparse platform coverage
  without requiring every platform/architecture cross-product.

## Release notes and operator actions

Release metadata includes human-readable notes, upgrade and rollback considerations, database
migration information and operator actions. CI and release commands accept explicit notes input
(`--notes`/`--notes-file`); raw internal commit messages are not automatically the only release
documentation. Development builds are clearly marked non-official. Mandatory operator actions are
surfaced in the Software updates server panel.
