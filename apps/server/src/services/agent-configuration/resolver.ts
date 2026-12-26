import { createHash } from 'node:crypto'
import {
  COLLECTOR_CATALOG,
  COLLECTOR_IDS,
  type CollectorId,
  type ConfigOrigin,
  collectorIdsForPlatform,
  HEARTBEAT_SETTING_KEY,
  MONITORING_INTERVAL_KEYS,
  MONITORING_LIMITS,
  MONITORING_PATCH_FIELDS,
  type MonitoringConfig,
  type MonitoringConfigPatch,
  type MonitoringPatchField,
  type MonitoringValidationIssue,
  monitoringDigestPayload,
  normalizeMonitoringConfig,
} from '@monitoring/protocol'

export function builtinMonitoringConfig(): MonitoringConfig {
  const intervals: Record<string, number> = Object.fromEntries(
    COLLECTOR_CATALOG.map((entry) => [entry.id, entry.defaultIntervalMs]),
  )
  intervals[HEARTBEAT_SETTING_KEY] = 10000
  return normalizeMonitoringConfig({
    intervals: intervals as unknown as MonitoringConfig['intervals'],
    enabledCollectors: [...COLLECTOR_IDS],
    monitoredServices: [],
    accountingInterfaces: [],
  })
}

export type ConfigOrigins = Record<string, ConfigOrigin>

function clonePatch(patch: MonitoringConfigPatch): MonitoringConfigPatch {
  const next: MonitoringConfigPatch = {}
  if (patch.intervals) {
    next.intervals = {}
    for (const key of Object.keys(patch.intervals) as Array<keyof typeof patch.intervals>) {
      const value = patch.intervals[key]
      if (value !== undefined) next.intervals[key] = value
    }
    if (Object.keys(next.intervals).length === 0) delete next.intervals
  }
  if (patch.enabledCollectors !== undefined)
    next.enabledCollectors = [...patch.enabledCollectors] as CollectorId[]
  if (patch.monitoredServices !== undefined) next.monitoredServices = [...patch.monitoredServices]
  if (patch.accountingInterfaces !== undefined)
    next.accountingInterfaces = [...patch.accountingInterfaces]
  return next
}

export function validateConfigPatch(patch: unknown): {
  ok: boolean
  patch?: MonitoringConfigPatch
  issues: MonitoringValidationIssue[]
} {
  const issues: MonitoringValidationIssue[] = []
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return {
      ok: false,
      issues: [
        { field: 'settings', code: 'unknown-setting', message: 'Settings must be an object' },
      ],
    }
  }
  const input = patch as Record<string, unknown>
  const allowed = new Set([
    'intervals',
    'enabledCollectors',
    'monitoredServices',
    'accountingInterfaces',
  ])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      issues.push({
        field: key,
        code: 'unknown-setting',
        message: `Unknown configuration setting "${key}"`,
      })
    }
  }
  if (input.intervals !== undefined) {
    if (
      input.intervals === null ||
      typeof input.intervals !== 'object' ||
      Array.isArray(input.intervals)
    ) {
      issues.push({
        field: 'intervals',
        code: 'invalid-interval',
        message: 'intervals must be an object',
      })
    } else {
      for (const [key, value] of Object.entries(input.intervals as Record<string, unknown>)) {
        const entry = COLLECTOR_CATALOG.find((item) => item.id === key)
        const bounds =
          key === HEARTBEAT_SETTING_KEY
            ? { minIntervalMs: 5000, maxIntervalMs: 60000 }
            : entry
              ? { minIntervalMs: entry.minIntervalMs, maxIntervalMs: entry.maxIntervalMs }
              : null
        if (!bounds) {
          issues.push({
            field: `intervals.${key}`,
            code: 'unknown-setting',
            message: `Unknown interval setting "${key}"`,
          })
          continue
        }
        if (typeof value !== 'number' || !Number.isInteger(value)) {
          issues.push({
            field: `intervals.${key}`,
            code: 'invalid-interval',
            message: 'Interval must be an integer number of milliseconds',
          })
        } else if (value < bounds.minIntervalMs || value > bounds.maxIntervalMs) {
          issues.push({
            field: `intervals.${key}`,
            code: 'interval-out-of-bounds',
            message: `Interval must be between ${bounds.minIntervalMs} and ${bounds.maxIntervalMs} ms`,
          })
        }
      }
    }
  }
  if (input.enabledCollectors !== undefined) {
    if (!Array.isArray(input.enabledCollectors)) {
      issues.push({
        field: 'enabledCollectors',
        code: 'unknown-collector',
        message: 'enabledCollectors must be an array',
      })
    } else {
      const seen = new Set<string>()
      for (const value of input.enabledCollectors) {
        if (typeof value !== 'string' || !COLLECTOR_IDS.includes(value as CollectorId)) {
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
  }
  for (const field of ['monitoredServices', 'accountingInterfaces'] as const) {
    const value = input[field]
    if (value === undefined) continue
    const limit =
      field === 'monitoredServices'
        ? MONITORING_LIMITS.monitoredServices
        : MONITORING_LIMITS.accountingInterfaces
    const maxLength =
      field === 'monitoredServices'
        ? MONITORING_LIMITS.monitoredServiceLength
        : MONITORING_LIMITS.accountingInterfaceLength
    if (!Array.isArray(value) || value.length > limit) {
      issues.push({
        field,
        code: field === 'monitoredServices' ? 'invalid-service' : 'invalid-interface',
        message: `${field} must be an array of at most ${limit} entries`,
      })
      continue
    }
    const seen = new Set<string>()
    for (const item of value) {
      if (
        typeof item !== 'string' ||
        item.length === 0 ||
        item.length > maxLength ||
        item.trim() !== item
      ) {
        issues.push({
          field,
          code: field === 'monitoredServices' ? 'invalid-service' : 'invalid-interface',
          message: `${field} entries must be trimmed strings of at most ${maxLength} characters`,
        })
        continue
      }
      if (seen.has(item)) {
        issues.push({
          field,
          code: field === 'monitoredServices' ? 'invalid-service' : 'invalid-interface',
          message: `Duplicate entry "${item}" in ${field}`,
        })
      }
      seen.add(item)
    }
  }
  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, patch: normalizePatch(input as MonitoringConfigPatch), issues: [] }
}

export function normalizePatch(patch: MonitoringConfigPatch): MonitoringConfigPatch {
  const next = clonePatch(patch)
  if (next.intervals) {
    const sorted: Partial<MonitoringConfig['intervals']> = {}
    for (const key of MONITORING_INTERVAL_KEYS) {
      if (next.intervals[key] !== undefined) sorted[key] = next.intervals[key]
    }
    if (Object.keys(sorted).length > 0) next.intervals = sorted
    else delete next.intervals
  }
  if (next.enabledCollectors !== undefined) {
    const set = new Set(next.enabledCollectors)
    next.enabledCollectors = COLLECTOR_IDS.filter((id) => set.has(id))
  }
  if (next.monitoredServices !== undefined)
    next.monitoredServices = [...new Set(next.monitoredServices)].sort()
  if (next.accountingInterfaces !== undefined)
    next.accountingInterfaces = [...new Set(next.accountingInterfaces)].sort()
  return next
}

export function patchIsEmpty(patch: MonitoringConfigPatch | null | undefined): boolean {
  if (!patch) return true
  return (
    Object.keys(patch).length === 0 ||
    (!patch.enabledCollectors &&
      !patch.monitoredServices &&
      !patch.accountingInterfaces &&
      (!patch.intervals || Object.keys(patch.intervals).length === 0))
  )
}

export function patchFingerprintValue(patch: MonitoringConfigPatch | null | undefined): string {
  return JSON.stringify(normalizePatch(patch ?? {}))
}

/** Removes explicit fields (e.g. `intervals.cpu`, `monitoredServices`) from a patch. */
export function resetPatchFields(
  patch: MonitoringConfigPatch,
  fields: readonly string[],
): MonitoringConfigPatch {
  const next = normalizePatch(patch)
  for (const rawField of fields) {
    const field = rawField.trim()
    if (field === 'intervals') {
      delete next.intervals
      continue
    }
    if (field.startsWith('intervals.')) {
      const key = field.slice('intervals.'.length) as keyof MonitoringConfig['intervals']
      if (next.intervals) {
        delete next.intervals[key]
        if (Object.keys(next.intervals).length === 0) delete next.intervals
      }
      continue
    }
    if (
      field === 'enabledCollectors' ||
      field === 'monitoredServices' ||
      field === 'accountingInterfaces'
    ) {
      delete next[field]
    }
  }
  return normalizePatch(next)
}

export function mergePatches(
  lower: MonitoringConfigPatch,
  upper: MonitoringConfigPatch,
): MonitoringConfigPatch {
  const merged = normalizePatch(lower)
  for (const field of ['enabledCollectors', 'monitoredServices', 'accountingInterfaces'] as const) {
    if (upper[field] !== undefined) {
      ;(merged as Record<string, unknown>)[field] = [...(upper[field] as unknown[])]
    }
  }
  if (upper.intervals) {
    merged.intervals = { ...(merged.intervals ?? {}), ...upper.intervals }
  }
  return normalizePatch(merged)
}

function applyLayer(
  config: MonitoringConfig,
  origins: ConfigOrigins,
  patch: MonitoringConfigPatch | null | undefined,
  origin: ConfigOrigin,
): void {
  if (!patch) return
  if (patch.intervals) {
    for (const [key, value] of Object.entries(patch.intervals)) {
      if (value === undefined) continue
      ;(config.intervals as Record<string, number>)[key] = value
      origins[`intervals.${key}`] = origin
    }
  }
  if (patch.enabledCollectors !== undefined) {
    const set = new Set(patch.enabledCollectors)
    config.enabledCollectors = COLLECTOR_IDS.filter((id) => set.has(id))
    origins.enabledCollectors = origin
  }
  if (patch.monitoredServices !== undefined) {
    config.monitoredServices = [...new Set(patch.monitoredServices)].sort()
    origins.monitoredServices = origin
  }
  if (patch.accountingInterfaces !== undefined) {
    config.accountingInterfaces = [...new Set(patch.accountingInterfaces)].sort()
    origins.accountingInterfaces = origin
  }
}

export interface ResolveLayersInput {
  global?: MonitoringConfigPatch | null
  profile?: MonitoringConfigPatch | null
  machine?: MonitoringConfigPatch | null
  platform?: string | null
  supportedCollectors?: readonly string[] | null
}

export interface ResolvedMonitoringConfig {
  config: MonitoringConfig
  origins: ConfigOrigins
  unsupportedCollectors: string[]
}

/**
 * Remove collectors that a machine's platform catalog or reported supported
 * set cannot run, so the desired managed snapshot and its digest match what
 * the agent will actually accept and echo back.
 */
export function filterConfigForCapabilities(
  config: MonitoringConfig,
  options: { platform?: string | null; supportedCollectors?: readonly string[] | null },
): { config: MonitoringConfig; unsupportedCollectors: string[] } {
  const rawPlatform = options.platform?.trim().toLowerCase() ?? ''
  const knownPlatform = rawPlatform === 'linux' || rawPlatform === 'windows'
  const platformAllowed = knownPlatform
    ? new Set<string>(collectorIdsForPlatform(rawPlatform))
    : null
  const reportedAllowed = options.supportedCollectors ? new Set(options.supportedCollectors) : null
  const unsupported = config.enabledCollectors.filter(
    (id) =>
      (platformAllowed !== null && !platformAllowed.has(id)) ||
      (reportedAllowed !== null && !reportedAllowed.has(id)),
  )
  if (unsupported.length === 0) {
    return { config: normalizeMonitoringConfig(config), unsupportedCollectors: [] }
  }
  const removed = new Set<string>(unsupported)
  const filtered: MonitoringConfig = {
    ...config,
    enabledCollectors: config.enabledCollectors.filter((id) => !removed.has(id)),
  }
  return {
    config: normalizeMonitoringConfig(filtered),
    unsupportedCollectors: [...new Set(unsupported)],
  }
}

export function resolveMonitoringConfig(input: ResolveLayersInput): ResolvedMonitoringConfig {
  const config = builtinMonitoringConfig()
  const origins: ConfigOrigins = {}
  for (const key of MONITORING_INTERVAL_KEYS) origins[`intervals.${key}`] = 'built-in'
  origins.enabledCollectors = 'built-in'
  origins.monitoredServices = 'built-in'
  origins.accountingInterfaces = 'built-in'
  applyLayer(config, origins, input.global, 'global')
  applyLayer(config, origins, input.profile, 'profile')
  applyLayer(config, origins, input.machine, 'machine')
  const filtered = filterConfigForCapabilities(normalizeMonitoringConfig(config), {
    platform: input.platform,
    supportedCollectors: input.supportedCollectors,
  })
  return {
    config: filtered.config,
    origins,
    unsupportedCollectors: filtered.unsupportedCollectors,
  }
}

/** Canonical SHA-256 digest used for reconciliation, not authentication. */
export function configDigest(mode: 'managed' | 'local', config: MonitoringConfig | null): string {
  const normalized = mode === 'managed' && config ? normalizeMonitoringConfig(config) : null
  return createHash('sha256').update(monitoringDigestPayload(mode, normalized)).digest('hex')
}

export function localSnapshotDigest(): string {
  return configDigest('local', null)
}

export interface ConfigFieldChange {
  field: string
  before: unknown
  after: unknown
}

export function diffMonitoringConfigs(
  before: MonitoringConfig,
  after: MonitoringConfig,
): ConfigFieldChange[] {
  const changes: ConfigFieldChange[] = []
  for (const key of MONITORING_INTERVAL_KEYS) {
    if (before.intervals[key] !== after.intervals[key]) {
      changes.push({
        field: `intervals.${key}`,
        before: before.intervals[key],
        after: after.intervals[key],
      })
    }
  }
  if (JSON.stringify(before.enabledCollectors) !== JSON.stringify(after.enabledCollectors)) {
    changes.push({
      field: 'enabledCollectors',
      before: before.enabledCollectors,
      after: after.enabledCollectors,
    })
  }
  if (JSON.stringify(before.monitoredServices) !== JSON.stringify(after.monitoredServices)) {
    changes.push({
      field: 'monitoredServices',
      before: before.monitoredServices,
      after: after.monitoredServices,
    })
  }
  if (JSON.stringify(before.accountingInterfaces) !== JSON.stringify(after.accountingInterfaces)) {
    changes.push({
      field: 'accountingInterfaces',
      before: before.accountingInterfaces,
      after: after.accountingInterfaces,
    })
  }
  return changes
}

export function validatePatchOrThrow(patch: unknown): MonitoringConfigPatch {
  const result = validateConfigPatch(patch)
  if (!result.ok || !result.patch) {
    const issue = result.issues[0]
    const error = new Error(issue?.message ?? 'Invalid configuration settings') as Error & {
      code: string
      status: number
      issues: MonitoringValidationIssue[]
    }
    error.name = 'AgentConfigurationError'
    error.code =
      issue?.code === 'interval-out-of-bounds' ? 'invalid_configuration' : 'invalid_configuration'
    error.status = 400
    error.issues = result.issues
    throw error
  }
  return result.patch
}

export { MONITORING_PATCH_FIELDS, type MonitoringPatchField }
