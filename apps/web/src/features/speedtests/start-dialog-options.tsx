import type { MachineSummary, SpeedtestServerDTO, SpeedtestSettingsDTO } from '@monitoring/protocol'
import {
  formatSpeedtestCapacity,
  type parsePortExpression,
  SPEEDTEST_IP_VERSIONS,
  SPEEDTEST_SERVER_SELECTION_STRATEGIES,
  SPEEDTEST_TRANSPORTS,
} from '@monitoring/protocol'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { type SpeedtestSourcePolicy, sourceUnavailableReason } from '@/features/speedtests/format'
import { NumberInput } from '@/features/speedtests/settings-fields'

type Provider = 'external-iperf3' | 'internal-http' | 'custom'
type PortParse = ReturnType<typeof parsePortExpression>

export function SpeedtestAdvancedOptions({
  provider,
  setProvider,
  sourceId,
  setSourceId,
  machines,
  serverSelection,
  setServerSelection,
  serverId,
  setServerId,
  servers,
  portExpression,
  setPortExpression,
  parsedPorts,
  customHost,
  setCustomHost,
  customPorts,
  setCustomPorts,
  customParsed,
  transport,
  setTransport,
  direction,
  setDirection,
  ipVersion,
  setIpVersion,
  downloadDuration,
  setDownloadDuration,
  uploadDuration,
  setUploadDuration,
  warmup,
  setWarmup,
  streams,
  setStreams,
  reportingInterval,
  setReportingInterval,
  connectionTimeout,
  setConnectionTimeout,
  interfaceName,
  setInterfaceName,
  sourcePolicy,
}: {
  provider: Provider
  setProvider: (value: Provider) => void
  sourceId: string
  setSourceId: (value: string) => void
  machines: MachineSummary[]
  serverSelection: SpeedtestSettingsDTO['serverSelection']
  setServerSelection: (value: SpeedtestSettingsDTO['serverSelection']) => void
  serverId: string
  setServerId: (value: string) => void
  servers: SpeedtestServerDTO[]
  portExpression: string
  setPortExpression: (value: string) => void
  parsedPorts: PortParse | null
  customHost: string
  setCustomHost: (value: string) => void
  customPorts: string
  setCustomPorts: (value: string) => void
  customParsed: PortParse
  transport: 'tcp' | 'udp'
  setTransport: (value: 'tcp' | 'udp') => void
  direction: 'both' | 'download' | 'upload'
  setDirection: (value: 'both' | 'download' | 'upload') => void
  ipVersion: 'auto' | '4' | '6'
  setIpVersion: (value: 'auto' | '4' | '6') => void
  downloadDuration: string
  setDownloadDuration: (value: string) => void
  uploadDuration: string
  setUploadDuration: (value: string) => void
  warmup: string
  setWarmup: (value: string) => void
  streams: string
  setStreams: (value: string) => void
  reportingInterval: string
  setReportingInterval: (value: string) => void
  connectionTimeout: string
  setConnectionTimeout: (value: string) => void
  interfaceName: string
  setInterfaceName: (value: string) => void
  sourcePolicy?: SpeedtestSourcePolicy
}) {
  return (
    <div
      id="speedtest-advanced-options"
      data-testid="speedtest-advanced"
      className="mt-2 space-y-3 rounded-md border border-border/60 p-3"
    >
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="speedtest-provider">Provider</Label>
          <Select value={provider} onValueChange={(value) => setProvider(value as Provider)}>
            <SelectTrigger
              id="speedtest-provider"
              data-testid="speedtest-provider"
              className="w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="external-iperf3">External iPerf3 registry</SelectItem>
              <SelectItem value="internal-http">Internal HTTP (alternative)</SelectItem>
              <SelectItem value="custom">Custom iPerf3 target</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="speedtest-source">Source machine</Label>
          <Select value={sourceId} onValueChange={setSourceId}>
            <SelectTrigger id="speedtest-source" data-testid="speedtest-source" className="w-full">
              <SelectValue placeholder="Select a machine" />
            </SelectTrigger>
            <SelectContent>
              {machines.map((candidate) => {
                const reason = sourceUnavailableReason(candidate, sourcePolicy)
                return (
                  <SelectItem
                    key={candidate.id}
                    value={candidate.id}
                    disabled={reason !== null}
                    textValue={candidate.displayName}
                  >
                    {candidate.displayName} · {candidate.status}
                    {reason ? ` · ${reason}` : ''}
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
        </div>
      </div>

      {provider === 'external-iperf3' ? (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Server selection</Label>
              <Select
                value={serverSelection}
                onValueChange={(value) =>
                  setServerSelection(value as SpeedtestSettingsDTO['serverSelection'])
                }
              >
                <SelectTrigger data-testid="speedtest-server-selection" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SPEEDTEST_SERVER_SELECTION_STRATEGIES.map((strategy) => (
                    <SelectItem key={strategy} value={strategy}>
                      {strategy === 'automatic'
                        ? 'Automatic (balanced, recommended)'
                        : strategy.replaceAll('-', ' ')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Server</Label>
              <Select
                value={serverId || 'none'}
                onValueChange={(value) => setServerId(value === 'none' ? '' : value)}
                disabled={serverSelection !== 'manual'}
              >
                <SelectTrigger data-testid="speedtest-server" className="w-full">
                  <SelectValue placeholder="Automatic" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Automatic</SelectItem>
                  {servers.map((server) => (
                    <SelectItem
                      key={server.id}
                      value={server.id}
                      disabled={!server.enabled}
                      textValue={server.name}
                    >
                      {server.name} · {server.host} · {formatSpeedtestCapacity(server.capacityMbps)}
                      {server.enabled ? '' : ' · disabled'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="speedtest-ports">Port override (optional)</Label>
            <Input
              id="speedtest-ports"
              data-testid="speedtest-port"
              placeholder="For example 5202,5207,5204-5209"
              value={portExpression}
              onChange={(event) => setPortExpression(event.target.value)}
            />
            <p className="text-[10px] text-muted-foreground">
              {parsedPorts
                ? parsedPorts.valid
                  ? `${parsedPorts.count} valid ports, deduplicated automatically`
                  : parsedPorts.error
                : 'Leave blank to use every port published by the selected server.'}
            </p>
          </div>
        </>
      ) : null}

      {provider === 'custom' ? (
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="speedtest-custom-host">Custom hostname / IP</Label>
            <Input
              id="speedtest-custom-host"
              value={customHost}
              placeholder="speed.example.net"
              onChange={(event) => setCustomHost(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="speedtest-custom-ports">Ports</Label>
            <Input
              id="speedtest-custom-ports"
              value={customPorts}
              onChange={(event) => setCustomPorts(event.target.value)}
            />
            <p className="text-[10px] text-muted-foreground">
              {customParsed.valid ? `${customParsed.count} valid ports` : customParsed.error}
            </p>
          </div>
        </div>
      ) : null}

      {provider === 'internal-http' ? (
        <p className="rounded-md border border-border/60 bg-muted/20 px-2 py-1.5 text-[11px] text-muted-foreground">
          Internal HTTP measures the agent ↔ monitoring server path with the configured
          download/upload caps. It remains available for compatibility and does not use the external
          registry.
        </p>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        <div className="space-y-1">
          <Label>Transport</Label>
          <Select value={transport} onValueChange={(value) => setTransport(value as 'tcp' | 'udp')}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SPEEDTEST_TRANSPORTS.map((value) => (
                <SelectItem key={value} value={value}>
                  {value.toUpperCase()}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>Direction</Label>
          <Select
            value={direction}
            onValueChange={(value) => setDirection(value as 'both' | 'download' | 'upload')}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="both">Download and upload</SelectItem>
              <SelectItem value="download">Download only</SelectItem>
              <SelectItem value="upload">Upload only</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>IP version</Label>
          <Select
            value={ipVersion}
            onValueChange={(value) => setIpVersion(value as 'auto' | '4' | '6')}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SPEEDTEST_IP_VERSIONS.map((value) => (
                <SelectItem key={value} value={value}>
                  {value === 'auto' ? 'Automatic' : `IPv${value}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <NumberInput
          label="Download seconds"
          testId="speedtest-download-duration"
          value={downloadDuration}
          onChange={setDownloadDuration}
        />
        <NumberInput
          label="Upload seconds"
          testId="speedtest-upload-duration"
          value={uploadDuration}
          onChange={setUploadDuration}
        />
        <NumberInput label="Warm-up seconds" value={warmup} onChange={setWarmup} />
        <NumberInput label="Streams" value={streams} onChange={setStreams} />
        <NumberInput
          label="Reporting interval (ms)"
          value={reportingInterval}
          onChange={setReportingInterval}
        />
        <NumberInput
          label="Connection timeout (ms)"
          value={connectionTimeout}
          onChange={setConnectionTimeout}
        />
        <div className="space-y-1">
          <Label htmlFor="speedtest-interface">Network interface</Label>
          <Input
            id="speedtest-interface"
            value={interfaceName}
            placeholder="auto"
            onChange={(event) => setInterfaceName(event.target.value)}
          />
        </div>
      </div>

      {transport === 'udp' ? (
        <p className="text-[10px] text-amber-600 dark:text-amber-400">
          UDP is rate-limited by the global maximum aggregate bitrate; it never runs at line rate.
          The server must support UDP.
        </p>
      ) : null}
    </div>
  )
}
