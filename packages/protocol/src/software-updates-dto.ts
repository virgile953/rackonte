import type {
  ReleaseCatalogArtifact,
  ReleaseCatalogEntry,
  ReleaseProtocolRange,
} from '@monitoring/shared/releases.ts'
import type { ReleaseChannel } from '@monitoring/shared/semver.ts'

export type UpdateAvailabilityState =
  | 'up_to_date'
  | 'update_available'
  | 'newer_version_installed'
  | 'prerelease_installed'
  | 'unsupported_architecture'
  | 'unsupported_platform'
  | 'server_update_required'
  | 'agent_update_required'
  | 'incompatible_protocol'
  | 'artifact_unavailable'
  | 'artifact_not_downloaded'
  | 'verification_failed'
  | 'manual_installation_required'
  | 'update_management_disabled'

export type ReleaseChannelSetting = Extract<ReleaseChannel, 'stable' | 'beta'>

export interface SoftwareUpdateSettingsDTO {
  enabled: boolean
  offline: boolean
  activeSource: 'local' | 'http' | 'official'
  sourceName: string
  sourceUrl: string | null
  serverChannel: ReleaseChannelSetting
  agentChannel: ReleaseChannelSetting
  automaticChecks: boolean
  checkIntervalMinutes: number
  automaticDownload: boolean
  cacheRetention: number
  version: number
  lastAttemptAt: number | null
  lastSuccessAt: number | null
  lastError: string | null
  nextCheckAt: number | null
  updatedAt: number
  effectiveSource: 'local' | 'http' | 'official' | 'offline'
  officialSourceAvailable: boolean
  trustedCatalogKeyConfigured: boolean
  environmentOverrides: string[]
  demoMode: boolean
  automaticServerReplacementSupported: false
  automaticAgentInstallDisabledByDefault: boolean
  officialDistributionIdentity?: string | null
  officialCatalogUrl?: string | null
  trustedCatalogKeyIds?: string[]
  discoveryStale?: boolean
}

export interface UpdateSettingsPatch {
  expectedVersion: number
  enabled?: boolean
  offline?: boolean
  activeSource?: 'local' | 'http' | 'official'
  sourceUrl?: string | null
  sourceName?: string
  serverChannel?: ReleaseChannelSetting
  agentChannel?: ReleaseChannelSetting
  automaticChecks?: boolean
  checkIntervalMinutes?: number
  automaticDownload?: boolean
  cacheRetention?: number
}

export interface ArtifactDownloadDTO {
  id: string
  sourceId: string
  component: 'server' | 'agent'
  version: string
  channel: ReleaseChannel
  releaseId: string
  platform: string
  architecture: string
  artifactName: string
  checksum: string
  sizeBytes: number
  url: string | null
  status: 'available' | 'queued' | 'downloading' | 'verifying' | 'ready' | 'failed' | 'removed'
  bytesDownloaded: number
  percent: number
  error: string | null
  attempts: number
  pinned: boolean
  operatorSupplied: boolean
  filePresent: boolean
  cacheFilePath: string | null
  createdAt: number
  updatedAt: number
  completedAt: number | null
}

export interface SoftwareUpdateReleaseDTO {
  id: string
  component: 'server' | 'agent'
  version: string
  channel: ReleaseChannel
  sourceId: string
  sourceName: string
  releaseId: string
  publishedAt: number
  sourceRevision: string | null
  notes: string | null
  platforms: string[]
  architectures: Array<'amd64' | 'arm64'>
  minimumServerVersion: string | null
  protocolRange: ReleaseProtocolRange | null
  databaseMigration: string | null
  upgradeNotes: string | null
  rollbackNotes: string | null
  verifiedAt: number
  artifacts: ArtifactDownloadDTO[]
  rollbackAvailable: boolean
  compatibility: {
    serverState: UpdateAvailabilityState | null
    agentState: UpdateAvailabilityState | null
    selectable: boolean
  }
  catalog: ReleaseCatalogEntry
}

export interface ServerUpdateSummaryDTO {
  installedVersion: string
  installedChannel: ReleaseChannel
  availableVersion: string | null
  availableReleaseId: string | null
  availableRelease: SoftwareUpdateReleaseDTO | null
  state: UpdateAvailabilityState
  reasons: string[]
  installationMethod: 'docker-compose' | 'dokploy' | 'native-linux' | 'development' | 'unknown'
  application: string
  gitCommit: string | null
  buildTimestamp: string | null
  releaseId: string | null
  apiVersion: string
  agentProtocol: { current: number; minimum: number; supported: number[] }
  databaseMigration: string
  targetDatabaseMigration: string | null
  development: boolean
  verifiedOfficial: boolean
  backupRecommended: boolean
  operatorActions: string[]
  rollbackNotes: string | null
  upgradeNotes: string | null
  releaseNotes: string | null
  deploymentAdminUrl: string | null
  coordinatorManagedUpdates?: boolean
}

export interface AgentUpdateRowDTO {
  latestVersion?: string | null
  previousVersion?: string | null
  blockers?: string[]
  rollbackStatus?: string
  machineId: string
  displayName: string
  hostname: string
  os: string | null
  platform?: string | null
  architecture: string | null
  installedVersion: string | null
  availableVersion: string | null
  channel: ReleaseChannelSetting
  updateState: UpdateAvailabilityState
  compatible: boolean
  deploymentEligible: boolean
  eligibilityReasons: string[]
  agentUpdateCapable?: boolean
  deploymentTransport?: 'ssh' | 'agent_update' | 'manual'
  managementEnabled: boolean
  sshConfigured: boolean
  online: boolean
  activeJobId: string | null
  activeJobStatus: string | null
  releaseId: string | null
  artifactDownloadStatus: ArtifactDownloadDTO['status'] | null
}

export interface SoftwareUpdateOverviewDTO {
  generatedAt: number
  buildInfo: {
    application: string
    version: string
    gitCommit: string | null
    buildTimestamp: string | null
    channel: string
    releaseId: string | null
    apiVersion: string
    databaseMigration: string
    installationMethod: ServerUpdateSummaryDTO['installationMethod']
    development: boolean
    verifiedOfficial: boolean
  }
  discovery: {
    enabled: boolean
    offline: boolean
    activeSource: 'local' | 'http' | 'official'
    effectiveSource: 'local' | 'http' | 'official' | 'offline'
    sourceName: string
    sourceUrl: string | null
    serverChannel: ReleaseChannelSetting
    agentChannel: ReleaseChannelSetting
    lastAttemptAt: number | null
    lastSuccessAt: number | null
    lastError: string | null
    nextCheckAt: number | null
    demoMode: boolean
    stale?: boolean
    officialDistributionIdentity?: string | null
    trustedCatalogKeyConfigured?: boolean
  }
  serverUpdate: ServerUpdateSummaryDTO
  agents: {
    total: number
    upToDate: number
    updateAvailable: number
    outdated: number
    manualIntervention: number
    unsupported: number
    offline: number
    incompatible: number
    updateInProgress: number
    updateFailed: number
    managementDisabled: number
    rows: AgentUpdateRowDTO[]
  }
  cache: {
    directory: string
    readyArtifacts: number
    failedArtifacts: number
    totalBytes: number
    pinnedArtifacts: number
    retention: number
  }
  releases: SoftwareUpdateReleaseDTO[]
}

export interface ReleaseVerificationResultDTO {
  verified: boolean
  component: 'server' | 'agent'
  version: string
  artifacts: Array<{
    artifact: ReleaseCatalogArtifact
    checksumValid: boolean
    sizeValid: boolean
    filePresent: boolean
    expectedChecksum: string
    expectedSizeBytes: number
  }>
}

export interface UpdatePreferencesDTO {
  skippedReleases: string[]
  reminders: Record<string, number>
}
export interface UpdatePreferencesPatch {
  skipRelease?: string
  clearSkip?: string
  remindRelease?: string
  remindAt?: number | null
  snooze?: 'tomorrow' | 'week'
}
export interface ReleaseDownloadTarget {
  platform: 'linux' | 'windows'
  architecture: 'amd64' | 'arm64'
}
export interface ReleaseDownloadRequest {
  /** Legacy Linux architecture selection; kept for backwards compatibility. */
  architectures?: Array<'amd64' | 'arm64'>
  /** Optional platform selection applied to architectures (defaults to linux). */
  platform?: 'linux' | 'windows'
  /** Optional multiple-platform selection applied to architectures. */
  platforms?: Array<'linux' | 'windows'>
  /** Explicit platform/architecture selection (additive). */
  targets?: ReleaseDownloadTarget[]
  confirm: true
}
export interface ReleaseDownloadResultDTO {
  component: 'server' | 'agent'
  version: string
  message: string
  downloads: ArtifactDownloadDTO[]
}
