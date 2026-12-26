# Release engineering

## Commands

All release commands are Bun/TypeScript scripts under `scripts/` and accept isolated output
directories (`--out` or `--output`). Preparation, validation, doctor, build and dry-run never push
tags, publish images or create GitHub releases; official publication runs only in tag-triggered
GitHub Actions workflows after trusted signing and verification. See
[maintainer-releases.md](maintainer-releases.md) and [release-publishing.md](release-publishing.md).

```bash
bun run release:build [--component server|agent|all] [--version <semver>] [--channel stable|beta] --out <dir>
bun run release:build:server --out <dir>
bun run release:build:agent --out <dir>
bun run release:package --component all --out <dir>
bun run release:manifest --release <release-directory>
bun run release:verify <release-directory> --key <public-key.pem>
bun run release:dry-run [--component all|server|agent] [--version <semver>] [--channel stable|beta] --out <dir>
bun run release:rehearse
bun run test:release
bun run release:prepare server patch|minor|major|<semver> [--dry-run]
bun run release:validate [--tag server-v<version>|agent-v<version>] [--release <dir>]
bun run release:doctor
bun run release:catalog merge|revoke ...
bun run release:publish --tag server-v<version>  # prints/validates plan; remote publication via tag workflow
```

Release notes are limited to 4000 characters, matching the server's legacy agent manifest limit.
The limit applies to the final embedded string, including the
`Development build (not an official release). ` prefix added to dry-run/development builds.
`release:prepare`, `release:validate`, `release:doctor`, `release:build` and `release:verify`
reject over-limit notes before producing or accepting a manifest/catalog; keep
`release-notes/<component>-<version>.md` within 4000 characters minus the 45-character development
prefix so dry-run and official builds both comply.

`release:manifest` re-signs an existing catalog after explicit metadata follow-up (requires
`RELEASE_SIGNING_PRIVATE_KEY`). `release:build` uses `RELEASE_SIGNING_PRIVATE_KEY` (or
`RELEASE_CATALOG_PRIVATE_KEY`/`AGENT_SIGNING_PRIVATE_KEY`), and refuses an unsigned official build.
Official workflows require `RELEASE_SIGNING_PRIVATE_KEY`, derive the public key and fail unless its
key ID is active in `config/official-release-keys.json`; they never fall back to an ephemeral key.
`--ephemeral-key`/dry-run generate an in-memory test-only Ed25519 key and write a public key file for
verification; the private key is never written to disk, printed or committed. `--allow-dirty` marks
the output development/non-official. Existing non-empty output is never overwritten without an
explicit `--force` limited to that directory.

## Release layout

```text
dist/releases/
├── server/<version>/
│   ├── monitoring-server-linux-amd64.tar.gz
│   ├── monitoring-server-linux-arm64.tar.gz
│   ├── compose.yaml
│   ├── env.example
│   ├── server-manifest.json
│   ├── release-catalog.json
│   ├── sbom.spdx.json
│   └── checksums.txt
└── agent/<version>/
    ├── monitoring-agent-linux-amd64
    ├── monitoring-agent-linux-arm64
    ├── monitoring-agent-windows-amd64.exe
    ├── manifest.json
    ├── release-catalog.json
    ├── sbom.spdx.json
    └── checksums.txt
```

Agent releases build `linux/amd64`, `linux/arm64` and `windows/amd64` with `CGO_ENABLED=0`;
server native archives remain `linux/amd64` and `linux/arm64` only. Release catalogs and legacy
agent manifests carry explicit platform/architecture identity (`linux` or `windows`, `amd64` or
`arm64`) and permit sparse coverage (for example Linux `amd64`/`arm64` plus Windows `amd64`)
without requiring every platform/architecture cross-product. Verification checks that Windows
artifacts are PE32+ AMD64 executables and Linux agent binaries are native ELF64 binaries for
their declared architecture. Rackonte's trust model is Ed25519 signed release metadata plus
SHA-256 integrity; no Microsoft Authenticode signature or certificate is claimed or required.

The agent layout preserves the existing installer/release-manifest integration
(`manifest.json` with the historical Ed25519 signature over UTF-8 `JSON.stringify(releases)` and
optional `platform` fields defaulting to `linux` for historical entries) while
adding the versioned signed catalog envelope. Server native archives contain compiled server,
provisioning worker and backup-worker bundles, compiled frontend, migrations, systemd templates,
`env.example`, launcher `bin/monitoring-server`, the coordinator bundle `lib/rackonte-updater.js`, coordinator systemd/polkit/script files, and `RELEASE.json`; they do not contain databases,
`.env`, keys, credentials, backups, logs, source maps or development dependencies. Native archives
are runtime-dependent and require Bun >= 1.3 on the host; they are not standalone executables.

## Signing and integrity

Ed25519 is used with Node's established crypto implementation. Signature bytes are never invented:
the legacy agent manifest signs `JSON.stringify(manifest.releases)` exactly as before, and the new
release catalog envelope (`schemaVersion`, `payload`, `signature`) signs the UTF-8 bytes of
`JSON.stringify(payload)`. Verification checks the signature over the raw payload before trusting
metadata, validates semver/channels, expected component/platform/architecture, artifact filename
containment, size and SHA-256 checksums, SBOM presence, required files and complete release sets.
Modifying an artifact, metadata, signature, signing identity or omitting a file causes an actionable
verification error. Unsigned production artifacts and unsigned legacy manifests are rejected unless
an explicit development `--allow-unsigned` is used. Operator-owned signing identities are supported:
configure the operator public key and trust it explicitly; no official project key is required.

## SBOM and reproducibility

`sbom.spdx.json` is generated as SPDX-2.3 JSON covering server/runtime and frontend dependency
manifests and Go agent module information from `go version -m` across the built Linux ELF and
Windows PE target binaries (no external tool is required; the generation command is built into
`release:build`). The tooling is isolated in `scripts/lib/sbom.ts`
and `scripts/lib/release-build.ts`, not shipped in the runtime server image.

Reproducibility controls: frozen Bun dependencies, committed Go module checksums (`go.sum`),
static Go builds (`CGO_ENABLED=0`, `-trimpath`, `-buildvcs=false`), deterministic file ordering,
archive permissions and normalized mtimes, and `SOURCE_DATE_EPOCH` (or Git commit timestamp) used
for build metadata and archive mtimes. Two isolated builds of the same commit with the same
`SOURCE_DATE_EPOCH` produce identical checksums for the Go agent binaries, server archives and
release metadata. The Go toolchain is expected to be the same version; variation in Bun/Node or
Go toolchain versions, container base image digests or dependency install state can change output
bytes and is not claimed to be byte-reproducible. Container images are reproducible only in the
sense of pinned inputs and normalized build args; OCI configs can vary by builder timestamps unless
the builder honors `SOURCE_DATE_EPOCH` and `--rewrite-timestamp`/provenance settings.

## Preflight and CI

`release:dry-run` runs protocol compatibility preflight, builds the requested components with
temporary test identity into an isolated directory, verifies the complete set and cleans up
temporary output unless `--keep` or an explicit output path was requested. `release-verify.yml`
(PR/push) and `release-dry-run.yml` (manual) use ephemeral test keys only, upload bounded review
artifacts and have read-only permissions. Official `release-server.yml` and `release-agent.yml`
run only on strictly validated `server-v*` / `agent-v*` tags on the trusted default branch, require
environment-protected signing secrets, run quality gates, verify signed artifacts, publish immutable
GitHub Release assets / GHCR image, merge/sign/publish the persistent catalog last and verify it
anonymously. `release-post-verify.yml` re-checks published catalog signatures and anonymous asset
downloads. See [release-publishing.md](release-publishing.md).

## Rackonte verification

- `bun run test:docker:recreate` checks two labelled builds of the same checkout.
- `bun run test:docker:upgrade --previous 976b442 --current HEAD` builds detached trees.
  The fixture expects health version 0.1.0, followed by 0.1.1 and twelve migrations.
  The previous source lacks build-info and the download cache. Its data volume, backup,
  credentials, telemetry, configuration and operator releases cross the migration.
- `bun run release:rehearse` uses private temporary keys and loopback. A test adapter records
  agent job completion only after a compiled agent authenticates, reports the expected version,
  sends telemetry and synchronizes its configuration. The rollback starts the previous local
  agent. SSH is never invoked. Native recovery uses the same compiled source packaged under
  fixture versions, process control in a temporary directory, and a deliberately failing process.
  It does not validate production systemd permissions or a historical native migration.
- Official server publication builds/pushes multi-architecture images with BuildKit SBOM and
  provenance enabled and records the immutable image digest in the signed catalog. OS package
  visibility depends on scanner support and available package metadata; this complements the
  existing application SPDX files. A QEMU step can execute Go protocol tests under ARM64 emulation;
  cross-compilation alone provides no runtime coverage. Local process-adapter rehearsals do not
  validate systemd/polkit or live GitHub Pages/GHCR publication.
