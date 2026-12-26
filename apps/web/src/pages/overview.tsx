import type { MachineSummary, OverviewDTO } from '@monitoring/protocol'
import {
  CATEGORY_LABELS,
  formatBytes,
  formatBytesPerSecond,
  formatPercent,
  formatRelativeTime,
  MACHINE_CATEGORIES,
  MACHINE_STATUSES,
} from '@monitoring/shared'
import { useQuery } from '@tanstack/react-query'
import { createRoute, Link } from '@tanstack/react-router'
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CpuIcon,
  LayoutGridIcon,
  ListIcon,
  MemoryStickIcon,
  SearchIcon,
  ServerIcon,
  WifiOffIcon,
} from 'lucide-react'
import { useState } from 'react'
import { LatencyMatrix } from '@/components/latency-matrix'
import { MachineCard } from '@/components/machine-card'
import { ErrorState, LoadingState, PageHeader, StatCard } from '@/components/page'
import { MachineStatusBadge, SeverityBadge } from '@/components/status'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { api, queryKeys } from '@/lib/api'
import {
  formatOsWithVersion,
  matchesPlatformFilter,
  PlatformIcon,
  platformFilterOptions,
  platformLabel,
  resolvePlatform,
} from '@/lib/platform'
import { cn } from '@/lib/utils'
import { rootRoute } from '@/routes/root'

export const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: OverviewPage,
})

type ViewMode = 'cards' | 'table'
type SortKey = 'name' | 'cpu' | 'memory' | 'network' | 'status'

function OverviewPage() {
  const query = useQuery({
    queryKey: queryKeys.overview,
    queryFn: () => api.get<OverviewDTO>('/overview'),
    refetchInterval: 15_000,
  })
  const latency = useQuery({
    queryKey: queryKeys.latencyMatrix('tailscale'),
    queryFn: () => api.get<import('@monitoring/protocol').LatencyMatrixDTO>('/latency/matrix'),
    refetchInterval: 30_000,
  })
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [category, setCategory] = useState('all')
  const [provider, setProvider] = useState('all')
  const [platform, setPlatform] = useState('all')
  const [tag, setTag] = useState('all')
  const [group, setGroup] = useState('none')
  const [sort, setSort] = useState<SortKey>('name')
  const [view, setView] = useState<ViewMode>(
    () => (localStorage.getItem('monitoring-view') as ViewMode) || 'cards',
  )

  if (query.isLoading)
    return <LoadingState label="Loading infrastructure overview" mascot="checking" />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  const data = query.data
  if (!data) return null

  const providers = [
    ...new Set(data.machines.map((machine) => machine.provider).filter(Boolean)),
  ] as string[]
  const tags = [...new Set(data.machines.flatMap((machine) => machine.tags))].sort()
  const filtered = filterMachines(data.machines, {
    search,
    status,
    category,
    provider,
    platform,
    tag,
    sort,
  })
  const groups = groupMachines(filtered, group)

  function changeView(next: ViewMode) {
    setView(next)
    localStorage.setItem('monitoring-view', next)
  }

  return (
    <div>
      <PageHeader
        title="Infrastructure overview"
        description="Central health, capacity and connectivity across every monitored machine."
        actions={
          <Badge
            variant={data.counts.unexpectedOffline > 0 ? 'destructive' : 'outline'}
            className="h-7 gap-1"
          >
            <ActivityIcon className="size-3" /> {data.counts.online}/{data.counts.total} online
          </Badge>
        }
      />
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        <StatCard
          label="Machines"
          value={data.counts.total}
          detail={`${data.counts.online} online · ${data.counts.degraded} degraded`}
          icon={<ServerIcon className="size-4" />}
        />
        <StatCard
          label="Unexpected offline"
          value={data.counts.unexpectedOffline}
          detail={`${data.counts.expectedOffline} expected offline`}
          icon={
            <WifiOffIcon
              className={cn('size-4', data.counts.unexpectedOffline > 0 && 'text-destructive')}
            />
          }
        />
        <StatCard
          label="Active incidents"
          value={data.incidents.active}
          detail={`${data.incidents.critical} critical · ${data.incidents.warning} warning`}
          icon={
            <AlertTriangleIcon
              className={cn('size-4', data.incidents.critical > 0 && 'text-destructive')}
            />
          }
        />
        <StatCard
          label="CPU capacity"
          value={`${data.capacity.onlineCpuCores} cores`}
          detail={`${formatPercent(data.capacity.cpuUsagePct)} utilized`}
          icon={<CpuIcon className="size-4" />}
        />
        <StatCard
          label="Memory"
          value={formatBytes(data.capacity.memoryUsedBytes)}
          detail={`of ${formatBytes(data.capacity.onlineMemoryBytes)} · ${formatPercent(data.capacity.memoryUsagePct)}`}
          icon={<MemoryStickIcon className="size-4" />}
        />
        <StatCard
          label="Network throughput"
          value={formatBytesPerSecond(data.network.rxBps + data.network.txBps)}
          detail={`${formatBytesPerSecond(data.network.rxBps)} in · ${formatBytesPerSecond(data.network.txBps)} out`}
          icon={<ActivityIcon className="size-4" />}
        />
      </div>

      {latency.data && latency.data.machines.length > 1 ? (
        <div className="mt-2">
          <LatencyMatrix matrix={latency.data} machines={data.machines} />
        </div>
      ) : null}

      <div className="mt-2 grid grid-cols-1 gap-2 lg:grid-cols-3">
        <Card>
          <CardContent className="flex items-center justify-between gap-4 p-3">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                Monthly network
              </div>
              <div className="mt-1 flex items-baseline gap-3 text-sm font-semibold tabular">
                <span className="inline-flex items-center gap-1">
                  <ArrowDownIcon className="size-3 text-emerald-500" />
                  {formatBytes(data.network.monthRxBytes)}
                </span>
                <span className="inline-flex items-center gap-1">
                  <ArrowUpIcon className="size-3 text-sky-500" />
                  {formatBytes(data.network.monthTxBytes)}
                </span>
              </div>
            </div>
            {data.network.incompleteMachines > 0 ? (
              <Badge variant="warning">{data.network.incompleteMachines} incomplete</Badge>
            ) : (
              <Badge variant="outline">complete</Badge>
            )}
          </CardContent>
        </Card>
        <Card className="lg:col-span-2">
          <CardContent className="p-3">
            <div className="mb-1 flex items-center justify-between text-[10px] uppercase tracking-wider text-muted-foreground">
              <span>Recent infrastructure events</span>
              <span>
                {data.recentEvents.length ? formatRelativeTime(data.recentEvents[0]?.at) : 'none'}
              </span>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {data.recentEvents.slice(0, 6).map((event) => (
                <div key={event.id} className="flex items-center gap-1.5 text-[11px]">
                  <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
                    {event.type.replaceAll('_', ' ')}
                  </Badge>
                  <span className="text-muted-foreground">
                    {event.fromStatus ?? '?'} → {event.toStatus ?? '?'}
                  </span>
                  <span className="text-muted-foreground/60">{formatRelativeTime(event.at)}</span>
                </div>
              ))}
              {!data.recentEvents.length ? (
                <span className="text-[11px] text-muted-foreground">
                  No availability transitions recorded yet.
                </span>
              ) : null}
            </div>
          </CardContent>
        </Card>
      </div>

      {data.incidentsList.length > 0 ? (
        <Card className="mt-2 border-destructive/30">
          <CardHeader className="pb-1">
            <CardTitle className="text-xs">Active incidents</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-1 p-3 pt-1">
            {data.incidentsList.slice(0, 5).map((incident) => (
              <div key={incident.id} className="flex items-center gap-2 text-xs">
                <SeverityBadge severity={incident.severity} />
                <span className="font-medium">{incident.title}</span>
                {incident.machineName ? (
                  <span className="text-muted-foreground">· {incident.machineName}</span>
                ) : null}
                <span className="ml-auto text-[10px] text-muted-foreground">
                  {formatRelativeTime(incident.startedAt)}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <SearchIcon className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Filter machines by name, hostname, OS, provider or tag"
            className="h-8 pl-7 text-xs"
          />
        </div>
        <Filter
          value={status}
          onChange={setStatus}
          label="Status"
          options={MACHINE_STATUSES.map((value) => ({
            value,
            label: value.charAt(0).toUpperCase() + value.slice(1),
          }))}
        />
        <Filter
          value={category}
          onChange={setCategory}
          label="Category"
          options={MACHINE_CATEGORIES.map((value) => ({ value, label: CATEGORY_LABELS[value] }))}
        />
        <Filter
          value={provider}
          onChange={setProvider}
          label="Provider"
          options={providers.map((value) => ({ value, label: value }))}
        />
        <Filter
          value={platform}
          onChange={setPlatform}
          label="Platform"
          options={platformFilterOptions().filter((option) => option.value !== 'all')}
          allOptionLabel="All platforms"
        />
        {tags.length ? (
          <Filter
            value={tag}
            onChange={setTag}
            label="Tag"
            options={tags.map((value) => ({ value, label: value }))}
          />
        ) : null}
        <Filter
          value={group}
          onChange={setGroup}
          label="Group"
          options={[
            { value: 'provider', label: 'Provider' },
            { value: 'category', label: 'Category' },
            { value: 'tag', label: 'Tag' },
          ]}
          allowAll={false}
          allLabel="No grouping"
        />
        <Select value={sort} onValueChange={(value) => setSort(value as SortKey)}>
          <SelectTrigger className="h-8 w-36 text-xs" aria-label="Sort machines">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="name">Sort: name</SelectItem>
            <SelectItem value="status">Sort: status</SelectItem>
            <SelectItem value="cpu">Sort: CPU</SelectItem>
            <SelectItem value="memory">Sort: memory</SelectItem>
            <SelectItem value="network">Sort: network</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex rounded-md border p-0.5">
          <Button
            variant={view === 'cards' ? 'secondary' : 'ghost'}
            size="icon-sm"
            onClick={() => changeView('cards')}
            aria-label="Card view"
          >
            <LayoutGridIcon />
          </Button>
          <Button
            variant={view === 'table' ? 'secondary' : 'ghost'}
            size="icon-sm"
            onClick={() => changeView('table')}
            aria-label="Table view"
          >
            <ListIcon />
          </Button>
        </div>
      </div>

      <div className="mt-3 space-y-5">
        {Object.entries(groups).map(([name, machines]) => (
          <section key={name}>
            {group !== 'none' ? (
              <h2 className="mb-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                {name} <span className="opacity-60">({machines.length})</span>
              </h2>
            ) : null}
            {view === 'cards' ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {machines.map((machine) => (
                  <MachineCard key={machine.id} machine={machine} />
                ))}
              </div>
            ) : (
              <MachineTable machines={machines} />
            )}
          </section>
        ))}
        {!filtered.length ? (
          <Card>
            <CardContent className="py-10 text-center text-sm text-muted-foreground">
              No machines match the current filters.
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  )
}

function Filter({
  value,
  onChange,
  label,
  options,
  allowAll = true,
  allLabel = 'All',
  allOptionLabel,
}: {
  value: string
  onChange: (value: string) => void
  label: string
  options: Array<{ value: string; label: string }>
  allowAll?: boolean
  allLabel?: string
  allOptionLabel?: string
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="h-8 w-32 text-xs" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">
          {allOptionLabel ?? (allowAll ? `${allLabel} ${label.toLowerCase()}` : allLabel)}
        </SelectItem>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function filterMachines(
  machines: MachineSummary[],
  filters: {
    search: string
    status: string
    category: string
    provider: string
    platform: string
    tag: string
    sort: SortKey
  },
) {
  const term = filters.search.trim().toLowerCase()
  return machines
    .filter((machine) => filters.status === 'all' || machine.status === filters.status)
    .filter((machine) => filters.category === 'all' || machine.category === filters.category)
    .filter((machine) => filters.provider === 'all' || machine.provider === filters.provider)
    .filter((machine) => matchesPlatformFilter(machine, filters.platform))
    .filter((machine) => filters.tag === 'all' || machine.tags.includes(filters.tag))
    .filter(
      (machine) =>
        !term ||
        [
          machine.displayName,
          machine.hostname,
          machine.provider,
          machine.os,
          machine.osVersion,
          platformLabel(resolvePlatform(machine)),
          machine.tailscaleDnsName,
          ...machine.tags,
        ].some((value) => value?.toLowerCase().includes(term)),
    )
    .sort((a, b) => {
      if (filters.sort === 'name') return a.displayName.localeCompare(b.displayName)
      if (filters.sort === 'status') return a.status.localeCompare(b.status)
      if (filters.sort === 'network')
        return (b.netRxBps ?? 0) + (b.netTxBps ?? 0) - ((a.netRxBps ?? 0) + (a.netTxBps ?? 0))
      if (filters.sort === 'memory') return (b.memoryPct ?? -1) - (a.memoryPct ?? -1)
      return (b.cpuPct ?? -1) - (a.cpuPct ?? -1)
    })
}

function groupMachines(
  machines: MachineSummary[],
  group: string,
): Record<string, MachineSummary[]> {
  if (group === 'none') return { all: machines }
  const result: Record<string, MachineSummary[]> = {}
  for (const machine of machines) {
    const values =
      group === 'tag'
        ? machine.tags.length
          ? machine.tags
          : ['untagged']
        : [group === 'provider' ? machine.provider || 'No provider' : machine.category]
    for (const value of values) {
      if (!result[value]) result[value] = []
      result[value].push(machine)
    }
  }
  return result
}

function MachineTable({ machines }: { machines: MachineSummary[] }) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-xs">
        <thead className="bg-muted/50 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
          <tr>
            <th className="px-3 py-2">Machine</th>
            <th className="px-3 py-2">OS</th>
            <th className="px-3 py-2">Status</th>
            <th className="px-3 py-2">Provider</th>
            <th className="px-3 py-2">CPU</th>
            <th className="px-3 py-2">Memory</th>
            <th className="px-3 py-2">Disk</th>
            <th className="px-3 py-2">Network</th>
            <th className="px-3 py-2">Last seen</th>
          </tr>
        </thead>
        <tbody>
          {machines.map((machine) => (
            <tr key={machine.id} className="border-t hover:bg-muted/30">
              <td className="px-3 py-2">
                <Link
                  to="/machines/$machineId"
                  params={{ machineId: machine.id }}
                  className="font-medium hover:underline"
                >
                  {machine.displayName}
                </Link>
                <div className="font-mono text-[10px] text-muted-foreground">
                  {machine.hostname}
                </div>
              </td>
              <td className="px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <PlatformIcon
                    platform={resolvePlatform(machine)}
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="max-w-36 truncate">{formatOsWithVersion(machine)}</span>
                </div>
              </td>
              <td className="px-3 py-2">
                <MachineStatusBadge
                  status={machine.status}
                  expectedOffline={machine.expectedOffline}
                />
              </td>
              <td className="px-3 py-2">{machine.provider ?? '—'}</td>
              <td className="px-3 py-2 tabular">{formatPercent(machine.cpuPct)}</td>
              <td className="px-3 py-2 tabular">{formatPercent(machine.memoryPct)}</td>
              <td className="px-3 py-2 tabular">{formatPercent(machine.storagePct)}</td>
              <td className="px-3 py-2 font-mono text-[10px] tabular">
                {formatBytesPerSecond(machine.netRxBps)} ↓ /{' '}
                {formatBytesPerSecond(machine.netTxBps)} ↑
              </td>
              <td className="px-3 py-2 text-muted-foreground">
                {formatRelativeTime(machine.lastSeenAt)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
