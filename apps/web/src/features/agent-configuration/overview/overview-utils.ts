import type { BulkConfigurationAction, MachineConfigurationSummaryDTO } from '@monitoring/protocol'
import { configurationPlatform, matchesPlatformFilter } from '@/lib/platform'
import { DELIVERY_LABELS } from '../shared'

export type BulkActionKind =
  | 'set-mode-managed'
  | 'set-mode-local'
  | 'assign-profile'
  | 'remove-profile'
  | 'reset-overrides'
  | 'retry'
  | 'enable-docker'

export const STATUS_FILTERS = [
  'all',
  'synchronized',
  'limited',
  'pending',
  'offline-pending',
  'rejected',
  'out-of-sync',
  'unsupported',
  'local',
] as const

export type OverviewSort = 'name' | 'status' | 'profile' | 'revision'

export interface OverviewFilters {
  search: string
  statusFilter: string
  ownershipFilter: string
  profileFilter: string
  platformFilter: string
  sortBy: OverviewSort
}

export function statusGroup(status: MachineConfigurationSummaryDTO['deliveryStatus']): string {
  if (status === 'pending-reconnect') return 'offline-pending'
  if (status === 'pending' || status === 'delivering' || status === 'awaiting-ack') return 'pending'
  return status
}

export function toBulkAction(
  kind: BulkActionKind,
  profileId: string,
  reason: string,
): BulkConfigurationAction {
  const base = reason.trim() ? { reason: reason.trim() } : {}
  switch (kind) {
    case 'set-mode-managed':
      return { type: 'set-mode', mode: 'managed', ...base }
    case 'set-mode-local':
      return { type: 'set-mode', mode: 'local', ...base }
    case 'assign-profile':
      return { type: 'assign-profile', profileId, ...base }
    case 'remove-profile':
      return { type: 'remove-profile', ...base }
    case 'reset-overrides':
      return { type: 'reset-overrides', ...base }
    case 'retry':
      return { type: 'retry', ...base }
    case 'enable-docker':
      return { type: 'enable-collector', collector: 'docker', ...base }
  }
}

export function filterOverviewMachines(
  machines: MachineConfigurationSummaryDTO[],
  filters: OverviewFilters,
): MachineConfigurationSummaryDTO[] {
  const term = filters.search.trim().toLowerCase()
  return machines
    .filter((row) => {
      if (
        term &&
        !`${row.machineName} ${row.hostname} ${row.machineId} ${row.platform.os ?? ''} ${configurationPlatform(row.platform)} ${row.profileName ?? ''}`
          .toLowerCase()
          .includes(term)
      )
        return false
      if (
        filters.statusFilter !== 'all' &&
        statusGroup(row.deliveryStatus) !== filters.statusFilter
      )
        return false
      if (filters.ownershipFilter !== 'all' && row.ownership !== filters.ownershipFilter)
        return false
      if (filters.profileFilter === 'none' && row.profileId !== null) return false
      if (
        filters.profileFilter !== 'all' &&
        filters.profileFilter !== 'none' &&
        row.profileId !== filters.profileFilter
      )
        return false
      if (
        !matchesPlatformFilter(
          { platform: row.platform.platform, os: row.platform.os },
          filters.platformFilter,
        )
      )
        return false
      return true
    })
    .sort((left, right) => {
      if (filters.sortBy === 'status')
        return DELIVERY_LABELS[left.deliveryStatus].localeCompare(
          DELIVERY_LABELS[right.deliveryStatus],
        )
      if (filters.sortBy === 'profile')
        return (left.profileName ?? '').localeCompare(right.profileName ?? '')
      if (filters.sortBy === 'revision') return right.desiredRevision - left.desiredRevision
      return left.machineName.localeCompare(right.machineName)
    })
}
