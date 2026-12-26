import type { SoftwareUpdateOverviewDTO, UpdatePreferencesDTO } from '@monitoring/protocol'
import { compareSemVer } from '@monitoring/shared/semver.ts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { PackageIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { api, queryKeys } from '@/lib/api'
import { platformLabel, resolvePlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'

function relative(value: number | null): string {
  if (!value) return 'never'
  const seconds = Math.max(0, Math.round((Date.now() - value) / 1000))
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} minutes ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hours ago`
  return `${Math.floor(seconds / 86400)} days ago`
}

function isOutdated(installed: string | null, available: string | null): boolean {
  if (!installed || !available) return false
  try {
    return compareSemVer(available, installed) > 0
  } catch {
    return installed !== available
  }
}

export function UpdatesMenu({ data }: { data: SoftwareUpdateOverviewDTO }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const queryClient = useQueryClient()
  const preferences = useQuery({
    queryKey: queryKeys.softwareUpdates.preferences,
    queryFn: () => api.get<UpdatePreferencesDTO>('/software-updates/preferences'),
    enabled: open,
  })
  const check = useMutation({
    mutationFn: () => api.post('/software-updates/check'),
    onSuccess: () => {
      toast.success('Update check completed')
      void queryClient.invalidateQueries({ queryKey: queryKeys.softwareUpdates.all })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Update check failed'),
  })
  const prefs = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api.patch<UpdatePreferencesDTO>('/software-updates/preferences', patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.softwareUpdates.preferences })
      void queryClient.invalidateQueries({ queryKey: queryKeys.softwareUpdates.overview })
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : 'Preference update failed'),
  })
  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', onEscape)
    }
  }, [open])

  const model = (() => {
    const skipped = new Set(preferences.data?.skippedReleases ?? [])
    const reminders = preferences.data?.reminders ?? {}
    const suppressed = (key: string) => {
      if (skipped.has(key)) return true
      const until = reminders[key]
      return Boolean(until && until > Date.now())
    }
    const server = data.serverUpdate
    const serverKey = server.availableVersion ? `server:${server.availableVersion}` : null
    const serverActionable =
      server.state === 'update_available' &&
      Boolean(server.availableVersion) &&
      Boolean(serverKey) &&
      !suppressed(serverKey!)
    const agentGroups = new Map<
      string,
      { version: string; platform: string; machines: number; downloaded: boolean; skipped: boolean }
    >()
    for (const row of data.agents.rows) {
      if (!row.availableVersion || !isOutdated(row.installedVersion, row.availableVersion)) continue
      if (row.updateState !== 'update_available' && row.updateState !== 'artifact_not_downloaded')
        continue
      // Artifact readiness and update transport are per platform, so keep Linux
      // and Windows rows as separate groups even when they share a version.
      const platform = resolvePlatform({ platform: row.platform, os: row.os })
      const groupKey = `${row.availableVersion}:${platform}`
      const group = agentGroups.get(groupKey) ?? {
        version: row.availableVersion,
        platform: platformLabel(platform),
        machines: 0,
        downloaded: false,
        skipped: suppressed(`agent:${row.availableVersion}`),
      }
      group.machines += 1
      group.downloaded ||= row.artifactDownloadStatus === 'ready'
      agentGroups.set(groupKey, group)
    }
    const allAgents = [...agentGroups.values()]
    const actionableAgents = allAgents.filter((group) => !group.skipped)
    const count = (serverActionable ? 1 : 0) + actionableAgents.length
    const failedDownloads = data.cache.failedArtifacts
    const failedDeployments = data.agents.updateFailed
    const incompatible = data.agents.incompatible + data.agents.unsupported
    const discoveryIssue = data.discovery.lastError
      ? 'Update discovery unavailable'
      : data.discovery.stale
        ? 'Verified catalog may be stale'
        : null
    if (count === 0 && !failedDownloads && !failedDeployments && !discoveryIssue) return null
    const tone: 'danger' | 'warning' | 'info' =
      discoveryIssue || failedDownloads ? 'danger' : count > 0 ? 'warning' : 'info'
    const label =
      count > 0
        ? `${count} actionable release update${count === 1 ? '' : 's'}`
        : (discoveryIssue ?? 'Update attention required')
    return {
      serverActionable,
      serverKey,
      agentGroups: allAgents,
      count,
      failedDownloads,
      failedDeployments,
      incompatible,
      discoveryIssue,
      tone,
      label,
    }
  })()

  if (!model) return null
  return (
    <div className="relative mr-1" ref={ref}>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="updates-popover"
        aria-label={model.label}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'flex h-7 items-center gap-1.5 rounded-md border px-2 text-[10px] transition-colors hover:bg-accent',
          model.tone === 'danger'
            ? 'border-destructive/50 text-destructive'
            : model.tone === 'warning'
              ? 'border-amber-500/50 text-amber-700 dark:text-amber-300'
              : 'text-muted-foreground',
        )}
      >
        <PackageIcon className="size-3.5" />
        <span className="hidden sm:inline">Updates</span>
        {model.count > 0 ? (
          <span className="rounded bg-current/10 px-1 font-mono">{model.count}</span>
        ) : null}
      </button>
      {open ? (
        <div
          id="updates-popover"
          role="dialog"
          aria-label="Software updates"
          className="absolute right-0 top-9 z-50 w-80 max-w-[calc(100vw-2rem)] rounded-lg border bg-popover p-3 text-xs text-popover-foreground shadow-lg"
        >
          <div className="space-y-2">
            {model.serverActionable && data.serverUpdate.availableVersion ? (
              <div className="rounded-md border p-2">
                <div className="font-medium">Rackonte Server</div>
                <div className="font-mono text-[11px]">
                  {data.serverUpdate.installedVersion} → {data.serverUpdate.availableVersion}
                </div>
                <div className="text-muted-foreground">
                  {data.serverUpdate.installedChannel} release
                </div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  <Button asChild size="sm" variant="outline" onClick={() => setOpen(false)}>
                    <Link to="/settings/software-updates">Review update</Link>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      prefs.mutate({
                        snooze: 'tomorrow',
                        remindRelease: model.serverKey,
                      })
                    }
                  >
                    Remind later
                  </Button>
                </div>
              </div>
            ) : null}
            {model.agentGroups.map((group) => (
              <div key={`${group.version}:${group.platform}`} className="rounded-md border p-2">
                <div className="font-medium">Rackonte Agent {group.version}</div>
                <div className="text-muted-foreground">
                  {group.platform} · {group.machines} machine{group.machines === 1 ? '' : 's'}{' '}
                  affected · {group.downloaded ? 'Artifact downloaded' : 'Artifact not downloaded'}
                  {group.skipped ? ' · Skipped' : ''}
                </div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  <Button asChild size="sm" variant="outline" onClick={() => setOpen(false)}>
                    <Link to="/settings/software-updates">Review release</Link>
                  </Button>
                  {!group.skipped ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        prefs.mutate({
                          snooze: 'tomorrow',
                          remindRelease: `agent:${group.version}`,
                        })
                      }
                    >
                      Remind later
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
            {model.failedDownloads > 0 ? (
              <p className="text-destructive">
                {model.failedDownloads} release download or verification failure
                {model.failedDownloads === 1 ? '' : 's'}.
              </p>
            ) : null}
            {model.failedDeployments > 0 ? (
              <p className="text-destructive">
                {model.failedDeployments} failed agent deployment
                {model.failedDeployments === 1 ? '' : 's'}.
              </p>
            ) : null}
            {model.incompatible > 0 ? (
              <p className="text-muted-foreground">
                {model.incompatible} incompatible or unsupported agent machine
                {model.incompatible === 1 ? '' : 's'}.
              </p>
            ) : null}
            {model.discoveryIssue ? (
              <p className="text-destructive">{model.discoveryIssue}</p>
            ) : null}
            <div className="border-t pt-2 text-[10px] text-muted-foreground">
              Last checked {relative(data.discovery.lastSuccessAt)} · {data.discovery.sourceName}
              {data.discovery.effectiveSource === 'local'
                ? ' (local source; no remote catalog confirmed)'
                : ''}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={check.isPending || data.discovery.offline || data.discovery.demoMode}
                onClick={() => check.mutate()}
              >
                {check.isPending ? 'Checking…' : 'Check again'}
              </Button>
              <Button asChild size="sm" variant="ghost" onClick={() => setOpen(false)}>
                <Link to="/settings/software-updates">Manage updates</Link>
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
