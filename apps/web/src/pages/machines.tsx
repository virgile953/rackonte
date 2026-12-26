import type { MachineSummary } from '@monitoring/protocol'
import {
  CATEGORY_LABELS,
  formatBytesPerSecond,
  formatPercent,
  formatRelativeTime,
  MACHINE_CATEGORIES,
  MACHINE_STATUSES,
} from '@monitoring/shared'
import { useQuery } from '@tanstack/react-query'
import { createRoute, Link } from '@tanstack/react-router'
import { LayoutGridIcon, ListIcon, SearchIcon } from 'lucide-react'
import { useState } from 'react'
import { RackyBrand } from '@/components/branding/racky-brand'
import { MachineCard } from '@/components/machine-card'
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/page'
import { MachineStatusBadge } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { api, type MachineListResponse, queryKeys } from '@/lib/api'
import {
  formatOsWithVersion,
  matchesPlatformFilter,
  PlatformIcon,
  platformFilterOptions,
  platformLabel,
  resolvePlatform,
} from '@/lib/platform'
import { rootRoute } from '@/routes/root'

export const machinesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/machines',
  component: MachinesPage,
})

function MachinesPage() {
  const query = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/machines'),
    refetchInterval: 15_000,
  })
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [category, setCategory] = useState('all')
  const [provider, setProvider] = useState('all')
  const [platform, setPlatform] = useState('all')
  const [view, setView] = useState(
    () => localStorage.getItem('monitoring-machines-view') ?? 'table',
  )

  if (query.isLoading) return <LoadingState label="Loading machine inventory" />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  const machines = query.data?.machines ?? []
  const providers = [
    ...new Set(machines.map((machine) => machine.provider).filter(Boolean)),
  ] as string[]
  const term = search.toLowerCase()
  const filtered = machines.filter(
    (machine) =>
      (status === 'all' || machine.status === status) &&
      (category === 'all' || machine.category === category) &&
      (provider === 'all' || machine.provider === provider) &&
      matchesPlatformFilter(machine, platform) &&
      (!term ||
        [
          machine.displayName,
          machine.hostname,
          machine.provider,
          machine.os,
          machine.osVersion,
          platformLabel(resolvePlatform(machine)),
          ...machine.tags,
        ].some((value) => value?.toLowerCase().includes(term))),
  )

  function changeView(next: string) {
    setView(next)
    localStorage.setItem('monitoring-machines-view', next)
  }

  return (
    <div>
      <PageHeader
        title="Machines"
        description={`${machines.length} registered · ${machines.filter((machine) => machine.status === 'online').length} online · offline machines remain in inventory`}
        actions={
          <div className="flex rounded-md border p-0.5">
            <Button
              variant={view === 'table' ? 'secondary' : 'ghost'}
              size="icon-sm"
              onClick={() => changeView('table')}
              aria-label="Table view"
            >
              <ListIcon />
            </Button>
            <Button
              variant={view === 'cards' ? 'secondary' : 'ghost'}
              size="icon-sm"
              onClick={() => changeView('cards')}
              aria-label="Card view"
            >
              <LayoutGridIcon />
            </Button>
          </div>
        }
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <div className="relative min-w-56 flex-1">
          <SearchIcon className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search machines, OS or tags"
            className="h-8 pl-7 text-xs"
          />
        </div>
        <Select value={platform} onValueChange={setPlatform}>
          <SelectTrigger className="h-8 w-36" aria-label="Filter by platform">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {platformFilterOptions().map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="h-8 w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            {MACHINE_STATUSES.map((value) => (
              <SelectItem key={value} value={value}>
                {value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={category} onValueChange={setCategory}>
          <SelectTrigger className="h-8 w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All categories</SelectItem>
            {MACHINE_CATEGORIES.map((value) => (
              <SelectItem key={value} value={value}>
                {CATEGORY_LABELS[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={provider} onValueChange={setProvider}>
          <SelectTrigger className="h-8 w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All providers</SelectItem>
            {providers.map((value) => (
              <SelectItem key={value} value={value}>
                {value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {!filtered.length ? (
        machines.length === 0 ? (
          <EmptyState
            icon={<RackyBrand size={92} status="empty" label="Racky is curious: no machines yet" />}
            title="No machines registered yet"
            description="Enroll a machine from Agent deployments to begin monitoring. Existing monitoring and alert settings are kept."
            action={
              <Button asChild size="sm">
                <Link to="/deployments">Set up agent deployment</Link>
              </Button>
            }
          />
        ) : (
          <EmptyState title="No machines found" description="Adjust the filters to see machines." />
        )
      ) : view === 'cards' ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {filtered.map((machine) => (
            <MachineCard key={machine.id} machine={machine} />
          ))}
        </div>
      ) : (
        <MachineTable machines={filtered} />
      )}
    </div>
  )
}

function MachineTable({ machines }: { machines: MachineSummary[] }) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-xs">
        <thead className="bg-muted/40 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
          <tr>
            {[
              'Machine',
              'OS',
              'Status',
              'Category',
              'Provider',
              'CPU',
              'Memory',
              'Disk',
              'Network',
              'Agent',
              'Last seen',
            ].map((header) => (
              <th key={header} className="px-3 py-2 font-medium">
                {header}
              </th>
            ))}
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
                {machine.architecture ? (
                  <div className="text-[10px] text-muted-foreground">{machine.architecture}</div>
                ) : null}
              </td>
              <td className="px-3 py-2">
                <MachineStatusBadge
                  status={machine.status}
                  expectedOffline={machine.expectedOffline}
                />
              </td>
              <td className="px-3 py-2 text-muted-foreground">
                {CATEGORY_LABELS[machine.category]}
              </td>
              <td className="px-3 py-2">{machine.provider ?? '—'}</td>
              <td className="px-3 py-2 tabular">{formatPercent(machine.cpuPct)}</td>
              <td className="px-3 py-2 tabular">{formatPercent(machine.memoryPct)}</td>
              <td className="px-3 py-2 tabular">{formatPercent(machine.storagePct)}</td>
              <td className="px-3 py-2 font-mono text-[10px]">
                {formatBytesPerSecond(machine.netRxBps)} / {formatBytesPerSecond(machine.netTxBps)}
              </td>
              <td className="px-3 py-2 font-mono text-[10px]">{machine.agentVersion ?? '—'}</td>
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
