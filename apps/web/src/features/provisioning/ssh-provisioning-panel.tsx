import type { ProvisioningJobDTO } from '@monitoring/protocol'
import { AVAILABILITY_POLICIES, CATEGORY_LABELS, MACHINE_CATEGORIES } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2Icon, ScanLineIcon, ServerIcon, TerminalIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { HostKeyList } from '@/components/host-key-list'
import { EmptyState, ErrorState, LoadingState } from '@/components/page'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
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
import { api, type HostKey, queryKeys, type ScannedHostKey } from '@/lib/api'
import { HostDiscoveryStatus, useProvisioningOptions } from './host-discovery'
import { JobDetail } from './jobs-panel'
import { ProvisioningKeysPanel } from './keys-panel'

const CUSTOM_PROVISION_HOST = '__custom_provision_host__'

const initialForm = {
  displayName: '',
  host: '',
  port: '22',
  username: '',
  credentialRef: '',
  provider: '',
  category: 'cloud-vps',
  availabilityPolicy: 'always-online',
  tags: '',
  notes: '',
}

export function SshProvisioning() {
  const queryClient = useQueryClient()
  const [form, setForm] = useState(initialForm)
  const [customHost, setCustomHost] = useState(false)
  const [hostKeys, setHostKeys] = useState<HostKey[]>([])
  const [selected, setSelected] = useState<HostKey | null>(null)
  const [dialog, setDialog] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const { options, refresh: refreshHosts } = useProvisioningOptions()
  const configuredHosts = options.data?.hosts ?? []
  const hostOptions =
    form.host && !configuredHosts.some((item) => item.value === form.host)
      ? [
          {
            value: form.host,
            label: `${form.host} (current value, not in allowlist)`,
            kind: 'hostname' as const,
          },
          ...configuredHosts,
        ]
      : configuredHosts
  const credentials = options.data?.credentials ?? []
  const credentialOptions =
    form.credentialRef && !credentials.includes(form.credentialRef)
      ? [form.credentialRef, ...credentials]
      : credentials
  const existingKeys = useQuery({
    queryKey: queryKeys.hostKeys,
    queryFn: () => api.get<HostKey[]>('/provisioning/host-keys'),
  })

  useEffect(() => {
    if (!form.credentialRef && credentials.length === 1) {
      setForm((current) => ({ ...current, credentialRef: credentials[0] ?? '' }))
    }
  }, [form.credentialRef, credentials])

  const scan = useMutation({
    mutationFn: async () => {
      const host = form.host.trim()
      const port = Number(form.port)
      const keys = await api.post<ScannedHostKey[]>('/provisioning/host-keys/scan', { host, port })
      return { host, port, keys }
    },
    onSuccess: ({ host, port, keys }) => {
      setHostKeys(
        keys.map((key) => ({
          ...key,
          host,
          port,
          status:
            existingKeys.data?.find(
              (item) => item.host === host && item.port === port && item.keyType === key.keyType,
            )?.status ?? 'pending',
          approvedAt: null,
        })),
      )
      setSelected(null)
      queryClient.invalidateQueries({ queryKey: queryKeys.hostKeys })
      toast.success(`${keys.length} host key(s) found — verify the fingerprint before approving.`)
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Host scan failed'),
  })
  const approve = useMutation({
    mutationFn: (key: HostKey) =>
      api.post('/provisioning/host-keys/approve', {
        host: key.host,
        port: key.port,
        keyType: key.keyType,
      }),
    onSuccess: (_, key) => {
      setHostKeys((keys) =>
        keys.map((item) =>
          item.keyType === key.keyType ? { ...item, status: 'approved' as const } : item,
        ),
      )
      setSelected((current) =>
        current?.keyType === key.keyType ? { ...current, status: 'approved' as const } : current,
      )
      queryClient.invalidateQueries({ queryKey: queryKeys.hostKeys })
      toast.success('Host key approved')
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Approval failed'),
  })
  const create = useMutation({
    mutationFn: () =>
      api.post<ProvisioningJobDTO>('/provisioning/jobs', {
        displayName: form.displayName.trim(),
        host: form.host.trim(),
        port: Number(form.port),
        username: form.username.trim(),
        credentialRef: form.credentialRef.trim(),
        hostKeyFingerprint: selected?.fingerprint,
        provider: form.provider.trim() || null,
        category: form.category,
        availabilityPolicy: form.availabilityPolicy,
        tags: form.tags
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean),
        notes: form.notes.trim() || null,
      }),
    onSuccess: (job) => {
      setJobId(job.id)
      setDialog(false)
      queryClient.invalidateQueries({ queryKey: queryKeys.provisioningJobs })
      toast.success('Provisioning job queued')
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Could not queue job'),
  })
  const job = useQuery({
    queryKey: queryKeys.provisioningJob(jobId),
    queryFn: () => api.get<ProvisioningJobDTO>(`/provisioning/jobs/${jobId}`),
    enabled: !!jobId,
    refetchInterval: jobId ? 3000 : false,
  })

  const field = (key: keyof typeof form, value: string) =>
    setForm((current) => ({ ...current, [key]: value }))
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <div className="lg:col-span-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
        <div className="font-medium">SSH provisioning supports Linux machines only</div>
        <p className="mt-1 text-muted-foreground">
          The restricted provisioner installs signed agents over SSH on Ubuntu/Debian Linux hosts
          (amd64 or arm64). Windows machines cannot be provisioned over SSH and fail fast with{' '}
          <code>unsupported_platform</code> / <code>manual_installation_required</code>; use Manual
          enrollment → Windows for the PowerShell installer instead.
        </p>
      </div>
      <div className="lg:col-span-2">
        <ProvisioningKeysPanel />
      </div>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>Provision a machine over SSH</CardTitle>
            <span className="rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
              Linux only
            </span>
          </div>
          <CardDescription>
            Queues a persistent job for the restricted provisioner. The server process never
            performs SSH itself. Ubuntu and Debian amd64/arm64 hosts are supported.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          {!dialog ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2 grid gap-1">
                  <Label>Display name</Label>
                  <Input
                    value={form.displayName}
                    onChange={(event) => field('displayName', event.target.value)}
                    placeholder="ovh-prod-1"
                  />
                </div>
                <div className="grid gap-1">
                  <Label>SSH host</Label>
                  <Select
                    value={customHost ? CUSTOM_PROVISION_HOST : form.host}
                    onValueChange={(value) => {
                      setHostKeys([])
                      setSelected(null)
                      if (value === CUSTOM_PROVISION_HOST) {
                        setCustomHost(true)
                        field('host', '')
                        return
                      }
                      setCustomHost(false)
                      field('host', value)
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select an allowlisted target" />
                    </SelectTrigger>
                    <SelectContent>
                      {hostOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                      <SelectItem value={CUSTOM_PROVISION_HOST}>Other hostname or IP…</SelectItem>
                    </SelectContent>
                  </Select>
                  {customHost ? (
                    <Input
                      value={form.host}
                      onChange={(event) => {
                        field('host', event.target.value)
                        setHostKeys([])
                        setSelected(null)
                      }}
                      placeholder="host.example.com"
                      aria-label="Custom SSH host"
                    />
                  ) : null}
                  {options.data?.wildcards.length ? (
                    <p className="text-[10px] text-muted-foreground">
                      Custom hosts must match an allowed pattern:{' '}
                      <span className="font-mono">{options.data.wildcards.join(', ')}</span>
                    </p>
                  ) : null}
                  {options.data && !hostOptions.length ? (
                    <p className="text-[10px] text-destructive">
                      No SSH targets are available on the server.
                    </p>
                  ) : null}
                  <HostDiscoveryStatus options={options} refresh={refreshHosts} />
                </div>
                <div className="grid gap-1">
                  <Label>Port</Label>
                  <Input
                    value={form.port}
                    onChange={(event) => field('port', event.target.value)}
                  />
                </div>
                <div className="grid gap-1">
                  <Label>Username</Label>
                  <Input
                    value={form.username}
                    onChange={(event) => field('username', event.target.value)}
                    placeholder="deploy"
                  />
                </div>
                <div className="grid gap-1">
                  <Label>Private key file</Label>
                  <Select
                    value={form.credentialRef}
                    onValueChange={(value) => field('credentialRef', value)}
                    disabled={!credentialOptions.length}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="No provisioning keys installed" />
                    </SelectTrigger>
                    <SelectContent>
                      {credentialOptions.map((ref) => (
                        <SelectItem key={ref} value={ref}>
                          {ref}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-[10px] text-muted-foreground">
                    Private key filename, not a key type.
                  </p>
                  {options.data && !credentialOptions.length ? (
                    <p className="text-[10px] text-destructive">
                      No SSH keys available. Generate or upload a deployment key above, or place a
                      key file in the provisioner key directory.
                    </p>
                  ) : null}
                </div>
                <div className="grid gap-1">
                  <Label>Provider</Label>
                  <Input
                    value={form.provider}
                    onChange={(event) => field('provider', event.target.value)}
                    placeholder="OVH"
                  />
                </div>
                <div className="grid gap-1">
                  <Label>Category</Label>
                  <Select value={form.category} onValueChange={(value) => field('category', value)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MACHINE_CATEGORIES.map((value) => (
                        <SelectItem key={value} value={value}>
                          {CATEGORY_LABELS[value]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1">
                  <Label>Availability</Label>
                  <Select
                    value={form.availabilityPolicy}
                    onValueChange={(value) => field('availabilityPolicy', value)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {AVAILABILITY_POLICIES.map((value) => (
                        <SelectItem key={value} value={value}>
                          {value}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1">
                  <Label>Tags</Label>
                  <Input
                    value={form.tags}
                    onChange={(event) => field('tags', event.target.value)}
                    placeholder="prod, ovh"
                  />
                </div>
              </div>
              <Button
                variant="outline"
                disabled={!form.host || !form.credentialRef || scan.isPending}
                onClick={() => scan.mutate()}
              >
                {scan.isPending ? <Loader2Icon className="animate-spin" /> : <ScanLineIcon />} Scan
                host key
              </Button>
              {hostKeys.length ? (
                <HostKeyList
                  keys={hostKeys}
                  selectedKeyType={selected?.keyType}
                  approving={approve.isPending}
                  onApprove={(key) => approve.mutate(key as HostKey)}
                  onSelect={(key) => setSelected(key as HostKey)}
                />
              ) : null}
              {selected ? (
                <div className="rounded-md border border-emerald-500/30 p-2 text-[11px]">
                  Selected approved fingerprint:{' '}
                  <code className="break-all">{selected.fingerprint}</code>
                </div>
              ) : null}
              <Button
                disabled={
                  selected?.status !== 'approved' ||
                  !form.displayName ||
                  !form.username ||
                  !form.credentialRef ||
                  create.isPending
                }
                onClick={() => setDialog(true)}
              >
                <ServerIcon /> Review and queue
              </Button>
            </>
          ) : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Provisioning status</CardTitle>
          <CardDescription>
            Success is reported only after authenticated telemetry arrives.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!jobId ? (
            <EmptyState
              title="No job selected"
              description="Queue a provisioning job to follow its steps here."
              icon={<TerminalIcon className="size-7" />}
            />
          ) : job.isLoading ? (
            <LoadingState />
          ) : job.data ? (
            <JobDetail job={job.data} />
          ) : (
            <ErrorState error={job.error} />
          )}
        </CardContent>
      </Card>
      <Dialog open={dialog} onOpenChange={setDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Queue provisioning job</DialogTitle>
            <DialogDescription>
              This will install a signed Linux agent, systemd unit and enrollment configuration on{' '}
              {form.host} as {form.username}. The job is audited and idempotent. SSH provisioning is
              not available for Windows hosts.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md bg-muted/40 p-3 text-[11px]">
            <div className="font-medium">{form.displayName}</div>
            <div>
              {form.username}@{form.host}:{form.port} · credential {form.credentialRef}
            </div>
            <div className="mt-1 break-all text-muted-foreground">{selected?.fingerprint}</div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(false)}>
              Cancel
            </Button>
            <Button disabled={create.isPending} onClick={() => create.mutate()}>
              {create.isPending ? <Loader2Icon className="animate-spin" /> : null}Queue job
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
