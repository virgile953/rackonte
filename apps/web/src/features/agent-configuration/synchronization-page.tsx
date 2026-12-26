import type {
  AgentConfigurationOverviewDTO,
  MachineConfigurationSummaryDTO,
} from '@monitoring/protocol'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { RefreshCwIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { EmptyState, ErrorState, LoadingState, PageHeader, StatCard } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { api, queryKeys } from '@/lib/api'
import {
  formatOsWithVersion,
  matchesPlatformFilter,
  PlatformIcon,
  platformLabel,
  resolvePlatform,
} from '@/lib/platform'
import { useSessionQuery } from '@/lib/session'
import { SettingsTabs } from '@/pages/settings/settings-layout'
import { AgentConfigurationNav, ViewerNotice } from './nav'
import { DELIVERY_DESCRIPTIONS, errorMessage, formatTimestamp, StatusBadge } from './shared'

function matches(machine: MachineConfigurationSummaryDTO, filter: string): boolean {
  return (
    filter === 'all' ||
    (filter === 'needs-attention' &&
      [
        'rejected',
        'out-of-sync',
        'pending-reconnect',
        'awaiting-ack',
        'pending',
        'delivering',
      ].includes(machine.deliveryStatus)) ||
    (filter === 'offline' && machine.machineStatus === 'offline') ||
    (filter === 'unsupported' && machine.deliveryStatus === 'unsupported') ||
    machine.deliveryStatus === filter
  )
}

export function SynchronizationPage() {
  const queryClient = useQueryClient()
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [platformFilter, setPlatformFilter] = useState('all')
  const [actionError, setActionError] = useState<string | null>(null)

  const overview = useQuery({
    queryKey: queryKeys.agentConfiguration.overview,
    queryFn: () => api.get<AgentConfigurationOverviewDTO>('/agent-configuration/overview'),
    refetchInterval: 10_000,
  })

  const retry = useMutation({
    mutationFn: ({
      machine,
      renewGeneration,
    }: {
      machine: MachineConfigurationSummaryDTO
      renewGeneration?: boolean
    }) =>
      api.post(`/machines/${machine.machineId}/configuration/retry`, {
        expectedVersion: machine.version,
        renewGeneration: Boolean(renewGeneration),
        reason: 'Dashboard manual retry',
      }),
    onSuccess: (_result, { machine }) => {
      setActionError(null)
      toast.success(`Retry requested for ${machine.machineName}`)
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentConfiguration.all })
    },
    onError: (error) => {
      const message = errorMessage(error)
      setActionError(message)
      toast.error(message)
    },
  })

  const machines = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (overview.data?.machines ?? [])
      .filter((machine) => matches(machine, filter))
      .filter((machine) =>
        matchesPlatformFilter(
          { platform: machine.platform.platform, os: machine.platform.os },
          platformFilter,
        ),
      )
      .filter(
        (machine) =>
          !needle ||
          machine.machineName.toLowerCase().includes(needle) ||
          machine.hostname.toLowerCase().includes(needle) ||
          (machine.platform.os ?? '').toLowerCase().includes(needle) ||
          platformLabel(
            resolvePlatform({ platform: machine.platform.platform, os: machine.platform.os }),
          )
            .toLowerCase()
            .includes(needle) ||
          (machine.profileName ?? '').toLowerCase().includes(needle),
      )
      .sort((left, right) => left.machineName.localeCompare(right.machineName))
  }, [overview.data, search, filter, platformFilter])

  if (overview.isLoading) return <LoadingState />
  if (overview.error) {
    return <ErrorState error={overview.error} onRetry={() => overview.refetch()} />
  }
  if (!overview.data) return null
  const summary = overview.data.summary

  return (
    <div>
      <PageHeader
        title="Agent configuration"
        description="Monitor desired versus applied configuration delivery, investigate failures and retry reconciliation."
        actions={<AgentConfigurationNav active="synchronization" />}
      />
      <SettingsTabs active="agent-configuration" />
      {!isAdmin && <ViewerNotice isAdmin={isAdmin} />}
      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Synchronized"
          value={summary.synchronized}
          detail={`${summary.limited} with limitations`}
        />
        <StatCard
          label="Applying / pending"
          value={summary.pending + summary.applying + summary.offlinePending}
          detail={`${summary.offlinePending} offline pending`}
        />
        <StatCard
          label="Rejected / out of sync"
          value={summary.rejected + summary.outOfSync}
          detail="Requires review"
        />
        <StatCard
          label="Unsupported agents"
          value={summary.unsupported}
          detail="Upgrade recommendation"
        />
      </div>
      {actionError && (
        <div className="mb-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          {actionError}
        </div>
      )}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">Delivery reconciliation</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="h-8 w-48"
              placeholder="Search machines, OS or profiles"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <select
              aria-label="Filter by platform"
              className="h-8 rounded-md border bg-background px-2 text-xs"
              value={platformFilter}
              onChange={(event) => setPlatformFilter(event.target.value)}
            >
              <option value="all">All platforms</option>
              <option value="linux">Linux</option>
              <option value="windows">Windows</option>
            </select>
            <select
              className="h-8 rounded-md border bg-background px-2 text-xs"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            >
              <option value="all">All machines</option>
              <option value="needs-attention">Needs attention</option>
              <option value="offline">Offline</option>
              <option value="synchronized">Synchronized</option>
              <option value="limited">Applied with limitations</option>
              <option value="pending-reconnect">Offline pending</option>
              <option value="awaiting-ack">Applying</option>
              <option value="rejected">Rejected</option>
              <option value="out-of-sync">Out of sync</option>
              <option value="unsupported">Unsupported agent</option>
              <option value="local">Locally configured</option>
            </select>
          </div>
        </CardHeader>
        <CardContent>
          {machines.length === 0 ? (
            <EmptyState
              title="No machines match"
              description="Adjust the search or synchronization filter to see other machines."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-muted-foreground">
                  <tr className="border-b">
                    <th className="py-2 pr-3 font-medium">Machine</th>
                    <th className="py-2 pr-3 font-medium">OS / platform / agent</th>
                    <th className="py-2 pr-3 font-medium">Ownership / profile</th>
                    <th className="py-2 pr-3 font-medium">Desired</th>
                    <th className="py-2 pr-3 font-medium">Applied</th>
                    <th className="py-2 pr-3 font-medium">Delivery</th>
                    <th className="py-2 pr-3 font-medium">Last activity</th>
                    <th className="py-2 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {machines.map((machine) => (
                    <tr key={machine.machineId} className="border-b last:border-0">
                      <td className="py-2 pr-3">
                        <Link
                          to="/machines/$machineId"
                          params={{ machineId: machine.machineId }}
                          className="font-medium hover:underline"
                        >
                          {machine.machineName}
                        </Link>
                        <div className="text-muted-foreground">{machine.hostname}</div>
                      </td>
                      <td className="py-2 pr-3">
                        <div className="flex items-center gap-1.5">
                          <PlatformIcon
                            platform={resolvePlatform({
                              platform: machine.platform.platform,
                              os: machine.platform.os,
                            })}
                            className="size-3.5 shrink-0"
                          />
                          <span>
                            {formatOsWithVersion({
                              platform: machine.platform.platform,
                              os: machine.platform.os,
                              architecture: machine.platform.architecture,
                            })}{' '}
                            · {machine.platform.architecture ?? '—'}
                          </span>
                        </div>
                        <div className="text-muted-foreground">
                          {platformLabel(
                            resolvePlatform({
                              platform: machine.platform.platform,
                              os: machine.platform.os,
                            }),
                          )}{' '}
                          · {machine.agentVersion ?? 'unknown version'}
                          {!machine.supportsManagement && ' · no centralized config capability'}
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        <div className="capitalize">
                          {machine.ownership === 'managed' ? 'Centrally managed' : 'Local'}
                        </div>
                        <div className="text-muted-foreground">
                          {machine.profileName ?? 'No profile'}
                        </div>
                      </td>
                      <td className="py-2 pr-3">r{machine.desiredRevision}</td>
                      <td className="py-2 pr-3">
                        {machine.appliedRevision === null ? '—' : `r${machine.appliedRevision}`}
                        <div className="text-muted-foreground">
                          {machine.appliedAt
                            ? formatTimestamp(machine.appliedAt)
                            : 'Never reported'}
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        <StatusBadge status={machine.deliveryStatus} />
                        <div className="mt-1 max-w-[220px] text-muted-foreground">
                          {DELIVERY_DESCRIPTIONS[machine.deliveryStatus]}
                        </div>
                        {machine.lastFailureCode && (
                          <div className="mt-1 text-destructive">
                            {machine.lastFailureCode}
                            {machine.lastFailureRevision !== null
                              ? ` (r${machine.lastFailureRevision})`
                              : ''}
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <div>
                          Attempt:{' '}
                          {machine.lastAttemptAt ? formatTimestamp(machine.lastAttemptAt) : '—'}
                        </div>
                        <div>
                          Ack: {machine.lastAckAt ? formatTimestamp(machine.lastAckAt) : '—'}
                        </div>
                        {machine.machineStatus === 'offline' && (
                          <Badge variant="secondary" className="mt-1">
                            Agent offline
                          </Badge>
                        )}
                      </td>
                      <td className="py-2">
                        <div className="flex flex-col items-start gap-1">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={
                              !isAdmin ||
                              retry.isPending ||
                              machine.deliveryStatus === 'unsupported' ||
                              machine.ownership === 'local'
                            }
                            onClick={() => retry.mutate({ machine })}
                          >
                            <RefreshCwIcon className="size-3" /> Retry
                          </Button>
                          {machine.deliveryStatus === 'out-of-sync' && isAdmin && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={retry.isPending}
                              onClick={() => retry.mutate({ machine, renewGeneration: true })}
                              title="Issue a fresh configuration generation so the agent accepts the server revision"
                            >
                              New generation
                            </Button>
                          )}
                          {!isAdmin && (
                            <span className="text-muted-foreground">Admin required</span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
