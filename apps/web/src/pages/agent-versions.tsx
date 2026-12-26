import type {
  AgentReleaseDTO,
  AgentUpdatePreviewDTO,
  FleetAgentMachineDTO,
  RolloutDTO,
} from '@monitoring/protocol'
import { formatBytes, formatDate, formatRelativeTime } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createRoute } from '@tanstack/react-router'
import {
  PackageIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SquareIcon,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, queryKeys } from '@/lib/api'
import {
  normalizeArchitecture,
  PlatformIcon,
  platformLabel,
  resolvePlatform,
  type WebPlatform,
} from '@/lib/platform'
import { useSessionQuery } from '@/lib/session'
import { rootRoute } from '@/routes/root'

export const agentVersionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/agent-versions',
  component: AgentVersionsPage,
})

function AgentVersionsPage() {
  const releases = useQuery({
    queryKey: queryKeys.releases,
    queryFn: () => api.get<AgentReleaseDTO[]>('/agent-releases'),
  })
  return (
    <div>
      <PageHeader
        title="Agent versions"
        description="Signed agent artifacts, fleet compatibility and controlled sequential rollouts."
      />
      <Tabs defaultValue="releases">
        <TabsList>
          <TabsTrigger value="releases">Releases</TabsTrigger>
          <TabsTrigger value="fleet">Fleet</TabsTrigger>
          <TabsTrigger value="rollouts">Rollouts</TabsTrigger>
        </TabsList>
        <TabsContent value="releases" className="mt-3">
          {releases.isLoading ? (
            <LoadingState />
          ) : releases.error ? (
            <ErrorState error={releases.error} onRetry={() => releases.refetch()} />
          ) : !releases.data?.length ? (
            <EmptyState
              title="No agent releases"
              description="Run `bun run agent:build` and publish artifacts/manifest.json on the server."
              icon={<PackageIcon className="size-7" />}
            />
          ) : (
            <div className="grid gap-3 lg:grid-cols-2">
              {releases.data.map((release) => (
                <Card key={release.id}>
                  <CardHeader className="flex-row items-start justify-between">
                    <div>
                      <CardTitle className="font-mono">{release.version}</CardTitle>
                      <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <PlatformIcon
                          platform={resolvePlatform({ platform: release.platform })}
                          className="size-3.5"
                        />
                        {platformLabel(resolvePlatform({ platform: release.platform }))} ·{' '}
                        {release.arch} · protocol v{release.protocolVersion}
                      </div>
                    </div>
                    <div className="flex gap-1">
                      {!release.verified ? <Badge variant="destructive">unverified</Badge> : null}
                      <Badge variant={release.channel === 'stable' ? 'success' : 'secondary'}>
                        {release.channel}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                    <Field label="Installed machines" value={String(release.installedMachines)} />
                    <Field label="Outdated machines" value={String(release.outdatedMachines)} />
                    <Field label="Artifact size" value={formatBytes(release.sizeBytes)} />
                    <Field label="Built" value={formatDate(release.buildTimestamp)} />
                    <Field label="Failed updates" value={String(release.failedUpdates)} />
                    <Field label="Published" value={formatDate(release.createdAt)} />
                    <div className="col-span-2">
                      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                        SHA-256
                      </div>
                      <code className="break-all font-mono text-[10px]">{release.checksum}</code>
                    </div>
                    {release.notes ? (
                      <div className="col-span-2 text-muted-foreground">{release.notes}</div>
                    ) : null}
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>
        <TabsContent value="fleet" className="mt-3">
          <FleetPanel releases={releases.data ?? []} />
        </TabsContent>
        <TabsContent value="rollouts" className="mt-3">
          <RolloutsPanel />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div>{value}</div>
    </div>
  )
}

function FleetPanel({ releases }: { releases: AgentReleaseDTO[] }) {
  const queryClient = useQueryClient()
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const fleet = useQuery({
    queryKey: queryKeys.fleet,
    queryFn: () => api.get<FleetAgentMachineDTO[]>('/agent-releases/fleet'),
    refetchInterval: 15_000,
  })
  const [releaseId, setReleaseId] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [stopOnFailure, setStopOnFailure] = useState(true)
  const [deferOffline, setDeferOffline] = useState(true)
  const [name, setName] = useState('')
  const [preview, setPreview] = useState<AgentUpdatePreviewDTO | null>(null)
  const machines = fleet.data ?? []
  const releasesById = new Map(releases.map((release) => [release.id, release]))
  const selectedRelease = releaseId ? releasesById.get(releaseId) : undefined
  const machinePlatform = (machine: FleetAgentMachineDTO) =>
    resolvePlatform({ platform: machine.platform })
  const windowsReleaseSelected =
    resolvePlatform({ platform: selectedRelease?.platform }) === 'windows'
  const selectionBlockReason = (machine: FleetAgentMachineDTO): string | null => {
    if (machinePlatform(machine) === 'windows') {
      return 'Windows agents update through Settings → Software updates → Agents (signed agent_update.v1 jobs), not this legacy SSH rollout panel.'
    }
    if (!selectedRelease) return null
    const releasePlatform = resolvePlatform({ platform: selectedRelease.platform })
    if (machinePlatform(machine) !== releasePlatform) {
      return `Requires ${platformLabel(releasePlatform)}/${selectedRelease.arch} agent release`
    }
    if (
      normalizeArchitecture(machine.architecture) !== normalizeArchitecture(selectedRelease.arch)
    ) {
      return `Requires ${platformLabel(releasePlatform)}/${selectedRelease.arch} agent release`
    }
    return null
  }

  const previewMutation = useMutation({
    mutationFn: () =>
      api.post<AgentUpdatePreviewDTO>('/agent-releases/preview', {
        releaseId,
        machineIds: selected.size ? [...selected] : undefined,
      }),
    onSuccess: (data) => setPreview(data),
    onError: (error) => toast.error(error.message),
  })
  const rollout = useMutation({
    mutationFn: () =>
      api.post<RolloutDTO>('/rollouts', {
        name: name || `Agent rollout ${releaseId.slice(0, 8)}`,
        releaseId,
        machineIds: [...selected],
        canaryMachineId: preview?.canaryMachineId ?? null,
        stopOnFailure,
        deferOffline,
      }),
    onSuccess: () => {
      toast.success('Rollout created; canary runs first')
      setSelected(new Set())
      setPreview(null)
      queryClient.invalidateQueries({ queryKey: queryKeys.rollouts })
      queryClient.invalidateQueries({ queryKey: queryKeys.fleet })
    },
    onError: (error) => toast.error(error.message),
  })

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setPreview(null)
  }

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-xs">Fleet agent state</CardTitle>
          <CardDescription>
            Compatibility checks platform, architecture, protocol, installed version and active
            jobs. This legacy rollout panel manages Linux SSH updates only. Windows agents update
            through Settings → Software updates → Agents (signed agent_update.v1 jobs) or the
            Windows installer. Canary is the first eligible Linux machine; updates run sequentially.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 p-3 pt-0">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-52 flex-1 space-y-1">
              <Label>Release</Label>
              <Select
                value={releaseId}
                onValueChange={(value) => {
                  setReleaseId(value)
                  setPreview(null)
                  const next = releasesById.get(value)
                  if (next) {
                    setSelected((current) => {
                      const kept = new Set<string>()
                      for (const machine of machines) {
                        if (!current.has(machine.machineId)) continue
                        const samePlatform =
                          resolvePlatform({ platform: machine.platform }) ===
                          resolvePlatform({ platform: next.platform })
                        const sameArch =
                          normalizeArchitecture(machine.architecture) ===
                          normalizeArchitecture(next.arch)
                        if (samePlatform && sameArch) kept.add(machine.machineId)
                      }
                      return kept
                    })
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select a release" />
                </SelectTrigger>
                <SelectContent>
                  {releases.map((release) => (
                    <SelectItem key={release.id} value={release.id}>
                      {release.version} ·{' '}
                      {platformLabel(resolvePlatform({ platform: release.platform }))} ·{' '}
                      {release.arch}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="min-w-44 flex-1 space-y-1">
              <Label>Rollout name</Label>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Optional"
              />
            </div>
            <Button
              variant="outline"
              disabled={
                !isAdmin ||
                !releaseId ||
                !selected.size ||
                previewMutation.isPending ||
                windowsReleaseSelected
              }
              title={
                windowsReleaseSelected
                  ? 'Windows agent updates are delivered from Settings → Software updates → Agents'
                  : undefined
              }
              onClick={() => previewMutation.mutate()}
            >
              <ShieldCheckIcon /> Preview
            </Button>
          </div>
          {windowsReleaseSelected ? (
            <p className="rounded-md border bg-muted/20 p-2 text-[11px] text-muted-foreground">
              The selected release targets Windows. Legacy fleet rollouts only manage Linux SSH
              updates; open Settings → Software updates → Agents to preview and queue signed Windows
              agent_update.v1 update jobs.
            </p>
          ) : null}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-xs">
              <thead className="border-b text-[10px] uppercase text-muted-foreground">
                <tr>
                  <th className="w-8 py-1.5" />
                  <th className="py-1.5">Machine</th>
                  <th>Platform</th>
                  <th>Agent</th>
                  <th>Arch</th>
                  <th>Latest</th>
                  <th>Transport</th>
                  <th>Status</th>
                  <th>Active job</th>
                </tr>
              </thead>
              <tbody>
                {machines.map((machine) => {
                  const blockReason = selectionBlockReason(machine)
                  return (
                    <tr key={machine.machineId} className="border-b border-border/40 last:border-0">
                      <td className="py-1.5">
                        <input
                          type="checkbox"
                          aria-label={`Select ${machine.displayName}`}
                          checked={selected.has(machine.machineId)}
                          disabled={blockReason !== null}
                          title={blockReason ?? undefined}
                          onChange={() => toggle(machine.machineId)}
                        />
                      </td>
                      <td className="py-1.5">
                        <div className="font-medium">{machine.displayName}</div>
                        <div className="text-[10px] text-muted-foreground">{machine.hostname}</div>
                      </td>
                      <td>
                        <span className="inline-flex items-center gap-1.5">
                          <PlatformIcon
                            platform={resolvePlatform({ platform: machine.platform })}
                            className="size-3.5 text-muted-foreground"
                          />
                          {platformLabel(resolvePlatform({ platform: machine.platform }))}
                        </span>
                      </td>
                      <td className="font-mono">{machine.agentVersion ?? '—'}</td>
                      <td>{machine.architecture ?? '—'}</td>
                      <td className="font-mono">
                        {machine.latestCompatibleVersion ?? '—'}
                        {machine.updateAvailable ? <Badge variant="warning">update</Badge> : null}
                      </td>
                      <td>
                        {machinePlatform(machine) === 'windows' ? (
                          <Badge variant="outline">Software updates → Agents</Badge>
                        ) : (
                          <Badge variant={machine.sshConfigured ? 'success' : 'outline'}>
                            {machine.sshConfigured
                              ? 'SSH managed'
                              : machine.managementEnabled
                                ? 'SSH incomplete'
                                : 'SSH unset'}
                          </Badge>
                        )}
                      </td>
                      <td>
                        <Badge variant={machine.status === 'online' ? 'success' : 'secondary'}>
                          {machine.status}
                        </Badge>
                      </td>
                      <td className="text-[10px]">
                        {machine.activeJobStatus ? (
                          <span>
                            {machine.activeJobStatus} · {machine.activeJobId?.slice(0, 8)}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {!machines.length ? (
            <p className="text-xs text-muted-foreground">No machines enrolled.</p>
          ) : null}
          {preview ? (
            <div className="space-y-2 rounded-md border p-2 text-xs">
              <div className="flex flex-wrap gap-2">
                <Badge variant="success">{preview.eligible.length} eligible</Badge>
                <Badge variant="warning">{preview.offline.length} offline</Badge>
                <Badge variant="outline">{preview.ineligible.length} ineligible</Badge>
                {preview.canaryMachineId ? (
                  <Badge variant="secondary">
                    canary{' '}
                    {
                      preview.eligible.find((item) => item.machineId === preview.canaryMachineId)
                        ?.displayName
                    }
                  </Badge>
                ) : null}
              </div>
              {preview.ineligible.map((item) => (
                <div key={item.machineId} className="text-[11px] text-muted-foreground">
                  <span className="font-medium text-foreground">{item.displayName}</span>:{' '}
                  {item.reason}
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <div className="flex items-center gap-1.5">
                  <Switch checked={stopOnFailure} onCheckedChange={setStopOnFailure} /> Stop on
                  failure
                </div>
                <div className="flex items-center gap-1.5">
                  <Switch checked={deferOffline} onCheckedChange={setDeferOffline} /> Defer offline
                </div>
                <Button
                  size="sm"
                  className="ml-auto"
                  disabled={
                    !isAdmin ||
                    rollout.isPending ||
                    !preview.eligible.length ||
                    preview.eligible.some(
                      (item) => resolvePlatform({ platform: item.platform }) !== 'linux',
                    )
                  }
                  onClick={() => rollout.mutate()}
                >
                  <PlayIcon /> Start rollout
                </Button>
              </div>
              {preview.eligible.some(
                (item) => resolvePlatform({ platform: item.platform }) !== 'linux',
              ) ? (
                <p className="text-[11px] text-muted-foreground">
                  This legacy rollout endpoint supports Linux targets only. Use Settings → Software
                  updates → Agents for Windows agent update jobs.
                </p>
              ) : null}
            </div>
          ) : null}
          {releaseId && releasesById.get(releaseId) ? (
            <p className="text-[10px] text-muted-foreground">
              Target {releasesById.get(releaseId)?.version} · checksum verified on the server before
              transfer; every machine must prove a new session and telemetry.
            </p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}

function RolloutsPanel() {
  const queryClient = useQueryClient()
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const rollouts = useQuery({
    queryKey: queryKeys.rollouts,
    queryFn: () => api.get<RolloutDTO[]>('/rollouts'),
    refetchInterval: 10_000,
  })
  const command = useMutation({
    mutationFn: ({ id, action }: { id: string; action: string }) =>
      api.post<RolloutDTO>(`/rollouts/${id}/${action}`),
    onSuccess: () => {
      toast.success('Rollout updated')
      queryClient.invalidateQueries({ queryKey: queryKeys.rollouts })
      queryClient.invalidateQueries({ queryKey: queryKeys.fleet })
    },
    onError: (error) => toast.error(error.message),
  })
  if (rollouts.isLoading) return <LoadingState />
  if (rollouts.error)
    return <ErrorState error={rollouts.error} onRetry={() => rollouts.refetch()} />
  if (!rollouts.data?.length) {
    return (
      <EmptyState
        title="No rollouts"
        description="Select machines in Fleet and start a canary rollout."
      />
    )
  }
  return (
    <div className="space-y-2">
      {rollouts.data.map((item) => (
        <Card key={item.id}>
          <CardHeader className="flex-row items-start justify-between gap-2 pb-2">
            <div>
              <CardTitle className="text-xs">{item.name}</CardTitle>
              <CardDescription>
                {item.releaseVersion ?? item.releaseId?.slice(0, 8)} · {item.jobs.length} jobs ·{' '}
                {formatRelativeTime(item.updatedAt)}
              </CardDescription>
            </div>
            <div className="flex items-center gap-1">
              <Badge
                variant={
                  item.status === 'completed'
                    ? 'success'
                    : item.status === 'paused'
                      ? 'warning'
                      : 'outline'
                }
              >
                {item.status}
              </Badge>
              {isAdmin && item.status === 'running' ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Pause"
                  onClick={() => command.mutate({ id: item.id, action: 'pause' })}
                >
                  <PauseIcon />
                </Button>
              ) : null}
              {isAdmin &&
              item.status === 'paused' &&
              !(item.options.grouped && item.jobs.some((j) => j.status === 'failed')) ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Resume"
                  onClick={() => command.mutate({ id: item.id, action: 'resume' })}
                >
                  <PlayIcon />
                </Button>
              ) : null}
              {isAdmin &&
              item.jobs.some((j) => j.status === 'failed') &&
              !['completed', 'cancelled'].includes(item.status) ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Retry failed"
                  onClick={() => command.mutate({ id: item.id, action: 'retry-failed' })}
                >
                  <RotateCcwIcon />
                </Button>
              ) : null}
              {isAdmin && !['completed', 'cancelled'].includes(item.status) ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Cancel"
                  onClick={() => command.mutate({ id: item.id, action: 'cancel' })}
                >
                  <SquareIcon />
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="space-y-1 p-3 pt-0 text-[11px]">
            {item.architectureProgress?.map((g) => {
              const platform: WebPlatform = resolvePlatform({ platform: g.platform })
              return (
                <div key={`${platform}:${g.architecture}`}>
                  <span className="inline-flex items-center gap-1">
                    <PlatformIcon platform={platform} className="size-3" />
                    {platformLabel(platform)}
                  </span>{' '}
                  · {g.architecture} · {g.completed}/{g.total} completed · {g.failed} failed ·{' '}
                  {g.completed ? 'Verified on at least one target' : 'Awaiting validation'}
                </div>
              )
            })}
            {item.jobs.map((job) => (
              <div
                key={job.id}
                className="flex flex-wrap items-center gap-2 border-b border-border/40 py-1 last:border-0"
              >
                <span className="font-medium">{job.machineName ?? job.machineId?.slice(0, 8)}</span>
                <Badge
                  variant={
                    job.status === 'completed'
                      ? 'success'
                      : job.status === 'failed'
                        ? 'destructive'
                        : 'outline'
                  }
                >
                  {job.status}
                </Badge>
                {job.deferredUntil ? <span className="text-muted-foreground">deferred</span> : null}
                <span className="ml-auto text-muted-foreground">
                  {job.actionName ?? job.action}
                </span>
                {job.error ? <span className="w-full text-destructive">{job.error}</span> : null}
              </div>
            ))}
          </CardContent>
        </Card>
      ))}
    </div>
  )
}
