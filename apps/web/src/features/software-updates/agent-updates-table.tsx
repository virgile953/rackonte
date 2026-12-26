import type { AgentUpdateRowDTO, SoftwareUpdateOverviewDTO } from '@monitoring/protocol'
import { formatBytes } from '@monitoring/shared'
import { compareSemVer } from '@monitoring/shared/semver.ts'
import { Link } from '@tanstack/react-router'
import { ArrowDownIcon, ArrowUpIcon, SearchIcon } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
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
import {
  formatOsWithVersion,
  matchesPlatformFilter,
  PlatformIcon,
  platformFilterOptions,
  platformLabel,
  resolvePlatform,
  type WebPlatform,
} from '@/lib/platform'
import type { AgentUpdatePreviewResponse } from './mutations'
import { useSoftwareUpdateActions } from './mutations'
import {
  DownloadStatusBadge,
  eligibilityLabel,
  UPDATE_STATE_LABELS,
  UpdateStatusBadge,
} from './update-status-badge'

type SortKey = 'machine' | 'installed' | 'latest' | 'state' | 'eligibility' | 'connectivity'

function rowPlatform(row: Pick<AgentUpdateRowDTO, 'platform' | 'os'>): WebPlatform {
  return resolvePlatform({ platform: row.platform, os: row.os })
}

function versionSort(a: string | null, b: string | null): number {
  if (!a && !b) return 0
  if (!a) return -1
  if (!b) return 1
  try {
    return compareSemVer(a, b)
  } catch {
    return a.localeCompare(b)
  }
}

export function AgentUpdatesTable({
  data,
  isAdmin,
}: {
  data: SoftwareUpdateOverviewDTO
  isAdmin: boolean
}) {
  const actions = useSoftwareUpdateActions()
  const rows = data.agents.rows
  const [search, setSearch] = useState('')
  const [installedFilter, setInstalledFilter] = useState('all')
  const [archFilter, setArchFilter] = useState('all')
  const [platformFilter, setPlatformFilter] = useState('all')
  const [stateFilter, setStateFilter] = useState('all')
  const [eligibilityFilter, setEligibilityFilter] = useState('all')
  const [sortKey, setSortKey] = useState<SortKey>('machine')
  const [sortAscending, setSortAscending] = useState(true)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [targetVersion, setTargetVersion] = useState('')
  const [preview, setPreview] = useState<AgentUpdatePreviewResponse | null>(null)
  const [canaryMachineId, setCanaryMachineId] = useState<string | null>(null)
  const [stopOnFailure, setStopOnFailure] = useState(true)
  const [rolloutName, setRolloutName] = useState('')
  const [previewError, setPreviewError] = useState<string | null>(null)

  const availableVersions = useMemo(() => {
    const versions = new Set<string>()
    for (const row of rows) if (row.availableVersion) versions.add(row.availableVersion)
    return [...versions].sort((a, b) => versionSort(b, a))
  }, [rows])
  useEffect(() => {
    if (!targetVersion && availableVersions[0]) setTargetVersion(availableVersions[0])
  }, [availableVersions, targetVersion])

  const installedVersions = useMemo(
    () => [...new Set(rows.map((row) => row.installedVersion ?? 'unknown'))].sort(),
    [rows],
  )
  const architectures = useMemo(
    () => [...new Set(rows.map((row) => row.architecture ?? 'unknown'))].sort(),
    [rows],
  )
  const states = useMemo(() => [...new Set(rows.map((row) => row.updateState))].sort(), [rows])

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    const list = rows.filter((row) => {
      if (
        term &&
        !`${row.displayName} ${row.hostname} ${row.installedVersion ?? ''} ${row.os ?? ''} ${platformLabel(rowPlatform(row))} ${row.architecture ?? ''}`
          .toLowerCase()
          .includes(term)
      ) {
        return false
      }
      if (installedFilter !== 'all' && (row.installedVersion ?? 'unknown') !== installedFilter)
        return false
      if (archFilter !== 'all' && (row.architecture ?? 'unknown') !== archFilter) return false
      if (!matchesPlatformFilter({ platform: row.platform, os: row.os }, platformFilter)) {
        return false
      }
      if (stateFilter !== 'all' && row.updateState !== stateFilter) return false
      if (eligibilityFilter === 'eligible' && !row.deploymentEligible) return false
      if (eligibilityFilter === 'ineligible' && row.deploymentEligible) return false
      return true
    })
    const direction = sortAscending ? 1 : -1
    return [...list].sort((a, b) => {
      switch (sortKey) {
        case 'installed':
          return versionSort(a.installedVersion, b.installedVersion) * direction
        case 'latest':
          return versionSort(a.availableVersion, b.availableVersion) * direction
        case 'state':
          return a.updateState.localeCompare(b.updateState) * direction
        case 'eligibility':
          return Number(a.deploymentEligible) - Number(b.deploymentEligible) === 0
            ? 0
            : (Number(a.deploymentEligible) - Number(b.deploymentEligible)) * direction
        case 'connectivity':
          return (Number(a.online) - Number(b.online)) * direction
        default:
          return a.displayName.localeCompare(b.displayName) * direction
      }
    })
  }, [
    rows,
    search,
    installedFilter,
    archFilter,
    platformFilter,
    stateFilter,
    eligibilityFilter,
    sortKey,
    sortAscending,
  ])

  function toggleSelection(id: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setPreview(null)
    setPreviewError(null)
  }

  function selectVisible() {
    setSelected((current) => {
      const next = new Set(current)
      for (const row of filtered) {
        if (row.availableVersion) next.add(row.machineId)
      }
      return next
    })
    setPreview(null)
  }

  function sortBy(key: SortKey) {
    if (key === sortKey) setSortAscending((value) => !value)
    else {
      setSortKey(key)
      setSortAscending(true)
    }
  }

  async function openPreview() {
    if (!targetVersion || selected.size === 0) return
    setPreviewError(null)
    try {
      const result = await actions.previewAgentUpdates.mutateAsync({
        version: targetVersion,
        machineIds: [...selected],
      })
      setPreview(result)
      // Only Linux targets participate in the SSH canary rollout. Windows
      // targets are dispatched immediately as independent signed agent update
      // jobs, so they can never be selected as shared canary.
      const firstLinuxEligible = result.targets.find(
        (target) => target.deploymentEligible && rowPlatform(target) !== 'windows',
      )
      setCanaryMachineId(firstLinuxEligible?.machineId ?? null)
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : 'Preview failed')
    }
  }

  async function startRollout() {
    if (!preview) return
    try {
      await actions.applyAgentUpdates.mutateAsync({
        version: preview.version,
        machineIds: preview.targets.map((target) => target.machineId),
        canaryMachineId,
        stopOnFailure,
        previewFingerprint: preview.fingerprint,
        previewExpiresAt: preview.expiresAt,
        name: rolloutName || undefined,
      })
      setPreview(null)
      setSelected(new Set())
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : 'Rollout failed')
    }
  }

  const outdatedCount = rows.filter(
    (row) =>
      row.availableVersion &&
      row.installedVersion &&
      versionSort(row.availableVersion, row.installedVersion) > 0,
  ).length
  const previewLinuxTargets = preview
    ? preview.targets.filter(
        (target) => target.deploymentEligible && rowPlatform(target) !== 'windows',
      )
    : []
  const previewWindowsTargets = preview
    ? preview.targets.filter(
        (target) => target.deploymentEligible && rowPlatform(target) === 'windows',
      )
    : []
  const hasLinuxRolloutTargets = previewLinuxTargets.length > 0
  const hasWindowsUpdateTargets = previewWindowsTargets.length > 0
  const isMixedPreview = hasLinuxRolloutTargets && hasWindowsUpdateTargets
  const isWindowsOnlyPreview = hasWindowsUpdateTargets && !hasLinuxRolloutTargets
  const startButtonLabel = isMixedPreview
    ? 'Start rollout + Windows updates'
    : isWindowsOnlyPreview
      ? 'Start Windows updates'
      : 'Start canary rollout'

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Agent compatibility and rollout preparation</CardTitle>
          <CardDescription>
            {rows.length} machines · {outdatedCount} outdated · Software compatibility is evaluated
            separately from SSH deployment eligibility. Active execution stays in Agent deployments
            / Agent versions.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 p-3 pt-0">
          {!isAdmin ? (
            <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
              You have read-only access. An administrator can download artifacts and start rollouts.
            </p>
          ) : null}
          <div className="flex flex-wrap items-end gap-2">
            <div className="relative min-w-[180px] flex-1">
              <SearchIcon className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search machines"
                placeholder="Search machine, hostname, version, OS…"
                className="h-8 pl-7 text-xs"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <FilterSelect
              label="Installed version"
              value={installedFilter}
              onChange={setInstalledFilter}
              options={installedVersions}
            />
            <FilterSelect
              label="Architecture"
              value={archFilter}
              onChange={setArchFilter}
              options={architectures}
            />
            <FilterSelect
              label="Platform"
              value={platformFilter}
              onChange={setPlatformFilter}
              options={platformFilterOptions()
                .filter((option) => option.value !== 'all')
                .map((option) => option.value)}
              labelFor={(value) =>
                platformFilterOptions().find((option) => option.value === value)?.label ?? value
              }
            />
            <FilterSelect
              label="Update state"
              value={stateFilter}
              onChange={setStateFilter}
              options={states}
              labelFor={(value) =>
                UPDATE_STATE_LABELS[value as keyof typeof UPDATE_STATE_LABELS] ?? value
              }
            />
            <FilterSelect
              label="Eligibility"
              value={eligibilityFilter}
              onChange={setEligibilityFilter}
              options={['eligible', 'ineligible']}
            />
            <div className="min-w-[150px]">
              <Label className="text-[10px]">Target release</Label>
              <Select
                value={targetVersion}
                onValueChange={(value) => {
                  setTargetVersion(value)
                  setPreview(null)
                }}
              >
                <SelectTrigger className="h-8 text-xs" aria-label="Target release">
                  <SelectValue placeholder="Select version" />
                </SelectTrigger>
                <SelectContent>
                  {availableVersions.map((version) => (
                    <SelectItem key={version} value={version}>
                      {version}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={
                !isAdmin ||
                selected.size === 0 ||
                !targetVersion ||
                actions.previewAgentUpdates.isPending
              }
              onClick={() => void openPreview()}
            >
              Preview update for {selected.size} selected
            </Button>
            <Button size="sm" variant="ghost" onClick={selectVisible}>
              Select visible with updates
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setSelected(new Set())}
              disabled={selected.size === 0}
            >
              Clear selection
            </Button>
          </div>
          {previewError && !preview ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {previewError}
            </p>
          ) : null}

          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-xs">
              <thead className="bg-muted/40 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="w-8 px-2 py-2">
                    <span className="sr-only">Select</span>
                  </th>
                  <SortableHeader
                    label="Machine"
                    active={sortKey === 'machine'}
                    ascending={sortAscending}
                    onClick={() => sortBy('machine')}
                  />
                  <th className="px-2 py-2">Platform</th>
                  <SortableHeader
                    label="Installed"
                    active={sortKey === 'installed'}
                    ascending={sortAscending}
                    onClick={() => sortBy('installed')}
                  />
                  <SortableHeader
                    label="Latest compatible"
                    active={sortKey === 'latest'}
                    ascending={sortAscending}
                    onClick={() => sortBy('latest')}
                  />
                  <th className="px-2 py-2">Channel</th>
                  <SortableHeader
                    label="Update state"
                    active={sortKey === 'state'}
                    ascending={sortAscending}
                    onClick={() => sortBy('state')}
                  />
                  <SortableHeader
                    label="Eligibility"
                    active={sortKey === 'eligibility'}
                    ascending={sortAscending}
                    onClick={() => sortBy('eligibility')}
                  />
                  <SortableHeader
                    label="Connectivity"
                    active={sortKey === 'connectivity'}
                    ascending={sortAscending}
                    onClick={() => sortBy('connectivity')}
                  />
                  <th className="px-2 py-2">Artifact</th>
                  <th className="px-2 py-2">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => (
                  <AgentRow
                    key={row.machineId}
                    row={row}
                    selected={selected.has(row.machineId)}
                    onToggle={() => toggleSelection(row.machineId)}
                  />
                ))}
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="px-3 py-8 text-center text-muted-foreground">
                      No machines match these filters.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Dialog
        open={preview !== null}
        onOpenChange={(open) => (!open ? setPreview(null) : undefined)}
      >
        <DialogContent className="max-h-[90vh] max-w-4xl overflow-y-auto">
          {preview ? (
            <>
              <DialogHeader>
                <DialogTitle>Update preview — agent {preview.version}</DialogTitle>
                <DialogDescription>
                  Server-authoritative preview generated{' '}
                  {new Date(preview.generatedAt).toLocaleTimeString()}. Starting the update
                  revalidates this preview.{' '}
                  {isMixedPreview
                    ? 'Eligible Linux targets run as a canary-gated sequential rollout; eligible Windows targets start immediately as independent signed agent_update.v1 jobs and are not gated by the Linux canary.'
                    : isWindowsOnlyPreview
                      ? 'Eligible Windows agents start immediately as independent signed agent_update.v1 jobs; there is no Linux rollout or canary for this selection.'
                      : 'Eligible Linux targets use the existing provisioning rollout worker with a canary; eligible Windows agents, when selected, receive signed agent_update.v1 update jobs.'}
                </DialogDescription>
              </DialogHeader>
              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4 lg:grid-cols-8">
                <PreviewCount label="Selected" value={preview.summary.selected} />
                <PreviewCount label="Eligible" value={preview.summary.eligible} />
                <PreviewCount label="Ineligible" value={preview.summary.ineligible} />
                <PreviewCount label="Unsupported" value={preview.summary.unsupported} />
                <PreviewCount label="Offline" value={preview.summary.offline} />
                <PreviewCount label="Up to date" value={preview.summary.upToDate} />
                <PreviewCount
                  label="Server upgrade"
                  value={preview.summary.requiresServerUpgrade}
                />
                <PreviewCount label="Conflicts" value={preview.summary.activeConflicts} />
              </div>
              <div className="space-y-2 text-xs">
                <div className="font-medium">Targets</div>
                <div className="max-h-56 overflow-y-auto rounded-md border">
                  <table className="w-full text-[11px]">
                    <thead className="bg-muted/40 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                      <tr>
                        <th className="px-2 py-1.5">Machine</th>
                        <th className="px-2 py-1.5">Installed → target</th>
                        <th className="px-2 py-1.5">State</th>
                        <th className="px-2 py-1.5">Deployment eligibility</th>
                        <th className="px-2 py-1.5">Canary</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.targets.map((target) => (
                        <tr key={target.machineId} className="border-t">
                          <td className="px-2 py-1.5">
                            <div className="flex items-center gap-1.5 font-medium">
                              <PlatformIcon platform={rowPlatform(target)} className="size-3.5" />
                              {target.displayName}
                            </div>
                            <div className="text-muted-foreground">
                              {formatOsWithVersion({ platform: target.platform, os: target.os })} ·{' '}
                              {target.architecture}
                            </div>
                          </td>
                          <td className="px-2 py-1.5 font-mono">
                            {target.installedVersion ?? '—'} → {preview.version}
                          </td>
                          <td className="px-2 py-1.5">
                            <UpdateStatusBadge state={target.updateState} />
                          </td>
                          <td className="px-2 py-1.5">
                            {target.deploymentEligible ? (
                              <span className="text-emerald-600 dark:text-emerald-400">
                                Eligible
                              </span>
                            ) : (
                              <span className="text-muted-foreground">
                                {target.eligibilityReasons.map(eligibilityLabel).join(', ') ||
                                  'Ineligible'}
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-1.5">
                            {target.deploymentEligible && rowPlatform(target) !== 'windows' ? (
                              <input
                                type="radio"
                                name="canary-machine"
                                aria-label={`Canary ${target.displayName}`}
                                checked={canaryMachineId === target.machineId}
                                onChange={() => setCanaryMachineId(target.machineId)}
                              />
                            ) : target.deploymentEligible && rowPlatform(target) === 'windows' ? (
                              <span
                                className="text-[10px] text-muted-foreground"
                                title="Windows update jobs start immediately in parallel and are not eligible for canary selection"
                              >
                                — not eligible for canary
                              </span>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div>
                  <div className="font-medium">Required artifacts</div>
                  {preview.requiredArtifacts.length === 0 ? (
                    <p className="text-muted-foreground">
                      No artifact metadata cached for this release.
                    </p>
                  ) : (
                    <div className="mt-1 flex flex-wrap gap-2">
                      {preview.requiredArtifacts.map((artifact) => (
                        <div
                          key={artifact.id}
                          className="rounded-md border px-2 py-1.5 text-[11px]"
                        >
                          <span className="font-mono">
                            {artifact.version} {artifact.platform ?? 'linux'}/
                            {artifact.architecture}
                          </span>{' '}
                          · {formatBytes(artifact.sizeBytes)} ·{' '}
                          <DownloadStatusBadge status={artifact.status} />
                          {artifact.status !== 'ready' ? (
                            <span className="block text-destructive">
                              Verified artifact must be downloaded before rollout.
                            </span>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <div className="font-medium">Verified pre-update artifacts</div>
                  {preview.rollbackTargets.length === 0 ? (
                    <p className="text-muted-foreground">
                      No older verified cached artifact is currently available.
                    </p>
                  ) : (
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {preview.rollbackTargets.map((target) => (
                        <span
                          key={`${target.version}:${target.platform ?? 'linux'}:${target.architecture}`}
                          className="rounded-md border px-2 py-1 font-mono text-[10px]"
                        >
                          {target.version} {target.architecture} · {target.platform ?? 'linux'}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="rollout-name" className="text-[11px]">
                      Rollout name (optional)
                    </Label>
                    <Input
                      id="rollout-name"
                      className="mt-1 h-8 text-xs"
                      value={rolloutName}
                      onChange={(event) => setRolloutName(event.target.value)}
                      placeholder={`Agent ${preview.version} rollout`}
                    />
                  </div>
                  {hasLinuxRolloutTargets ? (
                    <div className="space-y-1 pt-4">
                      <div className="flex items-center gap-2">
                        <Switch
                          id="stop-on-failure"
                          checked={stopOnFailure}
                          onCheckedChange={setStopOnFailure}
                        />
                        <Label htmlFor="stop-on-failure" className="text-[11px]">
                          {isMixedPreview
                            ? 'Stop Linux rollout on canary failure'
                            : 'Stop rollout on canary failure'}
                        </Label>
                      </div>
                      {isMixedPreview ? (
                        <p className="text-[10px] text-muted-foreground">
                          Windows update jobs start immediately in parallel and are not gated by the
                          Linux canary or this setting.
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                {hasWindowsUpdateTargets ? (
                  <p className="rounded-md border border-sky-500/30 bg-sky-500/5 p-2 text-[11px]">
                    Eligible Windows targets start immediately as independent signed{' '}
                    <code>agent_update.v1</code> update jobs through the authenticated agent
                    connection. They are not eligible for the Linux canary and are not gated by the
                    Linux rollout stop-on-failure setting.
                  </p>
                ) : null}
                {preview.summary.eligible === 0 ? (
                  <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[11px]">
                    No eligible machines. In monitoring-only installations or without SSH/remote
                    management, use this page to inspect versions and obtain verified artifacts,
                    then update agents manually. Windows agents cannot use SSH rollouts; update them
                    with the Windows installer, or with signed agent update jobs when per-machine
                    remote management is enabled and the agent reports <code>agent_update.v1</code>{' '}
                    and <code>commands</code>.
                  </p>
                ) : null}
                {previewError ? (
                  <p
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-destructive"
                  >
                    {previewError}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    disabled={
                      !isAdmin ||
                      actions.applyAgentUpdates.isPending ||
                      preview.summary.eligible === 0 ||
                      !preview.releaseInventoryId
                    }
                    onClick={() => void startRollout()}
                  >
                    {actions.applyAgentUpdates.isPending ? 'Starting…' : startButtonLabel}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setPreview(null)}>
                    Cancel
                  </Button>
                  <span className="text-[11px] text-muted-foreground">
                    Preview expires {new Date(preview.expiresAt).toLocaleTimeString()} and is
                    revalidated on submit.
                  </span>
                </div>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function AgentRow({
  row,
  selected,
  onToggle,
}: {
  row: AgentUpdateRowDTO
  selected: boolean
  onToggle: () => void
}) {
  const platform = rowPlatform(row)
  return (
    <tr className="border-t align-top">
      <td className="px-2 py-2">
        <input
          type="checkbox"
          aria-label={`Select ${row.displayName}`}
          checked={selected}
          onChange={onToggle}
        />
      </td>
      <td className="px-2 py-2">
        <Link to={`/machines/${row.machineId}` as never} className="font-medium hover:underline">
          {row.displayName}
        </Link>
        <div className="text-[10px] text-muted-foreground">{row.hostname}</div>
      </td>
      <td className="px-2 py-2">
        <div className="flex items-center gap-1.5">
          <PlatformIcon platform={platform} className="size-3.5 text-muted-foreground" />
          <span>{formatOsWithVersion({ platform: row.platform, os: row.os })}</span>
        </div>
        <div className="text-[10px] text-muted-foreground">
          {platformLabel(platform)} · {row.architecture ?? 'unknown'}
          {row.deploymentTransport === 'agent_update'
            ? ' · signed updater'
            : row.deploymentTransport === 'ssh'
              ? ' · SSH rollout'
              : ''}
        </div>
      </td>
      <td className="px-2 py-2 font-mono">{row.installedVersion ?? '—'}</td>
      <td className="px-2 py-2 font-mono">
        {row.availableVersion ?? '—'}
        <div className="text-muted-foreground text-xs">
          {row.blockers?.join(' ')} {row.previousVersion} {row.rollbackStatus}
        </div>
      </td>
      <td className="px-2 py-2">{row.channel}</td>
      <td className="px-2 py-2">
        <div className="space-y-1">
          <UpdateStatusBadge state={row.updateState} />
          {row.activeJobStatus ? (
            <div className="text-[10px] text-muted-foreground">Job: {row.activeJobStatus}</div>
          ) : null}
        </div>
      </td>
      <td className="px-2 py-2">
        {row.deploymentEligible ? (
          <span className="text-emerald-600 dark:text-emerald-400">Eligible</span>
        ) : (
          <div className="space-y-1">
            <span className="text-muted-foreground">Ineligible</span>
            <div className="text-[10px] text-muted-foreground">
              {row.eligibilityReasons.map(eligibilityLabel).join(', ')}
            </div>
          </div>
        )}
      </td>
      <td className="px-2 py-2">
        {row.online ? (
          <span className="text-emerald-600 dark:text-emerald-400">Online</span>
        ) : (
          <span className="text-destructive">Offline</span>
        )}
      </td>
      <td className="px-2 py-2">
        {row.artifactDownloadStatus ? (
          <DownloadStatusBadge status={row.artifactDownloadStatus} />
        ) : (
          <span className="text-muted-foreground">None</span>
        )}
      </td>
      <td className="px-2 py-2">
        <div className="flex flex-col gap-1 text-[11px]">
          <Link to={`/machines/${row.machineId}` as never} className="hover:underline">
            Machine details
          </Link>
          <Link to="/agent-versions" className="hover:underline">
            Agent release
          </Link>
          <Link to="/deployments" className="hover:underline">
            Deployment flow
          </Link>
        </div>
      </td>
    </tr>
  )
}

function SortableHeader({
  label,
  active,
  ascending,
  onClick,
}: {
  label: string
  active: boolean
  ascending: boolean
  onClick: () => void
}) {
  return (
    <th className="px-2 py-2">
      <button
        type="button"
        className="inline-flex items-center gap-1 hover:text-foreground"
        onClick={onClick}
      >
        {label}
        {active ? (
          ascending ? (
            <ArrowUpIcon className="size-3" />
          ) : (
            <ArrowDownIcon className="size-3" />
          )
        ) : null}
      </button>
    </th>
  )
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
  labelFor,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  options: string[]
  labelFor?: (value: string) => string
}) {
  return (
    <div className="min-w-[120px]">
      <Label className="text-[10px]">{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="h-8 text-xs" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All</SelectItem>
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {labelFor ? labelFor(option) : option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

function PreviewCount({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-md border px-2 py-1.5">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="text-base font-semibold">{value}</div>
    </div>
  )
}
