import type { MachineDetail } from '@monitoring/protocol'
import {
  formatBytes,
  formatBytesPerSecond,
  formatDate,
  formatNumber,
  formatPercent,
} from '@monitoring/shared'
import { MetricChart } from '@/components/charts/metric-chart'
import { EmptyState } from '@/components/page'
import { StatusDot } from '@/components/status'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  CapacityBar,
  ChartCard,
  EventList,
  hasNumericSeries,
  Info,
  joinHardware,
  Table,
} from '@/features/machines/detail-parts'
import type { LatestTelemetryResponse } from '@/lib/api'
import type { SmoothingStrength } from '@/lib/chart-curve'
import {
  buildInfoLabel,
  formatOsWithVersion,
  platformLabel,
  resolvePlatform,
  type WebPlatform,
} from '@/lib/platform'

type ChartRows = Array<Record<string, number | null>>

function formatLatencyMs(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `${value.toFixed(2)} ms`
}

export function OverviewTab({
  machine,
  historyLoading,
  rangeLabel,
  cpuRows,
  networkRows,
  cpuMemorySmoothing,
  networkSmoothing,
  smoothingStrength,
  customRangeValid,
  chartWindowMs,
  customDomain,
}: {
  machine: MachineDetail
  historyLoading: boolean
  rangeLabel: string
  cpuRows: ChartRows
  networkRows: ChartRows
  cpuMemorySmoothing: boolean
  networkSmoothing: boolean
  smoothingStrength: SmoothingStrength
  customRangeValid: boolean
  chartWindowMs: number
  customDomain: [number, number] | undefined
}) {
  const platform = resolvePlatform(machine)
  const buildLabel = buildInfoLabel(machine)
  return (
    <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
      <ChartCard title="CPU and memory" subtitle={historyLoading ? 'Loading history' : rangeLabel}>
        <MetricChart
          data={cpuRows}
          series={[
            { key: 'cpu', label: 'CPU %', color: 'var(--chart-1)' },
            { key: 'memory', label: 'Memory %', color: 'var(--chart-2)' },
          ]}
          yDomain={[0, 100]}
          yLabel="Percent"
          ariaLabel="CPU and memory history"
          smoothing={cpuMemorySmoothing}
          smoothingStrength={smoothingStrength}
          xWindowMs={customRangeValid ? undefined : chartWindowMs}
          xDomain={customDomain}
          height={240}
        />
      </ChartCard>
      <ChartCard title="Network throughput">
        <MetricChart
          data={networkRows}
          series={[
            { key: 'rx', label: 'Download', color: 'var(--chart-2)' },
            { key: 'tx', label: 'Upload', color: 'var(--chart-1)' },
          ]}
          yLabel="Bytes/s"
          ariaLabel="Network throughput history"
          smoothing={networkSmoothing}
          smoothingStrength={smoothingStrength}
          xWindowMs={customRangeValid ? undefined : chartWindowMs}
          xDomain={customDomain}
          height={240}
        />
      </ChartCard>
      <ChartCard title="System" className="xl:col-span-2">
        <div className="grid grid-cols-2 gap-x-8 gap-y-2 p-3 pt-0 text-xs md:grid-cols-4">
          <Info label="Platform" value={platformLabel(platform)} />
          <Info label="Operating system" value={formatOsWithVersion(machine)} />
          <Info
            label={platform === 'windows' ? 'Build' : 'Kernel'}
            value={
              platform === 'windows' ? (buildLabel ?? '—') : (machine.kernel ?? buildLabel ?? '—')
            }
          />
          <Info label="Architecture" value={machine.architecture ?? '—'} />
          <Info label="First seen" value={formatDate(machine.firstSeenAt)} />
          <Info label="Boot ID" value={machine.bootId?.slice(0, 12) ?? '—'} mono />
          <Info label="Session" value={machine.sessionId?.slice(0, 12) ?? '—'} mono />
          <Info
            label="Protocol"
            value={machine.protocolVersion ? `v${machine.protocolVersion}` : '—'}
          />
          <Info label="IP addresses" value={machine.ipAddresses.join(', ') || '—'} mono />
        </div>
      </ChartCard>
      <Card className="xl:col-span-2">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">Recent availability events</CardTitle>
        </CardHeader>
        <CardContent className="p-3">
          <EventList events={machine.recentEvents} />
        </CardContent>
      </Card>
    </div>
  )
}

export function HardwareTab({ machine }: { machine: MachineDetail }) {
  const platform = resolvePlatform(machine)
  return (
    <div className="grid gap-2 md:grid-cols-2">
      <Card className="min-w-0">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">CPU</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1.5 p-3 pt-1 text-xs">
          <Info label="Model" value={machine.inventory?.hardware.cpuModel ?? '—'} />
          <Info label="Physical cores" value={machine.inventory?.hardware.physicalCores ?? '—'} />
          <Info label="Logical cores" value={machine.inventory?.hardware.logicalCores ?? '—'} />
          <Info
            label="Total memory"
            value={formatBytes(machine.inventory?.hardware.totalMemoryBytes)}
          />
          <Info label="Virtualization" value={machine.inventory?.hardware.virtualization ?? '—'} />
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">System board</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1.5 p-3 pt-1 text-xs">
          <Info label="Motherboard" value={joinHardware(machine.inventory?.hardware.motherboard)} />
          <Info label="BIOS" value={joinHardware(machine.inventory?.hardware.bios)} />
          <Info
            label={platform === 'windows' ? 'OS build' : 'Kernel'}
            value={
              platform === 'windows'
                ? (buildInfoLabel(machine) ?? machine.kernel ?? '—')
                : (machine.kernel ?? '—')
            }
          />
          <Info label="Boot time" value={formatDate(machine.inventory?.system.bootTime)} />
          <Info label="Timezone" value={machine.inventory?.system.timezone ?? '—'} />
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">Storage devices</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {(machine.inventory?.hardware.storageDevices ?? []).length ? (
            <Table
              headers={['Device', 'Model', 'Size', 'Rotational', 'SMART']}
              rows={(machine.inventory?.hardware.storageDevices ?? []).map((device) => [
                device.name,
                device.model ?? '—',
                formatBytes(device.sizeBytes),
                device.rotational === null ? '—' : device.rotational ? 'HDD' : 'SSD',
                device.smartHealthy === null
                  ? 'unavailable'
                  : device.smartHealthy
                    ? 'healthy'
                    : 'failing',
              ])}
            />
          ) : (
            <EmptyState title="No storage inventory" />
          )}
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">GPUs and sensors</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 p-3 pt-1 text-xs">
          {(machine.inventory?.hardware.gpus ?? []).length ? (
            (machine.inventory?.hardware.gpus ?? []).map((gpu) => (
              <div key={gpu.name}>
                <div className="font-medium">{gpu.name}</div>
                <div className="text-muted-foreground">
                  {formatBytes(gpu.memoryBytes)} · {gpu.driver ?? 'unknown driver'}
                </div>
              </div>
            ))
          ) : (
            <p className="text-muted-foreground">No GPU detected.</p>
          )}
          <div>
            <span className="text-muted-foreground">Thermal sensors:</span>{' '}
            {(machine.inventory?.hardware.thermalSensors ?? []).join(', ') || 'none reported'}
          </div>
          {machine.inventory ? (
            <div className="text-[10px] text-muted-foreground">
              Inventory collected {formatDate(machine.inventory.collectedAt)}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}

export function StorageTab({
  storageRows,
  diskRows,
  latest,
  platform = 'linux',
  smoothing,
  smoothingStrength,
  customRangeValid,
  chartWindowMs,
  customDomain,
}: {
  storageRows: ChartRows
  diskRows: ChartRows
  latest: LatestTelemetryResponse | undefined
  platform?: WebPlatform
  smoothing: boolean
  smoothingStrength: SmoothingStrength
  customRangeValid: boolean
  chartWindowMs: number
  customDomain: [number, number] | undefined
}) {
  const storageChartAvailable = hasNumericSeries(storageRows, ['storage'])
  const latestHasDiskRate = (latest?.disks ?? []).some(
    (disk) =>
      (typeof disk.readBps === 'number' && Number.isFinite(disk.readBps)) ||
      (typeof disk.writeBps === 'number' && Number.isFinite(disk.writeBps)),
  )
  // The latest sample is authoritative: if it has disk rows but every live
  // throughput rate is null, disk I/O is unavailable (or still primed) and a
  // chart would fabricate zeros/gaps. Only fall back to historical rows while
  // the latest snapshot is still loading.
  const diskChartAvailable =
    latest !== undefined ? latestHasDiskRate : hasNumericSeries(diskRows, ['read', 'write'])
  const hasSplitDiskLatency = Boolean(
    latest?.disks.some(
      (disk) =>
        (typeof disk.readLatencyMs === 'number' && Number.isFinite(disk.readLatencyMs)) ||
        (typeof disk.writeLatencyMs === 'number' && Number.isFinite(disk.writeLatencyMs)),
    ),
  )
  const diskHeaders = [
    'Device',
    'Read B/s',
    'Write B/s',
    'Read IOPS',
    'Write IOPS',
    'Utilization',
    ...(hasSplitDiskLatency ? ['Read latency', 'Write latency'] : ['Latency']),
    'Queue',
    'Read total',
    'Write total',
  ]
  return (
    <>
      <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
        <ChartCard title="Filesystem utilization">
          {storageChartAvailable ? (
            <MetricChart
              data={storageRows}
              series={[{ key: 'storage', label: 'Capacity used %', color: 'var(--chart-3)' }]}
              yDomain={[0, 100]}
              yLabel="Percent"
              ariaLabel="Storage history"
              smoothing={smoothing}
              smoothingStrength={smoothingStrength}
              xWindowMs={customRangeValid ? undefined : chartWindowMs}
              xDomain={customDomain}
              height={240}
            />
          ) : (
            <p className="flex h-[240px] items-center justify-center rounded-md border border-dashed text-[11px] text-muted-foreground">
              No filesystem utilization samples reported.
            </p>
          )}
        </ChartCard>
        <ChartCard title="Disk I/O">
          {diskChartAvailable ? (
            <MetricChart
              data={diskRows}
              series={[
                { key: 'read', label: 'Read', color: 'var(--chart-2)' },
                { key: 'write', label: 'Write', color: 'var(--chart-4)' },
              ]}
              yLabel="Bytes/s"
              ariaLabel="Disk I/O history"
              smoothing={smoothing}
              smoothingStrength={smoothingStrength}
              xWindowMs={customRangeValid ? undefined : chartWindowMs}
              xDomain={customDomain}
              height={240}
            />
          ) : (
            <p className="flex h-[240px] items-center justify-center rounded-md border border-dashed text-[11px] text-muted-foreground">
              No disk counter samples reported; disk I/O may be unavailable on this machine.
            </p>
          )}
        </ChartCard>
      </div>
      <Card className="mt-2">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">
            {platform === 'windows' ? 'Filesystems and volumes' : 'Mounted filesystems'}
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {latest?.filesystems.length ? (
            <Table
              headers={[
                platform === 'windows' ? 'Volume' : 'Mount',
                'Device',
                'Type',
                'Used',
                'Free',
                'Capacity',
                '',
              ]}
              rows={latest.filesystems.map((fs) => [
                fs.label ? `${fs.mount} (${fs.label})` : fs.mount,
                fs.device,
                fs.fsType,
                formatBytes(fs.usedBytes),
                formatBytes(fs.availableBytes),
                fs.totalBytes > 0 ? (
                  <CapacityBar key={fs.mount} pct={(fs.usedBytes / fs.totalBytes) * 100} />
                ) : (
                  '—'
                ),
                fs.readOnly ? (
                  <Badge key="ro" variant="outline">
                    read-only
                  </Badge>
                ) : (
                  ''
                ),
              ])}
            />
          ) : (
            <EmptyState
              title={platform === 'windows' ? 'No volume samples' : 'No filesystem samples'}
              description="Filesystem capacity is collected every 30 seconds where available."
            />
          )}
        </CardContent>
      </Card>
      <Card className="mt-2">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">
            {platform === 'windows' ? 'Disks' : 'Block devices'}
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {latest?.disks.length ? (
            <Table
              headers={diskHeaders}
              rows={latest.disks.map((disk) => [
                <span key={`${disk.device}-name`} className="font-mono">
                  {disk.device}
                </span>,
                formatBytesPerSecond(disk.readBps),
                formatBytesPerSecond(disk.writeBps),
                formatNumber(disk.readIops, 1),
                formatNumber(disk.writeIops, 1),
                formatPercent(disk.utilizationPct),
                ...(hasSplitDiskLatency
                  ? [formatLatencyMs(disk.readLatencyMs), formatLatencyMs(disk.writeLatencyMs)]
                  : [formatLatencyMs(disk.latencyMs)]),
                formatNumber(disk.queueLength, 2),
                <div key={`${disk.device}-read-total`}>
                  <div>{formatBytes(disk.readBytes)}</div>
                  <div className="text-[9px] text-muted-foreground">
                    {formatNumber(disk.readOps)} ops
                  </div>
                </div>,
                <div key={`${disk.device}-write-total`}>
                  <div>{formatBytes(disk.writeBytes)}</div>
                  <div className="text-[9px] text-muted-foreground">
                    {formatNumber(disk.writeOps)} ops
                  </div>
                </div>,
              ])}
            />
          ) : (
            <EmptyState
              title="No disk counters"
              description="Disk I/O counters appear after the agent reports disk samples; unavailable metrics are shown as —."
            />
          )}
        </CardContent>
      </Card>
    </>
  )
}

export function NetworkTab({
  machine,
  networkRows,
  latest,
  smoothing,
  smoothingStrength,
  customRangeValid,
  chartWindowMs,
  customDomain,
}: {
  machine: MachineDetail
  networkRows: ChartRows
  latest: LatestTelemetryResponse | undefined
  smoothing: boolean
  smoothingStrength: SmoothingStrength
  customRangeValid: boolean
  chartWindowMs: number
  customDomain: [number, number] | undefined
}) {
  const networkChartAvailable =
    (latest?.network.length ?? 0) > 0 ||
    networkRows.some((row) => (row.rx ?? 0) > 0 || (row.tx ?? 0) > 0)
  return (
    <>
      <ChartCard title="Throughput">
        {networkChartAvailable ? (
          <MetricChart
            data={networkRows}
            series={[
              { key: 'rx', label: 'Download', color: 'var(--chart-2)' },
              { key: 'tx', label: 'Upload', color: 'var(--chart-1)' },
            ]}
            yLabel="Bytes/s"
            ariaLabel="Network history"
            smoothing={smoothing}
            smoothingStrength={smoothingStrength}
            xWindowMs={customRangeValid ? undefined : chartWindowMs}
            xDomain={customDomain}
            height={260}
          />
        ) : (
          <p className="flex h-[260px] items-center justify-center rounded-md border border-dashed text-[11px] text-muted-foreground">
            No interface throughput samples reported.
          </p>
        )}
      </ChartCard>
      <Card className="mt-2">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">Interfaces</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {machine.interfaces.length ? (
            <Table
              headers={[
                'Interface',
                'Description',
                'Classification',
                'State',
                'Speed',
                'MAC',
                'MTU',
                'Addresses',
                'Accounting',
              ]}
              rows={machine.interfaces.map((iface) => [
                <div key={`name-${iface.id}`} title={iface.name}>
                  <div>{iface.displayName || iface.name}</div>
                  {iface.displayName && iface.displayName !== iface.name ? (
                    <div className="font-mono text-[9px] text-muted-foreground">{iface.name}</div>
                  ) : null}
                </div>,
                iface.description ?? '—',
                <Badge key={`class-${iface.id}`} variant="secondary">
                  {iface.classification}
                </Badge>,
                iface.linkUp === null ? (
                  '—'
                ) : iface.linkUp ? (
                  <span key="up" className="inline-flex items-center gap-1">
                    <StatusDot status="online" />
                    Up
                  </span>
                ) : (
                  <span key="down" className="inline-flex items-center gap-1">
                    <StatusDot status="offline" />
                    Down
                  </span>
                ),
                iface.speedMbps ? `${iface.speedMbps} Mbps` : '—',
                iface.mac ?? '—',
                iface.mtu ? `${iface.mtu}` : '—',
                iface.addresses.join(', ') || '—',
                iface.accounting ? (
                  <Badge key="a" variant="success">
                    authoritative
                  </Badge>
                ) : (
                  ''
                ),
              ])}
            />
          ) : (
            <EmptyState title="No interfaces reported" />
          )}
        </CardContent>
      </Card>
      <Card className="mt-2">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">Latest counters</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {latest?.network.length ? (
            <Table
              headers={[
                'Interface',
                'Received',
                'Transmitted',
                'RX errors',
                'TX errors',
                'Dropped',
                'Rate',
              ]}
              rows={latest.network.map((iface) => [
                <div key={`latest-${iface.interface}`} title={iface.description ?? iface.interface}>
                  <div>{iface.displayName || iface.interface}</div>
                  {iface.mac || iface.mtu ? (
                    <div className="font-mono text-[9px] text-muted-foreground">
                      {[iface.mac, iface.mtu ? `${iface.mtu} MTU` : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  ) : null}
                </div>,
                formatBytes(iface.rxBytes),
                formatBytes(iface.txBytes),
                formatNumber(iface.rxErrors),
                formatNumber(iface.txErrors),
                formatNumber(iface.rxDropped + iface.txDropped),
                `${formatBytesPerSecond(iface.rxBps)} ↓ / ${formatBytesPerSecond(iface.txBps)} ↑`,
              ])}
            />
          ) : latest ? (
            <EmptyState
              title="No interface counters reported"
              description="Interface counters appear after the network collector reports samples."
            />
          ) : null}
        </CardContent>
      </Card>
    </>
  )
}
