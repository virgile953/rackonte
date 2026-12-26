import type {
  AgentConfigurationOverviewDTO,
  AgentConfigurationProfileDTO,
} from '@monitoring/protocol'
import { RefreshCwIcon, SearchIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { platformLabel, type WebPlatform } from '@/lib/platform'
import { type OverviewFilters, type OverviewSort, STATUS_FILTERS } from './overview-utils'

export function OverviewSummaryCards({
  summary,
  statusFilter,
  onSelectFilter,
}: {
  summary: AgentConfigurationOverviewDTO['summary']
  statusFilter: string
  onSelectFilter: (filter: string) => void
}) {
  const cards: Array<{ label: string; value: number; filter: string }> = [
    { label: 'Managed', value: summary.managed, filter: 'all' },
    { label: 'Synchronized', value: summary.synchronized, filter: 'synchronized' },
    { label: 'Limited', value: summary.limited, filter: 'limited' },
    { label: 'Pending / applying', value: summary.pending + summary.applying, filter: 'pending' },
    { label: 'Offline pending', value: summary.offlinePending, filter: 'offline-pending' },
    { label: 'Rejected', value: summary.rejected, filter: 'rejected' },
    { label: 'Out of sync', value: summary.outOfSync, filter: 'out-of-sync' },
    {
      label: 'Unsupported / local',
      value: summary.unsupported + summary.local,
      filter: 'unsupported',
    },
  ]
  return (
    <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
      {cards.map((card) => (
        <button
          key={card.label}
          type="button"
          onClick={() => onSelectFilter(card.filter)}
          className={`rounded-lg border p-3 text-left transition-colors hover:bg-muted/50 ${statusFilter === card.filter ? 'border-primary/60 bg-primary/5' : ''}`}
        >
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
            {card.label}
          </div>
          <div className="mt-1 text-xl font-semibold">{card.value}</div>
        </button>
      ))}
    </div>
  )
}

export function OverviewFiltersHeader({
  filters,
  onChange,
  platforms,
  profiles,
  onRefresh,
}: {
  filters: OverviewFilters
  onChange: (next: Partial<OverviewFilters>) => void
  platforms: string[]
  profiles: AgentConfigurationProfileDTO[]
  onRefresh: () => void
}) {
  return (
    <>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between gap-2 text-sm">
          <span>Machines</span>
          <Button size="sm" variant="outline" onClick={onRefresh}>
            <RefreshCwIcon className="size-3.5" /> Refresh
          </Button>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="mb-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
          <div className="relative lg:col-span-2">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
            <Input
              aria-label="Search machines"
              value={filters.search}
              onChange={(event) => onChange({ search: event.target.value })}
              placeholder="Search machines, hosts, OS, profiles…"
              className="pl-8"
            />
          </div>
          <select
            aria-label="Filter by synchronization status"
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={filters.statusFilter}
            onChange={(event) => onChange({ statusFilter: event.target.value })}
          >
            {STATUS_FILTERS.map((value) => (
              <option key={value} value={value}>
                {value === 'all'
                  ? 'All statuses'
                  : value === 'offline-pending'
                    ? 'Offline — pending delivery'
                    : value === 'pending'
                      ? 'Pending / applying'
                      : value.charAt(0).toUpperCase() + value.slice(1)}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by ownership"
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={filters.ownershipFilter}
            onChange={(event) => onChange({ ownershipFilter: event.target.value })}
          >
            <option value="all">All ownership</option>
            <option value="managed">Centrally managed</option>
            <option value="local">Locally configured</option>
          </select>
          <select
            aria-label="Filter by profile"
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={filters.profileFilter}
            onChange={(event) => onChange({ profileFilter: event.target.value })}
          >
            <option value="all">All profiles</option>
            <option value="none">No profile</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by platform"
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={filters.platformFilter}
            onChange={(event) => onChange({ platformFilter: event.target.value })}
          >
            <option value="all">All platforms</option>
            {platforms.map((platform) => (
              <option key={platform} value={platform}>
                {platformLabel(platform as WebPlatform)}
              </option>
            ))}
          </select>
          <select
            aria-label="Sort machines"
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={filters.sortBy}
            onChange={(event) => onChange({ sortBy: event.target.value as OverviewSort })}
          >
            <option value="name">Sort by name</option>
            <option value="status">Sort by status</option>
            <option value="profile">Sort by profile</option>
            <option value="revision">Sort by desired revision</option>
          </select>
        </div>
      </CardContent>
    </>
  )
}
