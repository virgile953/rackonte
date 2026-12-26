import type { MachineDetail, MachineManagementDTO, MachineSummary } from '@monitoring/protocol'
import { formatRelativeTime } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  KeyRoundIcon,
  LaptopMinimalIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  WifiIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { HostKeyList } from '@/components/host-key-list'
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
import { Switch } from '@/components/ui/switch'
import { HostDiscoveryStatus, useProvisioningOptions } from '@/features/provisioning/host-discovery'
import { api, type MachineListResponse, queryKeys, type ScannedHostKey } from '@/lib/api'
import {
  agentUpdateRequirementNote,
  hasAgentUpdateTransport,
  hasCapability,
  isLinuxPlatform,
  PlatformIcon,
  platformLabel,
  resolvePlatform,
} from '@/lib/platform'
import {
  agentUpdatesDisabledReason,
  remoteOperationsDisabledReason,
  systemAgentUpdatesAllowed,
  systemRemoteOperationsAllowed,
  useSystemMode,
} from '@/lib/system-mode'

const CUSTOM_HOST = '__custom_host__'

export function AgentManagementPanel({
  machine,
  isAdmin,
  onChanged,
}: {
  machine: MachineDetail
  isAdmin: boolean
  onChanged: () => void
}) {
  const releases = machine.availableAgentReleases
  const platform = resolvePlatform(machine)
  const isWindows = platform === 'windows'
  const systemMode = useSystemMode()
  const remoteOperationsAllowed = systemRemoteOperationsAllowed(systemMode.data)
  const agentUpdatesAllowed = systemAgentUpdatesAllowed(systemMode.data)
  const remoteOperationsBlockedReason = remoteOperationsAllowed
    ? null
    : remoteOperationsDisabledReason(systemMode.data)
  const updateTransportReady = isWindows
    ? remoteOperationsAllowed &&
      agentUpdatesAllowed &&
      machine.management.enabled &&
      machine.status === 'online' &&
      hasAgentUpdateTransport(machine.capabilities)
    : remoteOperationsAllowed && machine.management.enabled && machine.management.hostKeyApproved
  const [releaseId, setReleaseId] = useState(
    machine.latestAgentRelease?.id ?? releases[0]?.id ?? '',
  )

  const previousRelease = releases.find((item) => item.version === machine.agentPreviousVersion)
  const update = useMutation({
    mutationFn: (action: 'agent.update' | 'agent.reinstall' | 'agent.rollback') => {
      if (!remoteOperationsAllowed) {
        throw new Error(
          remoteOperationsBlockedReason ??
            'Remote operations are disabled by the server configuration.',
        )
      }
      if (isWindows && !agentUpdatesAllowed) {
        throw new Error(agentUpdatesDisabledReason(systemMode.data))
      }
      return api.post(`/machines/${machine.id}/agent-update`, {
        releaseId: releaseId,
        action,
        force: action === 'agent.reinstall',
        previousReleaseId: previousRelease?.id ?? null,
      })
    },
    onSuccess: () => {
      toast.success(
        isWindows ? 'Signed Windows agent update request queued' : 'Agent update queued',
      )
      onChanged()
    },
    onError: (error) => toast.error(error.message),
  })

  const updateDisabledReason = !isAdmin
    ? 'Administrator access is required'
    : !remoteOperationsAllowed
      ? remoteOperationsBlockedReason
      : isWindows && !agentUpdatesAllowed
        ? agentUpdatesDisabledReason(systemMode.data)
        : !releaseId
          ? 'No compatible release is available for this machine'
          : isWindows
            ? !machine.management.enabled
              ? 'Per-machine remote management is disabled for this agent. Windows agent updates require the signed updater helper (agent_update.v1 and commands) and per-machine remote management; enable it in the Remote management card or use the Windows installer.'
              : machine.status !== 'online'
                ? 'Agent must be online before updating'
                : updateTransportReady
                  ? null
                  : agentUpdateRequirementNote('windows')
            : !machine.management.enabled
              ? 'Enable remote management below before updating'
              : !machine.management.hostKeyApproved
                ? 'Approve the SSH host key below before updating'
                : null
  const updateDisabled = Boolean(updateDisabledReason)
  const reinstallDisabledReason = !isAdmin
    ? 'Administrator access is required'
    : !remoteOperationsAllowed
      ? remoteOperationsBlockedReason
      : isWindows
        ? 'Windows agent reinstall is not supported over agent_update.v1; re-run the signed Windows installer on the host instead.'
        : updateDisabledReason
  const reinstallDisabled = Boolean(reinstallDisabledReason)

  return (
    <div className="grid gap-2 xl:grid-cols-2">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-1.5 text-xs">
            <PlatformIcon platform={platform} className="size-3.5" /> Agent lifecycle ·{' '}
            {platformLabel(platform)}
          </CardTitle>
          <CardDescription>
            {isWindows
              ? 'Signed Windows updates are verified by the agent and updater helper, then require a new authenticated session and fresh telemetry.'
              : 'Updates verify checksum, architecture and protocol, then require a new authenticated session and fresh telemetry. Failure attempts rollback to the retained binary.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 p-3 pt-0 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <div className="text-[10px] uppercase text-muted-foreground">Installed</div>
              <div className="font-mono">{machine.agentVersion ?? 'unknown'}</div>
            </div>
            <div>
              <div className="text-[10px] uppercase text-muted-foreground">Previous</div>
              <div className="font-mono">{machine.agentPreviousVersion ?? 'none retained'}</div>
            </div>
          </div>
          <div className="space-y-1">
            <Label>Compatible release</Label>
            <Select value={releaseId} onValueChange={setReleaseId}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder="No releases published" />
              </SelectTrigger>
              <SelectContent>
                {releases.map((release) => (
                  <SelectItem key={release.id} value={release.id}>
                    {release.version} ·{' '}
                    {platformLabel(resolvePlatform({ platform: release.platform }))} {release.arch}{' '}
                    · protocol {release.protocolVersion}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button
              size="sm"
              disabled={updateDisabled}
              title={updateDisabledReason ?? undefined}
              onClick={() => update.mutate('agent.update')}
            >
              <RefreshCwIcon /> Update
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={reinstallDisabled}
              title={reinstallDisabledReason ?? undefined}
              onClick={() => update.mutate('agent.reinstall')}
            >
              Reinstall
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={updateDisabled || !previousRelease?.id}
              title={
                updateDisabledReason ??
                (!previousRelease?.id ? 'No verified previous release is retained' : undefined)
              }
              onClick={() => update.mutate('agent.rollback')}
            >
              Roll back
            </Button>
          </div>
          {isWindows && updateTransportReady ? (
            <p className="text-[10px] text-muted-foreground">
              The agent reports <code>agent_update.v1</code> and <code>commands</code>, and
              per-machine remote management is enabled. Updates are delivered through the
              authenticated agent connection and updater helper; SSH host-key approval is not used.
              Roll back using a retained verified previous Windows release.
            </p>
          ) : null}
          {isWindows && !updateTransportReady ? (
            <p className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[10px]">
              {updateDisabledReason ? `${updateDisabledReason} ` : ''}
              Reinstall or update using Agent deployments → Manual enrollment → Windows when remote
              updates are unavailable. Reinstall is not supported over agent_update.v1.
            </p>
          ) : null}
          {!isWindows && updateDisabledReason ? (
            <p className="text-[10px] text-muted-foreground">{updateDisabledReason}.</p>
          ) : null}
        </CardContent>
      </Card>

      {isWindows ? (
        <WindowsManagementCard
          machine={machine}
          isAdmin={isAdmin}
          onChanged={onChanged}
          remoteOperationsAllowed={remoteOperationsAllowed}
          blockedReason={remoteOperationsBlockedReason}
        />
      ) : (
        <ManagementForm
          machine={machine}
          isAdmin={isAdmin}
          onChanged={onChanged}
          remoteOperationsAllowed={remoteOperationsAllowed}
          blockedReason={remoteOperationsBlockedReason}
        />
      )}
      {isWindows ? (
        <WindowsAuthorizationsCard machine={machine} />
      ) : (
        <AuthorizationsCard machine={machine} isAdmin={isAdmin} onChanged={onChanged} />
      )}
      <WolCard machine={machine} isAdmin={isAdmin} onChanged={onChanged} />
    </div>
  )
}

function WindowsManagementCard({
  machine,
  isAdmin,
  onChanged,
  remoteOperationsAllowed,
  blockedReason,
}: {
  machine: MachineDetail
  isAdmin: boolean
  onChanged: () => void
  remoteOperationsAllowed: boolean
  blockedReason: string | null
}) {
  const queryClient = useQueryClient()
  const capabilities = machine.capabilities ?? []
  const toggle = useMutation({
    // Only the boolean is sent: SSH fields are rejected for Windows by the API
    // and are never exposed or required in this form.
    mutationFn: (enabled: boolean) => {
      if (!remoteOperationsAllowed) {
        throw new Error(
          blockedReason ?? 'Remote operations are disabled by the server configuration.',
        )
      }
      return api.patch<MachineManagementDTO>(`/machines/${machine.id}/management`, { enabled })
    },
    onSuccess: (_result, enabled) => {
      toast.success(
        enabled
          ? 'Per-machine remote management enabled'
          : 'Per-machine remote management disabled',
      )
      onChanged()
      void queryClient.invalidateQueries({ queryKey: queryKeys.machine(machine.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
      void queryClient.invalidateQueries({ queryKey: queryKeys.overview })
    },
    onError: (error) => toast.error(error.message),
  })
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-xs">Remote management</CardTitle>
        <CardDescription>
          Windows agents connect outbound and authenticate with their machine credential. Enabling
          per-machine remote management lets the server send authenticated agent commands such as
          signed updates, command actions and remote self-uninstall; disabling it blocks those
          server-side actions. SSH remote management and SSH provisioning are Linux-only and are not
          offered for Windows.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 p-3 pt-0 text-xs">
        <div className="flex items-start justify-between gap-3 rounded-md border p-2">
          <div className="min-w-0">
            <Label htmlFor="windows-remote-management" className="text-xs font-medium">
              Enable remote management
            </Label>
            <p className="mt-0.5 text-[10px] text-muted-foreground">
              {!isAdmin
                ? 'Administrator access is required to change remote management.'
                : !remoteOperationsAllowed
                  ? `${blockedReason ?? 'Remote operations are disabled by the server configuration.'} Per-machine remote management cannot be changed until server remote operations are enabled.`
                  : toggle.isPending
                    ? 'Saving remote management state…'
                    : machine.management.enabled
                      ? 'Enabled for this machine. The agent still enforces its local restrictions and advertised capabilities.'
                      : 'Disabled for this machine. Enable it to allow signed Windows updates, command actions and remote uninstall when the agent supports them.'}
            </p>
          </div>
          <Switch
            id="windows-remote-management"
            checked={machine.management.enabled}
            disabled={!isAdmin || !remoteOperationsAllowed || toggle.isPending}
            onCheckedChange={(checked) => {
              if (remoteOperationsAllowed) toggle.mutate(checked)
            }}
            aria-label="Enable remote management"
            title={
              !isAdmin
                ? 'Administrator access is required'
                : !remoteOperationsAllowed
                  ? (blockedReason ?? 'Remote operations are disabled by the server configuration.')
                  : undefined
            }
          />
        </div>
        {!remoteOperationsAllowed ? (
          <p
            role="status"
            className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[10px]"
          >
            {blockedReason ?? 'Remote operations are disabled by the server configuration.'}{' '}
            Per-machine management settings and remote actions are read-only until server remote
            operations are enabled.
          </p>
        ) : null}
        {toggle.isError ? (
          <p
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-[10px] text-destructive"
          >
            {toggle.error.message}
          </p>
        ) : null}
        {!machine.management.enabled ? (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[10px]">
            Per-machine remote management is disabled. Signed Windows updates, command-based actions
            and remote uninstall stay unavailable until an administrator enables it and the agent
            advertises the required capabilities. Local agent restrictions still apply.
          </p>
        ) : null}
        <div className="flex flex-wrap gap-1.5 text-[10px]">
          <Badge variant={machine.management.enabled ? 'success' : 'warning'}>
            remote management {machine.management.enabled ? 'enabled' : 'disabled'}
          </Badge>
          <Badge variant={hasCapability(capabilities, 'commands') ? 'success' : 'outline'}>
            commands {hasCapability(capabilities, 'commands') ? 'advertised' : 'not advertised'}
          </Badge>
          <Badge variant={hasCapability(capabilities, 'agent_update.v1') ? 'success' : 'outline'}>
            agent_update.v1{' '}
            {hasCapability(capabilities, 'agent_update.v1') ? 'advertised' : 'not advertised'}
          </Badge>
          <Badge variant={hasCapability(capabilities, 'self-uninstall') ? 'success' : 'outline'}>
            self-uninstall{' '}
            {hasCapability(capabilities, 'self-uninstall') ? 'advertised' : 'not advertised'}
          </Badge>
        </div>
        <p className="rounded-md border bg-muted/20 p-2 text-[10px] text-muted-foreground">
          Local agent policy always wins: if <code>localRestrictions.disableRemoteManagement</code>{' '}
          is set locally, or the signed updater/uninstall helper is unavailable, this server toggle
          cannot override it. When this toggle is off, the server denies agent-executor command
          actions and remote self-uninstall; signed updates also require{' '}
          <code>agent_update.v1</code> and <code>commands</code>, and remote uninstall requires{' '}
          <code>commands</code> and <code>self-uninstall</code>. Local service control, installer
          upgrades and diagnostics run on the Windows host (for example PowerShell as Administrator
          or <code>monitoring-agent.exe doctor</code>).
        </p>
        <div className="flex flex-wrap gap-1">
          {Object.entries(machine.management.capabilities)
            .slice(0, 12)
            .map(([key, value]) => (
              <span key={key} className="rounded border px-1 py-0.5 font-mono text-[9px]">
                {key}={String(value)}
              </span>
            ))}
        </div>
      </CardContent>
    </Card>
  )
}

function WindowsAuthorizationsCard({ machine }: { machine: MachineDetail }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-xs">Action allowlist</CardTitle>
        <CardDescription>
          Service, container and backup SSH action targets are Linux-only and are not used on
          Windows machines.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-1 p-3 pt-0 text-xs">
        <p className="text-[10px] text-muted-foreground">
          Windows services are reported read-only through the Service Control Manager; arbitrary
          service start/stop, container or backup shell actions are not exposed for this machine.
        </p>
        {machine.authorizations.length ? (
          <div className="flex flex-wrap gap-1">
            {machine.authorizations.map((auth) => (
              <Badge key={auth.id} variant="outline">
                {auth.kind}:{auth.target}
              </Badge>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

function ManagementForm({
  machine,
  isAdmin,
  onChanged,
  remoteOperationsAllowed,
  blockedReason,
}: {
  machine: MachineDetail
  isAdmin: boolean
  onChanged: () => void
  remoteOperationsAllowed: boolean
  blockedReason: string | null
}) {
  const controlsDisabled = !isAdmin || !remoteOperationsAllowed
  const mutationBlocked = () => {
    if (!remoteOperationsAllowed) {
      throw new Error(
        blockedReason ?? 'Remote operations are disabled by the server configuration.',
      )
    }
  }
  const [enabled, setEnabled] = useState(machine.management.enabled)
  const [host, setHost] = useState(machine.management.host ?? '')
  const [customHost, setCustomHost] = useState(false)
  const [port, setPort] = useState(String(machine.management.port))
  const [username, setUsername] = useState(machine.management.username ?? '')
  const [credentialRef, setCredentialRef] = useState(machine.management.credentialRef ?? '')
  const [network, setNetwork] = useState(machine.management.network ?? 'tailscale')
  const [hostKeys, setHostKeys] = useState<ScannedHostKey[]>([])
  const { options, refresh: refreshHosts } = useProvisioningOptions()
  const configuredHosts = options.data?.hosts ?? []
  const hostOptions =
    host && !configuredHosts.some((item) => item.value === host)
      ? [
          {
            value: host,
            label: `${host} (current value, not in allowlist)`,
            kind: 'hostname' as const,
          },
          ...configuredHosts,
        ]
      : configuredHosts
  const credentials = options.data?.credentials ?? []
  const credentialOptions =
    credentialRef && !credentials.includes(credentialRef)
      ? [credentialRef, ...credentials]
      : credentials

  useEffect(() => {
    if (!credentialRef && credentials.length === 1) setCredentialRef(credentials[0] ?? '')
  }, [credentialRef, credentials])
  const save = useMutation({
    mutationFn: () => {
      mutationBlocked()
      return api.patch(`/machines/${machine.id}/management`, {
        enabled,
        host: host || null,
        port: Number(port),
        username: username || null,
        credentialRef: credentialRef || null,
        network,
      })
    },
    onSuccess: () => {
      toast.success('SSH management settings saved')
      onChanged()
    },
    onError: (error) => toast.error(error.message),
  })
  const scan = useMutation({
    mutationFn: () => {
      mutationBlocked()
      return api.post<ScannedHostKey[]>('/provisioning/host-keys/scan', {
        host,
        port: Number(port),
      })
    },
    onSuccess: (rows) => {
      setHostKeys(Array.isArray(rows) ? rows : [])
      toast.success('Host key scanned; compare the fingerprint before approving')
    },
    onError: (error) => toast.error(error.message),
  })
  const approve = useMutation({
    mutationFn: (keyType: string) => {
      mutationBlocked()
      return api.post('/provisioning/host-keys/approve', {
        host: host.trim(),
        port: Number(port),
        keyType,
      })
    },
    onSuccess: (_, keyType) => {
      setHostKeys((current) =>
        current.map((item) =>
          item.keyType === keyType ? { ...item, status: 'approved' as const } : item,
        ),
      )
      toast.success('Host key approved')
      onChanged()
    },
    onError: (error) => toast.error(error.message),
  })

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-xs">SSH management</CardTitle>
        <CardDescription>
          Credentials are referenced by name and never returned. Host keys must be approved before
          actions or updates run.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2 p-3 pt-0 text-xs md:grid-cols-2">
        {!remoteOperationsAllowed ? (
          <p
            role="status"
            className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[10px] md:col-span-2"
          >
            {blockedReason ?? 'Remote operations are disabled by the server configuration.'} SSH
            management settings are read-only until server remote operations are enabled.
          </p>
        ) : null}
        <div className="flex items-center justify-between gap-2 rounded-md border p-2 md:col-span-2">
          <div>
            <div className="font-medium">Enable controlled SSH actions</div>
            <div className="text-[10px] text-muted-foreground">
              The isolated provisioning worker executes only allowlisted commands.
            </div>
          </div>
          <Switch checked={enabled} onCheckedChange={setEnabled} disabled={controlsDisabled} />
        </div>
        <div className="space-y-1">
          <Label>SSH host</Label>
          <Select
            value={customHost ? CUSTOM_HOST : host}
            onValueChange={(value) => {
              setHostKeys([])
              if (value === CUSTOM_HOST) {
                setCustomHost(true)
                setHost('')
                return
              }
              setCustomHost(false)
              setHost(value)
            }}
            disabled={controlsDisabled}
          >
            <SelectTrigger className="w-full">
              <SelectValue placeholder="Select an allowlisted target" />
            </SelectTrigger>
            <SelectContent>
              {hostOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM_HOST}>Other hostname or IP…</SelectItem>
            </SelectContent>
          </Select>
          {customHost ? (
            <Input
              value={host}
              onChange={(event) => {
                setHost(event.target.value)
                setHostKeys([])
              }}
              placeholder="host.example.com"
              aria-label="Custom SSH host"
              disabled={controlsDisabled}
            />
          ) : null}
          {options.data?.wildcards.length ? (
            <p className="text-[10px] text-muted-foreground">
              Custom hosts must match an allowed pattern:{' '}
              <span className="font-mono">{options.data.wildcards.join(', ')}</span>
            </p>
          ) : null}
          {!options.isLoading && !hostOptions.length ? (
            <p className="text-[10px] text-destructive">
              No SSH targets are available. Add them to PROVISIONING_ALLOWED_HOSTS or enable
              PROVISIONING_TAILSCALE_DISCOVERY.
            </p>
          ) : null}
          <HostDiscoveryStatus
            options={options}
            refresh={refreshHosts}
            disabled={controlsDisabled}
          />
        </div>
        <div className="space-y-1">
          <Label>Port</Label>
          <Input
            value={port}
            onChange={(event) => {
              setPort(event.target.value)
              setHostKeys([])
            }}
            disabled={controlsDisabled}
          />
        </div>
        <div className="space-y-1">
          <Label>Username</Label>
          <Input
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            disabled={controlsDisabled}
          />
        </div>
        <div className="space-y-1">
          <Label>Private key file</Label>
          <Select
            value={credentialRef}
            onValueChange={setCredentialRef}
            disabled={controlsDisabled || !credentialOptions.length}
          >
            <SelectTrigger className="w-full">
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
            Filename of the private key in the server's provisioning key directory — not the key
            type.
          </p>
          {!options.isLoading && !credentialOptions.length ? (
            <p className="text-[10px] text-destructive">
              No SSH keys available. Generate or upload one under Deployments → SSH provisioning, or
              place a key file in the provisioner key directory.
            </p>
          ) : null}
        </div>
        <div className="space-y-1">
          <Label>Network path</Label>
          <Select value={network} onValueChange={setNetwork} disabled={controlsDisabled}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {['tailscale', 'lan', 'public', 'custom'].map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex items-end gap-1.5">
          <Button
            size="sm"
            disabled={controlsDisabled || save.isPending}
            title={!remoteOperationsAllowed ? (blockedReason ?? undefined) : undefined}
            onClick={() => save.mutate()}
          >
            Save
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={controlsDisabled || !host || scan.isPending}
            title={!remoteOperationsAllowed ? (blockedReason ?? undefined) : undefined}
            onClick={() => scan.mutate()}
          >
            <KeyRoundIcon /> Scan host key
          </Button>
        </div>
        <div className="space-y-1 md:col-span-2">
          <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
            <Badge variant={machine.management.hostKeyApproved ? 'success' : 'warning'}>
              {machine.management.hostKeyApproved ? 'host key approved' : 'host key unapproved'}
            </Badge>
            <Badge variant="outline">
              passwordless sudo:{' '}
              {machine.management.passwordlessSudo === null
                ? 'unknown'
                : machine.management.passwordlessSudo
                  ? 'yes'
                  : 'no'}
            </Badge>
            {machine.management.lastSuccessAt ? (
              <span className="text-muted-foreground">
                last success {formatRelativeTime(machine.management.lastSuccessAt)}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-1">
            {Object.entries(machine.management.capabilities)
              .slice(0, 12)
              .map(([key, value]) => (
                <span key={key} className="rounded border px-1 py-0.5 font-mono text-[9px]">
                  {key}={String(value)}
                </span>
              ))}
          </div>
        </div>
        {hostKeys.length ? (
          <HostKeyList
            keys={hostKeys}
            approvedFingerprint={machine.management.hostKeyFingerprint}
            approving={approve.isPending}
            onApprove={(key) => approve.mutate(key.keyType)}
          />
        ) : null}
      </CardContent>
    </Card>
  )
}

function AuthorizationsCard({
  machine,
  isAdmin,
  onChanged,
}: {
  machine: MachineDetail
  isAdmin: boolean
  onChanged: () => void
}) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<'service' | 'container' | 'backup'>('service')
  const [target, setTarget] = useState('')
  const add = useMutation({
    mutationFn: () =>
      api.post(`/machines/${machine.id}/authorizations`, { kind, target: target.trim() }),
    onSuccess: () => {
      toast.success('Authorization added')
      setOpen(false)
      setTarget('')
      onChanged()
    },
    onError: (error) => toast.error(error.message),
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/machines/${machine.id}/authorizations/${id}`),
    onSuccess: () => {
      toast.success('Authorization removed')
      onChanged()
    },
    onError: (error) => toast.error(error.message),
  })

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between pb-2">
        <div>
          <CardTitle className="text-xs">Action allowlist</CardTitle>
          <CardDescription>
            Exact service, container or backup targets exposed to actions.
          </CardDescription>
        </div>
        <Button size="sm" variant="outline" disabled={!isAdmin} onClick={() => setOpen(true)}>
          <PlusIcon /> Add
        </Button>
      </CardHeader>
      <CardContent className="space-y-1 p-3 pt-0 text-xs">
        {machine.authorizations.map((auth) => (
          <div key={auth.id} className="flex items-center gap-2 rounded border px-2 py-1">
            <Badge variant="outline">{auth.kind}</Badge>
            <code className="min-w-0 flex-1 truncate text-[10px]">{auth.target}</code>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Remove ${auth.target}`}
              disabled={!isAdmin || remove.isPending}
              onClick={() => remove.mutate(auth.id)}
            >
              <Trash2Icon />
            </Button>
          </div>
        ))}
        {!machine.authorizations.length ? (
          <p className="text-[10px] text-muted-foreground">
            No targets authorized. Service, container and backup actions stay unavailable.
          </p>
        ) : null}
      </CardContent>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add action target</DialogTitle>
            <DialogDescription>
              The target must match exactly. Backups must reference an existing systemd service or
              timer, normally a root-owned oneshot unit.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <div className="space-y-1">
              <Label>Kind</Label>
              <Select value={kind} onValueChange={(value) => setKind(value as typeof kind)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="service">Systemd service</SelectItem>
                  <SelectItem value="container">Docker container</SelectItem>
                  <SelectItem value="backup">Backup unit</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Exact target</Label>
              <Input
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                placeholder={
                  kind === 'service'
                    ? 'jellyfin.service'
                    : kind === 'container'
                      ? '12-hex-character container id'
                      : 'monitoring-backup.service'
                }
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!target.trim() || add.isPending} onClick={() => add.mutate()}>
              Add target
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

function WolCard({
  machine,
  isAdmin,
  onChanged,
}: {
  machine: MachineDetail
  isAdmin: boolean
  onChanged: () => void
}) {
  const machinesQuery = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/machines'),
  })
  const [mac, setMac] = useState(machine.wol?.macAddress ?? '')
  const [broadcast, setBroadcast] = useState(machine.wol?.broadcastAddress ?? '')
  const [network, setNetwork] = useState(machine.wol?.network ?? 'lan')
  const [relay, setRelay] = useState(machine.wol?.relayMachineId ?? 'none')
  const [enabled, setEnabled] = useState(machine.wol?.enabled ?? false)
  const save = useMutation({
    mutationFn: () =>
      api.put(`/machines/${machine.id}/wol`, {
        macAddress: mac,
        broadcastAddress: broadcast,
        network,
        relayMachineId: relay === 'none' ? null : relay,
        verifyTimeoutSeconds: machine.wol?.verifyTimeoutSeconds ?? 120,
        enabled,
      }),
    onSuccess: () => {
      toast.success('Wake-on-LAN target saved')
      onChanged()
    },
    onError: (error) => toast.error(error.message),
  })
  const remove = useMutation({
    mutationFn: () => api.delete(`/machines/${machine.id}/wol`),
    onSuccess: () => {
      toast.success('Wake-on-LAN target removed')
      onChanged()
    },
    onError: (error) => toast.error(error.message),
  })
  // Wake relays execute the SSH magic-packet command on the relay host, so only
  // Linux machines with approved SSH management can act as relays.
  const relays = (machinesQuery.data?.machines ?? []).filter(
    (item: MachineSummary) => item.id !== machine.id && isLinuxPlatform(item),
  )

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-1 text-xs">
          <WifiIcon className="size-3.5" /> Wake-on-LAN
        </CardTitle>
        <CardDescription>
          A wake command is sent by an approved Linux SSH relay over the target network, then
          verified by a new agent heartbeat. Windows agents cannot be selected as relays.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2 p-3 pt-0 text-xs md:grid-cols-2">
        <div className="space-y-1">
          <Label>MAC address</Label>
          <Input
            value={mac}
            onChange={(event) => setMac(event.target.value)}
            placeholder="aa:bb:cc:dd:ee:ff"
          />
        </div>
        <div className="space-y-1">
          <Label>Broadcast address</Label>
          <Input
            value={broadcast}
            onChange={(event) => setBroadcast(event.target.value)}
            placeholder="192.168.1.255"
          />
        </div>
        <div className="space-y-1">
          <Label>Network label</Label>
          <Input value={network} onChange={(event) => setNetwork(event.target.value)} />
        </div>
        <div className="space-y-1">
          <Label>Relay machine</Label>
          <Select value={relay} onValueChange={setRelay}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">No relay</SelectItem>
              {relays.map((relayMachine) => (
                <SelectItem key={relayMachine.id} value={relayMachine.id}>
                  {relayMachine.displayName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex items-center gap-2 md:col-span-2">
          <Switch checked={enabled} onCheckedChange={setEnabled} />
          <span>Enable wake action</span>
          <Button
            className="ml-auto"
            size="sm"
            disabled={!isAdmin || !mac || !broadcast || save.isPending}
            onClick={() => save.mutate()}
          >
            <LaptopMinimalIcon /> Save
          </Button>
          {machine.wol ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={!isAdmin || remove.isPending}
              onClick={() => remove.mutate()}
            >
              <Trash2Icon />
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}
