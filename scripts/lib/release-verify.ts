import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import type { ReleaseCatalogEnvelope } from '../../packages/shared/src/releases.ts'
import { channelForVersion, isSemVer } from '../../packages/shared/src/semver.ts'
import {
  isReleaseArchitecture,
  isReleasePlatform,
  isSupportedReleaseTarget,
  readChecksums,
  releaseTargetKey,
  sha256File,
  validateLinuxElfBytes,
  validateWindowsPeBytes,
  verifyPayloadSignature,
} from './release.ts'
import { validateCatalogConsistency } from './release-catalog.ts'
import { MAX_RELEASE_NOTES_LENGTH } from './release-notes.ts'

export interface VerifyOptions {
  allowUnsigned?: boolean
  publicKey?: string
  requireOfficialFiles?: boolean
}

export interface VerifiedRelease {
  directory: string
  component: string
  version: string
  channel: string
  files: number
  catalogSigned: boolean
  legacyManifestSigned?: boolean
  official: boolean
  platforms: string[]
}

interface LegacyAgentReleaseEntry {
  version: string
  platform?: string
  arch: string
  checksum: string
  sizeBytes: number
  protocolVersion: number
  artifactFile: string
  channel?: string
  notes?: string | null
}

function assertFile(path: string): void {
  if (!existsSync(path) || !statSync(path).isFile() || statSync(path).isSymbolicLink()) {
    throw new Error(`Release set is incomplete: missing regular file ${path}`)
  }
}

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const SAFE_ARTIFACT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function safeArtifactFile(name: string): boolean {
  return SAFE_ARTIFACT_FILE.test(name) && !name.includes('..')
}

/**
 * Verifies a complete release directory. Rackonte's trust model is an Ed25519
 * signature over the signed catalog payload plus the legacy agent manifest
 * (exact UTF-8 bytes of JSON.stringify(manifest.releases)) and SHA-256
 * integrity over every artifact, including the Windows .exe. No Microsoft
 * Authenticode signature or certificate is required or fabricated; Windows
 * artifacts are additionally checked to be PE32+ AMD64 executables.
 */
export async function verifyReleaseDirectory(
  directory: string,
  options: VerifyOptions,
): Promise<VerifiedRelease> {
  const root = resolve(directory)
  const checksumsPath = join(root, 'checksums.txt')
  assertFile(checksumsPath)
  const checksums = await readChecksums(checksumsPath)
  if (checksums.size === 0) throw new Error(`Release ${root} has an empty checksums.txt`)

  for (const [name, checksum] of checksums) {
    if (name.includes('..') || name.startsWith('/') || name.includes('\\')) {
      throw new Error(`Release checksum entry contains an unsafe path: ${name}`)
    }
    const file = join(root, name)
    assertFile(file)
    const actual = await sha256File(file)
    if (actual !== checksum) {
      throw new Error(`Checksum mismatch for ${name}: expected ${checksum}, got ${actual}`)
    }
  }

  const catalogPath = join(root, 'release-catalog.json')
  assertFile(catalogPath)
  const envelope = JSON.parse(await readFile(catalogPath, 'utf8')) as ReleaseCatalogEnvelope
  requireValue(envelope.schemaVersion === 1, 'Unsupported release catalog schema version')
  requireValue(
    envelope.payload &&
      envelope.payload.schemaVersion === 1 &&
      Array.isArray(envelope.payload.releases),
    'Release catalog payload is invalid',
  )
  requireValue(
    envelope.payload.releases.length === 1,
    'Release set must contain exactly one catalog entry',
  )
  const entry = envelope.payload.releases[0]!
  requireValue(
    (entry.component === 'server' || entry.component === 'agent') &&
      typeof entry.version === 'string' &&
      typeof entry.channel === 'string' &&
      Array.isArray(entry.artifacts) &&
      entry.artifacts.length > 0,
    'Release catalog entry is incomplete',
  )
  requireValue(entry.sourceRevision.length >= 7, 'Release catalog source revision is missing')
  requireValue(isSemVer(entry.version), `Invalid release version in catalog: ${entry.version}`)
  requireValue(
    entry.channel === 'stable' || entry.channel === 'beta' || entry.channel === 'legacy',
    `Invalid release channel in catalog: ${entry.channel}`,
  )
  if (channelForVersion(entry.version) === 'beta') {
    requireValue(
      entry.channel !== 'stable',
      `Prerelease ${entry.version} must not be classified on the stable channel`,
    )
  }
  const consistencyErrors = validateCatalogConsistency(envelope)
  if (consistencyErrors.length > 0) {
    throw new Error(`Invalid release catalog:\n  - ${consistencyErrors.join('\n  - ')}`)
  }
  for (const [field, value] of [
    ['notes', entry.notes],
    ['upgradeNotes', entry.upgradeNotes],
  ] as const) {
    if (typeof value === 'string') {
      requireValue(
        value.length <= MAX_RELEASE_NOTES_LENGTH,
        `${entry.component} release catalog ${field} (${value.length} characters) exceed the release-notes limit of ${MAX_RELEASE_NOTES_LENGTH} characters`,
      )
    }
  }
  for (const artifact of entry.artifacts) {
    requireValue(
      /^[a-f0-9]{64}$/.test(artifact.checksum),
      `Invalid artifact checksum for ${artifact.name}`,
    )
    requireValue(
      Number.isSafeInteger(artifact.sizeBytes) && artifact.sizeBytes > 0,
      `Invalid artifact size for ${artifact.name}`,
    )
    requireValue(
      typeof artifact.name === 'string' &&
        artifact.name.length > 0 &&
        !artifact.name.includes('/') &&
        !artifact.name.includes('\\') &&
        !artifact.name.includes('..'),
      'Unsafe artifact filename in catalog',
    )
  }

  let catalogSigned = false
  if (!envelope.signature) {
    if (!options.allowUnsigned) {
      throw new Error(
        `Release ${entry.component}@${entry.version} is unsigned. Official release verification requires a signed catalog and a trusted public key.`,
      )
    }
  } else {
    if (!options.publicKey) {
      throw new Error(
        'Cannot verify signed release catalog: no trusted public key configured (--public-key or RELEASE_CATALOG_PUBLIC_KEY).',
      )
    }
    if (!verifyPayloadSignature(envelope.payload, envelope.signature, options.publicKey)) {
      throw new Error(
        `Release catalog signature verification failed for ${entry.component}@${entry.version}; unexpected signing identity or modified metadata`,
      )
    }
    if (
      envelope.signingKeyId !== undefined &&
      !verifyPayloadSignature(
        envelope.payload,
        envelope.signature,
        options.publicKey,
        envelope.signingKeyId,
      )
    ) {
      throw new Error(
        `Release catalog signingKeyId ${String(envelope.signingKeyId)} does not match the verifying trusted public key for ${entry.component}@${entry.version}`,
      )
    }
    catalogSigned = true
  }

  for (const artifact of entry.artifacts) {
    const file = join(root, artifact.name)
    if (!checksums.has(artifact.name)) {
      throw new Error(`Artifact ${artifact.name} is not listed in checksums.txt`)
    }
    assertFile(file)
    const stats = statSync(file)
    if (stats.size !== artifact.sizeBytes) {
      throw new Error(
        `Artifact size mismatch for ${artifact.name}: expected ${artifact.sizeBytes}, got ${stats.size}`,
      )
    }
    const actual = await sha256File(file)
    if (actual !== artifact.checksum) {
      throw new Error(`Artifact checksum mismatch for ${artifact.name}`)
    }
    const artifactPlatform = String(artifact.platform)
    if (artifactPlatform === 'windows') {
      // Replace any platform-mixup or non-PE payload even when metadata was
      // re-signed, because Windows updates execute the native PE binary.
      validateWindowsPeBytes(artifact.name, await readFile(file))
    } else if (entry.component === 'agent' && artifactPlatform === 'linux') {
      validateLinuxElfBytes(artifact.name, await readFile(file), String(artifact.architecture))
    }
  }
  assertFile(join(root, 'sbom.spdx.json'))
  const sbomText = await readFile(join(root, 'sbom.spdx.json'), 'utf8')
  let sbom: unknown
  try {
    sbom = JSON.parse(sbomText)
  } catch {
    throw new Error('SBOM must be an SPDX 2.3 document (invalid JSON)')
  }
  requireValue(
    sbom !== null &&
      typeof sbom === 'object' &&
      (sbom as { spdxVersion?: unknown }).spdxVersion === 'SPDX-2.3' &&
      (!('packages' in sbom) || Array.isArray((sbom as { packages?: unknown }).packages)),
    'SBOM must be an SPDX 2.3 document',
  )

  let legacyManifestSigned: boolean | undefined
  let official = false
  if (entry.component === 'agent') {
    const manifestPath = join(root, 'manifest.json')
    assertFile(manifestPath)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      version?: string
      releases?: LegacyAgentReleaseEntry[]
      signature?: string
      signingKey?: string
    }
    requireValue(
      Array.isArray(manifest.releases) && manifest.releases.length > 0,
      'Agent manifest has no releases',
    )
    if (manifest.version !== undefined) {
      requireValue(
        manifest.version === entry.version,
        'Agent manifest version does not match catalog entry',
      )
    }
    const manifestTargets = new Map<
      string,
      LegacyAgentReleaseEntry & { platform: 'linux' | 'windows'; normalizedChecksum: string }
    >()
    for (const release of manifest.releases) {
      requireValue(
        typeof release.version === 'string' && isSemVer(release.version),
        `Agent manifest has an invalid release version: ${String(release.version)}`,
      )
      requireValue(
        release.version === entry.version,
        'Agent manifest version does not match catalog',
      )
      // Legacy entries predating Windows support omit platform and default to linux.
      const platform = release.platform ?? 'linux'
      requireValue(
        isReleasePlatform(platform),
        `Agent manifest entry for ${release.artifactFile} has unsupported platform ${String(release.platform)}`,
      )
      requireValue(
        isReleaseArchitecture(release.arch),
        `Agent manifest entry for ${release.artifactFile} has unsupported architecture ${String(release.arch)}`,
      )
      requireValue(
        isSupportedReleaseTarget('agent', platform, release.arch),
        `Agent manifest entry for ${release.artifactFile} targets unsupported ${platform}/${release.arch}`,
      )
      requireValue(
        typeof release.artifactFile === 'string' && safeArtifactFile(release.artifactFile),
        `Agent manifest entry has unsafe artifact filename: ${String(release.artifactFile)}`,
      )
      if (platform === 'windows') {
        requireValue(
          /\.exe$/i.test(release.artifactFile),
          `Agent manifest Windows artifact ${release.artifactFile} must end with .exe`,
        )
      } else {
        requireValue(
          !/\.exe$/i.test(release.artifactFile),
          `Agent manifest Linux artifact ${release.artifactFile} must not use the Windows .exe suffix`,
        )
      }
      requireValue(
        typeof release.checksum === 'string' && /^[a-f0-9]{64}$/i.test(release.checksum),
        `Agent manifest entry for ${release.artifactFile} has an invalid checksum`,
      )
      const notesValue = release.notes
      if (notesValue !== undefined && notesValue !== null) {
        requireValue(
          typeof notesValue === 'string',
          `Agent manifest entry for ${release.artifactFile} has invalid notes`,
        )
        requireValue(
          notesValue.length <= MAX_RELEASE_NOTES_LENGTH,
          `Agent manifest notes for ${release.artifactFile} (${notesValue.length} characters) exceed the server limit of ${MAX_RELEASE_NOTES_LENGTH} characters`,
        )
      }
      const targetKey = releaseTargetKey(platform, release.arch)
      requireValue(
        !manifestTargets.has(targetKey),
        `Agent manifest has duplicate release identity ${release.version}:${platform}:${release.arch}`,
      )
      const file = join(root, release.artifactFile)
      assertFile(file)
      const stats = statSync(file)
      requireValue(
        stats.size === release.sizeBytes,
        `Agent manifest size mismatch for ${release.artifactFile}`,
      )
      const checksum = await sha256File(file)
      requireValue(
        checksum === release.checksum.toLowerCase(),
        `Agent manifest checksum mismatch for ${release.artifactFile}`,
      )
      requireValue(release.protocolVersion === 1, 'Agent manifest protocolVersion must be 1')
      manifestTargets.set(targetKey, {
        ...release,
        platform,
        normalizedChecksum: checksum,
      })
    }
    requireValue(
      manifestTargets.size === entry.artifacts.length,
      'Agent manifest releases do not match release catalog artifacts',
    )
    for (const artifact of entry.artifacts) {
      const platform = String(artifact.platform)
      const targetKey = releaseTargetKey(platform, artifact.architecture)
      const manifestEntry = manifestTargets.get(targetKey)
      requireValue(
        manifestEntry,
        `Agent manifest is missing ${platform}/${artifact.architecture} release for ${artifact.name}`,
      )
      requireValue(
        manifestEntry.artifactFile === artifact.name,
        `Agent manifest artifactFile mismatch for ${platform}/${artifact.architecture}: ${manifestEntry.artifactFile} != ${artifact.name}`,
      )
      requireValue(
        manifestEntry.sizeBytes === artifact.sizeBytes,
        `Agent manifest size mismatch with catalog for ${artifact.name}`,
      )
      requireValue(
        manifestEntry.normalizedChecksum.toLowerCase() === artifact.checksum.toLowerCase(),
        `Agent manifest checksum mismatch with catalog for ${artifact.name}`,
      )
    }
    if (!manifest.signature) {
      if (!options.allowUnsigned) {
        throw new Error(
          `Agent release ${entry.version} has an unsigned legacy manifest. Official releases require a signature.`,
        )
      }
      legacyManifestSigned = false
    } else {
      if (!options.publicKey) {
        throw new Error('Cannot verify signed agent manifest: no trusted public key configured')
      }
      // Historical signature bytes: Ed25519 over the exact UTF-8 bytes of
      // JSON.stringify(manifest.releases), preserving property order from JSON.parse.
      const valid = verifyPayloadSignature(manifest.releases, manifest.signature, options.publicKey)
      if (!valid) {
        throw new Error(
          `Legacy agent manifest signature verification failed for ${entry.version}; unexpected signing identity or modified artifact metadata`,
        )
      }
      legacyManifestSigned = true
    }
    const file = join(root, 'release-catalog.json')
    const parsed = JSON.parse(await readFile(file, 'utf8')) as {
      payload?: { releases?: Array<{ notes?: string | null }> }
    }
    const developmentNotesPrefix = 'Development build (not an official release).'
    official = !parsed.payload?.releases?.some(
      (item) => typeof item.notes === 'string' && item.notes.startsWith(developmentNotesPrefix),
    )
  } else {
    const manifestPath = join(root, 'server-manifest.json')
    assertFile(manifestPath)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      component?: string
      version?: string
      official?: boolean
    }
    requireValue(manifest.component === 'server', 'server-manifest.json component mismatch')
    requireValue(manifest.version === entry.version, 'server-manifest.json version mismatch')
    official = manifest.official === true
  }

  if (options.requireOfficialFiles && (!catalogSigned || !official)) {
    throw new Error(
      !catalogSigned
        ? 'Official release verification requires a signed release catalog'
        : `Official release verification failed for ${entry.component}@${entry.version}: build is marked development/non-official`,
    )
  }

  return {
    directory: root,
    component: entry.component,
    version: entry.version,
    channel: entry.channel,
    files: checksums.size,
    catalogSigned,
    legacyManifestSigned,
    official,
    platforms: [...entry.platforms],
  }
}

export function releaseDirectoriesFromPath(path: string): string[] {
  const resolved = resolve(path)
  if (existsSync(join(resolved, 'checksums.txt'))) return [resolved]
  const directories: string[] = []
  for (const component of ['server', 'agent']) {
    const componentDir = join(resolved, component)
    if (!existsSync(componentDir)) continue
    for (const version of readdirSync(componentDir).sort()) {
      const candidate = join(componentDir, version)
      if (existsSync(join(candidate, 'checksums.txt'))) directories.push(candidate)
    }
  }
  return directories
}

export async function verifyReleaseSet(
  path: string,
  options: VerifyOptions,
): Promise<VerifiedRelease[]> {
  const directories = releaseDirectoriesFromPath(path)
  if (directories.length === 0) {
    throw new Error(`No release directories with checksums.txt found under ${resolve(path)}`)
  }
  const results: VerifiedRelease[] = []
  for (const directory of directories) {
    results.push(await verifyReleaseDirectory(directory, options))
  }
  return results
}

export function releaseRelativeName(directory: string): string {
  return relative(process.cwd(), directory)
}
