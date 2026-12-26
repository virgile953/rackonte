import type {
  CollectorCatalogEntry,
  ConfigLimitation,
  ConfigOrigin,
  MonitoringConfig,
  MonitoringConfigPatch,
  MonitoringValidationIssue,
} from './agent-configuration.ts'

export type AgentConfigurationDeliveryStatus =
  | 'local'
  | 'pending'
  | 'delivering'
  | 'awaiting-ack'
  | 'synchronized'
  | 'pending-reconnect'
  | 'rejected'
  | 'out-of-sync'
  | 'unsupported'
  | 'limited'

export type AgentConfigurationMode = 'local' | 'managed'

export interface ConfigFieldChangeDTO {
  field: string
  before: unknown
  after: unknown
}

export interface AgentConfigurationDefaultsDTO {
  settings: MonitoringConfigPatch
  version: number
  updatedAt: number | null
  updatedBy: string | null
}

export interface AgentConfigurationProfileDTO {
  id: string
  name: string
  description: string
  settings: MonitoringConfigPatch
  version: number
  inUseCount: number
  createdAt: number
  updatedAt: number
  createdBy: string | null
  updatedBy: string | null
}

export interface AgentConfigurationRevisionDTO {
  id: number
  machineId: string
  revision: number
  generation: string
  mode: AgentConfigurationMode
  digest: string
  schemaVersion: number
  effectiveConfig: MonitoringConfig | null
  previousRevision: number | null
  previousDigest: string | null
  source: string
  action: string
  actorType: string
  actorId: string | null
  profileId: string | null
  reason: string | null
  createdAt: number
}

export interface AgentConfigurationRevisionsDTO {
  items: AgentConfigurationRevisionDTO[]
  limit: number
  hasMore: boolean
  nextBefore: number | null
  total: number
}

export interface ReportedCollectorDTO {
  key: string
  available: boolean
  detail: string | null
  lastSuccessAt: number | null
  lastErrorAt: number | null
  lastError: string | null
  supported?: boolean
  reason?: string | null
}

export interface AgentConfigurationReportedStateDTO {
  supportedCollectors: string[] | null
  activeCollectors: string[] | null
  collectors: ReportedCollectorDTO[]
  lastAppliedRevision: number | null
  appliedAt: number | null
  appliedStatus: string | null
  appliedReasonCode: string | null
  limitations: ConfigLimitation[]
  rejectedRevision: number | null
  rejectedReasonCode: string | null
  rejectedAt: number | null
  effectiveConfig: MonitoringConfig | null
}

export interface AgentConfigurationAvailabilityDTO {
  heartbeatIntervalMs: number
  configuredUnreachableAfterSeconds: number
  configuredOfflineAfterSeconds: number
  effectiveUnreachableAfterSeconds: number
  effectiveOfflineAfterSeconds: number
}

export interface MachineConfigurationDTO {
  machineId: string
  machineName: string
  hostname: string
  platform: { os: string | null; architecture: string | null; platform?: string | null }
  machineStatus: string
  agentVersion: string | null
  protocolVersion: number | null
  supportsManagement: boolean
  ownership: AgentConfigurationMode
  mode: AgentConfigurationMode
  profileId: string | null
  profileName: string | null
  overrides: MonitoringConfigPatch
  version: number
  generation: string
  desiredRevision: number
  desiredDigest: string | null
  desiredConfig: MonitoringConfig | null
  resolvedConfig: MonitoringConfig
  origins: Record<string, ConfigOrigin>
  appliedRevision: number | null
  appliedDigest: string | null
  appliedAt: number | null
  appliedConfig: MonitoringConfig | null
  appliedStatus: string | null
  appliedReasonCode: string | null
  appliedLimitations: ConfigLimitation[]
  changesFromApplied: ConfigFieldChangeDTO[]
  deliveryStatus: AgentConfigurationDeliveryStatus
  lastAttemptAt: number | null
  lastFailureCode: string | null
  lastFailureRevision: number | null
  lastFailureAt: number | null
  retryCount: number
  nextRetryAt: number | null
  lastAckAt: number | null
  reported: AgentConfigurationReportedStateDTO
  availability: AgentConfigurationAvailabilityDTO
  updatedAt: number
  updatedBy: string | null
}

export interface MachineConfigurationSummaryDTO {
  machineId: string
  machineName: string
  hostname: string
  platform: { os: string | null; architecture: string | null; platform?: string | null }
  machineStatus: string
  agentVersion: string | null
  protocolVersion: number | null
  supportsManagement: boolean
  ownership: AgentConfigurationMode
  profileId: string | null
  profileName: string | null
  desiredRevision: number
  appliedRevision: number | null
  appliedAt: number | null
  deliveryStatus: AgentConfigurationDeliveryStatus
  appliedStatus: string | null
  appliedReasonCode: string | null
  lastAttemptAt: number | null
  lastFailureCode: string | null
  lastFailureRevision: number | null
  lastFailureAt: number | null
  lastAckAt: number | null
  version: number
  updatedAt: number
}

export interface AgentConfigurationOverviewDTO {
  generatedAt: number
  summary: {
    total: number
    managed: number
    local: number
    synchronized: number
    limited: number
    pending: number
    applying: number
    offlinePending: number
    rejected: number
    outOfSync: number
    unsupported: number
  }
  defaults: { version: number; updatedAt: number | null }
  profilesCount: number
  machines: MachineConfigurationSummaryDTO[]
}

export interface MachineConfigurationPreviewDTO {
  machineId: string
  machineName: string
  currentOwnership: AgentConfigurationMode
  proposedOwnership: AgentConfigurationMode
  ownershipChange: { from: AgentConfigurationMode; to: AgentConfigurationMode } | null
  currentProfileId: string | null
  proposedProfileId: string | null
  proposedProfileName: string | null
  currentOverrides: MonitoringConfigPatch
  proposedOverrides: MonitoringConfigPatch
  currentConfig: MonitoringConfig | null
  proposedConfig: MonitoringConfig | null
  changes: ConfigFieldChangeDTO[]
  changed: boolean
  origins: Record<string, ConfigOrigin>
  validationIssues: MonitoringValidationIssue[]
  warnings: string[]
  unsupportedCollectors?: string[]
  supportsManagement: boolean
  online: boolean
  unsupported: boolean
  locallyRestricted: boolean
  expectedDelivery: AgentConfigurationDeliveryStatus
  expectedRevision: number | null
  generation: string
  digest: string | null
  expectedVersion: number
  currentStatus: AgentConfigurationDeliveryStatus
}

export interface AgentConfigurationPreviewDTO {
  fingerprint: string
  generatedAt: number
  kind: 'machine' | 'global' | 'profile' | 'bulk' | 'rollback'
  expiresAt: number
  machines: MachineConfigurationPreviewDTO[]
  summary: {
    total: number
    changed: number
    unchanged: number
    invalid: number
    offline: number
    unsupported: number
    locallyRestricted: number
  }
}

export interface BulkConfigurationAction {
  type:
    | 'assign-profile'
    | 'remove-profile'
    | 'set-overrides'
    | 'reset-overrides'
    | 'set-mode'
    | 'retry'
    | 'enable-collector'
  profileId?: string | null
  overrides?: MonitoringConfigPatch
  resetOverrides?: string[]
  mode?: AgentConfigurationMode
  collector?: string
  reason?: string
}

export interface BulkMachineResultDTO {
  machineId: string
  machineName: string
  status: 'changed' | 'unchanged' | 'skipped' | 'error'
  code?: string
  message?: string
  preview: MachineConfigurationPreviewDTO
}

export interface BulkConfigurationPreviewDTO {
  fingerprint: string
  generatedAt: number
  expiresAt: number
  action: BulkConfigurationAction
  machineIds: string[]
  results: BulkMachineResultDTO[]
  summary: {
    total: number
    changed: number
    unchanged: number
    skipped: number
    errors: number
    offline: number
    unsupported: number
    locallyRestricted: number
  }
}

export interface BulkConfigurationApplyDTO {
  applied: boolean
  summary: {
    total: number
    changed: number
    unchanged: number
    skipped: number
    errors: number
  }
  results: BulkMachineResultDTO[]
}

export interface ProfileDeletionImpactDTO {
  profile: AgentConfigurationProfileDTO
  assignedCount: number
  machines: Array<{ id: string; displayName: string; hostname: string; mode: string }>
  options: Array<'reassign' | 'global' | 'keep-as-overrides'>
}

export interface AgentConfigurationCatalogDTO {
  capability: string
  schemaVersion: number
  collectors: readonly CollectorCatalogEntry[]
  heartbeat: {
    key: string
    displayName: string
    description: string
    defaultIntervalMs: number
    minIntervalMs: number
    maxIntervalMs: number
    configurableInterval: boolean
  }
  intervalSettings: ReadonlyArray<{
    key: string
    displayName: string
    description: string
    defaultIntervalMs: number
    minIntervalMs: number
    maxIntervalMs: number
    configurableInterval: boolean
  }>
  templates: ReadonlyArray<{
    id: string
    name: string
    description: string
    settings: MonitoringConfigPatch
  }>
  limits: Record<string, number>
}
