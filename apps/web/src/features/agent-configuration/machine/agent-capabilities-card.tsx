import type { AgentConfigurationCatalogDTO, MachineConfigurationDTO } from '@monitoring/protocol'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  collectorDisplayForPlatform,
  collectorReasonLabel,
  configurationPlatform,
  PlatformIcon,
  platformLabel,
} from '@/lib/platform'
import { formatTimestamp } from '../shared'

export function AgentCapabilitiesCard({
  data,
  catalog,
}: {
  data: MachineConfigurationDTO
  catalog?: AgentConfigurationCatalogDTO
}) {
  const platform = configurationPlatform(data.platform)
  const unsupported = data.reported.collectors.filter((collector) => collector.supported === false)
  const labelFor = (key: string) => {
    const item = catalog?.collectors.find((entry) => entry.id === key)
    return item ? collectorDisplayForPlatform(item, platform).displayName : key
  }
  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">Agent-reported capabilities</CardTitle>
          <Badge variant="outline">
            <PlatformIcon platform={platform} className="size-3" /> {platformLabel(platform)}
          </Badge>
        </div>
        <CardDescription>
          Collector availability, support, local restrictions and unsupported settings reported by
          the agent. This information is read-only.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {unsupported.length > 0 ? (
          <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
            <div className="font-medium">
              Unsupported on {platformLabel(platform)} (omitted from desired configuration)
            </div>
            <ul className="mt-1 list-disc pl-4">
              {unsupported.map((collector) => (
                <li key={collector.key}>
                  {labelFor(collector.key)} ({collector.key}):{' '}
                  {collectorReasonLabel(collector.reason)}
                  {collector.detail ? ` — ${collector.detail}` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <div className="text-xs text-muted-foreground">Reported supported collectors</div>
            <div className="mt-1 flex flex-wrap gap-1">
              {data.reported.supportedCollectors === null ? (
                <span className="text-xs text-muted-foreground">Not reported yet</span>
              ) : data.reported.supportedCollectors.length === 0 ? (
                <span className="text-xs text-muted-foreground">None</span>
              ) : (
                data.reported.supportedCollectors.map((key) => (
                  <Badge key={key} variant="outline">
                    {labelFor(key)}
                  </Badge>
                ))
              )}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Active collectors</div>
            <div className="mt-1 flex flex-wrap gap-1">
              {data.reported.activeCollectors === null ? (
                <span className="text-xs text-muted-foreground">Not reported yet</span>
              ) : data.reported.activeCollectors.length === 0 ? (
                <span className="text-xs text-muted-foreground">None</span>
              ) : (
                data.reported.activeCollectors.map((key) => (
                  <Badge key={key} variant="secondary">
                    {labelFor(key)}
                  </Badge>
                ))
              )}
            </div>
          </div>
        </div>
        {data.reported.collectors.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-1 pr-3">Collector</th>
                  <th className="py-1 pr-3">Supported</th>
                  <th className="py-1 pr-3">Available</th>
                  <th className="py-1 pr-3">Reason</th>
                  <th className="py-1 pr-3">Detail / error</th>
                </tr>
              </thead>
              <tbody>
                {data.reported.collectors.map((collector) => (
                  <tr key={collector.key} className="border-t">
                    <td className="py-1 pr-3 font-medium">
                      <div>{labelFor(collector.key)}</div>
                      <div className="font-mono text-[10px] text-muted-foreground">
                        {collector.key}
                      </div>
                    </td>
                    <td className="py-1 pr-3">
                      <Badge variant={collector.supported === false ? 'outline' : 'secondary'}>
                        {collector.supported === false ? 'unsupported' : 'supported'}
                      </Badge>
                    </td>
                    <td className="py-1 pr-3">
                      <Badge variant={collector.available ? 'success' : 'warning'}>
                        {collector.available ? 'available' : 'unavailable'}
                      </Badge>
                    </td>
                    <td className="py-1 pr-3 text-muted-foreground">
                      {collector.reason ? (
                        <span title={collector.reason}>
                          {collectorReasonLabel(collector.reason)}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="py-1 pr-3 text-muted-foreground">
                      {collector.lastError ?? collector.detail ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.reported.rejectedRevision !== null && (
          <div className="rounded border border-destructive/40 bg-destructive/10 p-2 text-xs">
            Revision {data.reported.rejectedRevision} was rejected with{' '}
            <code>{data.reported.rejectedReasonCode}</code> at{' '}
            {data.reported.rejectedAt ? formatTimestamp(data.reported.rejectedAt) : 'unknown time'}.
            The last working configuration remains applied on the agent.
          </div>
        )}
      </CardContent>
    </Card>
  )
}
