import type {
  AgentConfigurationCatalogDTO,
  AgentConfigurationDeliveryStatus,
  CollectorCatalogEntry,
  ConfigFieldChangeDTO,
  ConfigOrigin,
  MonitoringConfig,
  MonitoringConfigPatch,
} from '@monitoring/protocol'
import { Badge } from '@/components/ui/badge'
import { ApiError } from '@/lib/api'

export const DELIVERY_LABELS: Record<AgentConfigurationDeliveryStatus, string> = {
  local: 'Locally configured',
  pending: 'Pending',
  delivering: 'Applying',
  'awaiting-ack': 'Applying',
  synchronized: 'Synchronized',
  'pending-reconnect': 'Offline — pending delivery',
  rejected: 'Rejected',
  'out-of-sync': 'Out of sync',
  unsupported: 'Unsupported agent',
  limited: 'Applied with limitations',
}

export const DELIVERY_DESCRIPTIONS: Record<AgentConfigurationDeliveryStatus, string> = {
  local:
    'No centralized configuration is assigned to this machine. Its local agent file is authoritative.',
  pending: 'A new revision was recorded and is waiting to be sent to the agent.',
  delivering: 'The server is sending the latest configuration snapshot to the agent.',
  'awaiting-ack':
    'The snapshot was sent and the server is waiting for a truthful application acknowledgment.',
  synchronized: 'The agent confirmed that it applied the desired revision.',
  'pending-reconnect':
    'The desired revision is stored on the server and will be sent as soon as the agent reconnects.',
  rejected:
    'The agent rejected the desired revision and kept its last working configuration. Automatic retries are stopped.',
  'out-of-sync':
    'Desired and applied revisions differ, or delivery timed out. Review and retry or roll back.',
  unsupported:
    'This agent does not advertise centralized configuration support. Upgrade the agent before managing it centrally.',
  limited: 'The agent applied the revision but local restrictions limited some requested settings.',
}

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning'

const DELIVERY_VARIANTS: Record<AgentConfigurationDeliveryStatus, BadgeVariant> = {
  local: 'secondary',
  pending: 'secondary',
  delivering: 'warning',
  'awaiting-ack': 'warning',
  synchronized: 'success',
  'pending-reconnect': 'warning',
  rejected: 'destructive',
  'out-of-sync': 'destructive',
  unsupported: 'outline',
  limited: 'warning',
}

export function deliveryVariant(status: AgentConfigurationDeliveryStatus): BadgeVariant {
  return DELIVERY_VARIANTS[status] ?? 'outline'
}

export function StatusBadge({ status }: { status: AgentConfigurationDeliveryStatus }) {
  return (
    <Badge
      variant={deliveryVariant(status)}
      title={DELIVERY_DESCRIPTIONS[status]}
      className="whitespace-nowrap"
    >
      {DELIVERY_LABELS[status] ?? status}
    </Badge>
  )
}

export function OriginBadge({ origin }: { origin?: ConfigOrigin }) {
  const label = origin ? ORIGIN_LABELS[origin] : 'Inherited'
  return (
    <Badge
      variant={origin === 'machine' ? 'warning' : origin === 'profile' ? 'default' : 'secondary'}
    >
      {label}
    </Badge>
  )
}

export const ORIGIN_LABELS: Record<ConfigOrigin, string> = {
  'built-in': 'Built-in default',
  global: 'Global default',
  profile: 'Profile',
  machine: 'Machine override',
  'local-config': 'Local agent config',
  'local-restriction': 'Local restriction',
  unsupported: 'Unsupported',
}

export const FIELD_LABELS: Record<string, string> = {
  enabledCollectors: 'Enabled collectors',
  monitoredServices: 'Monitored services',
  accountingInterfaces: 'Network accounting interfaces',
  'intervals.heartbeat': 'Heartbeat interval',
  'intervals.cpu': 'CPU',
  'intervals.memory': 'Memory',
  'intervals.network': 'Network',
  'intervals.diskio': 'Disk I/O',
  'intervals.filesystem': 'Filesystems',
  'intervals.docker': 'Docker',
  'intervals.systemd': 'Service inventory',
  'intervals.temperature': 'Temperature',
  'intervals.hardware': 'Hardware inventory',
  'intervals.updates': 'OS package updates',
  'intervals.gpu': 'GPU',
  'intervals.tailscale': 'Tailscale',
  'intervals.processes': 'Processes',
}

export function fieldLabel(field: string, catalog?: AgentConfigurationCatalogDTO): string {
  if (FIELD_LABELS[field]) return FIELD_LABELS[field]
  if (field.startsWith('intervals.')) {
    const key = field.slice('intervals.'.length)
    const item = catalog?.collectors.find((entry) => entry.id === key)
    return item?.displayName ?? key
  }
  return field.replaceAll('.', ' ')
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—'
  if (ms < 1000) return `${ms} ms`
  if (ms < 60_000) {
    const seconds = ms / 1000
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} s`
  }
  if (ms < 3_600_000) {
    const minutes = ms / 60_000
    return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} min`
  }
  const hours = ms / 3_600_000
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`
}

export function formatTimestamp(ms: number | null | undefined): string {
  if (!ms) return '—'
  return new Date(ms).toLocaleString()
}

export function formatValue(field: string, value: unknown): string {
  if (value === undefined) return 'Inherited'
  if (value === null) return '—'
  if (Array.isArray(value)) {
    if (value.length === 0) return 'None'
    return value.join(', ')
  }
  if (field.startsWith('intervals.') && typeof value === 'number') {
    return `${formatDurationMs(value)} (${value} ms)`
  }
  return String(value)
}

export function changeSummary(change: ConfigFieldChangeDTO): string {
  return `${fieldLabel(change.field)}: ${formatValue(change.field, change.before)} → ${formatValue(change.field, change.after)}`
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'preview_expired' || error.code === 'preview_required') {
      return `${error.message} Your unsaved edits are preserved; generate a fresh preview and review it.`
    }
    if (error.code === 'version_conflict' || error.code === 'version_required') {
      return `${error.message} Reload the latest server version; your unsaved edits will be kept for review.`
    }
    if (error.code === 'stale_preview') {
      return `${error.message} Refresh the preview; your unsaved edits are kept for review.`
    }
    return error.message
  }
  return error instanceof Error ? error.message : 'Request failed'
}

export function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409
}

export function parseListInput(value: string): string[] {
  const items = value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
  return [...new Set(items)]
}

export function builtinPatchFromCatalog(
  catalog: AgentConfigurationCatalogDTO,
): MonitoringConfigPatch {
  const intervals: Record<string, number> = {}
  for (const collector of catalog.collectors) {
    intervals[collector.id] = collector.defaultIntervalMs
  }
  intervals.heartbeat = catalog.heartbeat.defaultIntervalMs
  return {
    intervals: intervals as MonitoringConfig['intervals'],
    enabledCollectors: catalog.collectors
      .filter((collector) => collector.defaultEnabled)
      .map((collector) => collector.id) as MonitoringConfig['enabledCollectors'],
    monitoredServices: [],
    accountingInterfaces: [],
  }
}

/** Local display-only merge mirroring the server resolver for unsaved drafts. */
export function mergeDisplayPatch(
  base: MonitoringConfigPatch,
  patch: MonitoringConfigPatch,
  resetFields: readonly string[] = [],
): MonitoringConfigPatch {
  const result: MonitoringConfigPatch = {
    intervals: { ...(base.intervals ?? {}) },
    ...(base.enabledCollectors !== undefined
      ? { enabledCollectors: [...base.enabledCollectors] }
      : {}),
    ...(base.monitoredServices !== undefined
      ? { monitoredServices: [...base.monitoredServices] }
      : {}),
    ...(base.accountingInterfaces !== undefined
      ? { accountingInterfaces: [...base.accountingInterfaces] }
      : {}),
  }
  if (patch.intervals) result.intervals = { ...(result.intervals ?? {}), ...patch.intervals }
  if (patch.enabledCollectors !== undefined) result.enabledCollectors = [...patch.enabledCollectors]
  if (patch.monitoredServices !== undefined) result.monitoredServices = [...patch.monitoredServices]
  if (patch.accountingInterfaces !== undefined)
    result.accountingInterfaces = [...patch.accountingInterfaces]
  for (const raw of resetFields) {
    if (raw === 'intervals') {
      delete result.intervals
    } else if (raw.startsWith('intervals.')) {
      const key = raw.slice('intervals.'.length) as keyof NonNullable<
        MonitoringConfigPatch['intervals']
      >
      if (result.intervals) delete result.intervals[key]
    } else if (
      raw === 'enabledCollectors' ||
      raw === 'monitoredServices' ||
      raw === 'accountingInterfaces'
    ) {
      delete result[raw]
    }
  }
  if (result.intervals && Object.keys(result.intervals).length === 0) delete result.intervals
  return result
}

export function overrideFieldNames(patch: MonitoringConfigPatch): string[] {
  const fields: string[] = []
  if (patch.enabledCollectors !== undefined) fields.push('enabledCollectors')
  if (patch.monitoredServices !== undefined) fields.push('monitoredServices')
  if (patch.accountingInterfaces !== undefined) fields.push('accountingInterfaces')
  for (const key of Object.keys(patch.intervals ?? {})) fields.push(`intervals.${key}`)
  return fields
}

export function diffConfigValues(
  before: MonitoringConfig | null | undefined,
  after: MonitoringConfig | null | undefined,
): ConfigFieldChangeDTO[] {
  if (!after) return []
  if (!before) {
    const changes: ConfigFieldChangeDTO[] = []
    for (const key of Object.keys(after.intervals)) {
      changes.push({
        field: `intervals.${key}`,
        before: undefined,
        after: after.intervals[key as keyof MonitoringConfig['intervals']],
      })
    }
    changes.push({ field: 'enabledCollectors', before: undefined, after: after.enabledCollectors })
    changes.push({
      field: 'monitoredServices',
      before: undefined,
      after: after.monitoredServices,
    })
    changes.push({
      field: 'accountingInterfaces',
      before: undefined,
      after: after.accountingInterfaces,
    })
    return changes
  }
  const changes: ConfigFieldChangeDTO[] = []
  for (const key of Object.keys(after.intervals) as Array<keyof MonitoringConfig['intervals']>) {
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

export function collectorUsage(collector: CollectorCatalogEntry): string {
  return `${collector.category} · ${collector.resourceImpact} impact · ${collector.localPermissions}`
}

export interface NormalizedPreview {
  fingerprint: string
  machines: import('@monitoring/protocol').MachineConfigurationPreviewDTO[]
  summary: import('@monitoring/protocol').AgentConfigurationPreviewDTO['summary']
  expiresAt: number
}

export function normalizePreviewResponse(input: unknown): NormalizedPreview {
  const value = input as Record<string, unknown>
  if (Array.isArray(value.machines) && value.summary && 'fingerprint' in value) {
    return value as unknown as NormalizedPreview
  }
  if (value.preview && Array.isArray(value.machines)) {
    const preview = value.preview as import('@monitoring/protocol').MachineConfigurationPreviewDTO
    const summary = {
      total: value.machines.length,
      changed: preview.changed ? 1 : 0,
      unchanged: preview.changed ? 0 : 1,
      invalid: preview.validationIssues.length > 0 ? 1 : 0,
      offline: preview.online ? 0 : 1,
      unsupported: preview.unsupported ? 1 : 0,
      locallyRestricted: preview.locallyRestricted ? 1 : 0,
    }
    return {
      fingerprint: String(value.fingerprint ?? ''),
      machines: value.machines as NormalizedPreview['machines'],
      summary,
      expiresAt: Number(value.expiresAt ?? Date.now() + 10 * 60_000),
    }
  }
  throw new Error('Unexpected preview response')
}
