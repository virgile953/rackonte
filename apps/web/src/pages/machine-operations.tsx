import type { MachineActionDTO, MachineDetail, ProvisioningJobDTO } from '@monitoring/protocol'
import { formatDate, formatRelativeTime } from '@monitoring/shared'
import { useMutation } from '@tanstack/react-query'
import { AlertTriangleIcon, PlayIcon, TerminalIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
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
import { api } from '@/lib/api'
import { packageUpdatesSupportNote, resolvePlatform } from '@/lib/platform'
import {
  remoteOperationsDisabledReason,
  systemRemoteOperationsAllowed,
  useSystemMode,
} from '@/lib/system-mode'
import { cn } from '@/lib/utils'

function riskVariant(risk: string): 'secondary' | 'warning' | 'destructive' | 'outline' {
  if (risk === 'high') return 'destructive'
  if (risk === 'disruptive') return 'warning'
  if (risk === 'low') return 'secondary'
  return 'outline'
}

function jobTone(status: string): string {
  if (status === 'completed') return 'text-emerald-600 dark:text-emerald-400'
  if (status === 'failed' || status === 'cancelled') return 'text-destructive'
  if (status === 'running') return 'text-sky-600 dark:text-sky-400'
  return 'text-muted-foreground'
}

export function OperationsPanel({
  machine,
  isAdmin,
  onChanged,
}: {
  machine: MachineDetail
  isAdmin: boolean
  onChanged: () => void
}) {
  const [action, setAction] = useState<MachineActionDTO | null>(null)
  const [target, setTarget] = useState('')
  const [confirm, setConfirm] = useState('')
  const platform = resolvePlatform(machine)
  const systemMode = useSystemMode()
  const remoteOperationsAllowed = systemRemoteOperationsAllowed(systemMode.data)
  const remoteOperationsBlockedReason = remoteOperationsAllowed
    ? null
    : remoteOperationsDisabledReason(systemMode.data)
  // Linux-only SSH, package and systemd controls are not presented for Windows.
  // Wake-on-LAN is executed by an approved Linux relay, so it remains visible
  // when the server has authorized a relay for this target. Capability and
  // server authorization still govern every remaining action.
  const visibleActions = machine.actions.filter((item) => {
    if (platform === 'windows') {
      if (item.executor === 'ssh' && item.id !== 'wol.wake') return false
      if (item.group === 'package') return false
      if (item.id === 'agent.refresh_updates') return false
    }
    return true
  })
  const groups = [...new Set(visibleActions.map((item) => item.group))]

  const mutation = useMutation({
    mutationFn: () => {
      if (!action) throw new Error('No action selected')
      if (!remoteOperationsAllowed) {
        throw new Error(
          remoteOperationsBlockedReason ??
            'Remote operations are disabled by the server configuration.',
        )
      }
      const params: Record<string, unknown> = {}
      if (action.group === 'service') params.name = target
      if (action.group === 'container') params.containerId = target
      if (action.group === 'backup') params.backupId = target
      return api.post<ProvisioningJobDTO>(`/machines/${machine.id}/actions`, {
        actionId: action.id,
        params,
        confirm: confirm || null,
        idempotencyKey: crypto.randomUUID(),
      })
    },
    onSuccess: (job) => {
      toast.success(`${job.actionName ?? action?.name ?? 'Operation'} queued`)
      setAction(null)
      setConfirm('')
      onChanged()
    },
    onError: (error) => toast.error(error.message),
  })

  function open(item: MachineActionDTO) {
    setAction(item)
    setConfirm(item.confirmation === 'confirm' ? 'confirm' : '')
    const first =
      item.group === 'service'
        ? machine.services[0]?.name
        : item.group === 'container'
          ? machine.containers[0]?.id
          : item.group === 'backup'
            ? machine.authorizations.find((auth) => auth.kind === 'backup' && auth.enabled)?.id
            : ''
    setTarget(first ?? '')
  }

  function requiresTarget(item: MachineActionDTO) {
    return item.group === 'service' || item.group === 'container' || item.group === 'backup'
  }

  const targetOptions =
    action?.group === 'service'
      ? machine.services.map((service) => ({ value: service.name, label: service.name }))
      : action?.group === 'container'
        ? machine.containers.map((container) => ({
            value: container.id,
            label: `${container.name} · ${container.id.slice(0, 12)}`,
          }))
        : action?.group === 'backup'
          ? machine.authorizations
              .filter((auth) => auth.kind === 'backup' && auth.enabled)
              .map((auth) => ({ value: auth.id, label: auth.target }))
          : []

  return (
    <div className="grid gap-2 xl:grid-cols-2">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-xs">Controlled actions</CardTitle>
          <CardDescription>
            Actions run only through approved remote management or the authenticated agent.
            Destructive actions suppress availability alerts for the operation window.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 p-3 pt-0">
          {!isAdmin ? (
            <p className="text-xs text-muted-foreground">Administrator access is required.</p>
          ) : null}
          {!remoteOperationsAllowed ? (
            <p
              role="status"
              className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[11px]"
            >
              {remoteOperationsBlockedReason ??
                'Remote operations are disabled by the server configuration.'}{' '}
              Controlled actions cannot run until server remote operations are enabled.
            </p>
          ) : null}
          {platform === 'windows' ? (
            <p className="rounded-md border bg-muted/20 p-2 text-[11px] text-muted-foreground">
              SSH management, OS package updates, systemd and container actions are not available
              for Windows machines. Only authenticated agent actions and approved Wake-on-LAN relays
              are shown.
              {!machine.management.enabled
                ? remoteOperationsAllowed
                  ? ' Agent command actions are disabled while per-machine remote management is off; enable it in the Agent tab.'
                  : ' Per-machine remote management controls are unavailable until server remote operations are enabled.'
                : ''}{' '}
              {packageUpdatesSupportNote(platform)}
            </p>
          ) : null}
          {groups.map((group) => (
            <div key={group}>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                {group}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {visibleActions
                  .filter((item) => item.group === group)
                  .map((item) => (
                    <Button
                      key={item.id}
                      size="sm"
                      variant={item.risk === 'high' ? 'destructive' : 'outline'}
                      disabled={!isAdmin || !item.available || !remoteOperationsAllowed}
                      title={
                        !remoteOperationsAllowed
                          ? (remoteOperationsBlockedReason ?? item.reason ?? item.description)
                          : (item.reason ?? item.description)
                      }
                      onClick={() => open(item)}
                    >
                      <PlayIcon /> {item.name}
                    </Button>
                  ))}
              </div>
            </div>
          ))}
          {!visibleActions.length ? (
            <p className="text-xs text-muted-foreground">No actions are available.</p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-xs">Recent operations</CardTitle>
          <CardDescription>Persistent jobs for this machine, newest first.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 p-3 pt-0">
          {machine.recentOperations.map((job) => (
            <details key={job.id} className="rounded-md border border-border/60 px-2 py-1.5">
              <summary className="flex cursor-pointer list-none items-center gap-2 text-[11px]">
                <TerminalIcon className="size-3 text-muted-foreground" />
                <span className="font-medium">{job.actionName ?? job.action ?? job.type}</span>
                <span className={cn('ml-auto text-[10px] uppercase', jobTone(job.status))}>
                  {job.status}
                </span>
                <span className="text-[10px] text-muted-foreground">
                  {formatRelativeTime(job.createdAt)}
                </span>
              </summary>
              <div className="mt-1 space-y-1 border-t border-border/50 pt-1 text-[10px]">
                <div className="font-mono text-muted-foreground">{job.id}</div>
                {job.deferredUntil ? (
                  <div>Deferred until {formatDate(job.deferredUntil)}</div>
                ) : null}
                {job.error ? <div className="text-destructive">{job.error}</div> : null}
                {job.steps.map((step) => (
                  <div key={step.key} className="flex gap-2">
                    <span className={cn('w-16 shrink-0 uppercase', jobTone(step.status))}>
                      {step.status}
                    </span>
                    <span className="text-muted-foreground">{step.label}</span>
                    <span className="ml-auto text-muted-foreground">{step.detail}</span>
                  </div>
                ))}
              </div>
            </details>
          ))}
          {!machine.recentOperations.length ? (
            <p className="text-xs text-muted-foreground">No operations have run yet.</p>
          ) : null}
        </CardContent>
      </Card>

      <Dialog open={action !== null} onOpenChange={(open) => !open && setAction(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {action?.name}
              {action ? <Badge variant={riskVariant(action.risk)}>{action.risk}</Badge> : null}
            </DialogTitle>
            <DialogDescription>{action?.description}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {action && requiresTarget(action) ? (
              <div className="space-y-1">
                <Label>Target</Label>
                <Select value={target} onValueChange={setTarget}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Select an allowlisted target" />
                  </SelectTrigger>
                  <SelectContent>
                    {targetOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!targetOptions.length ? (
                  <p className="text-[10px] text-muted-foreground">
                    {platform === 'windows'
                      ? 'Add an authorization in the Agent tab first.'
                      : 'Add an authorization in the Agent & SSH tab first.'}
                  </p>
                ) : null}
              </div>
            ) : null}
            {action?.confirmation === 'typed' ? (
              <div className="space-y-1">
                <Label htmlFor="confirm-action">
                  Type <code>{action.id}</code> to confirm
                </Label>
                <Input
                  id="confirm-action"
                  value={confirm}
                  onChange={(event) => setConfirm(event.target.value)}
                  autoComplete="off"
                />
              </div>
            ) : null}
            {action?.confirmation === 'confirm' ? (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[11px]">
                <AlertTriangleIcon className="mt-0.5 size-3.5 text-amber-500" />
                This action can interrupt workloads. It will be recorded in the audit log.
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAction(null)}>
              Cancel
            </Button>
            <Button
              variant={action?.risk === 'high' ? 'destructive' : 'default'}
              disabled={
                mutation.isPending ||
                (!!action && requiresTarget(action) && !target) ||
                (action?.confirmation === 'typed' && confirm !== action.id) ||
                (action?.confirmation === 'confirm' && confirm !== 'confirm')
              }
              onClick={() => {
                if (action?.confirmation === 'confirm') setConfirm('confirm')
                mutation.mutate()
              }}
            >
              {mutation.isPending ? 'Queuing…' : 'Run operation'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
