import { formatDate } from '@monitoring/shared'
import { useQuery } from '@tanstack/react-query'
import { createRoute, Link } from '@tanstack/react-router'
import { SearchIcon } from 'lucide-react'
import { useState } from 'react'
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { api, type EventWithMachine, type MachineListResponse, queryKeys } from '@/lib/api'
import { PlatformIcon, platformLabel, resolvePlatform } from '@/lib/platform'
import { rootRoute } from '@/routes/root'

export const eventsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/events',
  component: EventsPage,
})

function EventsPage() {
  const query = useQuery({
    queryKey: queryKeys.events,
    queryFn: () => api.get<EventWithMachine[]>('/events?limit=250'),
    refetchInterval: 30_000,
  })
  const machines = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/machines'),
  })
  const [search, setSearch] = useState('')
  if (query.isLoading) return <LoadingState label="Loading infrastructure events" />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  const machineById = new Map(
    (machines.data?.machines ?? []).map((machine) => [machine.id, machine]),
  )
  const events = (query.data ?? []).filter((event) => {
    const machine = machineById.get(event.machineId)
    return (
      !search ||
      [
        event.machineName,
        event.type,
        event.fromStatus,
        event.toStatus,
        machine?.os,
        machine ? platformLabel(resolvePlatform(machine)) : null,
      ].some((value) => value?.toLowerCase().includes(search.toLowerCase()))
    )
  })
  return (
    <div>
      <PageHeader
        title="Infrastructure events"
        description="Authenticated lifecycle and connectivity transitions. Detection does not infer a cause for abrupt disconnections."
      />
      <div className="relative mb-3 max-w-md">
        <SearchIcon className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          className="h-8 pl-7 text-xs"
          placeholder="Filter events"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>
      <div className="rounded-md border">
        {!events.length ? (
          <EmptyState
            title="No events"
            description="Machine announcements, status transitions, reboots and shutdowns will be recorded here."
          />
        ) : (
          <div className="divide-y">
            {events.map((event) => (
              <div key={event.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
                <Badge
                  variant={
                    event.type.includes('disconnect') || event.type.includes('offline')
                      ? 'warning'
                      : 'secondary'
                  }
                  className="font-mono text-[10px]"
                >
                  {event.type.replaceAll('_', ' ')}
                </Badge>
                <span className="inline-flex items-center gap-1.5">
                  {machineById.get(event.machineId) ? (
                    <PlatformIcon
                      platform={resolvePlatform(machineById.get(event.machineId)!)}
                      className="size-3.5 text-muted-foreground"
                    />
                  ) : null}
                  <Link
                    to="/machines/$machineId"
                    params={{ machineId: event.machineId }}
                    className="font-medium hover:underline"
                  >
                    {event.machineName}
                  </Link>
                </span>
                <span className="text-muted-foreground">
                  {event.fromStatus ? `${event.fromStatus} → ` : ''}
                  {event.toStatus ?? '—'}
                </span>
                <span className="ml-auto text-[10px] text-muted-foreground">
                  {formatDate(event.at)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
