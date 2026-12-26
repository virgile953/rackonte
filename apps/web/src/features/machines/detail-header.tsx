import type { MachineDetail } from '@monitoring/protocol'
import {
  CATEGORY_LABELS,
  formatBytes,
  formatBytesPerSecond,
  formatDate,
  formatNumber,
  formatPercent,
  formatRelativeTime,
  formatUptime,
  isTimeRangeKey,
  TIME_RANGES,
} from '@monitoring/shared'
import { Link } from '@tanstack/react-router'
import {
  ChevronLeftIcon,
  CircleCheckIcon,
  CpuIcon,
  HardDriveIcon,
  MemoryStickIcon,
  NetworkIcon,
  RefreshCwIcon,
  ServerIcon,
  ThermometerIcon,
  Trash2Icon,
} from 'lucide-react'
import { PageHeader } from '@/components/page'
import { MachineStatusBadge } from '@/components/status'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { MiniStat } from '@/features/machines/detail-parts'
import type { LatestTelemetryResponse } from '@/lib/api'
import type { TimeRangePreference, TimeRangeSelection } from '@/lib/machine-preferences'
import { formatOsWithVersion, PlatformIcon, platformLabel, resolvePlatform } from '@/lib/platform'

export const MACHINE_RANGE_OPTIONS = [
  ...TIME_RANGES,
  { key: 'custom', label: 'Custom range', ms: 0 },
] as const

export function MachineDetailHeader({
  machine,
  isAdmin,
  statusStale,
  onApprove,
  onToggleMaintenance,
  onDelete,
  onRefresh,
}: {
  machine: MachineDetail
  isAdmin: boolean
  statusStale: boolean
  onApprove: () => void
  onToggleMaintenance: () => void
  onDelete: () => void
  onRefresh: () => void
}) {
  const platform = resolvePlatform(machine)
  return (
    <>
      <div className="mb-2 flex items-center gap-1 text-[11px] text-muted-foreground">
        <Link to="/machines" className="inline-flex items-center gap-0.5 hover:text-foreground">
          <ChevronLeftIcon className="size-3" /> Machines
        </Link>
        <span>/</span>
        <span>{machine.displayName}</span>
      </div>
      <PageHeader
        title={machine.displayName}
        description={`${machine.hostname} · ${formatOsWithVersion(machine)}${machine.architecture ? ` · ${machine.architecture}` : ''}`}
        actions={
          <>
            {isAdmin && machine.status === 'pending' ? (
              <Button size="sm" onClick={onApprove}>
                Approve enrollment
              </Button>
            ) : null}
            {isAdmin ? (
              <Button variant="outline" size="sm" onClick={onToggleMaintenance}>
                {machine.availabilityPolicy === 'maintenance'
                  ? 'End maintenance'
                  : 'Maintenance 1h'}
              </Button>
            ) : null}
            {isAdmin ? (
              <Button variant="destructive" size="sm" onClick={onDelete}>
                <Trash2Icon /> Delete
              </Button>
            ) : null}
            <Button variant="outline" size="icon-sm" onClick={onRefresh} aria-label="Refresh">
              <RefreshCwIcon />
            </Button>
          </>
        }
      >
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <MachineStatusBadge status={machine.status} expectedOffline={machine.expectedOffline} />
          <Badge variant="outline" title={platformLabel(platform)}>
            <PlatformIcon platform={platform} className="size-3" /> {formatOsWithVersion(machine)}
            {machine.architecture ? ` · ${machine.architecture}` : ''}
          </Badge>
          <Badge variant="outline">
            <ServerIcon /> {machine.provider ?? 'No provider'}
          </Badge>
          <Badge variant="outline">{CATEGORY_LABELS[machine.category]}</Badge>
          <Badge variant="outline">{machine.availabilityPolicy}</Badge>
          {machine.agentVersion ? (
            <Badge variant="outline">agent {machine.agentVersion}</Badge>
          ) : null}
          {machine.agentUpdateAvailable ? <Badge variant="warning">update available</Badge> : null}
          {machine.activeIncidents > 0 ? (
            <Badge variant="destructive">
              {machine.activeIncidents} active incident{machine.activeIncidents > 1 ? 's' : ''}
            </Badge>
          ) : null}
          <Badge variant={statusStale ? 'warning' : 'success'}>
            {statusStale ? 'last observed' : 'live'}
          </Badge>
          <span className="text-[10px] text-muted-foreground">
            Last seen {formatRelativeTime(machine.lastSeenAt)} · Uptime{' '}
            {formatUptime(machine.uptimeSeconds)}
          </span>
        </div>
      </PageHeader>
    </>
  )
}

export function MachineRangeControls({
  range,
  customFrom,
  customTo,
  globalScope,
  onGlobalScopeChange,
  onPreferenceChange,
  history,
}: {
  range: TimeRangeSelection
  customFrom: string
  customTo: string
  globalScope: boolean
  onGlobalScopeChange: (value: boolean) => void
  onPreferenceChange: (value: Partial<TimeRangePreference>) => void
  history: { resolution: string; cpu: unknown[] } | undefined
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <Select
        value={range}
        onValueChange={(value) => {
          if (value === 'custom' || isTimeRangeKey(value)) onPreferenceChange({ range: value })
        }}
      >
        <SelectTrigger className="w-44" aria-label="Time range">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {MACHINE_RANGE_OPTIONS.map((option) => (
            <SelectItem key={option.key} value={option.key}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <div
        className="flex h-8 items-center gap-2 rounded-md border border-input px-2.5"
        title="Choose whether this time range applies to every machine or only this one"
      >
        <Switch
          id="global-time-range"
          checked={globalScope}
          onCheckedChange={onGlobalScopeChange}
          aria-label="Apply this range to all machines"
        />
        <Label htmlFor="global-time-range" className="text-[11px] text-muted-foreground">
          {globalScope ? 'All machines' : 'This machine'}
        </Label>
      </div>
      {range === 'custom' ? (
        <>
          <Input
            type="datetime-local"
            value={customFrom}
            onChange={(event) => onPreferenceChange({ customFrom: event.target.value })}
            className="h-8 w-48 text-xs"
            aria-label="From"
          />
          <Input
            type="datetime-local"
            value={customTo}
            onChange={(event) => onPreferenceChange({ customTo: event.target.value })}
            className="h-8 w-48 text-xs"
            aria-label="To"
          />
        </>
      ) : null}
      {history ? (
        <span className="text-[10px] text-muted-foreground">
          {history.resolution} resolution · {history.cpu.length} buckets
        </span>
      ) : null}
    </div>
  )
}

export function MachineSummaryStats({
  machine,
  current,
}: {
  machine: MachineDetail
  current: LatestTelemetryResponse['snapshot']
}) {
  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
      <MiniStat
        label="CPU"
        value={formatPercent(current?.cpuPct ?? machine.cpuPct)}
        detail={
          current
            ? `${formatPercent(current.cpuUserPct)} user · ${formatPercent(current.cpuSystemPct)} sys`
            : 'no sample'
        }
        icon={<CpuIcon />}
      />
      <MiniStat
        label="Memory"
        value={formatPercent(
          current ? (current.memoryUsedBytes / current.memoryTotalBytes) * 100 : machine.memoryPct,
        )}
        detail={`${formatBytes(current?.memoryUsedBytes ?? machine.memoryUsedBytes)} / ${formatBytes(current?.memoryTotalBytes ?? machine.memoryTotalBytes)}`}
        icon={<MemoryStickIcon />}
      />
      <MiniStat
        label="Storage"
        value={formatPercent(current?.storagePct ?? machine.storagePct)}
        detail={`${formatBytes(current?.storageUsedBytes ?? machine.storageUsedBytes)} / ${formatBytes(current?.storageTotalBytes ?? machine.storageTotalBytes)}`}
        icon={<HardDriveIcon />}
      />
      <MiniStat
        label="Network"
        value={formatBytesPerSecond(current?.netRxBps ?? machine.netRxBps)}
        detail={`↓ · ${formatBytesPerSecond(current?.netTxBps ?? machine.netTxBps)} ↑`}
        icon={<NetworkIcon />}
      />
      <MiniStat
        label="Temperature"
        value={
          current?.temperatureMaxC !== null && current?.temperatureMaxC !== undefined
            ? `${current.temperatureMaxC.toFixed(1)} °C`
            : '—'
        }
        detail={`${formatNumber(current?.processCount)} processes`}
        icon={<ThermometerIcon />}
      />
      <MiniStat
        label="Last observed"
        value={formatRelativeTime(current?.observedAt ?? machine.lastObservationAt)}
        detail={current ? formatDate(current.observedAt) : 'historical only'}
        icon={<CircleCheckIcon />}
      />
    </div>
  )
}
