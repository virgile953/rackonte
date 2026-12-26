import type { SoftwareUpdateOverviewDTO } from '@monitoring/protocol'
import { formatBytes } from '@monitoring/shared'
import { AlertTriangleIcon, ServerIcon } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { normalizePlatform, PlatformIcon, platformLabel } from '@/lib/platform'
import { UpdateStatusBadge } from './update-status-badge'

function timestamp(value: number | null): string {
  return value ? new Date(value).toLocaleString() : 'Never'
}

export function UpdatesOverview({
  data,
  onOpenTab,
}: {
  data: SoftwareUpdateOverviewDTO
  onOpenTab: (tab: 'server' | 'agents' | 'releases' | 'settings') => void
}) {
  const server = data.serverUpdate
  const discovery = data.discovery
  const artifacts = data.releases.flatMap((r) => r.artifacts)
  const recent = artifacts
    .filter((a) => a.status !== 'available')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 5)
  const fleet = data.agents
  return (
    <div className="space-y-3">
      {discovery.demoMode ? (
        <Alert>
          <AlertTitle>Demonstration mode — synthetic release data</AlertTitle>
          <AlertDescription>
            Real update discovery and downloads are disabled. The release catalog, cached artifacts
            and failures below are synthetic fixtures for demonstration only.
          </AlertDescription>
        </Alert>
      ) : null}
      {discovery.offline ? (
        <Alert>
          <AlertTitle>Offline mode is active</AlertTitle>
          <AlertDescription>
            No remote release source will be contacted. Locally supplied signed artifacts and the
            last verified catalog remain available.
          </AlertDescription>
        </Alert>
      ) : null}
      {discovery.lastError ? (
        <Alert variant="destructive">
          <AlertTriangleIcon />
          <AlertTitle>Update discovery unavailable</AlertTitle>
          <AlertDescription>{discovery.lastError}</AlertDescription>
        </Alert>
      ) : null}
      {data.cache.failedArtifacts > 0 ? (
        <Alert>
          <AlertTriangleIcon />
          <AlertTitle>Release verification or download failure</AlertTitle>
          <AlertDescription>
            {data.cache.failedArtifacts} cached artifact
            {data.cache.failedArtifacts === 1 ? ' requires' : 's require'} attention. Review the
            releases tab for checksum, integrity or simulated failure details.
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-2 [&>div]:min-w-0">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ServerIcon className="size-4" />
              Rackonte Server
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span>Installed server</span>
              <strong className="font-mono text-lg">{server.installedVersion}</strong>
              {server.availableVersion ? (
                <UpdateStatusBadge state={server.state} />
              ) : (
                <Badge variant="outline">No release information</Badge>
              )}
            </div>
            <p>
              Latest compatible server · <strong>{server.availableVersion ?? 'Unknown'}</strong> ·{' '}
              {discovery.serverChannel}
            </p>
            <p className="text-muted-foreground">
              {server.installationMethod} · {server.databaseMigration}
            </p>
            <Button size="sm" variant="outline" onClick={() => onOpenTab('server')}>
              Review server update
            </Button>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Agent fleet · {fleet.total}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <div className="grid grid-cols-3 gap-3">
              {Object.entries({
                'Up to date': fleet.upToDate,
                'Updates available': fleet.updateAvailable,
                'Offline outdated': fleet.offline,
                Incompatible: fleet.incompatible,
                Updating: fleet.updateInProgress,
                Failed: fleet.updateFailed,
              }).map(([label, count]) => (
                <div key={label}>
                  <strong className="block text-base tabular-nums">{count}</strong>
                  <span className="text-muted-foreground">{label}</span>
                </div>
              ))}
            </div>
            <Button variant="outline" size="sm" onClick={() => onOpenTab('agents')}>
              Review agent updates
            </Button>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Recent artifact activity</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {recent.length ? (
              recent.map((a) => (
                <div key={a.id} className="flex flex-wrap justify-between gap-1 border-b pb-2">
                  <span className="inline-flex flex-wrap items-center gap-1">
                    <PlatformIcon
                      platform={normalizePlatform(a.platform) ?? 'unknown'}
                      className="size-3"
                    />
                    {a.component} {a.version} ·{' '}
                    {platformLabel(normalizePlatform(a.platform) ?? 'unknown')} {a.architecture} ·{' '}
                    {a.status}
                  </span>
                  <span className="text-muted-foreground">{timestamp(a.updatedAt)}</span>
                </div>
              ))
            ) : (
              <p>No downloads recorded yet.</p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Verified release cache · {formatBytes(data.cache.totalBytes)}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <p>
              {data.cache.readyArtifacts} ready ·{' '}
              {artifacts.filter((a) => a.status === 'downloading').length} downloading ·{' '}
              {data.cache.failedArtifacts} failed · {data.cache.pinnedArtifacts} pinned
            </p>
            <p>Retaining {data.cache.retention} releases per component/platform/architecture</p>
            <p className="break-all text-muted-foreground">
              {discovery.sourceName} · {discovery.effectiveSource}
              <br />
              Last successful check · {timestamp(discovery.lastSuccessAt)}
            </p>
            <Button variant="outline" size="sm" onClick={() => onOpenTab('releases')}>
              Manage cached releases
            </Button>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
