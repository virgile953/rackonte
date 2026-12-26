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
      <Card>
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
      <Card>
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
      <Card>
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
      <Card>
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
            {(machine.inventory?.hardware.thermalSensors ?? []).join(', ') || 'none'}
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
  return (
    <>
      <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
        <ChartCard title="Filesystem utilization">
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
        </ChartCard>
        <ChartCard title="Disk I/O">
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
              headers={[
                'Device',
                'Read total',
                'Write total',
                'Read IOPS',
                'Write IOPS',
                'Utilization',
                'Latency',
              ]}
              rows={latest.disks.map((disk) => [
                disk.device,
                formatBytes(disk.readBytes),
                formatBytes(disk.writeBytes),
                formatNumber(disk.readOps),
                formatNumber(disk.writeOps),
                formatPercent(disk.utilizationPct),
                disk.latencyMs !== null ? `${disk.latencyMs.toFixed(2)} ms` : '—',
              ])}
            />
          ) : (
            <EmptyState
              title="No disk counters"
              description="Disk I/O is sampled every 5 seconds."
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
  return (
    <>
      <ChartCard title="Throughput">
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
      </ChartCard>
      <Card className="mt-2">
        <CardHeader className="pb-1">
          <CardTitle className="text-xs">Interfaces</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {machine.interfaces.length ? (
            <Table
              headers={['Interface', 'Classification', 'State', 'Speed', 'Addresses', 'Accounting']}
              rows={machine.interfaces.map((iface) => [
                <span key={iface.id} title={iface.description ?? iface.name}>
                  {iface.displayName || iface.name}
                </span>,
                <Badge key={iface.id} variant="secondary">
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
                iface.displayName || iface.interface,
                formatBytes(iface.rxBytes),
                formatBytes(iface.txBytes),
                formatNumber(iface.rxErrors),
                formatNumber(iface.txErrors),
                formatNumber(iface.rxDropped + iface.txDropped),
                `${formatBytesPerSecond(iface.rxBps)} ↓ / ${formatBytesPerSecond(iface.txBps)} ↑`,
              ])}
            />
          ) : null}
        </CardContent>
      </Card>
    </>
  )
}
