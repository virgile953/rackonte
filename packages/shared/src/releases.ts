import type { ReleaseChannel, ReleaseComponent } from './semver.ts'

export const RELEASE_CATALOG_SCHEMA_VERSION = 1

export type ReleasePlatform = 'linux' | 'windows'
export type ReleaseArchitecture = 'amd64' | 'arm64'

export interface ReleaseCatalogArtifact {
  id: string
  name: string
  platform: ReleasePlatform
  architecture: ReleaseArchitecture
  checksum: string
  sizeBytes: number
  /** Relative or absolute download location for remote catalogs. */
  url?: string
  /** Local filename for offline/operator supplied catalogs. */
  artifactFile?: string
}

export interface ReleaseProtocolRange {
  minimum: number
  maximum: number
}

export interface ReleaseContainerImage {
  registry: string
  image: string
  tag: string
  digest: string
  architectures: ReleaseArchitecture[]
  platform: 'linux'
}

export interface ReleaseCatalogEntry {
  component: ReleaseComponent
  version: string
  channel: ReleaseChannel
  releaseId: string
  publishedAt: number
  sourceRevision: string
  notes: string | null
  platforms: ReleasePlatform[]
  architectures: ReleaseArchitecture[]
  artifacts: ReleaseCatalogArtifact[]
  minimumServerVersion: string | null
  protocolRange: ReleaseProtocolRange | null
  databaseMigration: string | null
  upgradeNotes: string | null
  rollbackNotes: string | null
  /** Optional additive metadata; existing schema-1 readers safely ignore these. */
  signingKeyId?: string
  containerImages?: ReleaseContainerImage[]
  revokedAt?: number | null
  revocationReason?: string | null
}

export interface ReleaseCatalogPayload {
  schemaVersion: number
  generatedAt: number
  releases: ReleaseCatalogEntry[]
  /** Monotonic signed catalog generation for replay protection. */
  generation?: number
  distribution?: string
  previousGenerationSha256?: string
}

export interface ReleaseCatalogEnvelope {
  schemaVersion: number
  payload: ReleaseCatalogPayload
  /** Base64 Ed25519 signature over the UTF-8 bytes of JSON.stringify(payload). */
  signature: string
  signingKeyId?: string
}

export interface DownloadProgress {
  bytesDownloaded: number
  totalBytes: number
  percent: number
}
