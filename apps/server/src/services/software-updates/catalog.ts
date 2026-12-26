import { verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type {
  ReleaseArchitecture,
  ReleaseCatalogArtifact,
  ReleaseCatalogEntry,
  ReleaseCatalogEnvelope,
  ReleaseCatalogPayload,
  ReleasePlatform,
} from '@monitoring/shared/releases.ts'
import { RELEASE_CATALOG_SCHEMA_VERSION } from '@monitoring/shared/releases.ts'
import {
  channelForVersion,
  isSemVer,
  normalizeReleaseChannel,
  parseSemVer,
  type ReleaseChannel,
} from '@monitoring/shared/semver.ts'
import { SoftwareUpdateError } from './errors.ts'

const MAX_NOTES_LENGTH = 32_000
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validateArtifact(raw: unknown, component: 'server' | 'agent'): ReleaseCatalogArtifact {
  if (!isRecord(raw)) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      'Release artifact metadata must be an object',
      422,
    )
  }
  const name = raw.name
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > 255 ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..')
  ) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      'Release artifact name must be a safe base filename without traversal',
      422,
    )
  }
  if (raw.platform !== 'linux' && raw.platform !== 'windows') {
    throw new SoftwareUpdateError(
      'unsupported_platform',
      `Release artifact ${name} targets unsupported platform "${String(raw.platform)}"`,
      422,
    )
  }
  if (component === 'server' && raw.platform !== 'linux') {
    throw new SoftwareUpdateError(
      'unsupported_platform',
      `Server release artifact ${name} must target linux, not "${String(raw.platform)}"`,
      422,
    )
  }
  if (raw.architecture !== 'amd64' && raw.architecture !== 'arm64') {
    throw new SoftwareUpdateError(
      'unsupported_architecture',
      `Release artifact ${name} targets unsupported architecture "${String(raw.architecture)}"`,
      422,
    )
  }
  if (raw.platform === 'windows' && raw.architecture !== 'amd64') {
    throw new SoftwareUpdateError(
      'unsupported_architecture',
      `Windows release artifact ${name} must target amd64, not "${String(raw.architecture)}"`,
      422,
    )
  }
  if (raw.platform === 'windows' && !/\.exe$/i.test(name)) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Windows release artifact ${name} must end with .exe`,
      422,
    )
  }
  if (raw.platform === 'linux' && /\.exe$/i.test(name)) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Linux release artifact ${name} must not use the Windows .exe suffix`,
      422,
    )
  }
  if (typeof raw.checksum !== 'string' || !CHECKSUM_PATTERN.test(raw.checksum)) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release artifact ${name} has an invalid SHA-256 checksum`,
      422,
    )
  }
  if (
    typeof raw.sizeBytes !== 'number' ||
    !Number.isSafeInteger(raw.sizeBytes) ||
    raw.sizeBytes <= 0 ||
    raw.sizeBytes > 512 * 1024 * 1024
  ) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release artifact ${name} has an invalid size`,
      422,
    )
  }
  if (raw.url !== undefined) {
    if (typeof raw.url !== 'string' || raw.url.length > 2048) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release artifact ${name} has an invalid URL`,
        422,
      )
    }
    let url: URL
    try {
      url = new URL(raw.url, 'https://release.invalid/')
    } catch {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release artifact ${name} has an invalid URL`,
        422,
      )
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release artifact ${name} URL must use http(s)`,
        422,
      )
    }
    if (url.username || url.password) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release artifact ${name} URL must not embed credentials`,
        422,
      )
    }
  }
  if (
    raw.artifactFile !== undefined &&
    (typeof raw.artifactFile !== 'string' ||
      !raw.artifactFile ||
      raw.artifactFile.includes('/') ||
      raw.artifactFile.includes('\\') ||
      raw.artifactFile.includes('..'))
  ) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release artifact ${name} has an invalid local filename`,
      422,
    )
  }
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `${name}`,
    name,
    platform: raw.platform as ReleasePlatform,
    architecture: raw.architecture,
    checksum: raw.checksum,
    sizeBytes: raw.sizeBytes,
    ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
    ...(typeof raw.artifactFile === 'string' ? { artifactFile: raw.artifactFile } : {}),
  }
}

function validateEntry(raw: unknown): ReleaseCatalogEntry {
  if (!isRecord(raw)) {
    throw new SoftwareUpdateError('invalid_catalog', 'Release catalog entry must be an object', 422)
  }
  if (raw.component !== 'server' && raw.component !== 'agent') {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Unknown release component "${String(raw.component)}"`,
      422,
    )
  }
  if (
    typeof raw.version !== 'string' ||
    raw.version.length > 64 ||
    !isSemVer(raw.version) ||
    raw.version.startsWith('v')
  ) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release ${raw.component} has an invalid semantic version "${String(raw.version)}"`,
      422,
    )
  }
  let channel: ReleaseChannel
  try {
    const declared =
      raw.channel === undefined
        ? channelForVersion(raw.version)
        : normalizeReleaseChannel(raw.channel)
    channel = declared
  } catch (error) {
    throw new SoftwareUpdateError(
      'invalid_channel',
      error instanceof Error ? error.message : 'Invalid release channel',
      422,
    )
  }
  if (parseSemVer(raw.version).prerelease.length > 0 && channel === 'stable') {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Prerelease ${raw.version} cannot be classified on the stable channel`,
      422,
    )
  }
  if (!Array.isArray(raw.architectures) || raw.architectures.length === 0) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release ${raw.version} has no architectures`,
      422,
    )
  }
  const architectures = raw.architectures.map((arch) => {
    if (arch !== 'amd64' && arch !== 'arm64') {
      throw new SoftwareUpdateError(
        'unsupported_architecture',
        `Release ${raw.version} includes unsupported architecture "${String(arch)}"`,
        422,
      )
    }
    return arch
  })
  if (!Array.isArray(raw.platforms) || raw.platforms.length === 0) {
    throw new SoftwareUpdateError(
      'unsupported_platform',
      `Release ${raw.version} has unsupported platforms`,
      422,
    )
  }
  const platforms: ReleasePlatform[] = []
  for (const platform of raw.platforms) {
    if (platform !== 'linux' && platform !== 'windows') {
      throw new SoftwareUpdateError(
        'unsupported_platform',
        `Release ${raw.version} includes unsupported platform "${String(platform)}"`,
        422,
      )
    }
    if (raw.component === 'server' && platform !== 'linux') {
      throw new SoftwareUpdateError(
        'unsupported_platform',
        `Server release ${raw.version} must target linux only`,
        422,
      )
    }
    if (!platforms.includes(platform)) platforms.push(platform)
  }
  if (!Array.isArray(raw.artifacts) || raw.artifacts.length === 0) {
    throw new SoftwareUpdateError(
      'incomplete_release',
      `Release ${raw.version} has no artifacts`,
      422,
    )
  }
  const artifacts = raw.artifacts.map((artifact) =>
    validateArtifact(artifact, raw.component as 'server' | 'agent'),
  )
  const artifactCoordinates = new Set<string>()
  for (const artifact of artifacts) {
    if (!platforms.includes(artifact.platform)) {
      throw new SoftwareUpdateError(
        'incomplete_release',
        `Release ${raw.version} artifact ${artifact.name} targets unlisted platform ${artifact.platform}`,
        422,
      )
    }
    if (!architectures.includes(artifact.architecture)) {
      throw new SoftwareUpdateError(
        'incomplete_release',
        `Release ${raw.version} artifact ${artifact.name} targets unlisted architecture ${artifact.architecture}`,
        422,
      )
    }
    const coordinate = `${artifact.platform}:${artifact.architecture}`
    if (artifactCoordinates.has(coordinate)) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release ${raw.version} has duplicate artifact for ${artifact.platform}/${artifact.architecture}`,
        422,
      )
    }
    artifactCoordinates.add(coordinate)
  }
  for (const architecture of architectures) {
    if (!artifacts.some((artifact) => artifact.architecture === architecture)) {
      throw new SoftwareUpdateError(
        'incomplete_release',
        `Release ${raw.version} lists architecture ${architecture} without an artifact`,
        422,
      )
    }
  }
  for (const platform of platforms) {
    if (!artifacts.some((artifact) => artifact.platform === platform)) {
      throw new SoftwareUpdateError(
        'incomplete_release',
        `Release ${raw.version} lists platform ${platform} without an artifact`,
        422,
      )
    }
  }
  const notes = raw.notes
  if (
    notes !== null &&
    notes !== undefined &&
    (typeof notes !== 'string' || notes.length > MAX_NOTES_LENGTH)
  ) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release ${raw.version} has invalid release notes`,
      422,
    )
  }
  const textField = (key: string, max = 8000): string | null => {
    const value = raw[key]
    if (value === null || value === undefined) return null
    if (typeof value !== 'string' || value.length > max) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release ${raw.version} has invalid ${key}`,
        422,
      )
    }
    return value
  }
  const minimumServerVersion = raw.minimumServerVersion
  if (
    minimumServerVersion !== null &&
    minimumServerVersion !== undefined &&
    (typeof minimumServerVersion !== 'string' || !isSemVer(minimumServerVersion))
  ) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release ${raw.version} has invalid minimumServerVersion`,
      422,
    )
  }
  if (
    raw.component === 'agent' &&
    (raw.protocolRange === null || raw.protocolRange === undefined)
  ) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Agent release ${raw.version} is missing protocolRange metadata`,
      422,
    )
  }
  let protocolRange: ReleaseCatalogEntry['protocolRange'] = null
  if (raw.protocolRange !== null && raw.protocolRange !== undefined) {
    if (
      !isRecord(raw.protocolRange) ||
      typeof raw.protocolRange.minimum !== 'number' ||
      typeof raw.protocolRange.maximum !== 'number' ||
      !Number.isInteger(raw.protocolRange.minimum) ||
      !Number.isInteger(raw.protocolRange.maximum) ||
      raw.protocolRange.minimum < 1 ||
      raw.protocolRange.maximum < raw.protocolRange.minimum
    ) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release ${raw.version} has invalid protocolRange`,
        422,
      )
    }
    protocolRange = { minimum: raw.protocolRange.minimum, maximum: raw.protocolRange.maximum }
  }
  if (typeof raw.releaseId !== 'string' || !raw.releaseId || raw.releaseId.length > 200) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release ${raw.version} has an invalid releaseId`,
      422,
    )
  }
  if (
    typeof raw.publishedAt !== 'number' ||
    !Number.isFinite(raw.publishedAt) ||
    raw.publishedAt < 0
  ) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release ${raw.version} has an invalid publishedAt`,
      422,
    )
  }
  if (typeof raw.sourceRevision !== 'string' || raw.sourceRevision.length > 128) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      `Release ${raw.version} has an invalid source revision`,
      422,
    )
  }
  const databaseMigration = textField('databaseMigration', 128)
  const upgradeNotes = textField('upgradeNotes', 16_000)
  const rollbackNotes = textField('rollbackNotes', 16_000)
  let revokedAt: number | null | undefined
  if (raw.revokedAt !== undefined && raw.revokedAt !== null) {
    if (typeof raw.revokedAt !== 'number' || !Number.isFinite(raw.revokedAt) || raw.revokedAt < 0) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release ${raw.version} has invalid revokedAt`,
        422,
      )
    }
    revokedAt = raw.revokedAt
  } else if (raw.revokedAt === null) {
    revokedAt = null
  }
  const revocationReason =
    typeof raw.revocationReason === 'string'
      ? raw.revocationReason.slice(0, 1000)
      : raw.revocationReason === null || raw.revocationReason === undefined
        ? null
        : (() => {
            throw new SoftwareUpdateError(
              'invalid_catalog',
              `Release ${raw.version} has invalid revocationReason`,
              422,
            )
          })()
  let containerImages: ReleaseCatalogEntry['containerImages']
  if (raw.containerImages !== undefined) {
    if (!Array.isArray(raw.containerImages) || raw.containerImages.length > 64) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release ${raw.version} has invalid containerImages`,
        422,
      )
    }
    containerImages = raw.containerImages.map((image) => {
      if (
        !isRecord(image) ||
        typeof image.registry !== 'string' ||
        typeof image.image !== 'string' ||
        typeof image.tag !== 'string' ||
        typeof image.digest !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(image.digest) ||
        image.platform !== 'linux' ||
        !Array.isArray(image.architectures) ||
        image.architectures.length === 0 ||
        image.architectures.some((arch) => arch !== 'amd64' && arch !== 'arm64') ||
        image.registry.includes('/') ||
        image.image.includes('..') ||
        image.tag.length > 128
      ) {
        throw new SoftwareUpdateError(
          'invalid_catalog',
          `Release ${raw.version} has invalid container image metadata`,
          422,
        )
      }
      return {
        registry: image.registry,
        image: image.image,
        tag: image.tag,
        digest: image.digest,
        architectures: image.architectures as Array<'amd64' | 'arm64'>,
        platform: 'linux' as const,
      }
    })
  }
  return {
    component: raw.component,
    version: raw.version,
    channel,
    releaseId: raw.releaseId,
    publishedAt: raw.publishedAt,
    sourceRevision: raw.sourceRevision,
    notes: (notes as string | null | undefined) ?? null,
    platforms,
    architectures: [...new Set(architectures)] as ReleaseArchitecture[],
    artifacts,
    minimumServerVersion: (minimumServerVersion as string | null | undefined) ?? null,
    protocolRange,
    databaseMigration,
    upgradeNotes,
    rollbackNotes,
    ...(typeof raw.signingKeyId === 'string' ? { signingKeyId: raw.signingKeyId } : {}),
    ...(containerImages ? { containerImages } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    ...(revocationReason !== undefined ? { revocationReason } : {}),
  }
}

export function validateCatalogPayload(raw: unknown): ReleaseCatalogPayload {
  if (!isRecord(raw)) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      'Release catalog payload must be an object',
      422,
    )
  }
  if (raw.schemaVersion !== RELEASE_CATALOG_SCHEMA_VERSION) {
    throw new SoftwareUpdateError(
      'unsupported_catalog_schema',
      `Unsupported release catalog schema version ${String(raw.schemaVersion)}; supported version is ${RELEASE_CATALOG_SCHEMA_VERSION}`,
      422,
    )
  }
  if (typeof raw.generatedAt !== 'number' || !Number.isFinite(raw.generatedAt)) {
    throw new SoftwareUpdateError('invalid_catalog', 'Release catalog generatedAt is invalid', 422)
  }
  if (!Array.isArray(raw.releases) || raw.releases.length > 5000) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      'Release catalog releases must be a bounded array',
      422,
    )
  }
  const releases = raw.releases.map(validateEntry)
  const seen = new Set<string>()
  for (const release of releases) {
    const key = `${release.component}:${release.version}`
    if (seen.has(key)) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        `Release catalog contains duplicate ${key}`,
        422,
      )
    }
    seen.add(key)
  }
  let generation: number | undefined
  if (raw.generation !== undefined) {
    if (!Number.isInteger(raw.generation) || (raw.generation as number) < 1) {
      throw new SoftwareUpdateError(
        'invalid_catalog',
        'Release catalog generation must be a positive integer',
        422,
      )
    }
    generation = raw.generation as number
  }
  const distribution =
    raw.distribution === undefined
      ? undefined
      : typeof raw.distribution === 'string' && raw.distribution.length <= 120
        ? raw.distribution
        : (() => {
            throw new SoftwareUpdateError(
              'invalid_catalog',
              'Release catalog distribution is invalid',
              422,
            )
          })()
  const previousGenerationSha256 =
    raw.previousGenerationSha256 === undefined
      ? undefined
      : typeof raw.previousGenerationSha256 === 'string' &&
          /^[a-f0-9]{64}$/.test(raw.previousGenerationSha256)
        ? raw.previousGenerationSha256
        : (() => {
            throw new SoftwareUpdateError(
              'invalid_catalog',
              'Release catalog previousGenerationSha256 is invalid',
              422,
            )
          })()
  return {
    schemaVersion: raw.schemaVersion,
    generatedAt: raw.generatedAt,
    releases,
    ...(generation !== undefined ? { generation } : {}),
    ...(distribution ? { distribution } : {}),
    ...(previousGenerationSha256 ? { previousGenerationSha256 } : {}),
  }
}

export function verifyCatalogEnvelope(
  raw: unknown,
  publicKey: string | undefined,
): { envelope: ReleaseCatalogEnvelope; payload: ReleaseCatalogPayload } {
  if (!isRecord(raw)) {
    throw new SoftwareUpdateError(
      'invalid_catalog',
      'Release catalog response must be a JSON object',
      422,
    )
  }
  if (raw.schemaVersion !== RELEASE_CATALOG_SCHEMA_VERSION) {
    throw new SoftwareUpdateError(
      'unsupported_catalog_schema',
      `Unsupported signed catalog envelope schema version ${String(raw.schemaVersion)}`,
      422,
    )
  }
  if (typeof raw.signature !== 'string' || raw.signature.length === 0) {
    throw new SoftwareUpdateError(
      'unsigned_catalog',
      'Release catalog is unsigned. Configure a signed catalog from an independently verified release source.',
      422,
    )
  }
  if (!publicKey) {
    throw new SoftwareUpdateError(
      'verification_key_missing',
      'No trusted release catalog verification key is configured. Set RELEASE_CATALOG_PUBLIC_KEY (or AGENT_SIGNING_PUBLIC_KEY) to the operator-owned Ed25519 public key.',
      422,
    )
  }
  // Signature verification must use the exact payload JSON as signed, before
  // validation normalizes/reorders fields into canonical typed objects.
  const signedPayloadBytes = Buffer.from(JSON.stringify(raw.payload))
  const payload = validateCatalogPayload(raw.payload)
  let keyText = publicKey.trim()
  if (!keyText.includes('BEGIN PUBLIC KEY') && !keyText.includes('BEGIN ED25519')) {
    try {
      keyText = readFileSync(keyText, 'utf8')
    } catch (error) {
      throw new SoftwareUpdateError(
        'verification_key_invalid',
        `Trusted release catalog public key could not be read: ${String(error)}`,
        422,
      )
    }
  }
  const keyPems =
    keyText
      .replace(/\\n/g, '\n')
      .match(/-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----[\s\S]*?-----END [A-Z0-9 ]*PUBLIC KEY-----/g) ??
    []
  if (keyPems.length === 0) {
    throw new SoftwareUpdateError(
      'verification_key_invalid',
      'Trusted release catalog public key is not a valid public key PEM',
      422,
    )
  }
  const signatureBytes = Buffer.from(raw.signature, 'base64')
  let verified = false
  let lastError: unknown = null
  for (const keyPem of keyPems) {
    try {
      if (verify(null, signedPayloadBytes, keyPem, signatureBytes)) {
        verified = true
        break
      }
    } catch (error) {
      lastError = error
    }
  }
  if (!verified) {
    if (
      lastError &&
      !(lastError instanceof Error && /invalid|malformed|key/i.test(lastError.message))
    ) {
      throw new SoftwareUpdateError(
        'verification_key_invalid',
        `Trusted release catalog public key is invalid: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
        422,
      )
    }
    if (lastError && keyPems.length === 1) {
      throw new SoftwareUpdateError(
        'signature_invalid',
        `Release catalog signature could not be verified with the configured trusted key(s): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
        422,
      )
    }
    throw new SoftwareUpdateError(
      'signature_invalid',
      'Release catalog signature verification failed: unexpected signing identity or modified metadata',
      422,
    )
  }
  return {
    envelope: {
      schemaVersion: raw.schemaVersion,
      payload,
      signature: raw.signature,
      ...(typeof raw.signingKeyId === 'string' ? { signingKeyId: raw.signingKeyId } : {}),
    },
    payload,
  }
}

export function toCatalogPayload(
  entries: ReleaseCatalogEntry[],
  generatedAt = Date.now(),
): ReleaseCatalogPayload {
  return {
    schemaVersion: RELEASE_CATALOG_SCHEMA_VERSION,
    generatedAt,
    releases: entries,
  }
}

export function parseCatalogJson(value: string): ReleaseCatalogEntry {
  return validateEntry(JSON.parse(value))
}
