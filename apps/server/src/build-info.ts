import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PROTOCOL_VERSION } from '@monitoring/shared/constants.ts'
import { OFFICIAL_DISTRIBUTION } from '@monitoring/shared/distribution.ts'

export interface VersionManifest {
  schemaVersion: number
  server: string
  agent: string
  api: string
  agentProtocol: number
  databaseMigration: string
  releaseCatalogSchema: number
  releaseManifestSchema: number
}

const FALLBACK_VERSION: VersionManifest = {
  schemaVersion: 1,
  server: '0.3.6',
  agent: '0.8.0',
  api: 'v1',
  agentProtocol: 1,
  databaseMigration: '0016_telemetry_windows_metadata',
  releaseCatalogSchema: 1,
  releaseManifestSchema: 1,
}

let cached: VersionManifest | null = null

export function loadVersionManifest(): VersionManifest {
  if (cached) return cached
  const candidates = [
    process.env.MONITORING_VERSION_FILE,
    resolve(import.meta.dir, '../../../version.json'),
    resolve(process.cwd(), 'version.json'),
    resolve(import.meta.dir, '../version.json'),
  ].filter((value): value is string => Boolean(value))
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as Partial<VersionManifest>
      if (
        typeof parsed.server === 'string' &&
        typeof parsed.agent === 'string' &&
        typeof parsed.api === 'string' &&
        typeof parsed.databaseMigration === 'string'
      ) {
        cached = { ...FALLBACK_VERSION, ...parsed } as VersionManifest
        return cached
      }
    } catch {
      // Try the next candidate.
    }
  }
  cached = { ...FALLBACK_VERSION }
  return cached
}

interface ReleaseMetadata {
  schemaVersion: number
  component: 'server'
  version: string
  channel?: string
  commit?: string
  buildTimestamp?: string
  official?: boolean
  distribution?: string
  architecture?: string
  signingKeyId?: string
}

export interface OfficialDistributionConfig {
  identity: string
  catalogUrl: string
  keys: Array<{ keyId: string; publicKey: string; status?: string; algorithm?: string }>
}

interface OfficialDistributionFile {
  distribution?: {
    identity?: string
    catalogUrl?: string
  }
  keys?: Array<{ keyId?: string; publicKey?: string; status?: string; algorithm?: string }>
}

const releaseMetadataCache = new Map<string, ReleaseMetadata | null>()

function loadReleaseMetadata(
  env: Record<string, string | undefined> = process.env,
): ReleaseMetadata | null {
  const candidates = [
    env.MONITORING_RELEASE_FILE,
    resolve(import.meta.dir, '../../../RELEASE.json'),
    resolve(process.cwd(), 'RELEASE.json'),
    resolve(import.meta.dir, '../RELEASE.json'),
  ].filter((value): value is string => Boolean(value))
  for (const candidate of candidates) {
    if (releaseMetadataCache.has(candidate)) {
      const cached = releaseMetadataCache.get(candidate)
      if (cached) return cached
      continue
    }
    if (!existsSync(candidate)) {
      releaseMetadataCache.set(candidate, null)
      continue
    }
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as Partial<ReleaseMetadata>
      if (
        parsed.schemaVersion === 1 &&
        parsed.component === 'server' &&
        typeof parsed.version === 'string' &&
        parsed.version.length > 0
      ) {
        const metadata: ReleaseMetadata = {
          schemaVersion: 1,
          component: 'server',
          version: parsed.version,
          channel: typeof parsed.channel === 'string' ? parsed.channel : undefined,
          commit: typeof parsed.commit === 'string' ? parsed.commit : undefined,
          buildTimestamp:
            typeof parsed.buildTimestamp === 'string' ? parsed.buildTimestamp : undefined,
          official: parsed.official === true,
          distribution: typeof parsed.distribution === 'string' ? parsed.distribution : undefined,
          architecture: typeof parsed.architecture === 'string' ? parsed.architecture : undefined,
          signingKeyId: typeof parsed.signingKeyId === 'string' ? parsed.signingKeyId : undefined,
        }
        releaseMetadataCache.set(candidate, metadata)
        return metadata
      }
      releaseMetadataCache.set(candidate, null)
    } catch {
      releaseMetadataCache.set(candidate, null)
    }
  }
  return null
}

export function loadReleaseMetadataForDistribution(
  env: Record<string, string | undefined> = process.env,
): ReleaseMetadata | null {
  return loadReleaseMetadata(env)
}

/**
 * Official distribution configuration is embedded into official server archives
 * during the release build. Development builds and forks never receive it
 * implicitly and therefore do not contact the official release service.
 */
export function loadOfficialDistributionConfig(
  env: Record<string, string | undefined> = process.env,
): OfficialDistributionConfig | null {
  const release = loadReleaseMetadata(env)
  if (!release?.official || release.distribution !== OFFICIAL_DISTRIBUTION.identity) return null
  const candidates = [
    env.MONITORING_OFFICIAL_DISTRIBUTION_FILE,
    resolve(import.meta.dir, '../../../official-distribution.json'),
    resolve(process.cwd(), 'official-distribution.json'),
    resolve(import.meta.dir, '../official-distribution.json'),
  ].filter((value): value is string => Boolean(value))
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as OfficialDistributionFile
      if (!parsed.distribution || parsed.distribution.identity !== OFFICIAL_DISTRIBUTION.identity)
        continue
      const keys = (parsed.keys ?? [])
        .filter(
          (entry) =>
            typeof entry.publicKey === 'string' &&
            typeof entry.keyId === 'string' &&
            (entry.status === undefined || entry.status === 'active') &&
            entry.publicKey.includes('BEGIN PUBLIC KEY'),
        )
        .map((entry) => ({
          keyId: entry.keyId!,
          publicKey: entry.publicKey!,
          status: entry.status,
          algorithm: entry.algorithm,
        }))
      if (keys.length === 0) continue
      return {
        identity: OFFICIAL_DISTRIBUTION.identity,
        catalogUrl: parsed.distribution.catalogUrl ?? OFFICIAL_DISTRIBUTION.catalogUrl,
        keys,
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

export type InstallationMethod =
  'docker-compose' | 'dokploy' | 'native-linux' | 'development' | 'unknown'

export function normalizeInstallationMethod(value: string | undefined): InstallationMethod {
  switch (value?.trim().toLowerCase()) {
    case 'docker-compose':
    case 'docker':
      return 'docker-compose'
    case 'dokploy':
      return 'dokploy'
    case 'native-linux':
    case 'native':
    case 'systemd':
      return 'native-linux'
    case 'development':
    case 'dev':
      return 'development'
    default:
      return process.env.NODE_ENV === 'production' ? 'unknown' : 'development'
  }
}

export interface ServerBuildInfo {
  application: 'monitoring-server'
  version: string
  gitCommit: string | null
  buildTimestamp: string | null
  channel: 'stable' | 'beta' | 'development'
  releaseId: string | null
  apiVersion: string
  agentProtocol: {
    current: number
    minimum: number
    supported: number[]
  }
  databaseMigration: string
  releaseManifestSchema: number
  releaseCatalogSchema: number
  installationMethod: InstallationMethod
  development: boolean
  verifiedOfficial: boolean
  distribution?: string
  official: boolean
}

function normalizeChannel(value: string | undefined): {
  channel: ServerBuildInfo['channel']
  development: boolean
} {
  if (value === 'stable' || value === 'beta') return { channel: value, development: false }
  if (value === 'development' || value === undefined || value === '') {
    return { channel: 'development', development: true }
  }
  return { channel: 'development', development: true }
}

export function getServerBuildInfo(
  env: Record<string, string | undefined> = process.env,
): ServerBuildInfo {
  const manifest = loadVersionManifest()
  const release = loadReleaseMetadata(env)
  const explicitVersion = env.MONITORING_VERSION?.trim()
  const version = explicitVersion || release?.version || manifest.server
  const channelValue =
    env.MONITORING_BUILD_CHANNEL?.trim().toLowerCase() ?? release?.channel?.toLowerCase()
  const channelInfo = normalizeChannel(channelValue)
  const releaseId = env.MONITORING_RELEASE_ID?.trim() || (release ? `server-${version}` : null)
  const development = channelInfo.development
  const rawTimestamp = env.MONITORING_BUILD_TIMESTAMP?.trim() || release?.buildTimestamp
  let buildTimestamp: string | null = null
  if (rawTimestamp) {
    const parsed = Number(rawTimestamp)
    buildTimestamp = Number.isFinite(parsed)
      ? new Date(parsed < 10_000_000_000 ? parsed * 1000 : parsed).toISOString()
      : rawTimestamp
  }
  const verifiedOfficial =
    release?.official === true && release.distribution === OFFICIAL_DISTRIBUTION.identity
  return {
    application: 'monitoring-server',
    version,
    gitCommit: env.MONITORING_BUILD_COMMIT?.trim() || release?.commit || null,
    buildTimestamp,
    channel: channelInfo.channel,
    releaseId,
    apiVersion: manifest.api,
    agentProtocol: {
      current: manifest.agentProtocol,
      minimum: 1,
      supported: [PROTOCOL_VERSION],
    },
    databaseMigration: manifest.databaseMigration,
    releaseManifestSchema: manifest.releaseManifestSchema,
    releaseCatalogSchema: manifest.releaseCatalogSchema,
    installationMethod: normalizeInstallationMethod(env.INSTALLATION_METHOD),
    development,
    // Official identity is derived from embedded, build-time release metadata;
    // it is never inferred solely from a matching version string or env override.
    verifiedOfficial,
    distribution: release?.distribution,
    official: verifiedOfficial,
  }
}
