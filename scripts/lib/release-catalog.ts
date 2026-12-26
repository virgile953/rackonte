import { createHash } from 'node:crypto'
import { OFFICIAL_DISTRIBUTION, releaseAssetUrl } from '../../packages/shared/src/distribution.ts'
import type {
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
  ReleaseCatalogPayload,
} from '../../packages/shared/src/releases.ts'
import {
  isReleaseArchitecture,
  isReleasePlatform,
  isSupportedReleaseTarget,
  publicKeyFromPrivate,
  releaseTargetKey,
  signingKeyIdFor,
  signPayload,
  verifyPayloadSignature,
} from './release.ts'
import { compareSemVer } from './release-prepare.ts'

export const MAX_CATALOG_ENTRIES = 2000

export function canonicalEntryKey(
  entry: Pick<ReleaseCatalogEntry, 'component' | 'version'>,
): string {
  return `${entry.component}@${entry.version}`
}

export function artifactFingerprint(entry: ReleaseCatalogEntry): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        entry.artifacts
          .map((artifact) => ({
            platform: artifact.platform,
            architecture: artifact.architecture,
            checksum: artifact.checksum,
            sizeBytes: artifact.sizeBytes,
          }))
          .sort((a, b) =>
            `${a.platform}:${a.architecture}`.localeCompare(`${b.platform}:${b.architecture}`),
          ),
      ),
    )
    .digest('hex')
}

export function containerImagesForEntry(
  entry: Pick<ReleaseCatalogEntry, 'component' | 'version' | 'channel' | 'architectures'>,
  image: string,
  digest: string,
): ReleaseCatalogEntry['containerImages'] {
  if (entry.component !== 'server') return undefined
  const normalized = digest.startsWith('sha256:') ? digest : `sha256:${digest}`
  if (!/^sha256:[a-f0-9]{64}$/.test(normalized)) {
    throw new Error('Container image digest must be a lowercase sha256 digest')
  }
  const majorMinor = entry.version.split('.').slice(0, 2).join('.')
  const tags =
    entry.channel === 'stable'
      ? [entry.version, majorMinor, 'latest']
      : [entry.version, entry.channel]
  const imageName = image.replace(/^ghcr\.io\//, '')
  if (!/^[a-z0-9][a-z0-9._/-]*$/.test(imageName) || imageName.includes('..')) {
    throw new Error(`Invalid container image name: ${image}`)
  }
  return tags.map((tag) => ({
    registry: 'ghcr.io',
    image: imageName,
    tag,
    digest: normalized,
    architectures: entry.architectures,
    platform: 'linux' as const,
  }))
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export function validateCatalogConsistency(envelope: ReleaseCatalogEnvelope): string[] {
  const errors: string[] = []
  if (envelope.schemaVersion !== 1 || envelope.payload.schemaVersion !== 1) {
    errors.push('Unsupported release catalog schema version')
  }
  const seen = new Set<string>()
  for (const entry of envelope.payload.releases) {
    const key = canonicalEntryKey(entry)
    if (seen.has(key)) errors.push(`Duplicate catalog entry: ${key}`)
    seen.add(key)
    if (entry.channel === 'stable' && entry.version.includes('-')) {
      errors.push(`Prerelease ${key} cannot use the stable channel`)
    }
    if (entry.channel === 'beta' && !entry.version.includes('-')) {
      errors.push(`Stable version ${key} cannot use the beta channel`)
    }
    const protocolRange = (entry as { protocolRange?: unknown }).protocolRange
    if (entry.component === 'agent') {
      if (protocolRange === null || protocolRange === undefined) {
        errors.push(`${key} agent release must include a protocolRange`)
      }
    }
    if (protocolRange !== null && protocolRange !== undefined) {
      if (typeof protocolRange !== 'object' || Array.isArray(protocolRange)) {
        errors.push(`${key} has an invalid protocolRange`)
      } else {
        const { minimum, maximum } = protocolRange as { minimum?: unknown; maximum?: unknown }
        if (
          typeof minimum !== 'number' ||
          !Number.isInteger(minimum) ||
          minimum < 1 ||
          typeof maximum !== 'number' ||
          !Number.isInteger(maximum) ||
          maximum < minimum
        ) {
          errors.push(
            `${key} has an invalid protocolRange (minimum ${String(minimum)}, maximum ${String(maximum)})`,
          )
        }
      }
    }
    if (!Array.isArray(entry.platforms) || !entry.platforms.length) {
      errors.push(`${key} has no platforms`)
    }
    if (!Array.isArray(entry.architectures) || !entry.architectures.length) {
      errors.push(`${key} has no architectures`)
    }
    const platforms = Array.isArray(entry.platforms) ? entry.platforms : []
    const architectures = Array.isArray(entry.architectures) ? entry.architectures : []
    const declaredPlatforms = new Set<string>()
    for (const platform of platforms) {
      if (declaredPlatforms.has(platform)) {
        errors.push(`${key} lists duplicate platform ${platform}`)
      }
      declaredPlatforms.add(platform)
      if (!isReleasePlatform(platform)) {
        errors.push(`${key} has unsupported platform ${String(platform)}`)
      } else if (entry.component !== 'agent' && platform !== 'linux') {
        errors.push(`${key} server artifacts must target linux only`)
      }
    }
    const declaredArchitectures = new Set<string>()
    for (const architecture of architectures) {
      if (declaredArchitectures.has(architecture)) {
        errors.push(`${key} lists duplicate architecture ${architecture}`)
      }
      declaredArchitectures.add(architecture)
      if (!isReleaseArchitecture(architecture)) {
        errors.push(`${key} has unsupported architecture ${architecture}`)
      }
    }
    if (!Array.isArray(entry.artifacts) || entry.artifacts.length === 0) {
      errors.push(`${key} has no artifacts`)
    }
    const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts : []
    const targets = new Set<string>()
    const names = new Set<string>()
    for (const artifact of artifacts) {
      const platform = String((artifact as { platform?: unknown }).platform ?? '')
      const architecture = String((artifact as { architecture?: unknown }).architecture ?? '')
      if (
        !isSupportedReleaseTarget(entry.component, platform, architecture) ||
        (entry.component !== 'agent' && platform !== 'linux')
      ) {
        errors.push(
          `${key} artifact ${artifact.name} has unsupported platform/architecture ${platform}/${architecture}`,
        )
      }
      if (!declaredPlatforms.has(platform)) {
        errors.push(`${key} artifact ${artifact.name} platform ${platform} is not listed`)
      }
      if (!declaredArchitectures.has(architecture)) {
        errors.push(`${key} artifact ${artifact.name} architecture ${architecture} is not listed`)
      }
      const targetKey = releaseTargetKey(platform, architecture)
      if (targets.has(targetKey)) {
        errors.push(`${key} has duplicate artifact target ${platform}/${architecture}`)
      }
      targets.add(targetKey)
      if (names.has(artifact.name)) {
        errors.push(`${key} has duplicate artifact name ${artifact.name}`)
      }
      names.add(artifact.name)
      if (typeof artifact.name !== 'string' || !artifact.name) {
        errors.push(`${key} has an artifact with no name`)
      } else if (
        artifact.name.includes('/') ||
        artifact.name.includes('\\') ||
        artifact.name.includes('..')
      ) {
        errors.push(`${key} has an unsafe artifact filename ${artifact.name}`)
      } else if (platform === 'windows' && !/\.exe$/i.test(artifact.name)) {
        errors.push(`${key} Windows artifact ${artifact.name} must end with .exe`)
      } else if (platform === 'linux' && /\.exe$/i.test(artifact.name)) {
        errors.push(`${key} Linux artifact ${artifact.name} must not use the Windows .exe suffix`)
      }
      if (!/^[a-f0-9]{64}$/.test(artifact.checksum)) {
        errors.push(`${key} artifact ${artifact.name} has invalid checksum`)
      }
      if (
        !Number.isInteger(artifact.sizeBytes) ||
        artifact.sizeBytes <= 0 ||
        artifact.sizeBytes > 512 * 1024 * 1024
      ) {
        errors.push(`${key} artifact ${artifact.name} has invalid size`)
      }
    }
    // Sparse coverage is allowed (for example linux/amd64 + windows/amd64
    // without windows/arm64), but every declared platform and architecture
    // must be backed by at least one artifact.
    for (const platform of declaredPlatforms) {
      if (!artifacts.some((artifact) => String(artifact.platform) === platform)) {
        errors.push(`${key} lists platform ${platform} without an artifact`)
      }
    }
    for (const architecture of declaredArchitectures) {
      if (!artifacts.some((artifact) => String(artifact.architecture) === architecture)) {
        errors.push(`${key} lists architecture ${architecture} without an artifact`)
      }
    }
    const hasRevokedAt = entry.revokedAt !== undefined
    const hasReason = entry.revocationReason !== undefined
    if (hasRevokedAt !== hasReason) {
      errors.push(`${key} must include both revokedAt and revocationReason when revoked`)
    }
    if (
      hasRevokedAt &&
      (typeof entry.revokedAt !== 'number' ||
        !Number.isFinite(entry.revokedAt) ||
        entry.revokedAt < 0)
    ) {
      errors.push(`${key} has an invalid revokedAt timestamp`)
    }
    if (
      hasReason &&
      (typeof entry.revocationReason !== 'string' ||
        !entry.revocationReason.trim() ||
        entry.revocationReason.length > 500)
    ) {
      errors.push(`${key} has an invalid revocationReason`)
    }
  }
  if (envelope.payload.releases.length > MAX_CATALOG_ENTRIES) {
    errors.push(
      `Catalog exceeds maximum ${MAX_CATALOG_ENTRIES} entries; archive old releases first`,
    )
  }
  if (
    envelope.payload.generation !== undefined &&
    (!Number.isInteger(envelope.payload.generation) || envelope.payload.generation < 1)
  ) {
    errors.push('Catalog generation must be a positive integer')
  }
  return errors
}

export function verifyCatalogEnvelopeWithKeys(
  envelope: ReleaseCatalogEnvelope,
  publicKeys: string[],
): boolean {
  const keys = publicKeys.filter(Boolean)
  if (keys.length === 0) return false
  return keys.some((key) => {
    if (envelope.signingKeyId && signingKeyIdFor(key) !== envelope.signingKeyId) return false
    return verifyPayloadSignature(envelope.payload, envelope.signature, key)
  })
}

export interface MergeCatalogOptions {
  existing?: ReleaseCatalogEnvelope | null
  entries: ReleaseCatalogEntry[]
  signingKey: string
  generatedAt?: number
  distribution?: string
  allowOlderVersion?: boolean
  allowRestoreLowerGeneration?: boolean
  artifactBaseUrl?: string
  containerImages?: ReleaseCatalogEntry['containerImages']
  signingKeyId?: string
}

export function mergeReleaseCatalog(options: MergeCatalogOptions): ReleaseCatalogEnvelope {
  const existing = options.existing ?? null
  if (existing) {
    const errors = validateCatalogConsistency(existing)
    if (errors.length) throw new Error(`Existing catalog is invalid:\n  - ${errors.join('\n  - ')}`)
  }
  const releases = new Map<string, ReleaseCatalogEntry>()
  for (const entry of existing?.payload.releases ?? []) {
    releases.set(canonicalEntryKey(entry), structuredClone(entry))
  }
  const normalizedAdditions = options.entries.map((raw) => {
    const addition = structuredClone(raw)
    const artifacts = addition.artifacts.map((artifact) => ({
      ...artifact,
      url:
        artifact.url ??
        (options.artifactBaseUrl
          ? `${options.artifactBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(artifact.name)}`
          : releaseAssetUrl(
              addition.component,
              addition.version,
              artifact.name,
              OFFICIAL_DISTRIBUTION,
            )),
    }))
    return {
      ...addition,
      artifacts,
      signingKeyId:
        addition.signingKeyId ?? signingKeyIdFor(publicKeyFromPrivate(options.signingKey)),
      containerImages:
        addition.containerImages ??
        (addition.component === 'server' ? options.containerImages : undefined),
    }
  })
  for (const addition of normalizedAdditions) {
    const key = canonicalEntryKey(addition)
    const previous = releases.get(key)
    if (!previous) continue
    if (previous.revokedAt && !addition.revokedAt) {
      throw new Error(`Refusing to silently un-revoke ${key}`)
    }
    if (stableStringify(previous) !== stableStringify(addition)) {
      throw new Error(
        `Refusing to replace immutable release ${key} with different artifacts, container image metadata or release metadata. Publish a new version or withdraw the release explicitly.`,
      )
    }
  }
  for (const addition of normalizedAdditions) {
    const key = canonicalEntryKey(addition)
    const previous = releases.get(key)
    if (previous) {
      // Exact duplicate is an idempotent publication retry; keep the existing entry unchanged.
      continue
    }
    const sameComponent = [...releases.values()]
      .filter((entry) => entry.component === addition.component)
      .sort((a, b) => compareSemVer(a.version, b.version))
    const newest = sameComponent.at(-1)
    if (
      newest &&
      compareSemVer(addition.version, newest.version) < 0 &&
      !options.allowOlderVersion
    ) {
      throw new Error(
        `Refusing version regression for ${addition.component}: ${addition.version} is older than catalog version ${newest.version}. Use --allow-older-version for a deliberate backfill.`,
      )
    }
    releases.set(key, addition)
  }
  const sorted = [...releases.values()].sort((a, b) => {
    const component = a.component.localeCompare(b.component)
    return component !== 0 ? component : compareSemVer(a.version, b.version)
  })
  const previousGeneration = existing?.payload.generation ?? 0
  if (previousGeneration < 1 && existing && existing.payload.releases.length > 0) {
    // Legacy schema-1 catalogs without generations are treated as generation 1 on first upgrade.
  }
  const generation = Math.max(previousGeneration, existing ? 1 : 0) + 1
  if (
    existing &&
    existing.payload.generation !== undefined &&
    generation < existing.payload.generation &&
    !options.allowRestoreLowerGeneration
  ) {
    throw new Error('Refusing to publish a lower catalog generation')
  }
  const payload: ReleaseCatalogPayload = {
    schemaVersion: 1,
    generatedAt: options.generatedAt ?? Date.now(),
    releases: sorted,
    generation,
    distribution:
      options.distribution ?? existing?.payload.distribution ?? OFFICIAL_DISTRIBUTION.identity,
    previousGenerationSha256: existing
      ? createHash('sha256').update(JSON.stringify(existing.payload)).digest('hex')
      : undefined,
  }
  const envelope: ReleaseCatalogEnvelope = {
    schemaVersion: 1,
    payload,
    signature: signPayload(payload, options.signingKey),
    signingKeyId: options.signingKeyId ?? signingKeyIdFor(publicKeyFromPrivate(options.signingKey)),
  }
  const errors = validateCatalogConsistency(envelope)
  if (errors.length) throw new Error(`Merged catalog is invalid:\n  - ${errors.join('\n  - ')}`)
  return envelope
}

export function revokeCatalogEntry(
  existing: ReleaseCatalogEnvelope,
  component: 'server' | 'agent',
  version: string,
  reason: string,
  signingKey: string,
  now = Date.now(),
): ReleaseCatalogEnvelope {
  const key = `${component}@${version}`
  const entry = existing.payload.releases.find((candidate) => canonicalEntryKey(candidate) === key)
  if (!entry) throw new Error(`Catalog entry not found: ${key}`)
  return mergeReleaseCatalog({
    existing,
    entries: [{ ...entry, revokedAt: entry.revokedAt ?? now, revocationReason: reason }],
    signingKey,
    generatedAt: now,
  })
}
