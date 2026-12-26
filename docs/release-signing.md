# Release signing and artifact trust

Agent binaries are distributed through a signed manifest in `AGENT_ARTIFACTS_DIR`.
The server and agent never execute a downloaded manifest or treat an unsigned artifact as
trusted in production.

## Trust categories

| Category                      | How it is produced                                                                                                             | Server behaviour                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Official trusted release      | Manifest signed with the project's release private key, matching the public key configured as `AGENT_SIGNING_PUBLIC_KEY`.      | Accepted in production after signature, metadata and SHA-256 verification.                    |
| Privately signed custom build | Manifest signed with an independent keypair owned by the operator; its public key is configured as `AGENT_SIGNING_PUBLIC_KEY`. | Accepted with the same checks. The server does not embed a single mandatory release identity. |
| Local development artifact    | Unsigned manifest built without `AGENT_SIGNING_PRIVATE_KEY` outside production.                                                | Accepted only outside `NODE_ENV=production` with a warning; never accepted in production.     |

An unexpected signing key, a missing or malformed signature, or an invalid manifest is
rejected as a whole: no releases from that manifest are imported. In production a missing
public key also rejects every manifest (`agent_release_public_key_missing`).

## Verification pipeline

1. **Manifest signature.** `scripts/build-agent.ts` signs the UTF-8 bytes of
   `JSON.stringify(manifest.releases)` with Ed25519 and stores a base64 signature in
   `manifest.json`. The server verifies it with Node's `crypto.verify`, loading
   `AGENT_SIGNING_PUBLIC_KEY` either as an inline PEM or as a path to a public-key file.
   No custom signature construction is used.
2. **Metadata validation.** Each release must have a semantic version, platform
   `linux` or `windows` (default `linux` for historical manifest entries; server
   artifacts are Linux-only), architecture `amd64` or `arm64`, lowercase
   64-character SHA-256 checksum, positive bounded `sizeBytes`, protocol version `1`,
   positive integer build timestamp, a basename `artifactFile`, and channel `stable`
   or `legacy`. Release identity is `version:platform:arch`; duplicate entries keep the
   first valid entry, and invalid entries are skipped without importing partial data.
   Sparse platform coverage (for example Windows `amd64` without Windows `arm64`) is
   valid; Windows artifacts must use the `.exe` suffix and Linux artifacts must not.
3. **Filesystem containment.** Artifact paths must resolve inside the artifact root,
   must be regular files (symlinks are rejected), and are checked again after realpath
   resolution.
4. **Artifact integrity.** File size must equal `sizeBytes` and the SHA-256 digest must
   equal `checksum` before a release is inserted or updated. Windows `.exe` artifacts
   must be PE32+ AMD64 executables and Linux agent binaries must be ELF64 executables
   matching their declared architecture; these structural checks run at build and
   verification time. Rackonte does not claim or require Microsoft Authenticode
   signatures or certificates for Windows binaries.
5. **Download and update.** The agent download endpoint re-verifies the artifact on each
   request and refuses invalid files with `503 artifact_invalid`. The provisioning
   worker re-hashes the artifact before upload, verifies the remote checksum after
   transfer, and only verifies an update after the agent authenticates with a new
   session and fresh telemetry. Rollback selects the retained previous release through
   the same verified artifact checks.

Releases rejected during sync are logged with event names such as
`agent_release_signature_invalid`, `agent_release_checksum_mismatch`,
`agent_release_artifact_size_mismatch`, or `agent_release_entry_invalid`. Logs include
version/architecture context, never signing material.

## Key ownership and custody

- The **public verification key** is `AGENT_SIGNING_PUBLIC_KEY` on the server. It is
  safe to publish and is intended to be published with official releases in Phase 8.
  Each installation owns the value it trusts.
- The **private signing key** is only needed by the build/publishing environment that
  runs `bun run agent:build`. It must stay offline or in a controlled release environment,
  never in the monitoring server, the provisioner, the agent host, or the repository.
- `scripts/build-agent.ts` requires `AGENT_SIGNING_PRIVATE_KEY` in production builds and
  reuses the existing release manifest so historical binaries remain available for
  rollback.

Official public keys live in `config/official-release-keys.json` (public only) and are embedded in
official builds as `official-distribution.json`; private keys are provisioned only as GitHub
environment secrets `RELEASE_SIGNING_PRIVATE_KEY` in `release-server`/`release-agent`. No production
key or official release artifact was generated during implementation. Use `bun run release:keygen`
after maintainer approval to create a new key securely; multiple active keys with distinct key IDs
allow rotation, and compromised keys can be marked revoked/removed for future builds without
trusting catalog-supplied keys. See [maintainer-releases.md](maintainer-releases.md).

## Rotation, retention and recovery

- Because one signature covers the serialized `releases` array, rotating a key requires
  re-signing the complete retained manifest with the new private key and distributing
  the new public key to servers before the signed manifest is synced.
- Keep historical release files referenced by the manifest as long as machines may
  roll back to them. Removing a binary that the manifest still references fails sync
  for that entry and prevents rollback to it.
- If a private key is lost, existing signed artifacts remain verifiable with the matching
  public key, but new releases require a new keypair and a re-signed manifest. If a key
  is suspected compromised, stop distributing its manifest, replace the trusted public
  key, re-sign retained releases with a new key, and use normal agent update/rollback
  controls.
- Release catalog key rotation: add the new public key entry alongside the old active key in
  `config/official-release-keys.json`, provision the new private key in both release environments,
  and publish. `release:catalog-publish.ts` verifies the existing `gh-pages` catalog with any active
  trusted key, signs the new generation with the new key, and preserves immutable release entries.
  Remove the old key only after a catalog signed by the new key is live and verified; never let a
  catalog payload supply its own trust root.
- Artifact directories are operator-controlled. Do not grant write access to the
  monitoring server process; only the release process should update files there.

## Local and custom builds

For a privately signed build, generate an Ed25519 keypair, sign the manifest with
`AGENT_SIGNING_PRIVATE_KEY`, and configure the corresponding public key in the server's
`AGENT_SIGNING_PUBLIC_KEY`. An unsigned manifest is intended only for local development
and tests; production startup and sync will not trust it.

## Release catalog signing and Phase 8A/8B test identities

The existing agent release manifest signature remains unchanged: Ed25519 over the UTF-8 bytes of
`JSON.stringify(manifest.releases)` in `manifest.json`; all supported historical manifests continue
to verify. The new release catalog (`release-catalog.json`) is a versioned signed envelope
(`schemaVersion: 1`, `payload`, `signature`, optional `signingKeyId`) with Ed25519 over the UTF-8
bytes of `JSON.stringify(payload)`. Both use Node's established crypto implementation. The server
trusts operator-configured `RELEASE_CATALOG_PUBLIC_KEY` (fallback `AGENT_SIGNING_PUBLIC_KEY`); the
dashboard never edits signing keys. Custom forks and operator-owned identities work with explicitly
configured public keys and local/private sources.

Local dry runs, CI dry runs and `release:rehearse` generate ephemeral test-only Ed25519 keys in
memory/temporary directories and never commit or log private key material. Test identities never
establish production trust; official workflows fail closed without the trusted environment secret
and both catalog and server artifact verifiers trust configured/embedded public keys, never a key
downloaded beside an unverified release. Key custody, rotation, revocation and emergency release
procedures are documented in [maintainer-releases.md](maintainer-releases.md) and
[release-publishing.md](release-publishing.md).
