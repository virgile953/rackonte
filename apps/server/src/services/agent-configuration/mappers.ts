import type { AppDatabase } from '@monitoring/database'
import {
  agentConfigurationDefaults,
  agentConfigurationMachines,
  agentConfigurationProfiles,
  type agentConfigurationRevisions,
  machineCollectors,
  type machines,
} from '@monitoring/database'
import type {
  AgentConfigurationAvailabilityDTO,
  AgentConfigurationCatalogDTO,
  AgentConfigurationDefaultsDTO,
  AgentConfigurationOverviewDTO,
  AgentConfigurationProfileDTO,
  AgentConfigurationReportedStateDTO,
  AgentConfigurationRevisionDTO,
  ConfigLimitation,
  ConfigOrigin,
  MachineConfigurationDTO,
  MachineConfigurationSummaryDTO,
  MonitoringConfig,
  MonitoringConfigPatch,
} from '@monitoring/protocol'
import {
  catalogSnapshot,
  HEARTBEAT_INTERVAL_SETTINGS,
  HEARTBEAT_SETTING_KEY,
  MONITORING_CONFIG_CAPABILITY,
  MONITORING_CONFIG_SCHEMA_VERSION,
  MONITORING_LIMITS,
  PROFILES_STARTER_TEMPLATES,
  validateMonitoringConfig,
} from '@monitoring/protocol'
import { eq } from 'drizzle-orm'
import { resolvePlatform } from '../platform.ts'
import { effectiveAvailabilityWindows, effectiveHeartbeatMsForMachine } from './common.ts'
import { configDigest, diffMonitoringConfigs, resolveMonitoringConfig } from './resolver.ts'

export type StateRow = typeof agentConfigurationMachines.$inferSelect
export type RevisionRow = typeof agentConfigurationRevisions.$inferSelect
export type ProfileRow = typeof agentConfigurationProfiles.$inferSelect
export type MachineRow = typeof machines.$inferSelect

export function parseStoredConfig(value: unknown): MonitoringConfig | null {
  const checked = validateMonitoringConfig(value)
  if (!checked.ok || !checked.config) return null
  return checked.config as MonitoringConfig
}

export function supportsManagedConfig(machine: Pick<MachineRow, 'capabilities'>): boolean {
  return machine.capabilities.includes(MONITORING_CONFIG_CAPABILITY)
}

export function isMachineOnline(machine: Pick<MachineRow, 'status'>): boolean {
  return machine.status === 'online' || machine.status === 'degraded'
}

export function getDefaultsRow(db: AppDatabase) {
  return db
    .select()
    .from(agentConfigurationDefaults)
    .where(eq(agentConfigurationDefaults.id, 'global'))
    .get()
}

export function ensureDefaultsRow(db: AppDatabase, now = Date.now()) {
  const existing = getDefaultsRow(db)
  if (existing) return existing
  db.insert(agentConfigurationDefaults)
    .values({ id: 'global', settings: {}, version: 1, updatedAt: now })
    .onConflictDoNothing()
    .run()
  return getDefaultsRow(db)!
}

export function defaultsDto(row: ReturnType<typeof getDefaultsRow>): AgentConfigurationDefaultsDTO {
  return {
    settings: (row?.settings ?? {}) as MonitoringConfigPatch,
    version: row?.version ?? 1,
    updatedAt: row?.updatedAt ?? null,
    updatedBy: row?.updatedBy ?? null,
  }
}

export function profileDto(db: AppDatabase, row: ProfileRow): AgentConfigurationProfileDTO {
  const inUseCount = db
    .select({ machineId: agentConfigurationMachines.machineId })
    .from(agentConfigurationMachines)
    .where(eq(agentConfigurationMachines.profileId, row.id))
    .all().length
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    settings: row.settings as MonitoringConfigPatch,
    version: row.version,
    inUseCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
  }
}

export function revisionDto(row: RevisionRow): AgentConfigurationRevisionDTO {
  return {
    id: row.id,
    machineId: row.machineId,
    revision: row.revision,
    generation: row.generation,
    mode: row.mode as 'local' | 'managed',
    digest: row.digest,
    schemaVersion: row.schemaVersion,
    effectiveConfig: parseStoredConfig(row.effectiveConfig),
    previousRevision: row.previousRevision,
    previousDigest: row.previousDigest,
    source: row.source,
    action: row.action,
    actorType: row.actorType,
    actorId: row.actorId,
    profileId: row.profileId,
    reason: row.reason,
    createdAt: row.createdAt,
  }
}

export function catalogDto(): AgentConfigurationCatalogDTO {
  const snapshotCatalog = catalogSnapshot()
  return {
    capability: MONITORING_CONFIG_CAPABILITY,
    schemaVersion: MONITORING_CONFIG_SCHEMA_VERSION,
    collectors: snapshotCatalog.collectors,
    heartbeat: {
      key: HEARTBEAT_SETTING_KEY,
      displayName: HEARTBEAT_INTERVAL_SETTINGS.displayName,
      description: HEARTBEAT_INTERVAL_SETTINGS.description,
      defaultIntervalMs: HEARTBEAT_INTERVAL_SETTINGS.defaultIntervalMs,
      minIntervalMs: HEARTBEAT_INTERVAL_SETTINGS.minIntervalMs,
      maxIntervalMs: HEARTBEAT_INTERVAL_SETTINGS.maxIntervalMs,
      configurableInterval: true,
    },
    intervalSettings: [
      ...snapshotCatalog.collectors.map((entry) => ({
        key: entry.id,
        displayName: entry.displayName,
        description: entry.description,
        defaultIntervalMs: entry.defaultIntervalMs,
        minIntervalMs: entry.minIntervalMs,
        maxIntervalMs: entry.maxIntervalMs,
        configurableInterval: entry.configurableInterval,
      })),
      {
        key: HEARTBEAT_SETTING_KEY,
        displayName: HEARTBEAT_INTERVAL_SETTINGS.displayName,
        description: HEARTBEAT_INTERVAL_SETTINGS.description,
        defaultIntervalMs: HEARTBEAT_INTERVAL_SETTINGS.defaultIntervalMs,
        minIntervalMs: HEARTBEAT_INTERVAL_SETTINGS.minIntervalMs,
        maxIntervalMs: HEARTBEAT_INTERVAL_SETTINGS.maxIntervalMs,
        configurableInterval: true,
      },
    ],
    templates: PROFILES_STARTER_TEMPLATES as unknown as AgentConfigurationCatalogDTO['templates'],
    limits: { ...MONITORING_LIMITS },
  }
}

export function buildMachineConfigurationDto(
  db: AppDatabase,
  machine: MachineRow,
  row: StateRow,
): MachineConfigurationDTO {
  const defaults = getDefaultsRow(db)
  const profile = row.profileId
    ? db
        .select()
        .from(agentConfigurationProfiles)
        .where(eq(agentConfigurationProfiles.id, row.profileId))
        .get()
    : undefined
  const machinePlatform = resolvePlatform({
    platform: machine.platform,
    os: machine.os,
    capabilities: machine.capabilities,
  })
  const layers = resolveMonitoringConfig({
    global: (defaults?.settings ?? {}) as MonitoringConfigPatch,
    profile: (profile?.settings ?? null) as MonitoringConfigPatch | null,
    machine: row.overrides as MonitoringConfigPatch,
    platform: machinePlatform,
    supportedCollectors: row.reportedSupportedCollectors,
  })
  const supports = supportsManagedConfig(machine)
  const desiredConfig = row.mode === 'managed' ? parseStoredConfig(row.desiredConfig) : null
  const appliedConfig = parseStoredConfig(row.appliedConfig)
  const changesFromApplied =
    row.mode === 'managed' && desiredConfig && appliedConfig
      ? diffMonitoringConfigs(appliedConfig, desiredConfig)
      : row.mode === 'managed' && desiredConfig && !appliedConfig
        ? diffMonitoringConfigs(
            resolveMonitoringConfig({
              platform: machinePlatform,
              supportedCollectors: row.reportedSupportedCollectors,
            }).config,
            desiredConfig,
          )
        : []
  const collectorRows = db
    .select()
    .from(machineCollectors)
    .where(eq(machineCollectors.machineId, machine.id))
    .all()
  const reported: AgentConfigurationReportedStateDTO = {
    supportedCollectors: row.reportedSupportedCollectors
      ? [...row.reportedSupportedCollectors]
      : null,
    activeCollectors: row.reportedActiveCollectors ? [...row.reportedActiveCollectors] : null,
    collectors: collectorRows.map((collector) => ({
      key: collector.key,
      available: collector.available,
      supported: collector.supported,
      reason: collector.reason,
      detail: collector.detail,
      lastSuccessAt: collector.lastSuccessAt,
      lastErrorAt: collector.lastErrorAt,
      lastError: collector.lastError,
    })),
    lastAppliedRevision: row.appliedRevision,
    appliedAt: row.appliedAt,
    appliedStatus: row.appliedStatus,
    appliedReasonCode: row.appliedReasonCode,
    limitations: ((row.appliedLimitations ?? []) as ConfigLimitation[]).slice(),
    rejectedRevision:
      row.deliveryStatus === 'rejected' || row.lastFailureCode ? row.lastFailureRevision : null,
    rejectedReasonCode: row.deliveryStatus === 'rejected' ? row.lastFailureCode : null,
    rejectedAt: row.deliveryStatus === 'rejected' ? row.lastFailureAt : null,
    effectiveConfig: appliedConfig,
  }
  const heartbeatMs = effectiveHeartbeatMsForMachine(db, machine.id)
  const windows = effectiveAvailabilityWindows(
    machine.unreachableAfterSeconds,
    machine.offlineAfterSeconds,
    heartbeatMs,
  )
  const availability: AgentConfigurationAvailabilityDTO = {
    heartbeatIntervalMs: heartbeatMs,
    configuredUnreachableAfterSeconds: machine.unreachableAfterSeconds,
    configuredOfflineAfterSeconds: machine.offlineAfterSeconds,
    effectiveUnreachableAfterSeconds: windows.unreachableSeconds,
    effectiveOfflineAfterSeconds: windows.offlineSeconds,
  }
  let deliveryStatus = row.deliveryStatus as MachineConfigurationDTO['deliveryStatus']
  if (!supports && machine.agentVersion !== null && deliveryStatus !== 'unsupported') {
    deliveryStatus = 'unsupported'
  }
  return {
    machineId: machine.id,
    machineName: machine.displayName,
    hostname: machine.hostname,
    platform: {
      os: machine.os,
      architecture: machine.architecture,
      platform: resolvePlatform({
        platform: machine.platform,
        os: machine.os,
        capabilities: machine.capabilities,
      }),
    },
    machineStatus: machine.status,
    agentVersion: machine.agentVersion,
    protocolVersion: machine.protocolVersion,
    supportsManagement: supports,
    ownership: row.mode as 'local' | 'managed',
    mode: row.mode as 'local' | 'managed',
    profileId: row.profileId,
    profileName: profile?.name ?? null,
    overrides: row.overrides as MonitoringConfigPatch,
    version: row.version,
    generation: row.generation,
    desiredRevision: row.desiredRevision,
    desiredDigest: row.desiredDigest,
    desiredConfig,
    resolvedConfig: layers.config,
    origins: layers.origins as Record<string, ConfigOrigin>,
    appliedRevision: row.appliedRevision,
    appliedDigest: row.appliedDigest,
    appliedAt: row.appliedAt,
    appliedConfig,
    appliedStatus: row.appliedStatus,
    appliedReasonCode: row.appliedReasonCode,
    appliedLimitations: ((row.appliedLimitations ?? []) as ConfigLimitation[]).slice(),
    changesFromApplied,
    deliveryStatus,
    lastAttemptAt: row.lastAttemptAt,
    lastFailureCode: row.lastFailureCode,
    lastFailureRevision: row.lastFailureRevision,
    lastFailureAt: row.lastFailureAt,
    retryCount: row.retryCount,
    nextRetryAt: row.nextRetryAt,
    lastAckAt: row.lastAckAt,
    reported,
    availability,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
  }
}

export function machineConfigSummary(
  db: AppDatabase,
  machine: MachineRow,
  row: StateRow,
): MachineConfigurationSummaryDTO {
  const profile = row.profileId
    ? db
        .select({ name: agentConfigurationProfiles.name })
        .from(agentConfigurationProfiles)
        .where(eq(agentConfigurationProfiles.id, row.profileId))
        .get()
    : undefined
  const supports = supportsManagedConfig(machine)
  let deliveryStatus = row.deliveryStatus as MachineConfigurationSummaryDTO['deliveryStatus']
  if (!supports && machine.agentVersion !== null && deliveryStatus !== 'unsupported') {
    deliveryStatus = 'unsupported'
  }
  return {
    machineId: machine.id,
    machineName: machine.displayName,
    hostname: machine.hostname,
    platform: {
      os: machine.os,
      architecture: machine.architecture,
      platform: resolvePlatform({
        platform: machine.platform,
        os: machine.os,
        capabilities: machine.capabilities,
      }),
    },
    machineStatus: machine.status,
    agentVersion: machine.agentVersion,
    protocolVersion: machine.protocolVersion,
    supportsManagement: supports,
    ownership: row.mode as 'local' | 'managed',
    profileId: row.profileId,
    profileName: profile?.name ?? null,
    desiredRevision: row.desiredRevision,
    appliedRevision: row.appliedRevision,
    appliedAt: row.appliedAt,
    deliveryStatus,
    appliedStatus: row.appliedStatus,
    appliedReasonCode: row.appliedReasonCode,
    lastAttemptAt: row.lastAttemptAt,
    lastFailureCode: row.lastFailureCode,
    lastFailureRevision: row.lastFailureRevision,
    lastFailureAt: row.lastFailureAt,
    lastAckAt: row.lastAckAt,
    version: row.version,
    updatedAt: row.updatedAt,
  }
}

export function buildOverview(
  db: AppDatabase,
  machineRows: MachineRow[],
  stateFor: (machineId: string) => StateRow,
): AgentConfigurationOverviewDTO {
  const summaries = machineRows.map((machine) =>
    machineConfigSummary(db, machine, stateFor(machine.id)),
  )
  const summary = {
    total: summaries.length,
    managed: 0,
    local: 0,
    synchronized: 0,
    limited: 0,
    pending: 0,
    applying: 0,
    offlinePending: 0,
    rejected: 0,
    outOfSync: 0,
    unsupported: 0,
  }
  for (const item of summaries) {
    if (item.ownership === 'managed') summary.managed += 1
    else summary.local += 1
    switch (item.deliveryStatus) {
      case 'synchronized':
        summary.synchronized += 1
        break
      case 'limited':
        summary.limited += 1
        break
      case 'rejected':
        summary.rejected += 1
        break
      case 'out-of-sync':
        summary.outOfSync += 1
        break
      case 'unsupported':
        summary.unsupported += 1
        break
      case 'pending':
      case 'delivering':
      case 'awaiting-ack':
        summary.pending += 1
        summary.applying += 1
        break
      case 'pending-reconnect':
        summary.pending += 1
        summary.offlinePending += 1
        break
      default:
        break
    }
  }
  const defaults = getDefaultsRow(db)
  const profilesCount = db.select().from(agentConfigurationProfiles).all().length
  return {
    generatedAt: Date.now(),
    summary,
    defaults: { version: defaults?.version ?? 1, updatedAt: defaults?.updatedAt ?? null },
    profilesCount,
    machines: summaries,
  }
}

export { configDigest }
