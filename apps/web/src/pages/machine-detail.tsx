import type { MachineDetail } from '@monitoring/protocol'
import { formatBytes, formatPercent, formatRelativeTime, TIME_RANGES } from '@monitoring/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createRoute, useNavigate } from '@tanstack/react-router'
import { AlertTriangleIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { MetricChart } from '@/components/charts/metric-chart'
import { EmptyState, ErrorState, LoadingState } from '@/components/page'
import { SpeedtestPanel } from '@/components/speedtest-panel'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { MachineConfigurationPanel } from '@/features/agent-configuration/machine-configuration'
import {
  MachineDetailHeader,
  MachineRangeControls,
  MachineSummaryStats,
} from '@/features/machines/detail-header'
import {
  ChartCard,
  dedupeRows,
  EventList,
  Info,
  MachineSettings,
  rowsFor,
  Table,
} from '@/features/machines/detail-parts'
import { HardwareTab, NetworkTab, OverviewTab, StorageTab } from '@/features/machines/detail-tabs'
import { useChartPreferences } from '@/hooks/use-chart-preferences'
import { useLiveTelemetry } from '@/hooks/use-live'
import { useMachineTab, useTimeRangePreference } from '@/hooks/use-machine-preferences'
import { api, type HistoryResponse, type LatestTelemetryResponse, queryKeys } from '@/lib/api'
import { detailSmoothingEnabled } from '@/lib/chart-preferences'
import { isMachineTab } from '@/lib/machine-preferences'
import { useSessionQuery } from '@/lib/session'
import { AgentManagementPanel } from '@/pages/machine-management'
import { OperationsPanel } from '@/pages/machine-operations'
import { MachineProcesses } from '@/pages/machine-processes'
import { rootRoute } from '@/routes/root'

export const machineDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/machines/$machineId',
  component: MachineDetailPage,
})

function MachineDetailPage() {
  const { machineId } = machineDetailRoute.useParams()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [deleting, setDeleting] = useState(false)
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const { preference, globalScope, updatePreference, setGlobalScope } =
    useTimeRangePreference(machineId)
  const [tab, setTab] = useMachineTab(machineId)
  const chartPreferences = useChartPreferences()
  const { range, customFrom, customTo } = preference
  const cpuMemorySmoothing = detailSmoothingEnabled(chartPreferences, range, 'cpuMemory')
  const storageSmoothing = detailSmoothingEnabled(chartPreferences, range, 'storage')
  const networkSmoothing = detailSmoothingEnabled(chartPreferences, range, 'network')
  const rangeDef = TIME_RANGES.find((item) => item.key === range)
  const customRangeValid = range === 'custom' && Boolean(customFrom) && Boolean(customTo)
  const customWindowMs = customRangeValid
    ? new Date(customTo).getTime() - new Date(customFrom).getTime()
    : 0
  const chartWindowMs = customWindowMs > 0 ? customWindowMs : (rangeDef?.ms ?? 3_600_000)
  const customDomain = useMemo<[number, number] | undefined>(
    () =>
      customRangeValid ? [new Date(customFrom).getTime(), new Date(customTo).getTime()] : undefined,
    [customRangeValid, customFrom, customTo],
  )

  const detail = useQuery({
    queryKey: queryKeys.machine(machineId),
    queryFn: () => api.get<MachineDetail>(`/machines/${machineId}`),
    refetchInterval: 10_000,
  })
  const history = useQuery({
    queryKey: [...queryKeys.history(machineId, range), customFrom, customTo],
    queryFn: () => {
      const to = customRangeValid ? new Date(customTo).getTime() : Date.now()
      const from = customRangeValid
        ? new Date(customFrom).getTime()
        : to - (rangeDef?.ms ?? 3_600_000)
      return api.get<HistoryResponse>(
        `/machines/${machineId}/history?from=${from}&to=${to}&resolution=auto`,
      )
    },
    enabled: !detail.isLoading && (range !== 'custom' || customRangeValid),
    refetchInterval: range === 'custom' ? false : 30_000,
  })
  const latest = useQuery({
    queryKey: queryKeys.latest(machineId),
    queryFn: () => api.get<LatestTelemetryResponse>(`/machines/${machineId}/latest`),
    refetchInterval: 10_000,
  })
  const live = useLiveTelemetry(machineId, 240)
  const liveIsFresh = live.length > 0 && Date.now() - (live[live.length - 1]?.t ?? 0) < 30_000

  const cpuRows = useMemo(() => {
    const rows = history.data
      ? rowsFor(history.data, [
          { key: 'cpu', source: 'cpu' },
          { key: 'memory', source: 'memory' },
        ])
      : []
    if (liveIsFresh && ['5m', '15m', '1h', '6h'].includes(range)) {
      for (const point of live) rows.push({ t: point.t, cpu: point.cpu, memory: point.memory })
    }
    return dedupeRows(rows)
  }, [history.data, live, liveIsFresh, range])
  const networkRows = useMemo(
    () =>
      history.data
        ? rowsFor(history.data, [
            { key: 'rx', source: 'netRx' },
            { key: 'tx', source: 'netTx' },
          ])
        : [],
    [history.data],
  )
  const storageRows = useMemo(
    () => (history.data ? rowsFor(history.data, [{ key: 'storage', source: 'storage' }]) : []),
    [history.data],
  )
  const diskRows = useMemo(
    () =>
      history.data
        ? rowsFor(history.data, [
            { key: 'read', source: 'diskRead' },
            { key: 'write', source: 'diskWrite' },
          ])
        : [],
    [history.data],
  )
  const temperatureRows = useMemo(
    () =>
      history.data ? rowsFor(history.data, [{ key: 'temperature', source: 'temperature' }]) : [],
    [history.data],
  )

  if (detail.isLoading) return <LoadingState label="Loading machine" />
  if (detail.error) return <ErrorState error={detail.error} onRetry={() => detail.refetch()} />
  const machine = detail.data as MachineDetail

  const current = latest.data?.snapshot ?? null
  const statusStale = machine.lastObservationAt
    ? Date.now() - machine.lastObservationAt > 45_000
    : true

  async function toggleMaintenance() {
    const active = machine.availabilityPolicy === 'maintenance'
    await api.patch(
      `/machines/${machine.id}`,
      active
        ? { availabilityPolicy: 'always-online', maintenanceUntil: null }
        : { availabilityPolicy: 'maintenance', maintenanceUntil: Date.now() + 3_600_000 },
    )
    toast.success(active ? 'Maintenance ended' : 'Machine placed in maintenance for 1 hour')
    await queryClient.invalidateQueries({ queryKey: queryKeys.machine(machine.id) })
  }

  async function approve() {
    await api.post(`/machines/${machine.id}/approve`)
    toast.success('Machine approved')
    await queryClient.invalidateQueries({ queryKey: queryKeys.machine(machine.id) })
    await queryClient.invalidateQueries({ queryKey: queryKeys.machines })
  }

  const canSelfUninstall =
    (machine.capabilities ?? []).includes('commands') &&
    (machine.capabilities ?? []).includes('self-uninstall')

  async function deleteMachine(force: boolean) {
    setDeleting(true)
    try {
      const result = await api.delete<{
        removed: true
        agentUninstalled: boolean
        localOnly: boolean
      }>(`/machines/${machine.id}`, force ? { force: true } : undefined)
      toast.success(
        result.agentUninstalled
          ? 'Machine deleted and agent uninstalled'
          : 'Machine and local data deleted; agent left on host',
      )
      setDeleteOpen(false)
      setDeleteConfirm('')
      queryClient.removeQueries({ queryKey: queryKeys.machine(machine.id) })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.machines }),
        queryClient.invalidateQueries({ queryKey: queryKeys.overview }),
        queryClient.invalidateQueries({ queryKey: queryKeys.audit }),
        queryClient.invalidateQueries({ queryKey: queryKeys.incidents() }),
      ])
      await navigate({ to: '/machines' })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to delete machine')
    } finally {
      setDeleting(false)
    }
  }

  function openDelete() {
    setDeleteConfirm('')
    setDeleteOpen(true)
  }

  return (
    <div>
      <MachineDetailHeader
        machine={machine}
        isAdmin={isAdmin}
        statusStale={statusStale}
        onApprove={approve}
        onToggleMaintenance={toggleMaintenance}
        onDelete={openDelete}
        onRefresh={() => {
          detail.refetch()
          history.refetch()
          latest.refetch()
        }}
      />

      <MachineRangeControls
        range={range}
        customFrom={customFrom}
        customTo={customTo}
        globalScope={globalScope}
        onGlobalScopeChange={setGlobalScope}
        onPreferenceChange={updatePreference}
        history={history.data}
      />

      <MachineSummaryStats machine={machine} current={current} />

      <Tabs
        value={tab}
        onValueChange={(value) => {
          if (isMachineTab(value)) setTab(value)
        }}
        className="mt-4"
      >
        <TabsList className="w-full justify-start overflow-x-auto">
          {(
            [
              ['overview', 'Overview'],
              ['cpu-memory', 'CPU & memory'],
              ['processes', 'Processes'],
              ['storage', 'Storage'],
              ['network', 'Network'],
              ['speedtest', 'Speedtest'],
              ['hardware', 'Hardware'],
              ['containers', 'Containers'],
              ['services', 'Services'],
              ['operations', 'Operations'],
              ['configuration', 'Configuration'],
              ['agent', 'Agent & SSH'],
              ['events', 'Events'],
              ['settings', 'Settings'],
            ] as const
          ).map(([value, label]) => (
            <TabsTrigger key={value} value={value} className="flex-none">
              {label}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="overview">
          <OverviewTab
            machine={machine}
            historyLoading={history.isLoading}
            rangeLabel={
              range === 'custom'
                ? 'Custom range'
                : (TIME_RANGES.find((item) => item.key === range)?.label ?? range)
            }
            cpuRows={cpuRows}
            networkRows={networkRows}
            cpuMemorySmoothing={cpuMemorySmoothing}
            networkSmoothing={networkSmoothing}
            smoothingStrength={chartPreferences.strength}
            customRangeValid={customRangeValid}
            chartWindowMs={chartWindowMs}
            customDomain={customDomain}
          />
        </TabsContent>

        <TabsContent value="cpu-memory">
          <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
            <ChartCard title="CPU utilization">
              <MetricChart
                data={cpuRows}
                series={[{ key: 'cpu', label: 'CPU %', color: 'var(--chart-1)' }]}
                yDomain={[0, 100]}
                yLabel="Percent"
                ariaLabel="CPU history"
                smoothing={cpuMemorySmoothing}
                smoothingStrength={chartPreferences.strength}
                xWindowMs={customRangeValid ? undefined : chartWindowMs}
                xDomain={customDomain}
                height={260}
              />
            </ChartCard>
            <ChartCard title="Memory utilization">
              <MetricChart
                data={cpuRows}
                series={[{ key: 'memory', label: 'Memory %', color: 'var(--chart-2)' }]}
                yDomain={[0, 100]}
                yLabel="Percent"
                ariaLabel="Memory history"
                smoothing={cpuMemorySmoothing}
                smoothingStrength={chartPreferences.strength}
                xWindowMs={customRangeValid ? undefined : chartWindowMs}
                xDomain={customDomain}
                height={260}
              />
            </ChartCard>
          </div>
          <div className="mt-2 grid gap-2 lg:grid-cols-3">
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="text-xs">CPU breakdown</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1.5 p-3 pt-1 text-xs">
                <Info label="Model" value={machine.inventory?.hardware.cpuModel ?? '—'} />
                <Info
                  label="Physical / logical"
                  value={`${machine.inventory?.hardware.physicalCores ?? '—'} / ${machine.inventory?.hardware.logicalCores ?? '—'}`}
                />
                <Info
                  label="Load 1 / 5 / 15"
                  value={
                    current
                      ? `${current.load1?.toFixed(2) ?? '—'} / ${current.load5?.toFixed(2) ?? '—'} / ${current.load15?.toFixed(2) ?? '—'}`
                      : '—'
                  }
                />
                <Info
                  label="User / system"
                  value={
                    current
                      ? `${formatPercent(current.cpuUserPct)} / ${formatPercent(current.cpuSystemPct)}`
                      : '—'
                  }
                />
                <Info
                  label="I/O wait / steal"
                  value={
                    current
                      ? `${formatPercent(current.cpuIowaitPct)} / ${formatPercent(current.cpuStealPct)}`
                      : '—'
                  }
                />
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="text-xs">Memory breakdown</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1.5 p-3 pt-1 text-xs">
                <Info
                  label="Total"
                  value={formatBytes(current?.memoryTotalBytes ?? machine.memoryTotalBytes)}
                />
                <Info
                  label="Used"
                  value={formatBytes(current?.memoryUsedBytes ?? machine.memoryUsedBytes)}
                />
                <Info label="Available" value={formatBytes(current?.memoryAvailableBytes)} />
                <Info label="Cached" value={formatBytes(current?.memoryCachedBytes)} />
                <Info
                  label="Swap used"
                  value={`${formatBytes(current?.swapUsedBytes)} / ${formatBytes(current?.swapTotalBytes)}`}
                />
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="text-xs">Per-core utilization</CardTitle>
              </CardHeader>
              <CardContent className="p-3 pt-1">
                {current?.perCore.length ? (
                  <div className="space-y-1">
                    {current.perCore.map((value, index) => (
                      <div key={index} className="flex items-center gap-2 text-[10px]">
                        <span className="w-8 text-muted-foreground">#{index}</span>
                        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full bg-[var(--chart-1)]"
                            style={{ width: `${value ?? 0}%` }}
                          />
                        </div>
                        <span className="w-10 text-right tabular">{formatPercent(value)}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <EmptyState
                    title="No per-core sample"
                    description="Per-core utilization appears after two collection intervals."
                  />
                )}
              </CardContent>
            </Card>
          </div>
          {temperatureRows.length ? (
            <ChartCard title="Temperature" className="mt-2">
              <MetricChart
                data={temperatureRows}
                series={[{ key: 'temperature', label: 'Temperature °C', color: 'var(--chart-4)' }]}
                yLabel="°C"
                ariaLabel="Temperature history"
                smoothing={cpuMemorySmoothing}
                smoothingStrength={chartPreferences.strength}
                xWindowMs={customRangeValid ? undefined : chartWindowMs}
                xDomain={customDomain}
                height={200}
              />
            </ChartCard>
          ) : null}
        </TabsContent>

        <TabsContent value="processes">
          <MachineProcesses machineId={machineId} machineStatus={machine.status} />
        </TabsContent>

        <TabsContent value="storage">
          <StorageTab
            storageRows={storageRows}
            diskRows={diskRows}
            latest={latest.data}
            smoothing={storageSmoothing}
            smoothingStrength={chartPreferences.strength}
            customRangeValid={customRangeValid}
            chartWindowMs={chartWindowMs}
            customDomain={customDomain}
          />
        </TabsContent>

        <TabsContent value="network">
          <NetworkTab
            machine={machine}
            networkRows={networkRows}
            latest={latest.data}
            smoothing={networkSmoothing}
            smoothingStrength={chartPreferences.strength}
            customRangeValid={customRangeValid}
            chartWindowMs={chartWindowMs}
            customDomain={customDomain}
          />
        </TabsContent>

        <TabsContent value="speedtest">
          <SpeedtestPanel machine={machine} isAdmin={isAdmin} />
        </TabsContent>

        <TabsContent value="hardware">
          <HardwareTab machine={machine} />
        </TabsContent>

        <TabsContent value="containers">
          <Card>
            <CardContent className="p-0">
              {machine.containers.length ? (
                <Table
                  headers={[
                    'Name',
                    'Image',
                    'State',
                    'Health',
                    'CPU',
                    'Memory',
                    'Restarts',
                    'Started',
                  ]}
                  rows={machine.containers.map((container) => [
                    <span key={container.id} className="font-medium">
                      {container.name}
                    </span>,
                    <span key="img" className="font-mono text-[10px]">
                      {container.image}
                    </span>,
                    <Badge
                      key="state"
                      variant={container.state === 'running' ? 'success' : 'outline'}
                    >
                      {container.state}
                    </Badge>,
                    container.health ?? '—',
                    formatPercent(container.cpuPct),
                    container.memoryBytes !== null
                      ? `${formatBytes(container.memoryBytes)}${container.memoryLimitBytes ? ` / ${formatBytes(container.memoryLimitBytes)}` : ''}`
                      : '—',
                    container.restartCount,
                    container.startedAt ? formatRelativeTime(container.startedAt) : '—',
                  ])}
                />
              ) : (
                <EmptyState
                  title="No containers reported"
                  description="Docker monitoring is optional and requires a scoped Docker socket proxy on the agent host."
                />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="services">
          <Card>
            <CardContent className="p-0">
              {machine.services.length ? (
                <Table
                  headers={['Service', 'Description', 'Load', 'Active', 'Substate', 'Failed']}
                  rows={machine.services.map((service) => [
                    <span key={service.name} className="font-mono text-[10px]">
                      {service.name}
                    </span>,
                    service.description ?? '—',
                    service.loadState,
                    service.activeState,
                    service.subState,
                    service.failed ? (
                      <Badge key="failed" variant="destructive">
                        failed
                      </Badge>
                    ) : (
                      <Badge key="ok" variant="outline">
                        no
                      </Badge>
                    ),
                  ])}
                />
              ) : (
                <EmptyState
                  title="No systemd services reported"
                  description="Service inventory is collected every 30 seconds where systemd is available."
                />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="operations">
          <OperationsPanel
            machine={machine}
            isAdmin={isAdmin}
            onChanged={() => {
              detail.refetch()
            }}
          />
        </TabsContent>

        <TabsContent value="configuration">
          <MachineConfigurationPanel machine={machine} isAdmin={isAdmin} />
        </TabsContent>
        <TabsContent value="agent">
          <AgentManagementPanel
            machine={machine}
            isAdmin={isAdmin}
            onChanged={() => {
              detail.refetch()
            }}
          />
        </TabsContent>

        <TabsContent value="events">
          <Card>
            <CardContent className="p-3">
              <EventList events={machine.recentEvents} />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="settings">
          {isAdmin ? (
            <MachineSettings
              machine={machine}
              onSaved={() => {
                detail.refetch()
                latest.refetch()
              }}
            />
          ) : (
            <Card>
              <CardContent className="p-6 text-center text-sm text-muted-foreground">
                Administrator access is required to edit machine settings.
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>

      <Dialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (deleting) return
          setDeleteOpen(open)
          if (!open) setDeleteConfirm('')
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangleIcon className="size-4" />
              Delete machine
            </DialogTitle>
            <DialogDescription>
              This permanently deletes {machine.displayName} ({machine.hostname}) and all of its
              telemetry, history, incidents, credentials, operations, and configuration from this
              server. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {canSelfUninstall ? (
              <p className="text-xs text-muted-foreground">
                The agent will be asked to uninstall itself from the host, including its systemd
                service, binary, helper, configuration, and local data.
              </p>
            ) : (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[11px]">
                <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
                <span>
                  This agent has not reported self-uninstall support. It may be offline, older, or
                  locally restricted. Removing it locally deletes the database record and history
                  but leaves the agent installed on the host.
                </span>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="confirm-delete-machine">
                Type <code>DELETE</code> to confirm
              </Label>
              <Input
                id="confirm-delete-machine"
                value={deleteConfirm}
                onChange={(event) => setDeleteConfirm(event.target.value)}
                autoComplete="off"
                disabled={deleting}
              />
            </div>
          </div>
          <DialogFooter className="gap-2 sm:justify-between">
            <Button
              variant="outline"
              onClick={() => {
                setDeleteOpen(false)
                setDeleteConfirm('')
              }}
              disabled={deleting}
            >
              Cancel
            </Button>
            <div className="flex flex-wrap justify-end gap-2">
              {canSelfUninstall ? (
                <Button
                  variant="outline"
                  className="text-destructive hover:text-destructive"
                  disabled={deleting || deleteConfirm !== 'DELETE'}
                  onClick={() => void deleteMachine(true)}
                >
                  Delete locally only
                </Button>
              ) : null}
              <Button
                variant="destructive"
                disabled={deleting || deleteConfirm !== 'DELETE'}
                onClick={() => void deleteMachine(!canSelfUninstall)}
              >
                {deleting
                  ? canSelfUninstall
                    ? 'Uninstalling agent…'
                    : 'Deleting…'
                  : canSelfUninstall
                    ? 'Uninstall agent & delete'
                    : 'Delete local record only'}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
