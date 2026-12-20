import type { ServerUpdateSummaryDTO } from '@monitoring/protocol'
import { formatBytes } from '@monitoring/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { RackyBrand } from '@/components/branding/racky-brand'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { api, queryKeys } from '@/lib/api'
import { MaintenanceProgress, useMaintenanceProgress } from './maintenance-progress'

interface Plan {
  from: string
  target: string
  digest: string
  migration: string
  planId?: string
  releaseId?: string
  channel?: string
  expiresAt?: number
  checks?: string[]
  downloadSize?: number
}
interface Entry {
  id: string
  stage: string
  target: string
  previous: string
  at: number
  updated: number
  actor: string
}
interface Status {
  mode: string
  plan?: Plan
  history: Entry[]
  blocker?: string
  coordinator?: {
    configured: boolean
    mode: string
    dashboardApproved?: boolean
    catalogConfigured?: boolean
    allowDatabaseMigrations?: boolean
  }
}
const url = '/software-updates/server'
export const pendingKey = 'rackonte-server-request'
const terminal = ['completed', 'failed', 'recovered', 'cancelled', 'intervention']
const checkLabels: Record<string, string> = {
  'trusted-release-metadata': 'Trusted signed release metadata verified',
  'compatible-architecture': 'Compatible host architecture',
  'compatible-database-schema': 'Compatible database schema',
  'sufficient-disk-space': 'Sufficient coordinator and installation storage',
  'no-conflicting-operations': 'No conflicting provisioning jobs or rollouts',
  'coordinator-available': 'Independent update coordinator available',
}

export function ServerControl({ server }: { server: ServerUpdateSummaryDTO }) {
  const [review, setReview] = useState<Plan>()
  const [time, setTime] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const status = useQuery({
    queryKey: queryKeys.softwareUpdates.server,
    queryFn: () => api.get<Status>(url),
    refetchInterval: (q) =>
      q.state.error
        ? Math.min(30000, 2000 * 2 ** Math.min(q.state.errorUpdateCount, 4))
        : q.state.data?.history.some((e) => !terminal.includes(e.stage))
          ? 3000
          : 30000,
  })
  const data = status.data
  const latest = data?.history[0]
  const active = latest && !terminal.includes(latest.stage)
  const maintenance = useMaintenanceProgress(Boolean(status.error || active))
  const prepare = useMutation({
    mutationFn: () =>
      api.post<{ plan: Plan }>(`${url}/prepare`, {
        version: server.availableVersion,
        releaseId: server.availableReleaseId ?? undefined,
      }),
    onSuccess: () => void status.refetch(),
  })
  const submit = useMutation({
    mutationFn: async (mode: 'cancel' | 'now' | 'schedule') => {
      const cancel = mode === 'cancel'
      const id = cancel ? latest!.id : crypto.randomUUID()
      const at = cancel ? latest!.at : mode === 'schedule' ? new Date(time).getTime() : Date.now()
      if (!cancel) sessionStorage.setItem(pendingKey, id)
      const selected = review ?? data?.plan
      if (!cancel && !selected) throw new Error('No prepared installation plan is available')
      return api.post(url, {
        id,
        action: cancel ? 'cancel' : 'install',
        confirmed: true,
        target: cancel ? latest!.target : selected!.target,
        digest: cancel ? '0'.repeat(64) : selected!.digest,
        at,
      })
    },
    onSuccess: () => {
      setTime('')
      setReview(undefined)
      void status.refetch()
    },
  })
  useEffect(() => {
    if (
      latest &&
      terminal.includes(latest.stage) &&
      sessionStorage.getItem(pendingKey) === latest.id
    ) {
      sessionStorage.removeItem(pendingKey)
      if (latest.stage === 'completed') location.reload()
    }
  }, [latest])
  useEffect(() => {
    if (!status.error && !active) return
    const started = Date.now()
    setElapsed(0)
    const timer = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [status.error, active])
  const plan = data?.plan
  const migrationChanged = Boolean(plan && plan.migration !== server.databaseMigration)
  const verified =
    plan &&
    plan.from === server.installedVersion &&
    plan.target === server.availableVersion &&
    server.availableRelease?.artifacts.some((a) => a.checksum === plan.digest)
  const activeStage = latest && !terminal.includes(latest.stage)
  const dashboardPolicy = Boolean(data?.coordinator?.dashboardApproved)
  const canPrepare =
    dashboardPolicy &&
    !plan &&
    !active &&
    !status.error &&
    server.state === 'update_available' &&
    Boolean(server.availableVersion)
  const coordinatorStatus = status.error
    ? 'degraded'
    : latest?.stage === 'intervention' || latest?.stage === 'failed'
      ? 'degraded'
      : activeStage
        ? 'updating'
        : 'idle'
  const coordinatorReaction =
    latest?.stage === 'completed'
      ? 'success'
      : latest?.stage === 'failed'
        ? 'failure'
        : latest?.stage === 'recovered'
          ? 'recovery'
          : null
  const stageMessage: Record<string, string> = {
    scheduled: 'Updates are scheduled. The server remains available until the approved window.',
    preparing: 'Preparing installation: verifying release metadata and staging files.',
    backup: 'Stopping writers and creating a verified SQLite backup.',
    activating: 'Atomically activating the verified release.',
    checking: 'Server restarting. Verifying health, readiness, running version and database.',
    recovering: 'Verification failed — attempting compatible rollback to the previous release.',
    completed: 'Update completed and all health checks passed.',
    failed: 'Update failed before activation. The previous release remains installed.',
    recovered:
      'Update failed and the previous release was recovered. This was not a successful update.',
    cancelled: 'Scheduled update cancelled.',
    intervention:
      'Manual intervention required. Preserve the database backup and review diagnostics.',
  }
  return (
    <Card className="mb-3">
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle>Native update coordinator · {data?.mode ?? 'Checking'}</CardTitle>
        <RackyBrand
          size={54}
          status={coordinatorStatus}
          reaction={coordinatorReaction}
          reactionKey={latest ? `${latest.id}:${latest.stage}` : undefined}
          label={
            activeStage
              ? 'Racky is coordinating the server update'
              : latest?.stage === 'completed'
                ? 'Racky reports the server update completed'
                : latest?.stage === 'failed' || latest?.stage === 'intervention'
                  ? 'Racky reports an update problem'
                  : latest?.stage === 'recovered'
                    ? 'Racky reports a recovered update'
                    : 'Racky coordinator assistant'
          }
        />
      </CardHeader>
      <CardContent className="space-y-3 text-xs" aria-live="polite">
        {status.error ? (
          <div className="space-y-2">
            {maintenance.data ? (
              <MaintenanceProgress progress={maintenance.data} elapsed={elapsed} />
            ) : null}
            <p role="status">
              Server restarting or reconnecting — elapsed {elapsed}s. Rackonte will reconnect with
              bounded retries. If this continues, inspect the coordinator journal and service
              status; the verified backup is preserved.
            </p>
          </div>
        ) : null}
        {active && latest && !status.error ? (
          <MaintenanceProgress
            progress={{
              active: true,
              stage: latest.stage,
              previous: latest.previous,
              target: latest.target,
              at: latest.at,
              updatedAt: latest.updated,
              serverTime: Date.now(),
            }}
            elapsed={elapsed}
          />
        ) : null}
        {prepare.error ? (
          <p role="alert" className="text-destructive">
            {prepare.error instanceof Error ? prepare.error.message : 'Release preparation failed'}
          </p>
        ) : null}
        {submit.error ? (
          <p role="alert" className="text-destructive">
            {submit.error instanceof Error ? submit.error.message : 'Update request failed'}
          </p>
        ) : null}
        {data?.mode === 'manual' ? (
          <p>
            Manual installation. No coordinator policy is enabled. Manual per-release approval and
            the documented upgrade guide remain supported.
          </p>
        ) : null}
        {data?.mode === 'unreachable' ? (
          <p>Coordinator unreachable. Check the rackonte-updater service and socket permissions.</p>
        ) : null}
        {dashboardPolicy && data?.coordinator?.catalogConfigured === false ? (
          <p>
            The coordinator policy is missing a trusted catalog URL or operator catalog file. A
            coordinator administrator must configure it before releases can be prepared.
          </p>
        ) : null}
        {!active && data?.blocker && !canPrepare ? <p>{data.blocker}</p> : null}
        {latest?.stage ? (
          <p
            className={
              latest.stage === 'failed' || latest.stage === 'intervention'
                ? 'text-destructive'
                : undefined
            }
          >
            {stageMessage[latest.stage] ?? latest.stage}
            {active ? ` · ${elapsed}s` : ''}
          </p>
        ) : null}
        {latest?.stage === 'intervention' ? (
          <p>
            Operator intervention required. Preserve the current database and backup. Check
            migrations before restarting any release. The coordinator will not start an older
            application against an incompatible schema.
          </p>
        ) : null}
        {active && latest?.stage === 'scheduled' ? (
          <Button size="sm" disabled={submit.isPending} onClick={() => submit.mutate('cancel')}>
            Cancel scheduled update
          </Button>
        ) : null}
        {canPrepare ? (
          <div className="space-y-2">
            <p>
              Coordinator-managed staging is enabled by operator policy. The coordinator will
              independently verify the signed catalog, download and validate the exact archive, and
              produce an expiring installation plan. Nothing is installed yet.
            </p>
            <Button size="sm" disabled={prepare.isPending} onClick={() => prepare.mutate()}>
              {prepare.isPending ? 'Preparing trusted release…' : 'Prepare trusted release'}
            </Button>
          </div>
        ) : null}
        {plan && !verified ? (
          <p>The approved archive must match the installed version and selected catalog release.</p>
        ) : null}
        {!active && latest?.stage !== 'intervention' && verified && !status.error && plan ? (
          review?.digest === plan.digest ? (
            <div className="space-y-3">
              <strong>
                Rackonte Server {plan.from} → {plan.target}
              </strong>
              <p>
                {plan.channel ?? server.installedChannel} release · Linux ·
                {plan.downloadSize
                  ? ` download size ${formatBytes(plan.downloadSize)}`
                  : ' verified native archive'}
                {plan.expiresAt
                  ? ` · plan expires ${new Date(plan.expiresAt).toLocaleString()}`
                  : ''}
              </p>
              <div>
                <div className="mb-1 font-medium">Compatibility checks</div>
                <ul className="space-y-1">
                  {(plan.checks?.length
                    ? plan.checks.map((check) => checkLabels[check] ?? check)
                    : ['Trusted signed archive digest verified']
                  ).map((label) => (
                    <li key={label}>✓ {label}</li>
                  ))}
                </ul>
              </div>
              <p>
                Signed Linux archive verified. A verified database backup will be created before
                installation.{' '}
                {migrationChanged ? (
                  <>
                    Database migration <span className="font-mono">{plan.migration}</span> will run
                    automatically when the new release starts. If verification fails after the
                    migration commits, automatic rollback is unavailable and the verified backup
                    must be restored manually with the previous release.
                  </>
                ) : (
                  <>
                    Migration <span className="font-mono">{plan.migration}</span> must remain
                    unchanged.
                    {dashboardPolicy || plan.planId
                      ? ' Automatic activation is limited to compatible unchanged-schema upgrades.'
                      : ''}
                  </>
                )}
              </p>
              {plan.releaseId ? (
                <p className="break-all font-mono text-[10px]">Release {plan.releaseId}</p>
              ) : null}
              <p className="break-all font-mono text-[10px]">SHA-256 {plan.digest}</p>
              <p>
                The server will restart briefly. Existing configuration, secrets and SQLite data are
                preserved. If verification fails after activation, the coordinator attempts one
                compatible rollback and preserves the pre-upgrade backup. Recovery is reported
                separately from success.
              </p>
              <label htmlFor="server-start" className="block">
                Optional start time · {Intl.DateTimeFormat().resolvedOptions().timeZone} · 15 minute
                window
                <Input
                  id="server-start"
                  type="datetime-local"
                  value={time}
                  onChange={(e) => setTime(e.target.value)}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={submit.isPending || Boolean(time)}
                  onClick={() => submit.mutate('now')}
                >
                  Confirm update now
                </Button>
                <Button
                  disabled={submit.isPending || !time || new Date(time).getTime() <= Date.now()}
                  onClick={() => submit.mutate('schedule')}
                >
                  Confirm schedule
                </Button>
                <Button variant="outline" onClick={() => setReview(undefined)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <Button onClick={() => setReview(plan)}>Review approved update</Button>
          )
        ) : null}
        {data?.history.map((e) => (
          <div key={e.id} className="border-t pt-2 break-all">
            <strong>
              {e.previous} → {e.target} · {e.stage}
            </strong>{' '}
            · {new Date(e.at).toLocaleString()}
            <p className="text-muted-foreground">
              Requested by {e.actor} · Updated {new Date(e.updated).toLocaleString()} · {e.id}
            </p>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
