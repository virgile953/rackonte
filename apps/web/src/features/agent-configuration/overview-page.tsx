import type {
  AgentConfigurationOverviewDTO,
  AgentConfigurationProfileDTO,
  BulkConfigurationApplyDTO,
} from '@monitoring/protocol'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { ErrorState, LoadingState, PageHeader } from '@/components/page'
import { Card, CardContent } from '@/components/ui/card'
import { api, queryKeys } from '@/lib/api'
import { configurationPlatform } from '@/lib/platform'
import { useSessionQuery } from '@/lib/session'
import { SettingsTabs } from '@/pages/settings/settings-layout'
import { AgentConfigurationNav, ViewerNotice } from './nav'
import { BulkConfigurationCard } from './overview/bulk-configuration-card'
import { MachineOverviewTable } from './overview/machine-overview-table'
import { OverviewFiltersHeader, OverviewSummaryCards } from './overview/overview-summary-filters'
import { filterOverviewMachines, type OverviewFilters } from './overview/overview-utils'
import { DELIVERY_DESCRIPTIONS, DELIVERY_LABELS } from './shared'

export function AgentConfigurationOverviewPage() {
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const overview = useQuery({
    queryKey: queryKeys.agentConfiguration.overview,
    queryFn: () => api.get<AgentConfigurationOverviewDTO>('/agent-configuration/overview'),
    refetchInterval: 15_000,
  })
  const profiles = useQuery({
    queryKey: queryKeys.agentConfiguration.profiles,
    queryFn: () =>
      api.get<{ profiles: AgentConfigurationProfileDTO[] }>('/agent-configuration/profiles'),
  })

  const [filters, setFilters] = useState<OverviewFilters>({
    search: '',
    statusFilter: 'all',
    ownershipFilter: 'all',
    profileFilter: 'all',
    platformFilter: 'all',
    sortBy: 'name',
  })
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const machines = overview.data?.machines ?? []
  const platforms = useMemo(
    () => [...new Set(machines.map((row) => configurationPlatform(row.platform)))].sort(),
    [machines],
  )
  const visible = useMemo(() => filterOverviewMachines(machines, filters), [machines, filters])

  if (overview.isLoading) return <LoadingState />
  if (overview.error || !overview.data)
    return <ErrorState error={overview.error} onRetry={() => overview.refetch()} />

  const data = overview.data
  const profileList = profiles.data?.profiles ?? []
  const selectedIds = [...selected]
  const allVisibleSelected =
    visible.length > 0 && visible.every((row) => selected.has(row.machineId))

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleAll() {
    setSelected((current) => {
      const next = new Set(current)
      if (allVisibleSelected) for (const row of visible) next.delete(row.machineId)
      else for (const row of visible) next.add(row.machineId)
      return next
    })
  }

  function handleBulkApplied(result: BulkConfigurationApplyDTO) {
    const needsFollowUp = new Set(
      result.results
        .filter((entry) => entry.status === 'error' || entry.status === 'skipped')
        .map((entry) => entry.machineId),
    )
    setSelected(needsFollowUp)
  }

  return (
    <div>
      <PageHeader
        title="Agent configuration"
        description="Centrally manage monitoring intervals, collectors and machine profiles. Local installation configuration such as server URL, credentials and TLS stays on each agent and is never editable here."
      />
      <SettingsTabs active="agent-configuration" />
      <AgentConfigurationNav active="overview" />
      {!isAdmin && (
        <div className="mb-4">
          <ViewerNotice
            isAdmin={isAdmin}
            message="Viewers can inspect effective configuration, synchronization state and history. Changing configuration requires an administrator account."
          />
        </div>
      )}

      <OverviewSummaryCards
        summary={data.summary}
        statusFilter={filters.statusFilter}
        onSelectFilter={(statusFilter) => setFilters((current) => ({ ...current, statusFilter }))}
      />

      <Card className="mb-4">
        <OverviewFiltersHeader
          filters={filters}
          onChange={(patch) => setFilters((current) => ({ ...current, ...patch }))}
          platforms={platforms}
          profiles={profileList}
          onRefresh={() => void overview.refetch()}
        />
        <CardContent>
          <MachineOverviewTable
            visible={visible}
            selected={selected}
            isAdmin={isAdmin}
            allVisibleSelected={allVisibleSelected}
            onToggle={toggle}
            onToggleAll={toggleAll}
          />
        </CardContent>
      </Card>

      {isAdmin && (
        <BulkConfigurationCard
          selectedIds={selectedIds}
          selectedCount={selected.size}
          profiles={profileList}
          onApplied={handleBulkApplied}
          onReloadLatest={() => {
            void overview.refetch()
            void profiles.refetch()
          }}
          onClearSelection={() => setSelected(new Set())}
        />
      )}

      <p className="text-[11px] text-muted-foreground">
        Delivery statuses:{' '}
        {Object.entries(DELIVERY_LABELS)
          .map(
            ([key, label]) =>
              `${key} — ${label} (${DELIVERY_DESCRIPTIONS[key as keyof typeof DELIVERY_DESCRIPTIONS]})`,
          )
          .join('; ')}
        . Legacy agents that do not advertise monitoring_config.v1 are shown as Unsupported and keep
        their local configuration.
      </p>
    </div>
  )
}
