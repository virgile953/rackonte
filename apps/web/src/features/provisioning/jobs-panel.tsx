import type { ProvisioningJobDTO } from '@monitoring/protocol'
import { formatDate } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2Icon, CircleIcon, Loader2Icon, XCircleIcon } from 'lucide-react'
import { RackyBrand } from '@/components/branding/racky-brand'
import { EmptyState, ErrorState } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { api, type HostKey, queryKeys } from '@/lib/api'

export function JobsAndKeys() {
  const queryClient = useQueryClient()
  const jobs = useQuery({
    queryKey: queryKeys.provisioningJobs,
    queryFn: () => api.get<ProvisioningJobDTO[]>('/provisioning/jobs'),
    refetchInterval: 4000,
  })
  const keys = useQuery({
    queryKey: queryKeys.hostKeys,
    queryFn: () => api.get<HostKey[]>('/provisioning/host-keys'),
  })
  const approve = useMutation({
    mutationFn: (key: HostKey) =>
      api.post('/provisioning/host-keys/approve', {
        host: key.host,
        port: key.port,
        keyType: key.keyType,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.hostKeys }),
  })
  const cancel = useMutation({
    mutationFn: (id: string) => api.post(`/provisioning/jobs/${id}/cancel`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.provisioningJobs }),
  })
  const activeJob = jobs.data?.find((job) => ['queued', 'retrying', 'running'].includes(job.status))
  const latestJob = jobs.data?.[0]
  return (
    <div className="space-y-3">
      <Card>
        <CardHeader className="flex-row items-center justify-between gap-2">
          <div>
            <CardTitle>Provisioning jobs</CardTitle>
            <CardDescription>
              Persistent, retryable and auditable. SSH install/update jobs apply to Linux machines
              only and require the separate provisioner process; Windows agents are installed with
              the PowerShell installer or updated in place.
            </CardDescription>
          </div>
          <RackyBrand
            size={44}
            status={activeJob ? 'updating' : 'idle'}
            reaction={
              latestJob?.status === 'completed'
                ? 'success'
                : latestJob?.status === 'failed'
                  ? 'failure'
                  : null
            }
            reactionKey={latestJob ? `${latestJob.id}:${latestJob.status}` : undefined}
            label={
              activeJob ? 'Racky is following a provisioning job' : 'Racky deployment assistant'
            }
          />
        </CardHeader>
        <CardContent>
          {jobs.error ? (
            <ErrorState error={jobs.error} onRetry={() => jobs.refetch()} />
          ) : !jobs.data?.length ? (
            <EmptyState title="No provisioning jobs" />
          ) : (
            <div className="space-y-2">
              {jobs.data.map((job) => (
                <div key={job.id} className="rounded-md border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-medium">
                        {job.type === 'key'
                          ? `SSH key: ${typeof job.params.name === 'string' ? job.params.name : 'operation'}`
                          : (job.machineName ?? job.type)}
                      </span>
                      {job.host ? (
                        <span className="ml-2 font-mono text-[10px] text-muted-foreground">
                          {job.host}:{job.port}
                        </span>
                      ) : job.type === 'key' && job.action ? (
                        <span className="ml-2 font-mono text-[10px] text-muted-foreground">
                          {job.action.replace(/^key\./, '')}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <JobStatus status={job.status} />
                      {!['completed', 'failed', 'cancelled'].includes(job.status) ? (
                        <Button size="sm" variant="ghost" onClick={() => cancel.mutate(job.id)}>
                          Cancel
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-2">
                    <JobSteps job={job} compact />
                  </div>
                  {job.error ? (
                    <p className="mt-2 text-[11px] text-destructive">{job.error}</p>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>SSH host keys (Linux provisioning)</CardTitle>
          <CardDescription>
            Unknown fingerprints never auto-approve. Verify out of band before approving.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!keys.data?.length ? (
            <EmptyState
              title="No host keys scanned"
              description="Scan a host from the SSH provisioning tab."
            />
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-xs">
                <thead className="bg-muted/40 text-left text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">Host</th>
                    <th className="px-3 py-2">Type</th>
                    <th className="px-3 py-2">Fingerprint</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {keys.data.map((key) => (
                    <tr key={`${key.host}:${key.port}:${key.keyType}`} className="border-t">
                      <td className="px-3 py-2 font-mono">
                        {key.host}:{key.port}
                      </td>
                      <td className="px-3 py-2">{key.keyType}</td>
                      <td className="max-w-72 break-all px-3 py-2 font-mono text-[10px] text-muted-foreground">
                        {key.fingerprint}
                      </td>
                      <td className="px-3 py-2">
                        <Badge variant={key.status === 'approved' ? 'success' : 'warning'}>
                          {key.status}
                        </Badge>
                      </td>
                      <td className="px-3 py-2">
                        {key.status === 'pending' ? (
                          <Button size="sm" variant="outline" onClick={() => approve.mutate(key)}>
                            Approve
                          </Button>
                        ) : null}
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

export function JobDetail({ job }: { job: ProvisioningJobDTO }) {
  return (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <div className="text-xs font-medium">
          {job.machineName ?? job.type} · attempt {job.attempt}
        </div>
        <JobStatus status={job.status} />
      </div>
      <JobSteps job={job} />
      {job.error ? (
        <p className="mt-3 rounded bg-destructive/10 p-2 text-[11px] text-destructive">
          {job.error}
        </p>
      ) : null}
      <div className="mt-3 text-[10px] text-muted-foreground">
        Queued {formatDate(job.createdAt)} ·{' '}
        {job.finishedAt ? `finished ${formatDate(job.finishedAt)}` : 'in progress'}
      </div>
    </div>
  )
}

export function JobSteps({ job, compact = false }: { job: ProvisioningJobDTO; compact?: boolean }) {
  return (
    <ol className={compact ? 'flex flex-wrap gap-x-3 gap-y-1' : 'space-y-2'}>
      {job.steps.map((step) => (
        <li key={step.key} className="flex items-start gap-2 text-[11px]">
          {step.status === 'completed' ? (
            <CheckCircle2Icon className="mt-0.5 size-3 text-emerald-500" />
          ) : step.status === 'failed' ? (
            <XCircleIcon className="mt-0.5 size-3 text-destructive" />
          ) : step.status === 'running' ? (
            <Loader2Icon className="mt-0.5 size-3 animate-spin text-amber-500" />
          ) : (
            <CircleIcon className="mt-0.5 size-3 text-muted-foreground/40" />
          )}
          <div>
            <div className={step.status === 'pending' ? 'text-muted-foreground' : ''}>
              {step.label}
            </div>
            {!compact && step.detail ? (
              <div className="text-[10px] text-muted-foreground">{step.detail}</div>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  )
}

export function JobStatus({ status }: { status: string }) {
  const variant =
    status === 'completed'
      ? 'success'
      : status === 'failed'
        ? 'destructive'
        : status === 'running'
          ? 'warning'
          : 'secondary'
  return (
    <Badge variant={variant} className="capitalize">
      {status}
    </Badge>
  )
}
