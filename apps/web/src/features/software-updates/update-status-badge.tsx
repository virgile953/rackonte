import type { UpdateAvailabilityState } from '@monitoring/protocol'
import { Badge } from '@/components/ui/badge'

export const UPDATE_STATE_LABELS: Record<UpdateAvailabilityState, string> = {
  up_to_date: 'Up to date',
  update_available: 'Update available',
  newer_version_installed: 'Newer version installed',
  prerelease_installed: 'Prerelease installed',
  unsupported_architecture: 'Unsupported architecture',
  unsupported_platform: 'Unsupported platform',
  server_update_required: 'Server upgrade required',
  agent_update_required: 'Agent update required',
  incompatible_protocol: 'Incompatible protocol',
  artifact_unavailable: 'Artifact unavailable',
  artifact_not_downloaded: 'Artifact not downloaded',
  verification_failed: 'Verification failed',
  manual_installation_required: 'Manual update required',
  update_management_disabled: 'Update management disabled',
}

export type UpdateStateBadgeVariant =
  'default' | 'success' | 'warning' | 'destructive' | 'secondary' | 'outline'

export function updateStateVariant(state: UpdateAvailabilityState): UpdateStateBadgeVariant {
  if (state === 'up_to_date' || state === 'newer_version_installed') return 'success'
  if (state === 'prerelease_installed' || state === 'artifact_not_downloaded') return 'secondary'
  if (state === 'manual_installation_required' || state === 'update_management_disabled') {
    return 'outline'
  }
  if (state === 'server_update_required' || state === 'agent_update_required') return 'warning'
  if (state === 'update_available') return 'default'
  return 'destructive'
}

export function UpdateStatusBadge({ state }: { state: UpdateAvailabilityState }) {
  const variant = updateStateVariant(state)
  return <Badge variant={variant}>{UPDATE_STATE_LABELS[state] ?? state}</Badge>
}

const DOWNLOAD_LABELS: Record<string, string> = {
  available: 'Available remotely',
  queued: 'Queued',
  downloading: 'Downloading',
  verifying: 'Verifying',
  ready: 'Ready',
  failed: 'Failed',
  removed: 'Removed',
}

export function downloadStatusVariant(
  status: string,
): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (status === 'ready') return 'success'
  if (status === 'failed' || status === 'removed') return 'destructive'
  if (status === 'downloading' || status === 'queued' || status === 'verifying') return 'warning'
  return 'secondary'
}

export function DownloadStatusBadge({ status }: { status: string }) {
  return <Badge variant={downloadStatusVariant(status)}>{DOWNLOAD_LABELS[status] ?? status}</Badge>
}

export function eligibilityLabel(reason: string): string {
  const labels: Record<string, string> = {
    operating_mode_monitoring: 'Monitoring-only installation',
    provisioning_disabled: 'Provisioning worker disabled',
    update_management_disabled: 'Update management disabled',
    unsupported_platform: 'Unsupported platform',
    unsupported_architecture: 'Unsupported architecture',
    incompatible_release: 'Incompatible release',
    verified_artifact_not_cached: 'Verified artifact not cached',
    machine_offline: 'Machine offline',
    manual_installation_required: 'Manual installation required',
    active_deployment_conflict: 'Active deployment in progress',
  }
  return labels[reason] ?? reason
}
