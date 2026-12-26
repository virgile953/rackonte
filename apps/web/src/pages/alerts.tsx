import type { AlertRuleDTO, IncidentDTO, SyntheticMonitorDTO } from '@monitoring/protocol'
import { formatDate, formatDuration, formatRelativeTime } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createRoute, Link } from '@tanstack/react-router'
import { CheckCircle2Icon, PlusIcon, SearchIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/page'
import { IncidentStatusBadge, SeverityBadge } from '@/components/status'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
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
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, type MachineListResponse, queryKeys } from '@/lib/api'
import {
  formatOsWithVersion,
  normalizePlatform,
  PlatformIcon,
  platformLabel,
  resolvePlatform,
} from '@/lib/platform'
import { rootRoute } from '@/routes/root'

const CONTEXT_LABELS: Record<string, string> = {
  status: 'Status at detection',
  lastHeartbeatAt: 'Last heartbeat',
  silenceSeconds: 'Heartbeat silence',
  standardResolutionSeconds: 'Standard resolution window',
  platform: 'Platform',
  architecture: 'Architecture',
  installed: 'Installed agent',
  latest: 'Latest supported agent',
  mount: 'Mount / volume',
  filesystem: 'Filesystem',
  service: 'Service',
  activeState: 'Service state',
}

function contextRows(context: Record<string, unknown> | null): Array<[string, string]> {
  if (!context) return []
  const rows: Array<[string, string]> = []
  for (const [key, value] of Object.entries(context)) {
    if (value === null || value === undefined || value === '') continue
    let rendered: string
    if (key === 'lastHeartbeatAt' && typeof value === 'number') {
      rendered = formatDate(value)
    } else if (
      (key === 'silenceSeconds' || key === 'standardResolutionSeconds') &&
      typeof value === 'number'
    ) {
      rendered = formatDuration(value)
    } else {
      rendered = String(value)
    }
    rows.push([CONTEXT_LABELS[key] ?? key, rendered])
  }
  return rows
}

export const alertsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/alerts',
  component: AlertsPage,
})

function AlertsPage() {
  const [tab, setTab] = useState('incidents')
  return (
    <div>
      <PageHeader
        title="Alerts"
        description="Incidents are deduplicated per condition. Availability rules honor machine policies and maintenance windows."
      />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="incidents">Incidents</TabsTrigger>
          <TabsTrigger value="rules">Rules</TabsTrigger>
          <TabsTrigger value="monitors">Synthetic monitors</TabsTrigger>
        </TabsList>
        <TabsContent value="incidents">
          <Incidents />
        </TabsContent>
        <TabsContent value="rules">
          <Rules />
        </TabsContent>
        <TabsContent value="monitors">
          <Monitors />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function Incidents() {
  const queryClient = useQueryClient()
  const [status, setStatus] = useState('active')
  const [search, setSearch] = useState('')
  const [detail, setDetail] = useState<IncidentDTO | null>(null)
  const query = useQuery({
    queryKey: queryKeys.incidents(status),
    queryFn: () =>
      api.get<IncidentDTO[]>(
        `/incidents?limit=200${status === 'active' ? '' : `&status=${status}`}`,
      ),
    refetchInterval: 15_000,
  })
  const machinesQuery = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/machines'),
  })
  const machineById = new Map(
    (machinesQuery.data?.machines ?? []).map((machine) => [machine.id, machine]),
  )
  const action = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'acknowledge' | 'resolve' }) =>
      api.post<IncidentDTO>(`/incidents/${id}/${action}`),
    onSuccess: (incident) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.incidents() })
      void queryClient.invalidateQueries({ queryKey: queryKeys.overview })
      setDetail(incident)
      toast.success(`Incident ${incident.status}`)
    },
    onError: (error) => toast.error(error.message),
  })
  async function open(incident: IncidentDTO) {
    setDetail(incident)
    try {
      setDetail(await api.get<IncidentDTO>(`/incidents/${incident.id}`))
    } catch {
      /* keep list data */
    }
  }
  const detailContext = detail ? contextRows(detail.context) : []
  if (query.isLoading) return <LoadingState label="Loading incidents" />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  const list = (query.data ?? []).filter((incident) => {
    const machine = incident.machineId ? machineById.get(incident.machineId) : undefined
    return (
      !search ||
      [
        incident.title,
        incident.message,
        incident.machineName,
        machine?.os,
        machine ? platformLabel(resolvePlatform(machine)) : null,
      ].some((value) => value?.toLowerCase().includes(search.toLowerCase()))
    )
  })
  return (
    <div className="mt-3">
      <div className="mb-3 flex flex-wrap gap-2">
        <div className="relative min-w-56 flex-1">
          <SearchIcon className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-8 pl-7 text-xs"
            placeholder="Search incidents"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="h-8 w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="open">Open</SelectItem>
            <SelectItem value="acknowledged">Acknowledged</SelectItem>
            <SelectItem value="resolved">Resolved</SelectItem>
            <SelectItem value="all">All</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <Card>
        <CardContent className="p-0">
          {!list.length ? (
            <EmptyState
              title="No incidents"
              description={
                status === 'active'
                  ? 'No active incidents. Infrastructure is operating within configured thresholds.'
                  : 'No incidents match this filter.'
              }
              icon={<CheckCircle2Icon className="size-7 text-emerald-500" />}
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Severity</TableHead>
                  <TableHead>Incident</TableHead>
                  <TableHead>Machine</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Started</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((incident) => (
                  <TableRow key={incident.id}>
                    <TableCell>
                      <SeverityBadge severity={incident.severity} />
                    </TableCell>
                    <TableCell>
                      <button
                        type="button"
                        className="text-left"
                        onClick={() => void open(incident)}
                      >
                        <div className="font-medium hover:underline">{incident.title}</div>
                        <div className="max-w-md truncate text-[10px] text-muted-foreground">
                          {incident.message}
                        </div>
                      </button>
                    </TableCell>
                    <TableCell>
                      {incident.machineId ? (
                        <div>
                          <div className="flex items-center gap-1.5">
                            {machineById.get(incident.machineId) ? (
                              <PlatformIcon
                                platform={resolvePlatform(machineById.get(incident.machineId)!)}
                                className="size-3.5 text-muted-foreground"
                              />
                            ) : null}
                            <Link
                              to="/machines/$machineId"
                              params={{ machineId: incident.machineId }}
                              className="hover:underline"
                            >
                              {incident.machineName}
                            </Link>
                          </div>
                          {machineById.get(incident.machineId) ? (
                            <div className="text-[10px] text-muted-foreground">
                              {formatOsWithVersion(machineById.get(incident.machineId)!)}
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        '—'
                      )}
                    </TableCell>
                    <TableCell>
                      <IncidentStatusBadge status={incident.status} />
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatRelativeTime(incident.startedAt)}
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-1">
                        {incident.status === 'open' ? (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              action.mutate({ id: incident.id, action: 'acknowledge' })
                            }
                          >
                            Ack
                          </Button>
                        ) : null}
                        {incident.status !== 'resolved' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => action.mutate({ id: incident.id, action: 'resolve' })}
                          >
                            Resolve
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <Dialog
        open={Boolean(detail)}
        onOpenChange={(open) => {
          if (!open) setDetail(null)
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{detail?.title}</DialogTitle>
            <DialogDescription>{detail?.message}</DialogDescription>
          </DialogHeader>
          {detail ? (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <SeverityBadge severity={detail.severity} />
                <IncidentStatusBadge status={detail.status} />
                <Badge variant="outline">{detail.kind}</Badge>
              </div>
              {detailContext.length ? (
                <div className="rounded-md border p-3">
                  <div className="mb-2 text-xs font-medium">Detection details</div>
                  <dl className="grid gap-x-4 gap-y-1 text-[11px] sm:grid-cols-2">
                    {detailContext.map(([label, value]) => (
                      <div key={label} className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">{label}</dt>
                        <dd className="text-right font-mono text-[10px]">
                          {label === 'Platform'
                            ? platformLabel(normalizePlatform(value) ?? 'unknown')
                            : value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  {detail.kind === 'machine-unavailable' ? (
                    <p className="mt-2 text-[10px] text-muted-foreground">
                      Availability incidents resolve automatically when the machine sends heartbeats
                      again. Outages just past the standard resolution window open at warning
                      severity; prolonged outages escalate to critical.
                    </p>
                  ) : null}
                </div>
              ) : null}
              <div className="text-xs text-muted-foreground">
                Started {formatDate(detail.startedAt)} · Condition{' '}
                <code className="font-mono text-[10px]">{detail.conditionKey}</code>
              </div>
              <div className="rounded-md border p-3">
                <div className="mb-2 text-xs font-medium">Timeline</div>
                <div className="space-y-2">
                  {detail.events.map((event) => (
                    <div key={event.id} className="flex gap-2 text-[11px]">
                      <span className="w-32 shrink-0 text-muted-foreground">
                        {formatDate(event.at)}
                      </span>
                      <Badge variant="outline" className="font-mono text-[9px]">
                        {event.type}
                      </Badge>
                      <span>{event.message}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function Rules() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.alertRules,
    queryFn: () => api.get<AlertRuleDTO[]>('/alert-rules'),
    refetchInterval: 60_000,
  })
  const mutation = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<AlertRuleDTO> }) =>
      api.patch<AlertRuleDTO>(`/alert-rules/${id}`, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.alertRules })
      toast.success('Alert rule updated')
    },
    onError: (error) => toast.error(error.message),
  })
  if (query.isLoading) return <LoadingState label="Loading alert rules" />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  return (
    <Card className="mt-3">
      <CardHeader>
        <CardTitle className="text-xs">Evaluation rules</CardTitle>
        <p className="text-[10px] text-muted-foreground">
          Thresholds use percentages for resource rules and days where noted. Sustained duration
          prevents transient spikes from paging.
        </p>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Enabled</TableHead>
              <TableHead>Rule</TableHead>
              <TableHead>Severity</TableHead>
              <TableHead>Threshold</TableHead>
              <TableHead>Duration</TableHead>
              <TableHead>Recovery</TableHead>
              <TableHead>Cooldown</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(query.data ?? []).map((rule) => (
              <TableRow key={rule.id}>
                <TableCell>
                  <Switch
                    checked={rule.enabled}
                    onCheckedChange={(enabled) =>
                      mutation.mutate({ id: rule.id, patch: { enabled } })
                    }
                    aria-label={`Enable ${rule.name}`}
                  />
                </TableCell>
                <TableCell>
                  <div className="font-medium">{rule.name}</div>
                  <div className="font-mono text-[10px] text-muted-foreground">{rule.kind}</div>
                </TableCell>
                <TableCell>
                  <SeverityBadge severity={rule.severity} />
                </TableCell>
                <TableCell>
                  <InlineNumber
                    value={rule.threshold}
                    onSave={(threshold) => mutation.mutate({ id: rule.id, patch: { threshold } })}
                  />
                </TableCell>
                <TableCell>
                  <InlineNumber
                    value={rule.durationSeconds}
                    suffix="s"
                    onSave={(durationSeconds) =>
                      mutation.mutate({
                        id: rule.id,
                        patch: { durationSeconds: durationSeconds ?? 0 },
                      })
                    }
                  />
                </TableCell>
                <TableCell>
                  <InlineNumber
                    value={rule.recoveryThreshold}
                    onSave={(recoveryThreshold) =>
                      mutation.mutate({ id: rule.id, patch: { recoveryThreshold } })
                    }
                  />
                </TableCell>
                <TableCell className="text-muted-foreground">{rule.cooldownSeconds}s</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}

function InlineNumber({
  value,
  suffix,
  onSave,
}: {
  value: number | null
  suffix?: string
  onSave: (value: number | null) => void
}) {
  const [draft, setDraft] = useState(value === null ? '' : String(value))
  return (
    <Input
      className="h-7 w-20 text-xs tabular"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        const parsed = draft.trim() === '' ? null : Number(draft)
        if (parsed !== value && (parsed === null || Number.isFinite(parsed))) onSave(parsed)
      }}
      aria-label={suffix ? `Value in ${suffix}` : 'Value'}
    />
  )
}

function Monitors() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.monitors,
    queryFn: () => api.get<SyntheticMonitorDTO[]>('/monitors'),
    refetchInterval: 30_000,
  })
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [type, setType] = useState<'https' | 'http' | 'tcp' | 'dns' | 'tls'>('https')
  const [target, setTarget] = useState('')
  const [interval, setIntervalSeconds] = useState('60')
  const create = useMutation({
    mutationFn: () =>
      api.post<SyntheticMonitorDTO>('/monitors', {
        name,
        type,
        target,
        intervalSeconds: Number(interval),
        timeoutMs: 10_000,
        authorizedPrivate: true,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.monitors })
      setOpen(false)
      setName('')
      setTarget('')
      toast.success('Monitor created')
    },
    onError: (error) => toast.error(error.message),
  })
  const check = useMutation({
    mutationFn: (id: string) => api.post(`/monitors/${id}/check`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.monitors })
      toast.success('Check completed')
    },
    onError: (error) => toast.error(error.message),
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/monitors/${id}`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.monitors }),
    onError: (error) => toast.error(error.message),
  })
  return (
    <Card className="mt-3">
      <CardHeader className="flex-row items-center justify-between">
        <div>
          <CardTitle className="text-xs">Synthetic monitors</CardTitle>
          <p className="text-[10px] text-muted-foreground">
            Checks run from the monitoring server. Private targets require explicit authorization.
          </p>
        </div>
        <Button size="sm" onClick={() => setOpen(true)}>
          <PlusIcon /> Add monitor
        </Button>
      </CardHeader>
      <CardContent className="p-0">
        {query.isLoading ? (
          <LoadingState />
        ) : !(query.data ?? []).length ? (
          <EmptyState
            title="No synthetic monitors"
            description="Add HTTP, TCP, DNS or certificate checks to monitor services independently of agents."
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Monitor</TableHead>
                <TableHead>Target</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Latency</TableHead>
                <TableHead>Certificate</TableHead>
                <TableHead>Checked</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {(query.data ?? []).map((monitor) => (
                <TableRow key={monitor.id}>
                  <TableCell>
                    <div className="font-medium">{monitor.name}</div>
                    <div className="text-[10px] uppercase text-muted-foreground">
                      {monitor.type} · every {monitor.intervalSeconds}s
                    </div>
                  </TableCell>
                  <TableCell>
                    <code className="text-[10px]">{monitor.target}</code>
                    {monitor.machineId ? (
                      <div className="text-[10px] text-muted-foreground">via agent location</div>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        monitor.status === 'up'
                          ? 'success'
                          : monitor.status === 'down'
                            ? 'destructive'
                            : monitor.status === 'degraded'
                              ? 'warning'
                              : 'outline'
                      }
                    >
                      {monitor.status}
                    </Badge>
                    {monitor.lastError ? (
                      <div className="max-w-56 truncate text-[10px] text-destructive">
                        {monitor.lastError}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    {monitor.lastLatencyMs === null ? '—' : `${monitor.lastLatencyMs} ms`}
                  </TableCell>
                  <TableCell className="text-[10px]">
                    {monitor.tlsExpiresAt ? formatDate(monitor.tlsExpiresAt) : '—'}
                  </TableCell>
                  <TableCell className="text-[10px] text-muted-foreground">
                    {formatRelativeTime(monitor.lastCheckedAt)}
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-1">
                      <Button size="sm" variant="outline" onClick={() => check.mutate(monitor.id)}>
                        Check
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => remove.mutate(monitor.id)}>
                        Delete
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add synthetic monitor</DialogTitle>
            <DialogDescription>
              The target is validated on every redirect and hop. Cloud metadata endpoints are always
              blocked.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Name</Label>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Status page"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label>Type</Label>
                <Select value={type} onValueChange={(value) => setType(value as typeof type)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="https">HTTPS</SelectItem>
                    <SelectItem value="http">HTTP</SelectItem>
                    <SelectItem value="tcp">TCP</SelectItem>
                    <SelectItem value="dns">DNS</SelectItem>
                    <SelectItem value="tls">TLS certificate</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Interval (seconds)</Label>
                <Input
                  type="number"
                  value={interval}
                  onChange={(event) => setIntervalSeconds(event.target.value)}
                  min={10}
                  max={3600}
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label>Target</Label>
              <Input
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                placeholder="https://example.com/health or host:443"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!name || !target || create.isPending} onClick={() => create.mutate()}>
              Create monitor
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}
