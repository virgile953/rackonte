import type { LatencyCellDTO, LatencyMatrixDTO, MachineSummary } from '@monitoring/protocol'
import { formatRelativeTime } from '@monitoring/shared/format.ts'
import { EmptyState } from '@/components/page'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { formatOsWithVersion, PlatformIcon, platformLabel, resolvePlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'

function cellText(cell: LatencyCellDTO | undefined): string {
  if (!cell) return '—'
  if (!cell.configured) return '·'
  if (cell.unsupported) return 'n/a'
  if (cell.reachable === false) return 'down'
  if (cell.avgRttMs === null) return '…'
  return `${cell.avgRttMs.toFixed(cell.avgRttMs < 10 ? 1 : 0)} ms`
}

function cellTone(cell: LatencyCellDTO | undefined): string {
  if (!cell?.configured) return 'text-muted-foreground/40'
  if (cell.stale) return 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
  if (cell.unsupported) return 'text-muted-foreground/50'
  if (cell.reachable === false) return 'bg-destructive/10 text-destructive'
  if (cell.relayed) return 'bg-sky-500/10 text-sky-600 dark:text-sky-400'
  if (cell.avgRttMs !== null && cell.avgRttMs < 20)
    return 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
  if (cell.avgRttMs !== null && cell.avgRttMs < 80)
    return 'bg-lime-500/10 text-lime-700 dark:text-lime-400'
  if (cell.avgRttMs !== null) return 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
  return 'text-muted-foreground'
}

function cellTitle(cell: LatencyCellDTO | undefined, source: string, target: string): string {
  if (!cell) return `${source} → ${target}: no measurement`
  if (!cell.configured) return `${source} → ${target}: not configured`
  return [
    `${source} → ${target}`,
    `Method: ${cell.method ?? '—'} (${cell.transport ?? '—'}) ${cell.address ?? ''}`,
    `RTT min/avg/max: ${cell.minRttMs ?? '—'} / ${cell.avgRttMs ?? '—'} / ${cell.maxRttMs ?? '—'} ms`,
    `Jitter: ${cell.jitterMs ?? '—'} ms · Loss: ${cell.packetLossPct ?? '—'}% (${cell.successCount}/${cell.probeCount})`,
    `Path: ${cell.relayed ? 'relayed' : cell.directConnection ? 'direct' : 'unknown'}${cell.stale ? ' · stale' : ''}`,
    `Observed: ${cell.observedAt ? formatRelativeTime(cell.observedAt) : 'never'}`,
    cell.error ? `Error: ${cell.error}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

export function LatencyMatrix({
  matrix,
  machines,
}: {
  matrix: LatencyMatrixDTO
  machines?: readonly MachineSummary[]
}) {
  if (!matrix.machines.length) {
    return (
      <EmptyState
        title="No machines"
        description="Latency pairs appear once machines are enrolled."
      />
    )
  }
  const platformById = new Map(
    (machines ?? []).map((machine) => [
      machine.id,
      {
        platform: resolvePlatform(machine),
        os: formatOsWithVersion(machine),
      },
    ]),
  )
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-xs">Connectivity latency</CardTitle>
        <CardDescription>
          {matrix.method.toUpperCase()} over {matrix.transport}. Rows measure toward columns; use
          the tooltip for loss, jitter and the observed path. Grey dots are unconfigured pairs.
          Platform labels come from enrolled machine metadata.
        </CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto p-0">
        <table className="w-full min-w-[640px] border-collapse text-left text-[11px]">
          <thead>
            <tr className="border-b border-border/70">
              <th className="sticky left-0 z-10 bg-card px-3 py-2 font-medium text-muted-foreground">
                Source
              </th>
              {matrix.machines.map((machine) => {
                const meta = platformById.get(machine.id)
                return (
                  <th
                    key={machine.id}
                    className="px-2 py-2 text-center font-medium"
                    title={`${machine.hostname}${meta ? ` · ${platformLabel(meta.platform)} · ${meta.os}` : ''}`}
                  >
                    <span
                      className={cn(
                        'inline-flex items-center gap-1',
                        machine.expectedOffline && 'text-muted-foreground',
                      )}
                    >
                      {meta ? <PlatformIcon platform={meta.platform} className="size-3" /> : null}
                      {machine.displayName}
                    </span>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {matrix.machines.map((source) => {
              const meta = platformById.get(source.id)
              return (
                <tr key={source.id} className="border-b border-border/40 last:border-0">
                  <th
                    className={cn(
                      'sticky left-0 z-10 bg-card px-3 py-1.5 text-left font-medium',
                      source.expectedOffline && 'text-muted-foreground',
                    )}
                    title={`${source.hostname} · ${source.status}${meta ? ` · ${platformLabel(meta.platform)} · ${meta.os}` : ''}`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {meta ? <PlatformIcon platform={meta.platform} className="size-3" /> : null}
                      {source.displayName}
                    </span>
                  </th>
                  {matrix.machines.map((target) => {
                    const cell =
                      source.id === target.id
                        ? undefined
                        : matrix.cells.find(
                            (item) =>
                              item.sourceMachineId === source.id &&
                              item.targetMachineId === target.id,
                          )
                    return (
                      <td
                        key={target.id}
                        title={cellTitle(cell, source.displayName, target.displayName)}
                        className={cn(
                          'px-2 py-1.5 text-center font-mono tabular',
                          source.id === target.id ? 'text-muted-foreground/20' : cellTone(cell),
                        )}
                      >
                        {source.id === target.id ? '—' : cellText(cell)}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
        <div className="flex flex-wrap gap-3 px-3 py-2 text-[10px] text-muted-foreground">
          <span>green &lt;20ms</span>
          <span>lime &lt;80ms</span>
          <span>amber &gt;80ms or stale</span>
          <span>sky = relayed/DERP</span>
          <span>red = unreachable</span>
        </div>
      </CardContent>
    </Card>
  )
}
