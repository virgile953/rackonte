import type { MachineSummary } from '@monitoring/protocol'
import { formatBytes, formatBytesPerSecond, formatPercent, formatUptime } from '@monitoring/shared'
import { Link } from '@tanstack/react-router'
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CpuIcon,
  HardDriveIcon,
  MemoryStickIcon,
} from 'lucide-react'
import { type ReactNode, useMemo } from 'react'
import { Sparkline } from '@/components/charts/metric-chart'
import { MachineStatusBadge, StatusDot } from '@/components/status'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { useChartPreferences } from '@/hooks/use-chart-preferences'
import { useLiveTelemetry } from '@/hooks/use-live'
import { cardSmoothingEnabled } from '@/lib/chart-preferences'
import { formatOsWithVersion, PlatformIcon, platformLabel, resolvePlatform } from '@/lib/platform'
import { mergeSparklinePoints } from '@/lib/sparkline'
import { cn } from '@/lib/utils'

export function MachineCard({ machine }: { machine: MachineSummary }) {
  const live = useLiveTelemetry(machine.id, 180)
  const chartPreferences = useChartPreferences()
  const smoothingEnabled = cardSmoothingEnabled(chartPreferences)
  // Start from persisted samples so a reload shows history immediately, then overlay live points
  // for the full recent window instead of truncating by point count.
  const points = useMemo(
    () => mergeSparklinePoints(machine.sparkline, live),
    [machine.sparkline, live],
  )
  const cpuData = points.map((point) => ({ t: point.t, value: point.cpu }))
  const netData = points.map((point) => ({
    t: point.t,
    value:
      point.netRx === null && point.netTx === null ? null : (point.netRx ?? 0) + (point.netTx ?? 0),
  }))
  const netMax = Math.max(1, ...netData.map((point) => point.value ?? 0))
  const liveNet = live.length ? live[live.length - 1] : null
  const rx = liveNet?.netRx ?? machine.netRxBps
  const tx = liveNet?.netTx ?? machine.netTxBps
  const platform = resolvePlatform(machine)
  return (
    <Card
      className={cn(
        'group transition-colors hover:border-foreground/20',
        machine.status === 'offline' && 'opacity-80',
      )}
    >
      <Link to="/machines/$machineId" params={{ machineId: machine.id }} className="block">
        <CardContent className="p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <StatusDot status={machine.status} />
                <span className="truncate text-sm font-medium">{machine.displayName}</span>
                <span
                  className="inline-flex shrink-0 items-center text-muted-foreground"
                  title={platformLabel(platform)}
                >
                  <PlatformIcon platform={platform} className="size-3.5" />
                </span>
                {machine.activeIncidents > 0 ? (
                  <span className="inline-flex items-center gap-0.5 text-[10px] text-destructive">
                    <AlertTriangleIcon className="size-3" /> {machine.activeIncidents}
                  </span>
                ) : null}
              </div>
              <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                {machine.hostname}
                {machine.provider ? ` · ${machine.provider}` : ''}
                {machine.os || platform === 'windows' ? ` · ${formatOsWithVersion(machine)}` : ''}
                {machine.architecture ? ` · ${machine.architecture}` : ''}
              </div>
            </div>
            <MachineStatusBadge status={machine.status} expectedOffline={machine.expectedOffline} />
          </div>

          <div className="mt-3 grid grid-cols-3 gap-3">
            <Gauge
              label="CPU"
              icon={<CpuIcon className="size-3" />}
              pct={machine.cpuPct}
              detail={machine.architecture ?? '—'}
            />
            <Gauge
              label="RAM"
              icon={<MemoryStickIcon className="size-3" />}
              pct={machine.memoryPct}
              detail={formatBytes(machine.memoryUsedBytes)}
            />
            <Gauge
              label="Disk"
              icon={<HardDriveIcon className="size-3" />}
              pct={machine.storagePct}
              detail={formatBytes(machine.storageUsedBytes)}
            />
          </div>

          <div className="mt-3 space-y-2">
            <div>
              <div className="mb-0.5 text-[9px] uppercase tracking-wider text-muted-foreground">
                CPU history · recent
              </div>
              {cpuData.length ? (
                <Sparkline
                  data={cpuData}
                  color="var(--chart-1)"
                  label="CPU"
                  height={40}
                  smoothing={smoothingEnabled}
                  smoothingStrength={chartPreferences.strength}
                  format={(value) => formatPercent(value, 2)}
                />
              ) : (
                <NoSamples />
              )}
            </div>
            <div>
              <div className="mb-0.5 text-[9px] uppercase tracking-wider text-muted-foreground">
                Network history · recent
              </div>
              {netData.length ? (
                <Sparkline
                  data={netData}
                  color="var(--chart-2)"
                  label="Network"
                  height={40}
                  max={netMax}
                  smoothing={smoothingEnabled}
                  smoothingStrength={chartPreferences.strength}
                  format={(value) => `${formatBytes(value, 2)}/s`}
                />
              ) : (
                <NoSamples />
              )}
            </div>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2 text-[10px] text-muted-foreground">
            <span className="inline-flex items-center gap-2 tabular">
              <span className="inline-flex items-center gap-0.5">
                <ArrowDownIcon className="size-3 text-emerald-500" />
                {formatBytesPerSecond(rx)}
              </span>
              <span className="inline-flex items-center gap-0.5">
                <ArrowUpIcon className="size-3 text-sky-500" />
                {formatBytesPerSecond(tx)}
              </span>
            </span>
            <span>
              {machine.status === 'online'
                ? `up ${formatUptime(machine.uptimeSeconds)}`
                : `seen ${machine.lastSeenAt ? new Date(machine.lastSeenAt).toLocaleString() : 'never'}`}
            </span>
          </div>
          {machine.tags.length > 0 || machine.agentVersion ? (
            <div className="mt-2 flex flex-wrap items-center gap-1">
              {machine.tags.slice(0, 3).map((tag) => (
                <Badge key={tag} variant="secondary" className="h-4 px-1 text-[9px]">
                  {tag}
                </Badge>
              ))}
              {machine.agentVersion ? (
                <span className="ml-auto font-mono text-[9px] text-muted-foreground">
                  v{machine.agentVersion}
                </span>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Link>
    </Card>
  )
}

function Gauge({
  label,
  icon,
  pct,
  detail,
}: {
  label: string
  icon: ReactNode
  pct: number | null
  detail: string
}) {
  const tone =
    pct === null
      ? 'bg-muted-foreground/30'
      : pct >= 90
        ? 'bg-destructive'
        : pct >= 75
          ? 'bg-amber-500'
          : 'bg-emerald-500'
  return (
    <div>
      <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
        {icon}
        {label}
      </div>
      <div className="mt-0.5 text-sm font-semibold tabular">{formatPercent(pct)}</div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full transition-all', tone)}
          style={{ width: `${Math.min(100, Math.max(0, pct ?? 0))}%` }}
        />
      </div>
      <div className="mt-0.5 truncate text-[9px] text-muted-foreground">{detail}</div>
    </div>
  )
}

function NoSamples() {
  return (
    <div className="flex h-9 items-center justify-center rounded border border-dashed text-[9px] text-muted-foreground">
      no recent samples
    </div>
  )
}
