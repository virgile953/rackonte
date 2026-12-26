import type { MachineDetail, SpeedtestDTO } from '@monitoring/protocol'
import { formatBytes, formatDate, formatRelativeTime } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  ActivityIcon,
  DownloadIcon,
  GaugeIcon,
  PlayIcon,
  Settings2Icon,
  TimerIcon,
  UploadIcon,
  XIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { EmptyState } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { MachineDefaultsDialog, SpeedtestDetailsDialog } from '@/features/speedtests/dialogs'
import {
  errorLabel,
  gaugeValue,
  isActive,
  LIVE_PHASES,
  niceGaugeMax,
  phaseLabel,
  serverLabel,
  statusVariant,
} from '@/features/speedtests/format'
import { AttemptLog, SpeedChart, SpeedGauge, Stat } from '@/features/speedtests/presentation'
import { SpeedtestStartDialog } from '@/features/speedtests/start-dialog'
import { useLiveSpeedtest } from '@/hooks/use-live'
import { api, queryKeys } from '@/lib/api'
import { writeMachineTab } from '@/lib/machine-preferences'
import {
  formatOsWithVersion,
  iperf3InstallGuidance,
  PlatformIcon,
  resolvePlatform,
} from '@/lib/platform'
import { systemSpeedtestBlockedReason, useSystemMode } from '@/lib/system-mode'
import { cn } from '@/lib/utils'

export function SpeedtestPanel({ machine, isAdmin }: { machine: MachineDetail; isAdmin: boolean }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const systemMode = useSystemMode()
  const speedtestBlockedReason = systemSpeedtestBlockedReason(systemMode.data)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [defaultsOpen, setDefaultsOpen] = useState(false)
  const [selectedTest, setSelectedTest] = useState<SpeedtestDTO | null>(null)
  const history = useQuery({
    queryKey: queryKeys.speedtests(machine.id),
    queryFn: () => api.get<SpeedtestDTO[]>(`/machines/${machine.id}/speedtests?limit=20`),
    refetchInterval: (query) => {
      const data = query.state.data as SpeedtestDTO[] | undefined
      return data?.some((test) => test.live) ? 1_000 : 15_000
    },
  })
  const live = useLiveSpeedtest(machine.id)
  const latest = history.data?.[0] ?? null
  const activeFromHistory =
    history.data?.find((test) => isActive(test) && (!live || live.id !== test.id || live.live)) ??
    null
  const active = (live && isActive(live) ? live : null) ?? activeFromHistory
  const liveCandidate = live && (!latest || live.createdAt >= latest.createdAt) ? live : null
  const displayed = active
    ? live && live.id === active.id
      ? live
      : active
    : (selectedTest ?? liveCandidate ?? latest)
  const platform = resolvePlatform(machine)
  const windowsManagementDisabled = platform === 'windows' && !machine.management.enabled
  const canRun =
    isAdmin &&
    !speedtestBlockedReason &&
    !machine.disabled &&
    (machine.status === 'online' || machine.status === 'degraded') &&
    machine.capabilities.includes('speedtest') &&
    machine.capabilities.includes('commands') &&
    !windowsManagementDisabled &&
    !active
  const runReason = !isAdmin
    ? 'Administrator access is required'
    : speedtestBlockedReason
      ? speedtestBlockedReason
      : machine.disabled
        ? 'Monitoring is disabled for this machine'
        : machine.status !== 'online' && machine.status !== 'degraded'
          ? 'The agent must be online'
          : !machine.capabilities.includes('speedtest')
            ? 'This agent does not advertise the speedtest capability. Update it to a build with speedtest support.'
            : !machine.capabilities.includes('commands')
              ? 'This agent does not accept commands'
              : windowsManagementDisabled
                ? 'Per-machine remote management is disabled for this machine. Enable it in the Agent tab before running a speedtest.'
                : active
                  ? 'A speedtest is already running'
                  : null

  const cancel = useMutation({
    mutationFn: (testId: string) =>
      api.post<SpeedtestDTO>(`/machines/${machine.id}/speedtests/${testId}/cancel`, {}),
    onSuccess: () => toast.success('Cancellation requested'),
    onError: (error) => toast.error(error.message),
  })

  const points = useMemo(
    () => (displayed?.points ?? []).filter((point) => point.mbps > 0),
    [displayed],
  )
  const maxPoint = points.reduce((maximum, point) => Math.max(maximum, point.mbps), 0)
  const maximum = niceGaugeMax(Math.max(maxPoint, gaugeValue(displayed)))
  const value = gaugeValue(displayed)
  const ratio = Math.min(1, maximum > 0 ? value / maximum : 0)
  const activeTest = isActive(displayed)
  const phase = displayed?.phase ?? 'queued'
  const phaseIndex = LIVE_PHASES.indexOf(phase)
  const iperf3Missing = Boolean(
    displayed?.error &&
      /iperf3(?:\.exe)?[^\n]*(not installed|not found|missing|unavailable|install iperf3)/i.test(
        displayed.error,
      ),
  )
  const selectedPort = displayed?.downloadPort ?? displayed?.uploadPort ?? null
  const endpoint = displayed
    ? `${displayed.targetHost}:${selectedPort ?? displayed.targetPort}`
    : null

  return (
    <div className="space-y-2" data-testid="speedtest-panel">
      <Card className="overflow-hidden">
        <CardHeader className="pb-1">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <GaugeIcon className="size-4" /> Speedtest
              </CardTitle>
              <CardDescription>
                Manual per-machine test executed by the agent. External iPerf3 over TCP is the
                default; internal HTTP remains available as an alternative.
              </CardDescription>
            </div>
            <div className="flex items-center gap-1.5">
              {isAdmin ? (
                <Button size="sm" variant="ghost" onClick={() => setDefaultsOpen(true)}>
                  <Settings2Icon /> Defaults
                </Button>
              ) : null}
              {active && isAdmin ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={cancel.isPending || displayed?.status === 'cancel_requested'}
                  onClick={() => active && cancel.mutate(active.id)}
                >
                  <XIcon /> {displayed?.status === 'cancel_requested' ? 'Cancelling…' : 'Cancel'}
                </Button>
              ) : null}
              <Button
                size="sm"
                disabled={!canRun}
                title={runReason ?? 'Configure and start a speedtest'}
                onClick={() => setDialogOpen(true)}
              >
                <PlayIcon /> Run speedtest
              </Button>
            </div>
          </div>
          {runReason ? (
            <p className="text-[10px] text-muted-foreground" data-testid="speedtest-reason">
              {runReason}
            </p>
          ) : null}
        </CardHeader>
        <CardContent className="p-3 pt-1">
          <div className="grid gap-3 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
            <div className="flex flex-col items-center">
              <SpeedGauge value={value} maximum={maximum} ratio={ratio} active={activeTest} />
              <div className="-mt-3 flex flex-wrap items-center justify-center gap-1.5">
                {activeTest ? (
                  <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    {phaseLabel(phase)}
                  </span>
                ) : null}
                {displayed?.status === 'completed' ? (
                  <Badge variant="success">complete</Badge>
                ) : displayed ? (
                  <Badge variant={statusVariant(displayed.status)}>
                    {displayed.status.replaceAll('_', ' ')}
                  </Badge>
                ) : (
                  <Badge variant="outline">idle</Badge>
                )}
                {activeTest ? (
                  <span className="text-[10px] tabular text-muted-foreground">
                    {Math.round((displayed?.progress ?? 0) * 100)}%
                  </span>
                ) : null}
              </div>
            </div>

            <div className="flex flex-col justify-between gap-2">
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                <Stat
                  icon={<TimerIcon />}
                  label="Latency"
                  value={
                    displayed?.latencyMs !== null && displayed?.latencyMs !== undefined
                      ? `${displayed.latencyMs.toFixed(1)} ms`
                      : '—'
                  }
                />
                <Stat
                  icon={<ActivityIcon />}
                  label="Jitter"
                  value={
                    displayed?.jitterMs !== null && displayed?.jitterMs !== undefined
                      ? `${displayed.jitterMs.toFixed(1)} ms`
                      : '—'
                  }
                />
                <Stat
                  icon={<DownloadIcon />}
                  label="Download"
                  value={
                    displayed?.downloadMbps !== null && displayed?.downloadMbps !== undefined
                      ? `${displayed.downloadMbps.toFixed(1)} Mbps`
                      : '—'
                  }
                  active={phase === 'download'}
                />
                <Stat
                  icon={<UploadIcon />}
                  label="Upload"
                  value={
                    displayed?.uploadMbps !== null && displayed?.uploadMbps !== undefined
                      ? `${displayed.uploadMbps.toFixed(1)} Mbps`
                      : '—'
                  }
                  active={phase === 'upload'}
                />
              </div>
              <div className="flex items-center gap-1">
                {LIVE_PHASES.map((item, index) => (
                  <div key={item} className="flex flex-1 items-center gap-1">
                    <div
                      className={cn(
                        'h-1.5 flex-1 rounded-full transition-colors duration-200',
                        (phaseIndex >= index && phaseIndex >= 0) ||
                          displayed?.status === 'completed'
                          ? 'bg-[var(--chart-2)]'
                          : 'bg-muted',
                      )}
                    />
                    <span
                      className={cn(
                        'text-[9px] uppercase tracking-wider',
                        phaseIndex === index ? 'text-foreground' : 'text-muted-foreground',
                      )}
                    >
                      {item === 'selecting' ? 'find' : item}
                    </span>
                  </div>
                ))}
              </div>
              <SpeedChart points={displayed?.points ?? []} />
            </div>
          </div>

          {activeTest && phase === 'selecting' ? (
            <p className="mt-2 text-[11px] text-muted-foreground">
              Finding an available server and port…
            </p>
          ) : null}

          <AttemptLog
            attempts={displayed?.attempts ?? []}
            fallbacks={displayed?.serverFallbacks ?? []}
            active={activeTest}
          />

          {displayed?.error ? (
            <div
              className={cn(
                'mt-2 rounded-md border px-2 py-1.5 text-[11px]',
                displayed.status === 'completed'
                  ? 'border-amber-500/30 bg-amber-500/5 text-amber-600 dark:text-amber-400'
                  : 'border-destructive/30 bg-destructive/5 text-destructive',
              )}
            >
              {displayed.errorCode ? (
                <Badge variant="outline" className="mr-1.5">
                  {errorLabel(displayed.errorCode)}
                </Badge>
              ) : null}
              <span>{displayed.error}</span>
              {iperf3Missing ? (
                <div className="mt-1 text-[10px] opacity-80">
                  {iperf3InstallGuidance(platform)}
                  {platform === 'linux' ? (
                    <>
                      {' '}
                      On {machine.displayName}, for example{' '}
                      <code className="rounded bg-black/10 px-1">apt install iperf3</code> and
                      retry.
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="mt-2 space-y-0.5 text-[10px] text-muted-foreground">
            <div className="flex flex-wrap items-center gap-1">
              <span className="font-medium text-foreground">Source:</span>
              <PlatformIcon platform={platform} className="size-3" />
              <span>
                {machine.displayName}
                {machine.hostname ? ` · ${machine.hostname}` : ''} · {formatOsWithVersion(machine)}
              </span>
            </div>
            <div>
              <span className="font-medium text-foreground">Server:</span>{' '}
              {displayed
                ? `${serverLabel(displayed)}${endpoint ? ` · ${endpoint}` : ''} · ${displayed.mode === 'http' ? 'internal HTTP' : displayed.transport}`
                : 'Automatic selection · TCP · France preferred'}
            </div>
            {displayed?.downloadPort || displayed?.uploadPort ? (
              <div>
                Ports: download {displayed.downloadPort ?? '—'} · upload{' '}
                {displayed.uploadPort ?? '—'}
                {displayed.selectionMs !== null ? ` · selected in ${displayed.selectionMs} ms` : ''}
              </div>
            ) : null}
            <div>
              Duration: {displayed?.downloadDurationSeconds ?? displayed?.durationSeconds ?? 10}s
              download · {displayed?.uploadDurationSeconds ?? displayed?.durationSeconds ?? 10}s
              upload
              {displayed?.configSnapshot
                ? ` · warm-up ${displayed.configSnapshot.warmupSeconds}s · ${displayed.configSnapshot.streams} streams`
                : ''}
            </div>
            {displayed?.estimatedTrafficBytes !== null && displayed?.estimatedTrafficBytes ? (
              <div>Estimated payload: {formatBytes(displayed.estimatedTrafficBytes)}</div>
            ) : null}
            <div>
              External servers are shared public infrastructure. Advertised capacity is not a
              guarantee and repeated runs may be rate-limited.
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">Speedtest history</CardTitle>
          <CardDescription>
            Persisted results with the actual server, ports and effective settings at test start.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {history.isError ? (
            <p className="p-3 text-xs text-destructive">
              Unable to load speedtest history: {history.error.message}
            </p>
          ) : history.isLoading ? (
            <p className="p-3 text-xs text-muted-foreground">Loading history…</p>
          ) : history.data?.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/40 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">When</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Latency</th>
                    <th className="px-3 py-2 font-medium">Download</th>
                    <th className="px-3 py-2 font-medium">Upload</th>
                    <th className="px-3 py-2 font-medium">Server</th>
                    <th className="px-3 py-2 font-medium">Ports</th>
                    <th className="px-3 py-2 font-medium" />
                  </tr>
                </thead>
                <tbody>
                  {history.data.map((test) => (
                    <tr
                      key={test.id}
                      className={cn('border-t', displayed?.id === test.id && 'bg-muted/30')}
                    >
                      <td className="whitespace-nowrap px-3 py-1.5">
                        <div>{formatRelativeTime(test.createdAt)}</div>
                        <div className="text-[10px] text-muted-foreground">
                          {formatDate(test.createdAt)}
                        </div>
                      </td>
                      <td className="px-3 py-1.5">
                        <Badge variant={statusVariant(test.status)}>{phaseLabel(test.phase)}</Badge>
                      </td>
                      <td className="whitespace-nowrap px-3 py-1.5 tabular">
                        {test.latencyMs !== null ? `${test.latencyMs.toFixed(1)} ms` : '—'}
                      </td>
                      <td className="whitespace-nowrap px-3 py-1.5 tabular">
                        {test.downloadMbps !== null ? `${test.downloadMbps.toFixed(1)} Mbps` : '—'}
                      </td>
                      <td className="whitespace-nowrap px-3 py-1.5 tabular">
                        {test.uploadMbps !== null ? `${test.uploadMbps.toFixed(1)} Mbps` : '—'}
                      </td>
                      <td className="max-w-56 px-3 py-1.5 text-[10px] text-muted-foreground">
                        <div className="font-medium text-foreground">{serverLabel(test)}</div>
                        <div className="truncate">
                          {test.targetHost || test.target}
                          {test.transport ? ` · ${test.transport}` : ''}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[10px]">
                        {test.downloadPort ?? '—'} / {test.uploadPort ?? '—'}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        {test.live ? (
                          <Badge variant="warning">live</Badge>
                        ) : (
                          <Button size="sm" variant="ghost" onClick={() => setSelectedTest(test)}>
                            Details
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              title="No speedtests yet"
              description="Run a speedtest to record latency, download and upload for this machine."
            />
          )}
        </CardContent>
      </Card>

      <SpeedtestStartDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        machine={machine}
        onStarted={(test) => {
          setSelectedTest(null)
          void queryClient.invalidateQueries({ queryKey: queryKeys.speedtests(test.machineId) })
          if (test.machineId !== machine.id) {
            if (typeof window !== 'undefined') {
              try {
                writeMachineTab(window.sessionStorage, test.machineId, 'speedtest')
              } catch {
                // Ignore blocked storage; the navigation still lands on the machine.
              }
            }
            void navigate({
              to: '/machines/$machineId',
              params: { machineId: test.machineId },
            })
          }
        }}
      />
      <MachineDefaultsDialog open={defaultsOpen} machine={machine} onOpenChange={setDefaultsOpen} />
      <SpeedtestDetailsDialog
        test={selectedTest}
        machineName={machine.displayName}
        onOpenChange={(open) => {
          if (!open) setSelectedTest(null)
        }}
      />
    </div>
  )
}
