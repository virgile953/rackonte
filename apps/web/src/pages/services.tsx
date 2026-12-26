import { formatDate } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createRoute, Link } from '@tanstack/react-router'
import { SearchIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { api, type MachineListResponse, queryKeys, type ServiceWithMachine } from '@/lib/api'
import {
  PlatformIcon,
  platformLabel,
  resolvePlatform,
  serviceColumnLabels,
  serviceManagerName,
  type WebPlatform,
} from '@/lib/platform'
import { rootRoute } from '@/routes/root'

export const servicesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/services',
  component: ServicesPage,
})

function ServicesPage() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.services,
    queryFn: () => api.get<ServiceWithMachine[]>('/services'),
    refetchInterval: 30_000,
  })
  const machines = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/machines'),
  })
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [platformFilter, setPlatformFilter] = useState('all')
  const mutation = useMutation({
    mutationFn: ({ service, monitored }: { service: ServiceWithMachine; monitored: boolean }) =>
      api.patch(`/services/${service.machineId}/${encodeURIComponent(service.name)}`, {
        monitored,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.services })
      toast.success('Service monitoring updated')
    },
    onError: (error) => toast.error(error.message),
  })
  if (query.isLoading) return <LoadingState label="Loading service inventory" />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  const services = query.data ?? []
  const machineById = new Map(
    (machines.data?.machines ?? []).map((machine) => [machine.id, machine]),
  )
  const servicePlatform = (service: ServiceWithMachine): WebPlatform => {
    const machine = machineById.get(service.machineId)
    return machine ? resolvePlatform(machine) : 'unknown'
  }
  const platformValues = [...new Set(services.map((service) => servicePlatform(service)))]
  const term = search.toLowerCase()
  const filtered = services.filter((service) => {
    const machine = machineById.get(service.machineId)
    const platform = servicePlatform(service)
    if (platformFilter !== 'all' && platform !== platformFilter) return false
    if (
      filter !== 'all' &&
      !(filter === 'failed'
        ? service.failed
        : filter === 'monitored'
          ? service.monitored
          : filter === 'inactive'
            ? ['inactive', 'stopped'].includes(service.activeState)
            : false)
    ) {
      return false
    }
    return (
      !term ||
      [
        service.name,
        service.description,
        service.machineName,
        machine?.os,
        platformLabel(platform),
      ].some((value) => value?.toLowerCase().includes(term))
    )
  })
  const failed = services.filter((service) => service.failed).length
  const fleetPlatform: WebPlatform =
    platformValues.length === 1
      ? (platformValues[0] ?? 'unknown')
      : platformValues.length > 1
        ? 'unknown'
        : 'linux'
  const serviceNoun = services.length === 1 ? 'service' : 'services'
  const tablePlatform: WebPlatform =
    platformFilter === 'windows' || platformFilter === 'linux' ? platformFilter : fleetPlatform
  const columns =
    tablePlatform === 'windows'
      ? ['Monitor', 'Service', 'Machine', 'State', 'Details', 'Startup type', 'Last change']
      : tablePlatform === 'linux'
        ? ['Monitor', 'Service', 'Machine', 'Active', 'Substate', 'Startup / unit', 'Last change']
        : ['Monitor', 'Service', 'Machine', 'State', 'Details', 'Startup / unit', 'Last change']
  const description =
    services.length === 0
      ? 'No services reported yet'
      : platformValues.length > 1
        ? `${services.length} services reported (Linux systemd and Windows services) · ${failed} failed · inactive services are not treated as failures unless monitored`
        : fleetPlatform === 'unknown'
          ? `${services.length} ${serviceNoun} reported · ${failed} failed · inactive services are not treated as failures unless monitored`
          : `${services.length} ${serviceManagerName(fleetPlatform)} ${serviceNoun} reported · ${failed} failed · inactive services are not treated as failures unless monitored`
  return (
    <div>
      <PageHeader title="Services" description={description} />
      <div className="mb-3 flex flex-wrap gap-2">
        <div className="relative min-w-56 flex-1">
          <SearchIcon className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-8 pl-7 text-xs"
            placeholder="Search services, machines or OS"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <Select value={platformFilter} onValueChange={setPlatformFilter}>
          <SelectTrigger className="h-8 w-36" aria-label="Filter by platform">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All platforms</SelectItem>
            <SelectItem value="linux">Linux</SelectItem>
            <SelectItem value="windows">Windows</SelectItem>
          </SelectContent>
        </Select>
        <Select value={filter} onValueChange={setFilter}>
          <SelectTrigger className="h-8 w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All services</SelectItem>
            <SelectItem value="failed">Failed only</SelectItem>
            <SelectItem value="monitored">Monitored</SelectItem>
            <SelectItem value="inactive">Inactive</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {!filtered.length ? (
        <EmptyState
          title="No services found"
          description={
            services.length
              ? 'Adjust filters or select services to monitor.'
              : 'Service inventory appears after an agent reports services (systemd on Linux, Service Control Manager on Windows).'
          }
        />
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-xs">
            <thead className="bg-muted/40 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
              <tr>
                {columns.map((header) => (
                  <th key={header} className="px-3 py-2 font-medium">
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map((service) => {
                const machine = machineById.get(service.machineId)
                const platform = servicePlatform(service)
                const labels = serviceColumnLabels(platform)
                const active = service.activeState === 'active' || service.activeState === 'running'
                return (
                  <tr
                    key={`${service.machineId}:${service.name}`}
                    className="border-t hover:bg-muted/30"
                  >
                    <td className="px-3 py-2">
                      <Switch
                        checked={service.monitored}
                        disabled={mutation.isPending}
                        onCheckedChange={(checked) =>
                          mutation.mutate({ service, monitored: checked })
                        }
                        aria-label={`Monitor ${service.name}`}
                      />
                    </td>
                    <td className="px-3 py-2">
                      <div className="font-mono text-[11px]">{service.name}</div>
                      <div className="max-w-80 truncate text-[10px] text-muted-foreground">
                        {service.description ?? '—'}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        <PlatformIcon
                          platform={platform}
                          className="size-3.5 text-muted-foreground"
                        />
                        <Link
                          to="/machines/$machineId"
                          params={{ machineId: service.machineId }}
                          className="hover:underline"
                        >
                          {service.machineName}
                        </Link>
                      </div>
                      {machine ? (
                        <div className="text-[10px] text-muted-foreground">
                          {machine.os ?? platformLabel(platform)}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      <Badge
                        variant={service.failed ? 'destructive' : active ? 'success' : 'outline'}
                      >
                        {service.activeState}
                      </Badge>
                    </td>
                    <td
                      className="px-3 py-2 font-mono text-[10px]"
                      title={platform === 'windows' ? labels.subState : undefined}
                    >
                      {service.subState}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {service.unitFileState ?? '—'}
                    </td>
                    <td className="px-3 py-2 text-[10px] text-muted-foreground">
                      {formatDate(service.lastChangedAt)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
