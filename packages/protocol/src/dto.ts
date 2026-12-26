import type {
  AlertKind,
  AlertSeverity,
  AvailabilityPolicy,
  IncidentStatus,
  MachineCategory,
  MachineStatus,
  MonitorType,
  NotificationType,
  Resolution,
  UserRole,
} from '@monitoring/shared'
import type { SpeedtestSettingsDTO } from './speedtest.ts'
import type {
  HardwareInventory,
  Inventory,
  ProcessSample,
  Service,
  TailscaleInfo,
} from './telemetry.ts'

export interface MachineSparklinePoint {
  t: number
  cpu: number | null
  memory: number | null
  netRx: number | null
  netTx: number | null
}

export interface MachineSummary {
  id: string
  displayName: string
  hostname: string
  status: MachineStatus
  category: MachineCategory
  availabilityPolicy: AvailabilityPolicy
  provider: string | null
  tags: string[]
  incidentsMuted: boolean
  architecture: string | null
  os: string | null
  osVersion: string | null
  platform?: string | null
  kernel: string | null
  agentVersion: string | null
  protocolVersion: number | null
  capabilities: string[]
  bootId: string | null
  sessionId: string | null
  lastSeenAt: number | null
  lastHeartbeatAt: number | null
  lastObservationAt: number | null
  firstSeenAt: number | null
  uptimeSeconds: number | null
  cpuPct: number | null
  memoryPct: number | null
  memoryUsedBytes: number | null
  memoryTotalBytes: number | null
  storagePct: number | null
  storageUsedBytes: number | null
  storageTotalBytes: number | null
  netRxBps: number | null
  netTxBps: number | null
  ipAddresses: string[]
  tailscaleDnsName: string | null
  activeIncidents: number
  collecting: boolean
  /** Persisted recent samples, oldest first. Populated by the inventory endpoints. */
  sparkline?: MachineSparklinePoint[]
  maintenanceUntil: number | null
  disabled: boolean
  expectedOffline: boolean
  managementEnabled: boolean
  sshHost: string | null
  sshPort: number | null
  passwordlessSudo: boolean | null
  sshLastCheckedAt: number | null
  sshLastSuccessAt: number | null
  agentPreviousVersion: string | null
  pendingUpdateCount: number | null
  rebootRequired: boolean | null
  activeOperation: string | null
  createdAt: number
  updatedAt: number
}

export interface MachineDetail extends MachineSummary {
  notes: string | null
  unreachableAfterSeconds: number
  offlineAfterSeconds: number
  incidentGraceSeconds: number
  inventory: Inventory | null
  tailscale: TailscaleInfo | null
  interfaces: NetworkInterfaceDTO[]
  services: ServiceDTO[]
  containers: ContainerDTO[]
  recentEvents: AvailabilityEventDTO[]
  pendingUpdates: UpdatesDTO | null
  agentUpdateAvailable: boolean
  management: MachineManagementDTO
  actions: MachineActionDTO[]
  authorizations: MachineAuthorizationDTO[]
  wol: WolTargetDTO | null
  recentOperations: ProvisioningJobDTO[]
  availableAgentReleases: AgentReleaseDTO[]
  latestAgentRelease: AgentReleaseDTO | null
}

export interface NetworkInterfaceDTO {
  id: number
  machineId: string
  name: string
  classification: string
  displayName?: string | null
  description?: string | null
  mac?: string | null
  mtu?: number | null
  addresses: string[]
  speedMbps: number | null
  linkUp: boolean | null
  monitored: boolean
  accounting: boolean
  lastSeenAt: number | null
}

export interface ServiceDTO extends Service {
  machineId: string
  monitored: boolean
  ignored: boolean
  updatedAt: number
}

export interface ContainerDTO {
  id: string
  machineId: string
  name: string
  image: string
  state: string
  status: string
  health: string | null
  restartCount: number
  cpuPct: number | null
  memoryBytes: number | null
  memoryLimitBytes: number | null
  networkRxBytes: number | null
  networkTxBytes: number | null
  blockReadBytes: number | null
  blockWriteBytes: number | null
  createdAt: number | null
  startedAt: number | null
  updatedAt: number
}

export interface UpdatesDTO {
  pendingCount: number | null
  securityCount: number | null
  rebootRequired: boolean | null
  checkedAt: number
  detail: string | null
}

export interface AvailabilityEventDTO {
  id: number
  machineId: string
  type: string
  fromStatus: string | null
  toStatus: string | null
  at: number
  details: Record<string, unknown> | null
}

export interface IncidentDTO {
  id: string
  ruleId: string | null
  machineId: string | null
  machineName: string | null
  kind: AlertKind | 'synthetic'
  severity: AlertSeverity
  status: IncidentStatus
  title: string
  message: string
  conditionKey: string
  dedupeKey: string
  startedAt: number
  acknowledgedAt: number | null
  acknowledgedBy: string | null
  resolvedAt: number | null
  lastNotifiedAt: number | null
  context: Record<string, unknown> | null
  events: IncidentEventDTO[]
}

export interface IncidentEventDTO {
  id: number
  incidentId: string
  at: number
  type: string
  message: string
  actor: string | null
}

export interface OverviewDTO {
  serverTime: number
  counts: {
    total: number
    online: number
    degraded: number
    unreachable: number
    offline: number
    maintenance: number
    pending: number
    disabled: number
    expectedOffline: number
    unexpectedOffline: number
  }
  incidents: { active: number; critical: number; warning: number }
  capacity: {
    onlineCpuCores: number
    totalCpuCores: number
    cpuUsagePct: number | null
    onlineMemoryBytes: number
    totalMemoryBytes: number
    memoryUsedBytes: number | null
    memoryUsagePct: number | null
    storageTotalBytes: number
    storageUsedBytes: number
    storageUsagePct: number | null
  }
  network: {
    rxBps: number
    txBps: number
    monthRxBytes: number
    monthTxBytes: number
    incompleteMachines: number
  }
  recentEvents: AvailabilityEventDTO[]
  machines: MachineSummary[]
  incidentsList: IncidentDTO[]
}

export interface ChartPoint {
  t: number
  min: number | null
  max: number | null
  avg: number | null
  last: number | null
  count: number
}

export interface TelemetryHistoryDTO {
  machineId: string
  resolution: Resolution
  from: number
  to: number
  cpu: ChartPoint[]
  memory: ChartPoint[]
  storage: ChartPoint[]
  diskRead: ChartPoint[]
  diskWrite: ChartPoint[]
  netRx: ChartPoint[]
  netTx: ChartPoint[]
  temperature: ChartPoint[]
}

export interface NetworkUsagePoint {
  bucketStart: number
  rxBytes: number
  txBytes: number
  coverageMs: number
  complete: boolean
  interfaces: Array<{ name: string; rxBytes: number; txBytes: number }>
}

export interface QuotaGroupDTO {
  id: string
  name: string
  provider: string
  monthlyOutboundLimitBytes: number | null
  monthlyInboundLimitBytes: number | null
  resetDay: number
  softThresholdPct: number
  notes: string | null
  machineIds: string[]
  machines: Array<{ id: string; displayName: string; txBytes: number; rxBytes: number }>
  monthTxBytes: number
  monthRxBytes: number
  projectedTxBytes: number
  utilizationPct: number | null
  incomplete: boolean
}

export interface AlertRuleDTO {
  id: string
  name: string
  kind: AlertKind
  enabled: boolean
  severity: AlertSeverity
  threshold: number | null
  comparator: string
  durationSeconds: number
  cooldownSeconds: number
  recoveryThreshold: number | null
  machineSelector: MachineSelector
  maintenanceWindows: MaintenanceWindow[]
  destinationIds: string[]
  createdAt: number
  updatedAt: number
}

export interface MachineSelector {
  machineIds?: string[]
  tags?: string[]
  categories?: MachineCategory[]
  providers?: string[]
}

export interface MaintenanceWindow {
  days: number[]
  startMinute: number
  endMinute: number
}

export interface NotificationDestinationDTO {
  id: string
  name: string
  type: NotificationType
  enabled: boolean
  config: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface SyntheticMonitorDTO {
  id: string
  name: string
  type: MonitorType
  target: string
  machineId: string | null
  intervalSeconds: number
  timeoutMs: number
  expectedStatus: number | null
  expectedResult: string | null
  failureThreshold: number
  recoveryThreshold: number
  maintenance: boolean
  enabled: boolean
  authorizedPrivate: boolean
  status: 'unknown' | 'up' | 'down' | 'degraded'
  lastCheckedAt: number | null
  lastLatencyMs: number | null
  lastError: string | null
  tlsExpiresAt: number | null
  consecutiveFailures: number
  createdAt: number
  updatedAt: number
}

export interface MonitorCheckDTO {
  id: number
  monitorId: string
  checkedAt: number
  success: boolean
  latencyMs: number | null
  statusCode: number | null
  error: string | null
  tlsExpiresAt: number | null
}

export interface AgentReleaseDTO {
  id: string
  version: string
  arch: string
  platform?: string
  checksum: string
  sizeBytes: number
  protocolVersion: number
  buildTimestamp: number
  notes: string | null
  channel: string
  createdAt: number
  installedMachines: number
  verified: boolean
  outdatedMachines: number
  failedUpdates: number
}

export interface ProvisioningHostOptionDTO {
  value: string
  label: string
  kind: 'hostname' | 'tailscale' | 'ip'
  source?: 'allowlist' | 'tailscale'
  online?: boolean
}

export interface ProvisioningTailscaleStatusDTO {
  enabled: boolean
  available: boolean
  refreshedAt: number | null
  error: string | null
  stale: boolean
  hostCount: number
}

export interface ProvisioningCredentialDTO {
  name: string
  publicKey: string | null
  fingerprint: string | null
  keyType: string | null
  source: 'external' | 'generated' | 'uploaded'
  createdAt: number
  createdBy: string | null
}

export interface ProvisioningOptionsDTO {
  enabled: boolean
  keyManagementEnabled: boolean
  hosts: ProvisioningHostOptionDTO[]
  wildcards: string[]
  credentials: string[]
  keys: ProvisioningCredentialDTO[]
  tailscale?: ProvisioningTailscaleStatusDTO
}

export interface ProvisioningJobDTO {
  id: string
  machineId: string | null
  machineName: string | null
  type: string
  status: string
  steps: Array<{
    key: string
    label: string
    status: string
    detail: string | null
    at: number | null
  }>
  host: string | null
  port: number | null
  username: string | null
  credentialRef: string | null
  hostKeyFingerprint: string | null
  releaseId: string | null
  previousReleaseId: string | null
  action: string | null
  actionName: string | null
  params: Record<string, unknown>
  rolloutId: string | null
  deferredUntil: number | null
  output: string | null
  error: string | null
  requestedBy: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  attempt: number
  cancelRequested: boolean
}

export interface AuditEventDTO {
  id: number
  at: number
  actorType: string
  actorId: string | null
  action: string
  targetType: string | null
  targetId: string | null
  ip: string | null
  details: Record<string, unknown> | null
}

export interface BackupDTO {
  id: string
  path: string
  sizeBytes: number
  checksum: string
  status: string
  createdAt: number
  verifiedAt: number | null
  error: string | null
  trigger: string
  s3Key: string | null
  s3Error: string | null
}

/**
 * Backup configuration exposed through the settings API.
 *
 * The S3 secret access key is write-only: GET responses only report whether a
 * secret is configured. Values come from the stored database configuration when
 * present, otherwise from the server environment (`source: 'environment'`).
 */
export interface BackupSettingsDTO {
  scheduleHours: number
  retentionDays: number
  localKeep: number
  s3Enabled: boolean
  s3Endpoint: string | null
  s3Region: string | null
  s3Bucket: string | null
  s3AccessKeyId: string | null
  s3SecretAccessKeyConfigured: boolean
  s3Prefix: string
  s3VirtualHostedStyle: boolean
  source: 'environment' | 'database'
}

export interface AppSettingsDTO {
  general: {
    instanceName: string
    publicUrl: string
    defaultTimezone: string
    dashboardPublic: boolean
  }
  monitoring: {
    unreachableAfterSeconds: number
    offlineAfterSeconds: number
    incidentGraceSeconds: number
    agentOutdatedAfterDays: number
    simulatorEnabled: boolean
  }
  retention: {
    rawHours: number
    oneMinuteDays: number
    fifteenMinuteDays: number
    hourlyDays: number
    availabilityEventDays: number
    monitorCheckDays: number
  }
  authentication: {
    twoFactorRequiredForAdmins: boolean
    sessionExpiryDays: number
  }
  speedtest: SpeedtestSettingsDTO
  backups: BackupSettingsDTO
}

export interface EnrollmentTokenDTO {
  id: string
  prefix: string
  label: string
  createdAt: number
  expiresAt: number
  usedAt: number | null
  usedByMachineId: string | null
  createdBy: string | null
}

export interface AuthUser {
  id: string
  name: string
  email: string
  role: UserRole
  twoFactorEnabled: boolean
}

export interface AgentInstallPlatformDTO {
  platform: string
  architectures: string[]
  installCommand: string
  uninstallCommand: string
}

export interface AgentInstallInfo {
  serverUrl: string
  token: string
  expiresAt: number
  command: string
  uninstallCommand: string
  platforms?: AgentInstallPlatformDTO[]
}

export interface InventoryDTO {
  machineId: string
  hardware: HardwareInventory | null
  collectedAt: number | null
}

export interface MachineManagementDTO {
  enabled: boolean
  host: string | null
  port: number
  username: string | null
  credentialRef: string | null
  network: string | null
  hostKeyFingerprint: string | null
  hostKeyApproved: boolean
  passwordlessSudo: boolean | null
  lastCheckedAt: number | null
  lastSuccessAt: number | null
  capabilities: Record<string, boolean | string | null>
}

export interface MachineActionDTO {
  id: string
  name: string
  description: string
  group: string
  risk: string
  executor: string
  confirmation: string
  available: boolean
  reason: string | null
}

export interface MachineAuthorizationDTO {
  id: string
  machineId: string
  kind: 'service' | 'container' | 'backup'
  target: string
  enabled: boolean
  config: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface WolTargetDTO {
  machineId: string
  macAddress: string
  broadcastAddress: string
  network: string
  relayMachineId: string | null
  verifyTimeoutSeconds: number
  enabled: boolean
  updatedAt: number
}

export interface RolloutDTO {
  architectureProgress?: Array<{
    architecture: string
    platform?: string
    total: number
    completed: number
    failed: number
  }>
  id: string
  name: string
  status: string
  releaseId: string | null
  releaseVersion: string | null
  options: Record<string, unknown>
  jobs: ProvisioningJobDTO[]
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  updatedAt: number
}

export interface FleetAgentMachineDTO {
  machineId: string
  displayName: string
  hostname: string
  status: string
  provider: string | null
  category: string
  tags: string[]
  architecture: string | null
  platform?: string | null
  agentVersion: string | null
  protocolVersion: number | null
  latestCompatibleReleaseId: string | null
  latestCompatibleVersion: string | null
  updateAvailable: boolean
  managementEnabled: boolean
  sshConfigured: boolean
  activeJobId: string | null
  activeJobStatus: string | null
  lastUpdateStatus: string | null
  lastUpdateAt: number | null
}

export interface LatencyCellDTO {
  sourceMachineId: string
  targetMachineId: string
  transport: string | null
  method: string | null
  address: string | null
  observedAt: number | null
  receivedAt: number | null
  minRttMs: number | null
  avgRttMs: number | null
  maxRttMs: number | null
  jitterMs: number | null
  packetLossPct: number | null
  probeCount: number
  successCount: number
  reachable: boolean | null
  directConnection: boolean | null
  relayed: boolean | null
  error: string | null
  lastSuccessAt: number | null
  stale: boolean
  unsupported: boolean
  configured: boolean
}

export interface LatencyMatrixDTO {
  serverTime: number
  transport: string
  method: string
  staleAfterMs: number
  machines: Array<{
    id: string
    displayName: string
    hostname: string
    status: string
    expectedOffline: boolean
  }>
  cells: LatencyCellDTO[]
  targets: LatencyTargetDTO[]
}

export interface LatencyTargetDTO {
  id: string
  sourceMachineId: string
  sourceName: string
  targetMachineId: string
  targetName: string
  transport: string
  address: string
  method: string
  port: number | null
  enabled: boolean
  isDefault: boolean
  createdAt: number
}

export interface LatencyHistoryPoint {
  t: number
  min: number | null
  avg: number | null
  max: number | null
  jitter: number | null
  loss: number | null
  probes: number
  success: number
  reachable: boolean | null
}

export interface LatencyHistoryDTO {
  sourceMachineId: string
  targetMachineId: string
  transport: string
  method: string
  from: number
  to: number
  resolution: string
  points: LatencyHistoryPoint[]
}

export interface AgentUpdatePreviewDTO {
  release: AgentReleaseDTO
  eligible: FleetAgentMachineDTO[]
  ineligible: Array<FleetAgentMachineDTO & { reason: string }>
  offline: FleetAgentMachineDTO[]
  canaryMachineId: string | null
}

export interface ProcessSnapshotDTO {
  machineId: string
  observedAt: number
  receivedAt: number
  totalProcessCount: number
  processes: ProcessSample[]
}

export interface ProcessHistoryPoint {
  t: number
  cpuPct: number | null
  cpuLazyPct: number | null
  memoryBytes: number
  memoryPct: number
}

export interface ProcessHistoryDTO {
  machineId: string
  pid: number
  startedAt: number
  from: number
  to: number
  points: ProcessHistoryPoint[]
}
