import { useQuery } from '@tanstack/react-query'
import { api, queryKeys } from '@/lib/api'

export type OperatingMode = 'monitoring' | 'managed' | 'provisioning'

export interface SystemModeFeatures {
  telemetry: boolean
  alerts: boolean
  remoteOperations: boolean
  sshManagement: boolean
  provisioning: boolean
  agentUpdates: boolean
  speedtests: boolean
  syntheticMonitors: boolean
}

export interface SystemModeSummary {
  operatingMode: OperatingMode
  managementEnabled: boolean
  demoMode: boolean
  simulatorEnabled?: boolean
  speedtestEnabled: boolean
  provisioningEnabled: boolean
  features: SystemModeFeatures
}

export function useSystemMode() {
  return useQuery({
    queryKey: queryKeys.systemMode,
    queryFn: () => api.get<SystemModeSummary>('/system/mode'),
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/**
 * Global remote-operation gate derived from `/api/v1/system/mode`. Missing mode
 * data preserves existing per-machine gating while the query loads; the server
 * still enforces its own policy at every endpoint.
 */
export function systemRemoteOperationsAllowed(mode: SystemModeSummary | null | undefined): boolean {
  if (!mode) return true
  if (mode.operatingMode === 'monitoring') return false
  if (mode.managementEnabled === false) return false
  if (mode.features?.remoteOperations === false) return false
  return true
}

export function systemAgentUpdatesAllowed(mode: SystemModeSummary | null | undefined): boolean {
  if (!mode) return true
  if (!systemRemoteOperationsAllowed(mode)) return false
  if (mode.features?.agentUpdates === false) return false
  return true
}

export function remoteOperationsDisabledReason(mode: SystemModeSummary | null | undefined): string {
  if (mode?.operatingMode === 'monitoring') {
    return 'Remote operations are disabled while the server is in monitoring-only mode.'
  }
  if (
    mode &&
    (!mode.managementEnabled ||
      mode.features?.remoteOperations === false ||
      mode.features?.agentUpdates === false)
  ) {
    return 'Remote operations are disabled because global remote management is off on the server.'
  }
  return 'Remote operations are disabled by the server configuration.'
}

export function agentUpdatesDisabledReason(mode: SystemModeSummary | null | undefined): string {
  if (mode?.features?.agentUpdates === false && systemRemoteOperationsAllowed(mode)) {
    return 'Agent updates are disabled by the server configuration.'
  }
  return remoteOperationsDisabledReason(mode)
}

export function systemSpeedtestsEnabled(mode: SystemModeSummary | null | undefined): boolean {
  if (!mode) return true
  if (mode.speedtestEnabled === false) return false
  if (mode.features?.speedtests === false) return false
  return true
}

export function systemSpeedtestBlockedReason(
  mode: SystemModeSummary | null | undefined,
): string | null {
  if (!mode) return null
  if (!systemSpeedtestsEnabled(mode)) {
    return 'Speedtests are disabled on this server.'
  }
  if (!systemRemoteOperationsAllowed(mode)) {
    return `${remoteOperationsDisabledReason(mode)} Speedtests cannot run until server remote operations are enabled.`
  }
  return null
}
