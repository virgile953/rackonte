export const PROTOCOL_VERSION = 1

export const AGENT_PLATFORMS = ['linux', 'windows'] as const
export type AgentPlatform = (typeof AGENT_PLATFORMS)[number]

export const PLATFORM_WINDOWS_CAPABILITY = 'platform.windows'
export const AGENT_UPDATE_CAPABILITY = 'agent_update.v1'

export const MACHINE_CATEGORIES = [
  'production-server',
  'cloud-vps',
  'homelab',
  'development-workstation',
  'build-server',
  'storage-server',
  'network-device',
  'other',
] as const
export type MachineCategory = (typeof MACHINE_CATEGORIES)[number]

export const AVAILABILITY_POLICIES = [
  'always-online',
  'on-demand',
  'scheduled',
  'maintenance',
] as const
export type AvailabilityPolicy = (typeof AVAILABILITY_POLICIES)[number]

export const MACHINE_STATUSES = [
  'pending',
  'online',
  'degraded',
  'unreachable',
  'offline',
  'maintenance',
  'disabled',
] as const
export type MachineStatus = (typeof MACHINE_STATUSES)[number]

export const INTERFACE_CLASSIFICATIONS = [
  'ethernet',
  'public-vps',
  'tailscale',
  'docker',
  'virtual',
  'loopback',
  'wireless',
  'bridge',
  'tunnel',
  'unknown',
] as const
export type InterfaceClassification = (typeof INTERFACE_CLASSIFICATIONS)[number]

export const COLLECTOR_KEYS = [
  'cpu',
  'memory',
  'network',
  'diskio',
  'filesystem',
  'docker',
  'systemd',
  'temperature',
  'hardware',
  'updates',
  'gpu',
  'tailscale',
  'processes',
] as const
export type CollectorKey = (typeof COLLECTOR_KEYS)[number]

export const RESOLUTIONS = ['5s', '1m', '15m', '1h', '1d'] as const
export type Resolution = (typeof RESOLUTIONS)[number]

export const RESOLUTION_SECONDS: Record<Resolution, number> = {
  '5s': 5,
  '1m': 60,
  '15m': 900,
  '1h': 3600,
  '1d': 86400,
}

/** Intervals are in milliseconds unless stated otherwise. */
export const DEFAULT_COLLECTION_INTERVALS = {
  cpu: 5_000,
  memory: 5_000,
  network: 5_000,
  diskio: 5_000,
  filesystem: 30_000,
  docker: 15_000,
  systemd: 30_000,
  temperature: 15_000,
  hardware: 86_400_000,
  updates: 21_600_000,
  heartbeat: 10_000,
  gpu: 15_000,
  tailscale: 60_000,
  processes: 5_000,
} as const

export const INTERVAL_BOUNDS = {
  min: 2_000,
  max: 86_400_000,
  heartbeatMin: 5_000,
  heartbeatMax: 60_000,
} as const

export const DEFAULT_AVAILABILITY = {
  unreachableAfterSeconds: 20,
  offlineAfterSeconds: 60,
  incidentGraceSeconds: 300,
} as const

export const ALERT_SEVERITIES = ['info', 'warning', 'critical'] as const
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number]

export const ALERT_KINDS = [
  'machine-unavailable',
  'cpu-high',
  'memory-high',
  'filesystem-low',
  'temperature-high',
  'service-failed',
  'container-unhealthy',
  'network-quota',
  'http-monitor',
  'certificate-expiring',
  'agent-outdated',
  'backup-failed',
  'latency-high',
  'packet-loss-high',
  'connectivity-down',
  'tailscale-relayed',
] as const
export type AlertKind = (typeof ALERT_KINDS)[number]

export const INCIDENT_STATUSES = ['open', 'acknowledged', 'resolved'] as const
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number]

export const NOTIFICATION_TYPES = ['webhook', 'discord', 'telegram', 'email'] as const
export type NotificationType = (typeof NOTIFICATION_TYPES)[number]

export const MONITOR_TYPES = ['http', 'https', 'tcp', 'dns', 'tls'] as const
export type MonitorType = (typeof MONITOR_TYPES)[number]

export const USER_ROLES = ['admin', 'viewer'] as const
export type UserRole = (typeof USER_ROLES)[number]

export const CATEGORY_LABELS: Record<MachineCategory, string> = {
  'production-server': 'Production server',
  'cloud-vps': 'Cloud VPS',
  homelab: 'Homelab',
  'development-workstation': 'Development workstation',
  'build-server': 'Build server',
  'storage-server': 'Storage server',
  'network-device': 'Network device',
  other: 'Other',
}

export const SEVERITY_RANK: Record<AlertSeverity, number> = {
  info: 0,
  warning: 1,
  critical: 2,
}

export const PRODUCT = {
  name: 'Rackonte',
  slug: 'rackonte',
  tagline: 'Every server has a story.',
  description: 'Self-hosted infrastructure monitoring and fleet management.',
} as const
