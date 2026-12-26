import {
  AGENT_UPDATE_CAPABILITY,
  type AgentPlatform,
  type CollectorCatalogEntry,
  collectorIdsForPlatform,
  isCollectorSupportedOnPlatform,
  PLATFORM_WINDOWS_CAPABILITY,
} from '@monitoring/protocol'
import { AppWindowIcon, type LucideIcon, MonitorIcon, ServerIcon } from 'lucide-react'
import { createElement, type ReactNode } from 'react'

export type WebPlatform = AgentPlatform | 'unknown'

export interface PlatformIdentityFields {
  platform?: string | null
  os?: string | null
  capabilities?: readonly string[] | null
}

export interface MachineOsFields extends PlatformIdentityFields {
  osVersion?: string | null
  kernel?: string | null
  architecture?: string | null
}

export interface CollectorPlatformEntry {
  id: string
  displayName?: string
  description?: string
  platforms?: readonly string[]
  localPermissions?: string
  dependencies?: readonly string[]
}

const WINDOWS_OS_PATTERN = /\bwindows\b|\bwin32\b|\bwin64\b|microsoft windows/i
const LINUX_OS_PATTERN =
  /\blinux\b|\bubuntu\b|\bdebian\b|\balpine\b|\bfedora\b|\bcentos\b|\brhel\b|\brocky\b|\balma\b|\barch\b|\bgentoo\b|\bsuse\b|\braspbian\b|\bproxmox\b/i
const NON_LINUX_OS_PATTERN =
  /\bdarwin\b|\bmacos\b|\bfreebsd\b|\bopenbsd\b|\bnetbsd\b|\bsolaris\b|\bplan 9\b/i

/** Canonical platform names supported by the product. */
export const WEB_PLATFORMS = ['linux', 'windows'] as const

/** Normalize an explicit platform value; unexpected values return null. */
export function normalizePlatform(value: unknown): WebPlatform | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (!normalized) return null
  if (normalized === 'linux' || normalized === 'gnu/linux') return 'linux'
  if (normalized === 'windows' || normalized === 'win32' || normalized === 'win64') return 'windows'
  if (normalized === 'windows_nt' || normalized === 'windows-nt') return 'windows'
  if (normalized === 'unknown') return 'unknown'
  return null
}

/** Resolve the platform, preferring explicit platform then OS/capability fallback. */
export function resolvePlatform(input: PlatformIdentityFields): WebPlatform {
  const explicit = normalizePlatform(input.platform)
  if (explicit) return explicit
  const capabilities = input.capabilities ?? []
  if (capabilities.includes(PLATFORM_WINDOWS_CAPABILITY)) return 'windows'
  const os = input.os?.trim() ?? ''
  if (os && WINDOWS_OS_PATTERN.test(os)) return 'windows'
  if (os && LINUX_OS_PATTERN.test(os)) return 'linux'
  if (os && NON_LINUX_OS_PATTERN.test(os)) return 'unknown'
  // Legacy Linux rows carry an empty or generic OS string; match the server's
  // fallback so existing machines keep their established behavior.
  return 'linux'
}

export function machinePlatform(machine: PlatformIdentityFields): WebPlatform {
  return resolvePlatform(machine)
}

export function configurationPlatform(platform: {
  os?: string | null
  platform?: string | null
}): WebPlatform {
  return resolvePlatform({ platform: platform.platform, os: platform.os })
}

export function isWindowsPlatform(input: PlatformIdentityFields): boolean {
  return resolvePlatform(input) === 'windows'
}

export function isLinuxPlatform(input: PlatformIdentityFields): boolean {
  return resolvePlatform(input) === 'linux'
}

export function platformLabel(platform: WebPlatform): string {
  if (platform === 'windows') return 'Windows'
  if (platform === 'linux') return 'Linux'
  return 'Unknown OS'
}

export function platformFilterOptions(): Array<{ value: string; label: string }> {
  return [
    { value: 'all', label: 'All platforms' },
    { value: 'windows', label: 'Windows' },
    { value: 'linux', label: 'Linux' },
  ]
}

export function matchesPlatformFilter(input: PlatformIdentityFields, filter: string): boolean {
  if (!filter || filter === 'all') return true
  const normalizedFilter = normalizePlatform(filter)
  const platform = resolvePlatform(input)
  if (normalizedFilter) return platform === normalizedFilter
  const raw = filter.trim().toLowerCase()
  if (!raw) return true
  return (
    (input.os?.trim().toLowerCase() ?? '') === raw || platformLabel(platform).toLowerCase() === raw
  )
}

/** Friendly OS label. Never falls back to "Linux" for Windows rows. */
export function friendlyOsName(input: PlatformIdentityFields): string {
  const os = input.os?.trim()
  if (os) return os
  const platform = resolvePlatform(input)
  return platformLabel(platform)
}

/** Extract a friendly Windows build label from osVersion/kernel when present. */
export function windowsBuildInfo(input: {
  platform?: string | null
  os?: string | null
  osVersion?: string | null
  kernel?: string | null
}): string | null {
  const raw = input.osVersion?.trim() || input.kernel?.trim() || ''
  if (!raw) return null
  if (/^\d+(?:\.\d+){0,3}$/.test(raw)) {
    const parts = raw.split('.').map(Number)
    if (parts.length >= 3) {
      const build = parts[2]
      const revision = parts[3]
      return revision !== undefined ? `Build ${build}.${revision}` : `Build ${build}`
    }
    if (parts.length === 2) return `Build ${parts[0]}.${parts[1]}`
    return `Build ${parts[0]}`
  }
  const trailing = /(?:^|\.)(\d{4,6})$/.exec(raw)
  if (trailing?.[1]) return `Build ${trailing[1]}`
  return raw
}

/**
 * Human-readable OS line with build/version info.
 * Linux keeps the existing "os version" presentation; Windows adds a friendly
 * build label and avoids Linux-only vocabulary.
 */
export function formatOsWithVersion(input: MachineOsFields): string {
  const platform = resolvePlatform(input)
  const os = friendlyOsName(input)
  if (platform === 'windows') {
    const build = windowsBuildInfo(input)
    return build ? `${os} · ${build}` : os
  }
  const version = input.osVersion?.trim()
  if (version && !os.toLowerCase().includes(version.toLowerCase())) return `${os} ${version}`
  return os
}

export function buildInfoLabel(input: MachineOsFields): string | null {
  const platform = resolvePlatform(input)
  if (platform === 'windows') return windowsBuildInfo(input)
  return input.kernel?.trim() || input.osVersion?.trim() || null
}

export function normalizeArchitecture(
  architecture: string | null | undefined,
): 'amd64' | 'arm64' | null {
  if (!architecture) return null
  const normalized = architecture.trim().toLowerCase()
  if (normalized === 'x86_64' || normalized === 'amd64' || normalized === 'x64') return 'amd64'
  if (normalized === 'aarch64' || normalized === 'arm64') return 'arm64'
  return null
}

export function architectureLabel(architecture: string | null | undefined): string {
  if (!architecture?.trim()) return '—'
  return architecture.trim()
}

export function platformIcon(platform: WebPlatform): LucideIcon {
  if (platform === 'windows') return AppWindowIcon
  if (platform === 'linux') return ServerIcon
  return MonitorIcon
}

export function PlatformIcon({
  platform,
  className,
  title,
  decorative = false,
}: {
  platform: WebPlatform
  className?: string
  title?: string
  decorative?: boolean
}): ReactNode {
  const Icon = platformIcon(platform)
  if (decorative) {
    return createElement(Icon, {
      className,
      'aria-hidden': true,
      focusable: false,
    })
  }
  return createElement(Icon, {
    className,
    role: 'img',
    'aria-label': title ?? platformLabel(platform),
  })
}

export function hasCapability(
  capabilities: readonly string[] | null | undefined,
  capability: string,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(capability)
}

/** Signed remote agent updates require both the updater capability and commands. */
export function hasAgentUpdateTransport(
  capabilities: readonly string[] | null | undefined,
): boolean {
  return (
    hasCapability(capabilities, AGENT_UPDATE_CAPABILITY) && hasCapability(capabilities, 'commands')
  )
}

/** Windows self-uninstall is capability-gated, never inferred from the OS. */
export function canSelfUninstallAgent(capabilities: readonly string[] | null | undefined): boolean {
  return hasCapability(capabilities, 'commands') && hasCapability(capabilities, 'self-uninstall')
}

/**
 * Whether the UI may offer remote self-uninstall for a machine. Windows agents
 * additionally require per-machine remote management to be enabled; Linux
 * behavior stays capability-gated without requiring SSH management.
 */
export function canSelfUninstallMachine(input: {
  capabilities: readonly string[] | null | undefined
  platform: WebPlatform
  managementEnabled?: boolean | null
}): boolean {
  if (!canSelfUninstallAgent(input.capabilities)) return false
  if (input.platform === 'windows') return input.managementEnabled === true
  return true
}

export function supportedCollectorIds(platform: WebPlatform): string[] {
  if (platform === 'unknown') return [...collectorIdsForPlatform(null)]
  return [...collectorIdsForPlatform(platform)]
}

export function isCollectorSupportedForPlatform(
  collector: string | CollectorPlatformEntry,
  platform: WebPlatform,
): boolean {
  if (platform === 'unknown') return true
  const id = typeof collector === 'string' ? collector : collector.id
  if (typeof collector !== 'string' && collector.platforms?.length) {
    return collector.platforms.includes(platform)
  }
  return isCollectorSupportedOnPlatform(id, platform)
}

export function filterCollectorsForPlatform<T extends CollectorPlatformEntry>(
  collectors: readonly T[],
  platform: WebPlatform,
): { supported: T[]; unsupported: T[] } {
  const supported: T[] = []
  const unsupported: T[] = []
  for (const collector of collectors) {
    if (isCollectorSupportedForPlatform(collector, platform)) supported.push(collector)
    else unsupported.push(collector)
  }
  return { supported, unsupported }
}

export function collectorDisplayForPlatform(
  collector: CollectorCatalogEntry,
  platform: WebPlatform,
): { displayName: string; description: string; localPermissions: string } {
  if (platform !== 'windows') {
    return {
      displayName: collector.displayName,
      description: collector.description,
      localPermissions: collector.localPermissions,
    }
  }
  switch (collector.id) {
    case 'cpu':
      return {
        displayName: collector.displayName,
        description:
          'CPU utilization, user/system breakdown and per-core usage. Unix load averages are not reported on Windows.',
        localPermissions: collector.localPermissions,
      }
    case 'memory':
      return {
        displayName: collector.displayName,
        description: 'RAM, standby cache, page file and commit charge usage.',
        localPermissions: collector.localPermissions,
      }
    case 'diskio':
      return {
        displayName: collector.displayName,
        description: 'Physical disk read/write throughput, operations and latency.',
        localPermissions: collector.localPermissions,
      }
    case 'filesystem':
      return {
        displayName: collector.displayName,
        description: 'Mounted volume capacity and usage.',
        localPermissions: collector.localPermissions,
      }
    case 'systemd':
      return {
        displayName: 'Windows services',
        description: 'Windows Service Control Manager inventory, startup type and service state.',
        localPermissions: 'Service Control Manager read access',
      }
    case 'docker':
      return {
        displayName: collector.displayName,
        description: 'Docker container inventory and resource usage via the Docker named pipe.',
        localPermissions: 'Docker named pipe access',
      }
    case 'processes':
      return {
        displayName: collector.displayName,
        description: collector.description,
        localPermissions: 'process query access',
      }
    case 'temperature':
      return {
        displayName: collector.displayName,
        description:
          'Best-effort temperatures from a trusted local provider such as LibreHardwareMonitor WMI; unavailable when no provider exists.',
        localPermissions: 'trusted temperature provider access',
      }
    case 'gpu':
      return {
        displayName: collector.displayName,
        description:
          'GPU inventory via native Windows APIs and optional utilization/metrics from nvidia-smi when installed.',
        localPermissions: 'GPU driver tooling access',
      }
    case 'updates':
      return {
        displayName: 'OS package updates',
        description: 'Pending operating system package updates are not collected on Windows.',
        localPermissions: 'unsupported on Windows',
      }
    default:
      return {
        displayName: collector.displayName,
        description: collector.description,
        localPermissions: collector.localPermissions,
      }
  }
}

const COLLECTOR_REASON_LABELS: Record<string, string> = {
  'unsupported-platform': 'Not supported on this platform',
  disabled: 'Disabled by configuration',
  'blocked-by-local-restriction': 'Blocked by local agent restrictions',
  'missing-dependency': 'Optional dependency is missing',
  'permission-denied': 'Permission denied',
  'temporarily-unavailable': 'Temporarily unavailable',
  failed: 'Collector failed',
}

export function collectorReasonLabel(reason: string | null | undefined): string {
  if (!reason) return 'Unavailable'
  return COLLECTOR_REASON_LABELS[reason] ?? reason
}

export function artifactKey(
  platform: string | null | undefined,
  architecture: string | null | undefined,
): string {
  const normalizedPlatform = normalizePlatform(platform) ?? 'unknown'
  const normalizedArch = normalizeArchitecture(architecture) ?? architecture?.trim() ?? 'unknown'
  return `${normalizedPlatform}:${normalizedArch}`
}

export function serviceManagerName(platform: WebPlatform): string {
  if (platform === 'windows') return 'Windows'
  if (platform === 'linux') return 'systemd'
  return 'service'
}

export function serviceInventoryDescription(platform: WebPlatform): string {
  if (platform === 'windows') {
    return 'Windows services are collected every 30 seconds from the Service Control Manager. Stopped services are not treated as failures unless monitored.'
  }
  if (platform === 'linux') {
    return 'Service inventory is collected every 30 seconds where systemd is available.'
  }
  return 'Service inventory is collected every 30 seconds by the agent.'
}

export function serviceEmptyTitle(platform: WebPlatform): string {
  if (platform === 'windows') return 'No Windows services reported'
  if (platform === 'linux') return 'No systemd services reported'
  return 'No services reported'
}

export function serviceColumnLabels(platform: WebPlatform): {
  load: string
  active: string
  subState: string
  unitFile: string
} {
  if (platform === 'windows') {
    return {
      load: 'Startup',
      active: 'State',
      subState: 'Details',
      unitFile: 'Startup type',
    }
  }
  return { load: 'Load', active: 'Active', subState: 'Substate', unitFile: 'Unit file' }
}

export function dockerEndpointLabel(platform: WebPlatform): string {
  if (platform === 'windows') return 'Docker named pipe (\\\\.\\pipe\\docker_engine)'
  if (platform === 'linux') return 'scoped Docker socket proxy'
  return 'Docker socket or named pipe'
}

export function dockerEmptyDescription(platform: WebPlatform): string {
  if (platform === 'windows') {
    return 'Docker monitoring is optional and uses the local Docker named pipe (\\\\.\\pipe\\docker_engine). Docker Desktop or a compatible engine must be running on the agent host.'
  }
  return 'Docker monitoring is optional and requires a scoped Docker socket proxy on the agent host.'
}

export function processCollectorFootnote(platform: WebPlatform): string {
  if (platform === 'windows') {
    return 'Windows process snapshots report executable names only. Command lines, arguments and environment variables are never collected. CPU usage follows top semantics: 100% is one fully used logical core.'
  }
  return 'Commands are executable names only. Arguments and environment variables are never collected. CPU usage follows top semantics: 100% is one fully used logical core.'
}

export function processEmptyDescription(platform: WebPlatform): string {
  if (platform === 'windows') {
    return 'The process collector reports the busiest Windows processes every few seconds. It requires a native Windows agent build with process support.'
  }
  return 'The process collector reports the busiest processes every few seconds. It requires monitoring agent 0.3.0 or newer; older agents will keep showing machine metrics without a process list.'
}

export function iperf3InstallGuidance(platform: WebPlatform): string {
  if (platform === 'windows') {
    return 'Install iperf3.exe on the host and add it to PATH or a trusted location such as Program Files\\iperf3\\iperf3.exe, or configure local iperf3Path in agent.json; Rackonte never downloads it automatically.'
  }
  return 'Install iperf3 on the host (for example apt install iperf3) and retry.'
}

export function iperf3BinName(platform: WebPlatform): string {
  return platform === 'windows' ? 'iperf3.exe' : 'iperf3'
}

export function memorySwapLabel(platform: WebPlatform): string {
  return platform === 'windows' ? 'Page file used' : 'Swap used'
}

export function packageUpdatesSupportNote(platform: WebPlatform): string {
  if (platform === 'windows') {
    return 'Windows Update and OS package update inventory are not collected for Windows agents; the updates collector is unsupported on Windows and is omitted from managed configuration.'
  }
  return 'Package update inventory is available when the updates collector is enabled and its package manager metadata is accessible.'
}

export function sshProvisioningSupported(platform: WebPlatform): boolean {
  return platform === 'linux'
}

export function agentUpdateRequirementNote(platform: WebPlatform): string {
  if (platform === 'windows') {
    return 'Remote agent updates on Windows require managed or provisioning server mode, per-machine remote management, and both the agent_update.v1 and commands capabilities reported by the agent (backed by the signed updater helper). Otherwise re-run the Windows installer or update the agent locally.'
  }
  return 'Agent updates use SSH management. Approve the SSH host key below before updating.'
}

export function uninstallScopeDescription(platform: WebPlatform): string {
  if (platform === 'windows') {
    return 'The agent will be asked to uninstall itself from the host, including its Windows service, executable, updater helper service, configuration, and local data.'
  }
  return 'The agent will be asked to uninstall itself from the host, including its installed service, binary, helper, configuration, and local data.'
}
