import { formatBytes, formatDate } from '@monitoring/shared'
import { useQuery } from '@tanstack/react-query'
import { createRoute } from '@tanstack/react-router'
import { GaugeIcon, NetworkIcon, TriangleAlertIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  AccountingExplanation,
  AccountingIncompleteWarning,
} from '@/components/accounting-incomplete'
import { MetricChart } from '@/components/charts/metric-chart'
import { LatencyPanel } from '@/components/latency-config'
import { EmptyState, ErrorState, LoadingState, PageHeader, StatCard } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { api, type MachineListResponse, type NetworkPageResponse, queryKeys } from '@/lib/api'
import { formatOsWithVersion, PlatformIcon, resolvePlatform } from '@/lib/platform'
import { rootRoute } from '@/routes/root'

export const networkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/network',
  component: NetworkPage,
})

function NetworkPage() {
  const [days, setDays] = useState(30)
  const { from, to } = useMemo(() => {
    const end = Date.now()
    return { from: end - days * 86_400_000, to: end }
  }, [days])
  const latency = useQuery({
    queryKey: queryKeys.latencyMatrix('tailscale'),
    queryFn: () => api.get<import('@monitoring/protocol').LatencyMatrixDTO>('/latency/matrix'),
    refetchInterval: 30_000,
  })
  const query = useQuery({
    queryKey: [...queryKeys.network, from, to],
    queryFn: () => api.get<NetworkPageResponse>(`/network?from=${from}&to=${to}`),
    refetchInterval: 60_000,
  })
  const machines = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/machines'),
  })
  const machineById = new Map(
    (machines.data?.machines ?? []).map((machine) => [machine.id, machine]),
  )
  const chart = useMemo(
    () =>
      (query.data?.usage ?? []).map((point) => ({
        t: point.bucketStart,
        rx: point.rxBytes / 1024 ** 3,
        tx: point.txBytes / 1024 ** 3,
      })),
    [query.data],
  )
  if (query.isLoading) return <LoadingState label="Loading bandwidth accounting" />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  const data = query.data!
  const totalRx = data.usage.reduce((sum, point) => sum + point.rxBytes, 0)
  const totalTx = data.usage.reduce((sum, point) => sum + point.txBytes, 0)
  const incomplete = data.usage.some((point) => !point.complete)
  return (
    <div>
      <PageHeader
        title="Network"
        description="Per-interface counters aggregated hourly. Provider quotas are policy targets, not billing statements."
        actions={
          <div className="flex gap-1">
            {[7, 30, 90].map((value) => (
              <Button
                key={value}
                size="sm"
                variant={days === value ? 'secondary' : 'ghost'}
                onClick={() => setDays(value)}
              >
                {value}d
              </Button>
            ))}
          </div>
        }
      />
      <div className="mb-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Download"
          value={formatBytes(totalRx)}
          detail={`last ${days} days`}
          icon={<NetworkIcon className="size-4" />}
        />
        <StatCard
          label="Upload"
          value={formatBytes(totalTx)}
          detail={`last ${days} days`}
          icon={<NetworkIcon className="size-4 rotate-180" />}
        />
        <StatCard
          label="Accounting"
          value={incomplete ? 'Incomplete' : 'Complete'}
          detail={incomplete ? 'telemetry gaps exist in this range' : 'no detected counter gaps'}
          tooltip={<AccountingExplanation />}
          icon={
            incomplete ? (
              <TriangleAlertIcon className="size-4 text-amber-500" />
            ) : (
              <GaugeIcon className="size-4" />
            )
          }
        />
        <StatCard
          label="Accounting interfaces"
          value={data.interfaces.filter((item) => item.accounting).length}
          detail={`${data.interfaces.length} monitored interfaces`}
        />
      </div>
      <Card>
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">Transfer per bucket</CardTitle>
          <p className="text-[10px] text-muted-foreground">
            Aggregated usage grouped by hour, displayed in GiB. Gaps mark incomplete telemetry.
          </p>
        </CardHeader>
        <CardContent className="p-2">
          {chart.length ? (
            <MetricChart
              data={chart}
              series={[
                { key: 'rx', label: 'Download (GiB)', color: '#38bdf8' },
                { key: 'tx', label: 'Upload (GiB)', color: '#f472b6' },
              ]}
              height={260}
              yLabel="GiB"
              ariaLabel="Network transfer per hour"
            />
          ) : (
            <EmptyState
              title="No usage samples yet"
              description="Network accounting begins after agents report counters. Incomplete intervals are marked explicitly."
            />
          )}
        </CardContent>
      </Card>
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <section className="rounded-md border">
          <div className="border-b px-3 py-2 text-xs font-medium">Provider quotas</div>
          {!data.quotas.length ? (
            <EmptyState
              title="No quota groups"
              description="Create shared provider quota groups in Settings → Provider quotas."
            />
          ) : (
            <div className="divide-y">
              {data.quotas.map((quota) => (
                <div key={quota.id} className="space-y-2 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-medium">{quota.name}</div>
                    <Badge variant="outline">{quota.provider}</Badge>
                  </div>
                  <div className="flex justify-between text-[11px] text-muted-foreground">
                    <span>{formatBytes(quota.monthTxBytes)} outbound</span>
                    <span>
                      {quota.monthlyOutboundLimitBytes
                        ? formatBytes(quota.monthlyOutboundLimitBytes)
                        : 'no limit'}
                    </span>
                  </div>
                  <Progress
                    value={quota.utilizationPct ?? 0}
                    indicatorClassName={
                      quota.utilizationPct && quota.utilizationPct > 90
                        ? 'bg-destructive'
                        : undefined
                    }
                  />
                  <div className="flex justify-between text-[10px] text-muted-foreground">
                    <span>
                      {quota.utilizationPct === null
                        ? 'Unlimited volume'
                        : `${quota.utilizationPct.toFixed(1)}% used`}
                    </span>
                    <span>projected {formatBytes(quota.projectedTxBytes)}</span>
                  </div>
                  {quota.incomplete ? (
                    <AccountingIncompleteWarning message="Usage is incomplete because some accounting intervals contain telemetry gaps." />
                  ) : null}
                  {quota.machines.length ? (
                    <div className="text-[10px] text-muted-foreground">
                      {quota.machines
                        .map((machine) => `${machine.displayName} ${formatBytes(machine.txBytes)}↑`)
                        .join(' · ')}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </section>
        <section className="rounded-md border">
          <div className="border-b px-3 py-2 text-xs font-medium">Monitored interfaces</div>
          {!data.interfaces.length ? (
            <EmptyState
              title="No interfaces"
              description="Interfaces appear after an agent reports telemetry."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-left text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">Interface</th>
                    <th className="px-3 py-2">Machine</th>
                    <th className="px-3 py-2">OS</th>
                    <th className="px-3 py-2">Class</th>
                    <th className="px-3 py-2">MAC / MTU</th>
                    <th className="px-3 py-2">Speed</th>
                    <th className="px-3 py-2">Last seen</th>
                  </tr>
                </thead>
                <tbody>
                  {data.interfaces.map((item) => {
                    const machine = machineById.get(item.machineId)
                    return (
                      <tr key={`${item.machineId}:${item.name}`} className="border-t">
                        <td className="px-3 py-2">
                          <div className="font-mono">{item.displayName || item.name}</div>
                          {item.displayName && item.displayName !== item.name ? (
                            <div
                              className="max-w-64 truncate font-mono text-[9px] text-muted-foreground"
                              title={item.name}
                            >
                              {item.name}
                            </div>
                          ) : null}
                          {item.description ? (
                            <div className="max-w-64 truncate text-[10px] text-muted-foreground">
                              {item.description}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-1.5">
                            {machine ? (
                              <PlatformIcon
                                platform={resolvePlatform(machine)}
                                className="size-3.5 text-muted-foreground"
                              />
                            ) : null}
                            <span>{machine?.displayName ?? item.machineId.slice(0, 8)}</span>
                          </div>
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">
                          {machine ? formatOsWithVersion(machine) : '—'}
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant="secondary">{item.classification}</Badge>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 font-mono text-[10px] text-muted-foreground">
                          {item.mac ?? '—'}
                          {item.mtu ? ` · ${item.mtu} MTU` : ''}
                        </td>
                        <td className="px-3 py-2">
                          {item.speedMbps ? `${item.speedMbps} Mbps` : '—'}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">
                          {formatDate(item.lastSeenAt)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
      {latency.data ? <LatencyPanel matrix={latency.data} /> : null}
    </div>
  )
}
