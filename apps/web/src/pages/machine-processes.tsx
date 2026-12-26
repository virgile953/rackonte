import type { ProcessSample } from '@monitoring/protocol'
import { formatBytes, formatDate, formatRelativeTime } from '@monitoring/shared/format.ts'
import { useQuery } from '@tanstack/react-query'
import { ArrowDownIcon, ArrowUpIcon, CpuIcon, MemoryStickIcon, SearchIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { MetricChart } from '@/components/charts/metric-chart'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import type { ProcessHistoryResponse, ProcessLatestResponse } from '@/lib/api'
import { api, queryKeys } from '@/lib/api'
import { processCollectorFootnote, processEmptyDescription, type WebPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'

type SortKey = 'cpuPct' | 'cpuLazyPct' | 'memoryBytes' | 'command' | 'pid'

const COLUMNS: Array<{ key: SortKey; label: string; numeric: boolean }> = [
  { key: 'pid', label: 'PID', numeric: true },
  { key: 'command', label: 'Command', numeric: false },
  { key: 'cpuPct', label: 'CPU', numeric: true },
  { key: 'cpuLazyPct', label: 'CPU lazy', numeric: true },
  { key: 'memoryBytes', label: 'RAM', numeric: true },
]

function numeric(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value)
}

function percent(value: number) {
  return `${value.toFixed(2)}%`
}

function processKey(process: ProcessSample) {
  return `${process.pid}:${process.startedAt}`
}

export function MachineProcesses({
  machineId,
  machineStatus,
  platform = 'linux',
}: {
  machineId: string
  machineStatus: string
  platform?: WebPlatform
}) {
  const [sortKey, setSortKey] = useState<SortKey>('cpuPct')
  const [sortDesc, setSortDesc] = useState(true)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<ProcessSample | null>(null)

  const query = useQuery({
    queryKey: queryKeys.processes(machineId),
    queryFn: () => api.get<ProcessLatestResponse>(`/machines/${machineId}/processes`),
    refetchInterval: machineStatus === 'online' || machineStatus === 'degraded' ? 5_000 : 30_000,
  })

  const snapshot = query.data?.snapshot ?? null
  const processes = useMemo(() => {
    if (!snapshot) return []
    const needle = search.trim().toLowerCase()
    const rows = snapshot.processes.filter((process) => {
      if (!needle) return true
      return `${process.name} ${process.command} ${process.pid}`.toLowerCase().includes(needle)
    })
    rows.sort((left, right) => {
      let comparison = 0
      if (sortKey === 'command') {
        comparison = `${left.command} ${left.name}`.localeCompare(`${right.command} ${right.name}`)
      } else if (sortKey === 'pid') {
        comparison = left.pid - right.pid
      } else {
        comparison = (left[sortKey] ?? -1) - (right[sortKey] ?? -1)
      }
      return sortDesc ? -comparison : comparison
    })
    return rows
  }, [snapshot, search, sortKey, sortDesc])

  const stale = snapshot ? Date.now() - snapshot.observedAt > 30_000 : false

  function toggleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDesc((value) => !value)
      return
    }
    setSortKey(key)
    setSortDesc(key !== 'command' && key !== 'pid')
  }

  if (query.isLoading) return <Skeleton className="h-72 w-full" />
  if (query.isError) {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-xs text-destructive">
        Process list could not be loaded. {query.error instanceof Error ? query.error.message : ''}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <SearchIcon className="pointer-events-none absolute left-2 top-2 size-3.5 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Filter by command, name or PID"
            className="h-8 pl-7 text-xs"
            aria-label="Filter processes"
          />
        </div>
        {snapshot ? (
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
            <Badge variant={stale ? 'warning' : 'success'}>{stale ? 'stale' : 'live'}</Badge>
            <span>
              {snapshot.totalProcessCount} processes · observing at{' '}
              {formatRelativeTime(snapshot.observedAt)}
            </span>
          </div>
        ) : null}
      </div>

      {!snapshot ? (
        <div className="rounded-lg border border-dashed p-8 text-center">
          <CpuIcon className="mx-auto size-6 text-muted-foreground" />
          <p className="mt-2 text-sm font-medium">No process telemetry yet</p>
          <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
            {processEmptyDescription(platform)}
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-md border">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/40">
                {COLUMNS.map((column) => (
                  <TableHead key={column.key} className={column.numeric ? 'text-right' : ''}>
                    <button
                      type="button"
                      className={cn(
                        'inline-flex items-center gap-1 text-[10px] uppercase tracking-wider',
                        column.numeric && 'w-full justify-end',
                        sortKey === column.key ? 'text-foreground' : 'text-muted-foreground',
                      )}
                      onClick={() => toggleSort(column.key)}
                      aria-label={`Sort by ${column.label}`}
                    >
                      {column.label}
                      {sortKey === column.key ? (
                        sortDesc ? (
                          <ArrowDownIcon className="size-3" />
                        ) : (
                          <ArrowUpIcon className="size-3" />
                        )
                      ) : null}
                    </button>
                  </TableHead>
                ))}
                <TableHead className="text-right">
                  <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
                    Threads
                  </span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {processes.map((process) => (
                <TableRow
                  key={processKey(process)}
                  className="cursor-pointer"
                  onClick={() => setSelected(process)}
                >
                  <TableCell className="text-right font-mono text-[11px] tabular">
                    {process.pid}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="max-w-[26rem] truncate font-mono text-[11px]">
                        {process.command}
                      </span>
                      {process.name !== process.command ? (
                        <span className="truncate text-[10px] text-muted-foreground">
                          {process.name}
                        </span>
                      ) : null}
                      <span className="text-[10px] uppercase text-muted-foreground">
                        {process.state}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className="text-right text-[11px] tabular">
                    {numeric(process.cpuPct) ? `${process.cpuPct?.toFixed(2)}%` : '—'}
                  </TableCell>
                  <TableCell className="text-right text-[11px] tabular text-muted-foreground">
                    {numeric(process.cpuLazyPct) ? `${process.cpuLazyPct?.toFixed(2)}%` : '—'}
                  </TableCell>
                  <TableCell className="text-right text-[11px] tabular">
                    <div>{formatBytes(process.memoryBytes)}</div>
                    <div className="text-[10px] text-muted-foreground">
                      {process.memoryPct.toFixed(2)}%
                    </div>
                  </TableCell>
                  <TableCell className="text-right text-[11px] tabular text-muted-foreground">
                    {process.threads}
                  </TableCell>
                </TableRow>
              ))}
              {!processes.length ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-8 text-center text-xs text-muted-foreground">
                    No processes match this filter.
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </div>
      )}

      <p className="text-[10px] text-muted-foreground">{processCollectorFootnote(platform)}</p>

      <ProcessDialog machineId={machineId} process={selected} onClose={() => setSelected(null)} />
    </div>
  )
}

function ProcessDialog({
  machineId,
  process,
  onClose,
}: {
  machineId: string
  process: ProcessSample | null
  onClose: () => void
}) {
  const history = useQuery({
    queryKey: queryKeys.processHistory(machineId, process?.pid ?? 0, process?.startedAt ?? 0),
    queryFn: () => {
      const to = Date.now()
      const from = to - 15 * 60_000
      return api.get<ProcessHistoryResponse>(
        `/machines/${machineId}/processes/history?pid=${process?.pid}&startedAt=${process?.startedAt}&from=${from}&to=${to}`,
      )
    },
    enabled: Boolean(process),
    refetchInterval: 15_000,
  })

  const cpuRows = useMemo(
    () =>
      (history.data?.points ?? []).map((point) => ({
        t: point.t,
        cpu: point.cpuPct,
        lazy: point.cpuLazyPct,
      })),
    [history.data],
  )
  const memoryRows = useMemo(
    () =>
      (history.data?.points ?? []).map((point) => ({
        t: point.t,
        memory: point.memoryBytes,
      })),
    [history.data],
  )

  return (
    <Dialog open={Boolean(process)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        {process ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 font-mono text-sm">
                {process.command}
                <Badge variant="outline">PID {process.pid}</Badge>
              </DialogTitle>
              <DialogDescription>
                Started {formatDate(process.startedAt)} · {process.state} · {process.threads}{' '}
                threads · {formatBytes(process.memoryBytes)} resident ·{' '}
                {process.memoryPct.toFixed(2)}% memory
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-4 lg:grid-cols-2">
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-xs font-medium">
                    <CpuIcon className="size-3.5" /> CPU usage
                  </h3>
                  <span className="text-[11px] tabular">
                    {numeric(process.cpuPct) ? `${process.cpuPct?.toFixed(2)}%` : '—'}
                    <span className="ml-1 text-muted-foreground">
                      · lazy{' '}
                      {numeric(process.cpuLazyPct) ? `${process.cpuLazyPct?.toFixed(2)}%` : '—'}
                    </span>
                  </span>
                </div>
                {cpuRows.length ? (
                  <MetricChart
                    data={cpuRows}
                    series={[
                      { key: 'cpu', label: 'CPU', color: 'var(--chart-1)', format: percent },
                      {
                        key: 'lazy',
                        label: 'CPU lazy',
                        color: 'var(--chart-2)',
                        format: percent,
                      },
                    ]}
                    height={180}
                    yLabel="Percent"
                    ariaLabel="Process CPU history"
                  />
                ) : (
                  <EmptyHistory loading={history.isLoading} />
                )}
              </section>
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-xs font-medium">
                    <MemoryStickIcon className="size-3.5" /> Resident memory
                  </h3>
                  <span className="text-[11px] tabular">{formatBytes(process.memoryBytes)}</span>
                </div>
                {memoryRows.length ? (
                  <MetricChart
                    data={memoryRows}
                    series={[
                      {
                        key: 'memory',
                        label: 'Resident memory',
                        color: 'var(--chart-3)',
                        format: formatBytes,
                      },
                    ]}
                    height={180}
                    yLabel="Memory"
                    ariaLabel="Process memory history"
                  />
                ) : (
                  <EmptyHistory loading={history.isLoading} />
                )}
              </section>
            </div>
            <p className="text-[10px] text-muted-foreground">
              History is sampled once per minute and kept for the raw retention window. Current
              values in the list refresh every five seconds.
            </p>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function EmptyHistory({ loading }: { loading: boolean }) {
  return (
    <div className="flex h-[180px] items-center justify-center rounded-md border border-dashed text-xs text-muted-foreground">
      {loading ? 'Loading history…' : 'No persisted history for this process yet.'}
    </div>
  )
}
