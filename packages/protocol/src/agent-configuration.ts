import {
  AGENT_PLATFORMS,
  AGENT_UPDATE_CAPABILITY,
  type AgentPlatform,
  PLATFORM_WINDOWS_CAPABILITY,
} from '@monitoring/shared'
import { z } from 'zod'

export type { AgentPlatform }
export { AGENT_PLATFORMS, AGENT_UPDATE_CAPABILITY, PLATFORM_WINDOWS_CAPABILITY }

/**
 * Canonical agent runtime collector catalog.
 *
 * The Go runtime is the source of truth for what collectors actually exist and
 * what bounds they enforce. `packages/protocol/fixtures/agent-configuration-catalog.json`
 * is generated from this definition and compared against the Go catalog by the
 * cross-language protocol contract test (`bun run test:protocol`).
 */
export const HEARTBEAT_SETTING_KEY = 'heartbeat'
export const MONITORING_CONFIG_SCHEMA_VERSION = 1
export const MONITORING_CONFIG_CAPABILITY = 'monitoring_config.v1'

export const COLLECTOR_CATALOG = [
  {
    id: 'cpu',
    displayName: 'CPU',
    description: 'CPU utilization, load averages and per-core usage.',
    category: 'compute',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 5000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'low',
    localPermissions: 'none',
  },
  {
    id: 'memory',
    displayName: 'Memory',
    description: 'RAM, cache, buffers and swap usage.',
    category: 'compute',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 5000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'low',
    localPermissions: 'none',
  },
  {
    id: 'network',
    displayName: 'Network',
    description: 'Interface throughput, link state and accounting counters.',
    category: 'network',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 5000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'low',
    localPermissions: 'none',
  },
  {
    id: 'diskio',
    displayName: 'Disk I/O',
    description: 'Block device read/write throughput, operations and latency.',
    category: 'storage',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 5000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'low',
    localPermissions: 'none',
  },
  {
    id: 'filesystem',
    displayName: 'Filesystems',
    description: 'Mounted filesystem capacity and usage.',
    category: 'storage',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 30000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'low',
    localPermissions: 'none',
  },
  {
    id: 'docker',
    displayName: 'Docker',
    description: 'Docker container inventory and resource usage.',
    category: 'containers',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 15000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'medium',
    localPermissions: 'docker socket access',
  },
  {
    id: 'systemd',
    displayName: 'Systemd services',
    description: 'Systemd unit state for monitored services.',
    category: 'system',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 30000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'medium',
    localPermissions: 'systemd D-Bus access',
  },
  {
    id: 'temperature',
    displayName: 'Temperature',
    description: 'Hardware and CPU thermal sensor temperatures.',
    category: 'hardware',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 15000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'low',
    localPermissions: 'thermal sysfs access',
  },
  {
    id: 'hardware',
    displayName: 'Hardware inventory',
    description: 'CPU, memory module, motherboard, BIOS and storage inventory.',
    category: 'hardware',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 86400000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'medium',
    localPermissions: 'read-only hardware interfaces',
  },
  {
    id: 'updates',
    displayName: 'Package updates',
    description: 'Pending operating system package updates and reboot state.',
    category: 'software',
    platforms: ['linux'],
    defaultEnabled: true,
    defaultIntervalMs: 21600000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'high',
    localPermissions: 'package manager metadata access',
  },
  {
    id: 'gpu',
    displayName: 'GPU',
    description: 'GPU utilization, memory, temperature and power.',
    category: 'hardware',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 15000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'medium',
    localPermissions: 'GPU driver tooling access',
  },
  {
    id: 'tailscale',
    displayName: 'Tailscale',
    description: 'Tailscale node identity and peer summary.',
    category: 'network',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 60000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'low',
    localPermissions: 'tailscale CLI access',
  },
  {
    id: 'processes',
    displayName: 'Processes',
    description: 'Process list and per-process resource snapshots.',
    category: 'system',
    platforms: ['linux', 'windows'],
    defaultEnabled: true,
    defaultIntervalMs: 5000,
    minIntervalMs: 2000,
    maxIntervalMs: 86400000,
    configurableInterval: true,
    dependencies: [],
    resourceImpact: 'medium',
    localPermissions: 'procfs read access',
  },
] as const

export type CollectorCatalogEntry = (typeof COLLECTOR_CATALOG)[number]
export type CollectorId = CollectorCatalogEntry['id']

export const COLLECTOR_IDS = COLLECTOR_CATALOG.map((entry) => entry.id) as [
  CollectorId,
  ...CollectorId[],
]

/** Collector identifiers supported on a canonical agent platform. */
export function collectorIdsForPlatform(platform: string | null | undefined): CollectorId[] {
  if (!platform) return [...COLLECTOR_IDS]
  const normalized = platform.trim().toLowerCase()
  if (!(AGENT_PLATFORMS as readonly string[]).includes(normalized)) return [...COLLECTOR_IDS]
  return COLLECTOR_CATALOG.filter((entry) =>
    (entry.platforms as readonly string[]).includes(normalized),
  ).map((entry) => entry.id)
}

export function isCollectorSupportedOnPlatform(
  id: string,
  platform: string | null | undefined,
): boolean {
  if (!platform) return true
  const normalized = platform.trim().toLowerCase()
  if (!(AGENT_PLATFORMS as readonly string[]).includes(normalized)) return true
  return collectorIdsForPlatform(normalized).includes(id as CollectorId)
}

export const HEARTBEAT_INTERVAL_SETTINGS = {
  key: HEARTBEAT_SETTING_KEY,
  displayName: 'Heartbeat interval',
  description: 'How often agents send an authenticated heartbeat and presence update.',
  defaultIntervalMs: 10000,
  minIntervalMs: 5000,
  maxIntervalMs: 60000,
  configurableInterval: true,
} as const

export const MONITORING_INTERVAL_SETTINGS = [
  ...COLLECTOR_CATALOG.map((entry) => ({
    key: entry.id,
    displayName: entry.displayName,
    description: `Collection interval for ${entry.displayName}.`,
    defaultIntervalMs: entry.defaultIntervalMs,
    minIntervalMs: entry.minIntervalMs,
    maxIntervalMs: entry.maxIntervalMs,
    configurableInterval: entry.configurableInterval,
  })),
  HEARTBEAT_INTERVAL_SETTINGS,
] as const

export type MonitoringIntervalKey = CollectorId | typeof HEARTBEAT_SETTING_KEY

export const MONITORING_INTERVAL_KEYS = [...COLLECTOR_IDS, HEARTBEAT_SETTING_KEY] as unknown as [
  MonitoringIntervalKey,
  ...MonitoringIntervalKey[],
]

export const MONITORING_LIMITS = {
  monitoredServices: 128,
  monitoredServiceLength: 256,
  accountingInterfaces: 32,
  accountingInterfaceLength: 64,
  historyPageSize: 50,
  historyPageMax: 100,
  bulkMachines: 200,
  maxRetentionPerMachine: 200,
} as const

export const PROFILES_STARTER_TEMPLATES = [
  {
    id: 'standard-server',
    name: 'Standard server',
    description: 'Balanced defaults for a general-purpose Linux server.',
    settings: {
      intervals: {
        cpu: 5000,
        memory: 5000,
        network: 5000,
        diskio: 5000,
        filesystem: 30000,
        docker: 15000,
        systemd: 30000,
        temperature: 15000,
        hardware: 86400000,
        updates: 21600000,
        gpu: 15000,
        tailscale: 60000,
        processes: 5000,
        heartbeat: 10000,
      },
    },
  },
  {
    id: 'high-frequency',
    name: 'High-frequency',
    description: 'Faster collection for latency-sensitive or heavily used systems.',
    settings: {
      intervals: {
        cpu: 2000,
        memory: 2000,
        network: 2000,
        diskio: 2000,
        processes: 2000,
        filesystem: 10000,
        heartbeat: 5000,
      },
    },
  },
  {
    id: 'low-resource',
    name: 'Low-resource',
    description: 'Reduced collection cadence and optional workloads disabled for small hosts.',
    settings: {
      enabledCollectors: [
        'cpu',
        'memory',
        'network',
        'diskio',
        'filesystem',
        'systemd',
        'temperature',
        'hardware',
        'tailscale',
      ],
      intervals: {
        cpu: 15000,
        memory: 15000,
        network: 15000,
        diskio: 15000,
        filesystem: 60000,
        systemd: 60000,
        temperature: 60000,
        hardware: 86400000,
        tailscale: 300000,
        heartbeat: 15000,
      },
    },
  },
  {
    id: 'desktop',
    name: 'Desktop',
    description: 'More frequent hardware, GPU and process visibility for workstations.',
    settings: {
      intervals: {
        cpu: 3000,
        memory: 3000,
        network: 5000,
        diskio: 5000,
        filesystem: 30000,
        docker: 15000,
        systemd: 30000,
        temperature: 10000,
        hardware: 3600000,
        updates: 21600000,
        gpu: 5000,
        tailscale: 60000,
        processes: 5000,
        heartbeat: 10000,
      },
    },
  },
  {
    id: 'storage',
    name: 'Storage server',
    description: 'Closer filesystem, disk and SMART inventory tracking for storage hosts.',
    settings: {
      intervals: {
        cpu: 5000,
        memory: 5000,
        network: 5000,
        diskio: 3000,
        filesystem: 15000,
        hardware: 43200000,
        heartbeat: 10000,
      },
    },
  },
] as const

const collectorIdSchema = z.enum(COLLECTOR_IDS)
const completeIntervalsSchema = z.object(
  Object.fromEntries(
    MONITORING_INTERVAL_KEYS.map((key) => [key, z.number().int().positive()]),
  ) as Record<MonitoringIntervalKey, z.ZodNumber>,
)

const partialIntervalsSchema = z
  .object(
    Object.fromEntries(
      MONITORING_INTERVAL_KEYS.map((key) => [key, z.number().int().positive().optional()]),
    ) as Record<MonitoringIntervalKey, z.ZodOptional<z.ZodNumber>>,
  )
  .strict()

const serviceSchema = z.string().min(1).max(MONITORING_LIMITS.monitoredServiceLength)
const interfaceSchema = z.string().min(1).max(MONITORING_LIMITS.accountingInterfaceLength)

export const MonitoringConfigSchema = z
  .object({
    intervals: completeIntervalsSchema.strict(),
    enabledCollectors: z.array(collectorIdSchema).max(COLLECTOR_IDS.length),
    monitoredServices: z.array(serviceSchema).max(MONITORING_LIMITS.monitoredServices),
    accountingInterfaces: z.array(interfaceSchema).max(MONITORING_LIMITS.accountingInterfaces),
  })
  .strict()
export type MonitoringConfig = z.infer<typeof MonitoringConfigSchema>

/**
 * A patch is opt-in per field: omitted properties inherit from lower layers.
 * Explicit empty arrays and explicit false values are meaningful and retained.
 */
export const MonitoringConfigPatchSchema = z
  .object({
    intervals: partialIntervalsSchema.optional(),
    enabledCollectors: z.array(collectorIdSchema).max(COLLECTOR_IDS.length).optional(),
    monitoredServices: z.array(serviceSchema).max(MONITORING_LIMITS.monitoredServices).optional(),
    accountingInterfaces: z
      .array(interfaceSchema)
      .max(MONITORING_LIMITS.accountingInterfaces)
      .optional(),
  })
  .strict()
export type MonitoringConfigPatch = z.infer<typeof MonitoringConfigPatchSchema>

export const MONITORING_PATCH_FIELDS = [
  'enabledCollectors',
  'monitoredServices',
  'accountingInterfaces',
  ...MONITORING_INTERVAL_KEYS.map((key) => `intervals.${key}`),
] as const
export type MonitoringPatchField = (typeof MONITORING_PATCH_FIELDS)[number]

export const ConfigOriginSchema = z.enum([
  'built-in',
  'global',
  'profile',
  'machine',
  'local-config',
  'local-restriction',
  'unsupported',
])
export type ConfigOrigin = z.infer<typeof ConfigOriginSchema>

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)

export const MonitoringConfigSnapshotSchema = z
  .object({
    schemaVersion: z.literal(MONITORING_CONFIG_SCHEMA_VERSION),
    mode: z.enum(['managed', 'local']),
    revision: z.number().int().nonnegative(),
    generation: z.string().min(1).max(64),
    digest: digestSchema,
    config: MonitoringConfigSchema.nullable(),
  })
  .strict()
  .superRefine((snapshot, context) => {
    if (snapshot.mode === 'managed' && snapshot.config === null) {
      context.addIssue({
        code: 'custom',
        path: ['config'],
        message: 'managed snapshot requires an effective configuration',
      })
    }
    if (snapshot.mode === 'local' && snapshot.config !== null) {
      context.addIssue({
        code: 'custom',
        path: ['config'],
        message: 'local snapshot must not include a managed configuration',
      })
    }
    if (snapshot.mode === 'managed' && snapshot.revision < 1) {
      context.addIssue({
        code: 'custom',
        path: ['revision'],
        message: 'managed snapshot revision must be positive',
      })
    }
  })
export type MonitoringConfigSnapshot = z.infer<typeof MonitoringConfigSnapshotSchema>

export const CONFIG_APPLIED_REASON_CODES = [
  'applied',
  'unchanged',
  'invalid_config',
  'unsupported_schema_version',
  'unsupported_collector',
  'invalid_interval',
  'local_restriction',
  'blocked_local',
  'stale_revision',
  'revision_conflict',
  'invalid_digest',
  'persistence_failure',
  'invalid_snapshot',
] as const
export const ConfigAppliedReasonCodeSchema = z.enum(CONFIG_APPLIED_REASON_CODES)
export type ConfigAppliedReasonCode = z.infer<typeof ConfigAppliedReasonCodeSchema>

export const CONFIG_LIMITATION_CODES = [
  'collector_blocked_by_local_restriction',
  'interval_raised_to_local_minimum',
] as const
export const ConfigLimitationCodeSchema = z.enum(CONFIG_LIMITATION_CODES)
export type ConfigLimitationCode = z.infer<typeof ConfigLimitationCodeSchema>

export const ConfigLimitationSchema = z
  .object({
    code: ConfigLimitationCodeSchema,
    collector: z.string().min(1).max(64).optional(),
    field: z.string().min(1).max(64).optional(),
  })
  .strict()
export type ConfigLimitation = z.infer<typeof ConfigLimitationSchema>

export const ConfigAppliedMessageSchema = z
  .object({
    type: z.literal('config_applied'),
    seq: z.number().int().positive(),
    bootId: z.string().min(1).max(128),
    sessionId: z.string().min(8).max(128),
    schemaVersion: z.number().int().positive(),
    revision: z.number().int().min(-1),
    generation: z.string().min(1).max(64),
    digest: z.string().min(1).max(128),
    appliedAt: z.number().int().nonnegative(),
    status: z.enum(['applied', 'limited', 'rejected']),
    reasonCode: ConfigAppliedReasonCodeSchema,
    limitations: z.array(ConfigLimitationSchema).max(64).optional(),
    effectiveConfig: MonitoringConfigSchema.nullable().optional(),
    supportedCollectors: z.array(collectorIdSchema).max(COLLECTOR_IDS.length).optional(),
    activeCollectors: z.array(collectorIdSchema).max(COLLECTOR_IDS.length).optional(),
  })
  .strict()
export type ConfigAppliedMessage = z.infer<typeof ConfigAppliedMessageSchema>

/** Stable JSON serialization used for canonical config digests. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Canonical payload hashed into the snapshot digest (domain-separated by mode). */
export function monitoringDigestPayload(
  mode: 'managed' | 'local',
  config: MonitoringConfig | null,
): string {
  return stableJson({ mode, config: mode === 'local' ? null : config })
}

export interface MonitoringValidationIssue {
  field: string
  code:
    | 'unknown-setting'
    | 'unknown-collector'
    | 'duplicate-collector'
    | 'invalid-interval'
    | 'interval-out-of-bounds'
    | 'invalid-service'
    | 'invalid-interface'
    | 'unsupported_collector'
    | 'invalid_configuration'
    | 'local_ownership'
    | 'invalid_profile'
  message: string
}

const collectorMap = new Map<string, CollectorCatalogEntry>(
  COLLECTOR_CATALOG.map((entry) => [entry.id, entry]),
)
const intervalBounds = new Map<string, { min: number; max: number }>(
  MONITORING_INTERVAL_SETTINGS.map((entry) => [
    entry.key,
    { min: entry.minIntervalMs, max: entry.maxIntervalMs },
  ]),
)

export function collectorById(id: string): CollectorCatalogEntry | undefined {
  return collectorMap.get(id as CollectorId)
}

export function intervalBoundsFor(key: string): { min: number; max: number } | undefined {
  return intervalBounds.get(key)
}

/** Validates a complete effective configuration without silently clamping values. */
export function validateMonitoringConfig(config: unknown): {
  ok: boolean
  config?: MonitoringConfig
  issues: MonitoringValidationIssue[]
} {
  const issues: MonitoringValidationIssue[] = []
  const parsed = MonitoringConfigSchema.safeParse(config)
  if (!parsed.success) {
    // Fall through to detailed field checks so callers get actionable issues.
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
      return {
        ok: false,
        issues: [
          { field: 'config', code: 'invalid-service', message: 'Configuration must be an object' },
        ],
      }
    }
  }
  const input = config as Record<string, unknown>
  const intervals = input.intervals
  if (intervals === null || typeof intervals !== 'object' || Array.isArray(intervals)) {
    issues.push({
      field: 'intervals',
      code: 'invalid-interval',
      message: 'intervals must be an object',
    })
  } else {
    const intervalRecord = intervals as Record<string, unknown>
    for (const key of Object.keys(intervalRecord)) {
      const bounds = intervalBounds.get(key)
      if (!bounds) {
        issues.push({
          field: `intervals.${key}`,
          code: 'unknown-setting',
          message: `Unknown interval setting "${key}"`,
        })
        continue
      }
      const value = intervalRecord[key]
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        issues.push({
          field: `intervals.${key}`,
          code: 'invalid-interval',
          message: 'Interval must be an integer number of milliseconds',
        })
      } else if (value < bounds.min || value > bounds.max) {
        issues.push({
          field: `intervals.${key}`,
          code: 'interval-out-of-bounds',
          message: `Interval must be between ${bounds.min} and ${bounds.max} ms`,
        })
      }
    }
    for (const key of intervalBounds.keys()) {
      if (!(key in intervalRecord)) {
        issues.push({
          field: `intervals.${key}`,
          code: 'invalid-interval',
          message: `Missing required interval "${key}"`,
        })
      }
    }
  }

  const enabled = input.enabledCollectors
  if (!Array.isArray(enabled)) {
    issues.push({
      field: 'enabledCollectors',
      code: 'unknown-collector',
      message: 'enabledCollectors must be an array of collector identifiers',
    })
  } else {
    const seen = new Set<string>()
    for (const value of enabled) {
      if (typeof value !== 'string' || !collectorMap.has(value)) {
        issues.push({
          field: 'enabledCollectors',
          code: 'unknown-collector',
          message: `Unsupported collector "${String(value)}"`,
        })
        continue
      }
      if (seen.has(value)) {
        issues.push({
          field: 'enabledCollectors',
          code: 'duplicate-collector',
          message: `Collector "${value}" is listed more than once`,
        })
      }
      seen.add(value)
    }
  }

  const services = input.monitoredServices
  if (
    !Array.isArray(services) ||
    services.length > MONITORING_LIMITS.monitoredServices ||
    services.some(
      (value) =>
        typeof value !== 'string' ||
        value.length === 0 ||
        value.length > MONITORING_LIMITS.monitoredServiceLength ||
        value.trim() !== value,
    )
  ) {
    issues.push({
      field: 'monitoredServices',
      code: 'invalid-service',
      message: `Monitored services must be up to ${MONITORING_LIMITS.monitoredServices} trimmed names of at most ${MONITORING_LIMITS.monitoredServiceLength} characters`,
    })
  }

  const interfaces = input.accountingInterfaces
  if (
    !Array.isArray(interfaces) ||
    interfaces.length > MONITORING_LIMITS.accountingInterfaces ||
    interfaces.some(
      (value) =>
        typeof value !== 'string' ||
        value.length === 0 ||
        value.length > MONITORING_LIMITS.accountingInterfaceLength ||
        value.trim() !== value,
    )
  ) {
    issues.push({
      field: 'accountingInterfaces',
      code: 'invalid-interface',
      message: `Accounting interfaces must be up to ${MONITORING_LIMITS.accountingInterfaces} trimmed names of at most ${MONITORING_LIMITS.accountingInterfaceLength} characters`,
    })
  }

  if (parsed.success && issues.length === 0) {
    return { ok: true, config: normalizeMonitoringConfig(parsed.data), issues }
  }
  return { ok: false, issues }
}

/**
 * Canonicalizes collection order. Array settings replace rather than extend,
 * and collection order is not semantically meaningful for collector behaviour.
 */
export function normalizeMonitoringConfig(config: MonitoringConfig): MonitoringConfig {
  const intervals: Record<string, number> = {}
  for (const key of MONITORING_INTERVAL_KEYS) intervals[key] = config.intervals[key]
  const enabled = new Set(config.enabledCollectors)
  return {
    intervals: intervals as MonitoringConfig['intervals'],
    enabledCollectors: COLLECTOR_IDS.filter((id) => enabled.has(id)),
    monitoredServices: [...new Set(config.monitoredServices)].sort(),
    accountingInterfaces: [...new Set(config.accountingInterfaces)].sort(),
  }
}

export function catalogSnapshot() {
  return {
    capability: MONITORING_CONFIG_CAPABILITY,
    schemaVersion: MONITORING_CONFIG_SCHEMA_VERSION,
    collectors: COLLECTOR_CATALOG,
    heartbeat: HEARTBEAT_INTERVAL_SETTINGS,
    intervalSettings: MONITORING_INTERVAL_SETTINGS,
    templates: PROFILES_STARTER_TEMPLATES,
    limits: MONITORING_LIMITS,
  }
}
