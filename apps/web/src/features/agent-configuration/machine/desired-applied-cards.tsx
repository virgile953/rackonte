import type {
  AgentConfigurationCatalogDTO,
  ConfigLimitation,
  MachineConfigurationDTO,
} from '@monitoring/protocol'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  collectorDisplayForPlatform,
  collectorReasonLabel,
  configurationPlatform,
  filterCollectorsForPlatform,
  isCollectorSupportedForPlatform,
  PlatformIcon,
  platformLabel,
} from '@/lib/platform'
import { formatDurationMs, StatusBadge } from '../shared'
import { ConfigChangeList } from './configuration-change-list'

function limitationDescription(item: ConfigLimitation): string {
  if (item.code === 'collector_blocked_by_local_restriction') {
    return `${item.collector ?? 'This collector'} is blocked by this machine's local agent allowlist (localRestrictions.allowedCollectors). Centralized configuration cannot override that local restriction.`
  }
  if (item.code === 'interval_raised_to_local_minimum') {
    return `${item.field ?? 'This interval'} was raised to the minimum enforced by this machine's local agent restrictions.`
  }
  return item.code
}

export function DesiredAppliedCards({
  data,
  catalog,
  isAdmin = false,
  previewPending = false,
  controlsDisabled = false,
  onEnableDocker,
}: {
  data: MachineConfigurationDTO
  catalog?: AgentConfigurationCatalogDTO
  isAdmin?: boolean
  previewPending?: boolean
  controlsDisabled?: boolean
  onEnableDocker?: () => void
}) {
  const platform = configurationPlatform(data.platform)
  const dockerSupported = isCollectorSupportedForPlatform('docker', platform)
  const unsupportedCatalog = catalog
    ? filterCollectorsForPlatform(catalog.collectors, platform).unsupported
    : []
  const reportedLimitations = data.reported.collectors.filter(
    (collector) =>
      collector.supported === false ||
      (collector.reason !== 'disabled' && (!collector.available || Boolean(collector.reason))),
  )
  const dockerDesired = data.resolvedConfig.enabledCollectors.includes('docker')
  const dockerBlocked = data.appliedLimitations.some(
    (item) => item.code === 'collector_blocked_by_local_restriction' && item.collector === 'docker',
  )
  const collectorLabel = (id: string) => {
    const item = catalog?.collectors.find((entry) => entry.id === id)
    return item ? collectorDisplayForPlatform(item, platform).displayName : id
  }
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">Desired configuration</CardTitle>
            <Badge variant="outline">
              <PlatformIcon platform={platform} className="size-3" /> {platformLabel(platform)}
            </Badge>
          </div>
          <CardDescription>
            Deterministic inheritance: built-in defaults → global defaults → profile → machine
            overrides → local constraints. Arrays replace, omitted fields inherit.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {data.ownership === 'managed' ? (
            <>
              <div>
                <div className="mb-1 text-xs font-medium text-muted-foreground">
                  Enabled collectors
                </div>
                <div className="flex flex-wrap gap-1">
                  {data.resolvedConfig.enabledCollectors.length === 0 ? (
                    <span className="text-xs text-muted-foreground">None</span>
                  ) : (
                    data.resolvedConfig.enabledCollectors.map((id) => (
                      <Badge key={id} variant="secondary">
                        {collectorLabel(id)}
                      </Badge>
                    ))
                  )}
                </div>
              </div>
              {unsupportedCatalog.length > 0 ? (
                <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
                  <span className="font-medium">Omitted on {platformLabel(platform)}:</span>{' '}
                  {unsupportedCatalog
                    .map(
                      (collector) =>
                        `${collectorDisplayForPlatform(collector, platform).displayName} (${collector.id})`,
                    )
                    .join(', ')}
                  . These collectors are platform-unsupported and removed from the resolved desired
                  configuration before delivery; previews report them in{' '}
                  <code>unsupportedCollectors</code>.
                </div>
              ) : null}
              {reportedLimitations.length > 0 ? (
                <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
                  <div className="font-medium">Agent-reported collector limitations</div>
                  <ul className="mt-1 list-disc pl-4">
                    {reportedLimitations.map((collector) => (
                      <li key={collector.key}>
                        {collectorLabel(collector.key)}: {collectorReasonLabel(collector.reason)}
                        {collector.detail ? ` — ${collector.detail}` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div className="grid gap-1 sm:grid-cols-2">
                {catalog?.intervalSettings.map((setting) => {
                  const catalogCollector = catalog.collectors.find(
                    (item) => item.id === setting.key,
                  )
                  const settingLabel = catalogCollector
                    ? collectorDisplayForPlatform(catalogCollector, platform).displayName
                    : setting.displayName
                  return (
                    <div key={setting.key} className="flex justify-between gap-2 text-xs">
                      <span className="text-muted-foreground">{settingLabel}</span>
                      <span className="font-mono">
                        {formatDurationMs(
                          (data.resolvedConfig.intervals as Record<string, number>)[setting.key],
                        )}
                      </span>
                    </div>
                  )
                })}
              </div>
              <div className="text-xs text-muted-foreground">
                Monitored services: {data.resolvedConfig.monitoredServices.join(', ') || 'none'} ·
                Accounting interfaces:{' '}
                {data.resolvedConfig.accountingInterfaces.join(', ') || 'none'}
              </div>
              <div className="text-xs text-muted-foreground">
                Heartbeat grace: configured {data.availability.configuredUnreachableAfterSeconds}s
                unreachable / {data.availability.configuredOfflineAfterSeconds}s offline; effective{' '}
                {data.availability.effectiveUnreachableAfterSeconds}s /{' '}
                {data.availability.effectiveOfflineAfterSeconds}s with{' '}
                {formatDurationMs(data.availability.heartbeatIntervalMs)} heartbeat.
              </div>
              {!dockerDesired && dockerSupported && (
                <div className="space-y-2 rounded border border-muted-foreground/20 p-2 text-xs">
                  <div className="text-muted-foreground">
                    Docker collection is not enabled in this machine&apos;s desired configuration.
                  </div>
                  {isAdmin && onEnableDocker && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={previewPending || controlsDisabled}
                      onClick={onEnableDocker}
                    >
                      Enable Docker collection…
                    </Button>
                  )}
                </div>
              )}
              {dockerDesired && dockerBlocked && (
                <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
                  Docker is requested by the desired configuration but is blocked by this
                  machine&apos;s local agent allowlist. Add <code>docker</code> to{' '}
                  <code>localRestrictions.allowedCollectors</code> in the agent&apos;s local{' '}
                  <code>agent.json</code> and restart{' '}
                  {platform === 'windows' ? (
                    <>
                      the <code>RackonteAgent</code> Windows service
                    </>
                  ) : (
                    <code>monitoring-agent</code>
                  )}
                  ; centralized settings cannot override a local allowlist.
                </div>
              )}
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              Centralized configuration is inactive. The agent applies its separate local
              configuration; centralized profiles and overrides are retained only when managed.
            </p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Applied configuration</CardTitle>
          <CardDescription>
            Agent-reported state is read-only. Applied configuration comes from a truthful
            acknowledgment, not merely from a WebSocket send.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={data.deliveryStatus} />
            {data.appliedStatus && <Badge variant="outline">ack: {data.appliedStatus}</Badge>}
            {data.appliedReasonCode && (
              <span className="text-xs text-muted-foreground">
                reason <code>{data.appliedReasonCode}</code>
              </span>
            )}
          </div>
          {data.appliedLimitations.length > 0 && (
            <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
              <div className="font-medium">Local constraints applied</div>
              <ul className="mt-1 list-disc pl-4">
                {data.appliedLimitations.map((item, index) => (
                  <li key={`${item.code}-${item.collector ?? item.field ?? index}`}>
                    <div>{limitationDescription(item)}</div>
                    <div className="mt-0.5 text-[10px] text-muted-foreground">
                      <code>{item.code}</code>
                      {item.collector ? ` · ${item.collector}` : ''}
                      {item.field ? ` · ${item.field}` : ''}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div>
            <div className="mb-1 text-xs font-medium text-muted-foreground">
              Differences from desired
            </div>
            <ConfigChangeList changes={data.changesFromApplied} catalog={catalog} />
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
