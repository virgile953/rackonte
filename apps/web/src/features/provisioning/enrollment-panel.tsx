import type { EnrollmentTokenDTO, MachineSummary } from '@monitoring/protocol'
import { formatRelativeTime } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  CopyIcon,
  DownloadIcon,
  KeyRoundIcon,
  Loader2Icon,
  ShieldCheckIcon,
  TerminalIcon,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { RackyBrand } from '@/components/branding/racky-brand'
import { EmptyState, ErrorState, LoadingState } from '@/components/page'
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
import {
  api,
  type EnrollmentTokenCreated,
  type InstallInfo,
  type MachineListResponse,
  queryKeys,
} from '@/lib/api'
import { PlatformIcon, platformLabel } from '@/lib/platform'
import { copyText } from '@/lib/utils'
import {
  agentDownloadUrl,
  buildInstallCommand,
  type InstallPlatform,
  PLATFORM_INSTALL_GUIDANCE,
  platformInstallInfo,
  publicInstallerUrl,
} from './install-commands'

export function ManualInstall() {
  const queryClient = useQueryClient()
  const info = useQuery({
    queryKey: queryKeys.installInfo,
    queryFn: () => api.get<InstallInfo>('/agents/install-info'),
  })
  const tokens = useQuery({
    queryKey: queryKeys.tokens,
    queryFn: () => api.get<EnrollmentTokenDTO[]>('/enrollment-tokens'),
  })
  const machines = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/machines'),
  })
  const [created, setCreated] = useState<EnrollmentTokenCreated | null>(null)
  const [platform, setPlatform] = useState<InstallPlatform>('linux')
  const [downloading, setDownloading] = useState<string | null>(null)
  const [label, setLabel] = useState('')
  const [ttl, setTtl] = useState('3600')
  const [autoApprove, setAutoApprove] = useState(false)
  const [kind, setKind] = useState<'enroll' | 'recover'>('enroll')
  const [machineId, setMachineId] = useState('')
  const [dialog, setDialog] = useState(false)

  const create = useMutation({
    mutationFn: async () => {
      const body = {
        label: label || `Manual ${platform} enrollment`,
        ttlSeconds: Number(ttl),
        autoApprove,
        kind,
        ...(kind === 'recover' ? { machineId } : {}),
      }
      return api.post<EnrollmentTokenCreated>('/enrollment-tokens', body)
    },
    onSuccess: (token) => {
      setCreated(token)
      setDialog(false)
      setLabel('')
      queryClient.invalidateQueries({ queryKey: queryKeys.tokens })
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : 'Could not create token'),
  })
  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`/enrollment-tokens/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.tokens }),
  })

  if (info.isLoading) return <LoadingState />
  if (info.error) return <ErrorState error={info.error} onRetry={() => info.refetch()} />

  const baseUrl = info.data?.appUrl ?? (typeof window !== 'undefined' ? window.location.origin : '')
  const guidance = PLATFORM_INSTALL_GUIDANCE[platform]
  const platformInfo = platformInstallInfo(info.data, platform)
  const installCommand = buildInstallCommand({
    platform,
    baseUrl,
    token: created?.token ?? '<ENROLLMENT_TOKEN>',
    info: info.data,
  })
  const uninstallCommand =
    platformInfo?.uninstallCommand ??
    (platform === 'linux' ? (info.data?.uninstallCommand ?? '') : '')
  const architectures = platformInfo?.architectures ?? guidance.architectures
  const installerUrl = publicInstallerUrl(platform)

  async function downloadAgentBinary() {
    if (!created) {
      toast.error('Create an enrollment token before downloading the agent executable')
      return
    }
    const arch = architectures[0] ?? 'amd64'
    setDownloading(arch)
    try {
      const response = await fetch(agentDownloadUrl('windows', arch), {
        headers: { 'X-Rackonte-Enrollment-Token': created.token },
        credentials: 'same-origin',
      })
      if (!response.ok) {
        throw new Error(`Download failed (${response.status})`)
      }
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = `monitoring-agent-windows-${arch}.exe`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(objectUrl)
      toast.success('Agent executable download started')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Agent executable download failed')
    } finally {
      setDownloading(null)
    }
  }

  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Card className="lg:col-span-2">
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>Choose the operating system</CardTitle>
            <CardDescription>
              Manual enrollment works for Linux and Windows. Windows uses the PowerShell installer;
              Linux uses the shell installer.
            </CardDescription>
          </div>
          <div role="group" aria-label="Operating system" className="flex rounded-md border p-0.5">
            {(['linux', 'windows'] as const).map((value) => (
              <Button
                key={value}
                type="button"
                size="sm"
                variant={platform === value ? 'secondary' : 'ghost'}
                aria-pressed={platform === value}
                onClick={() => setPlatform(value)}
              >
                <PlatformIcon platform={value} className="size-3.5" decorative />
                {platformLabel(value)}
              </Button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="grid gap-2 text-xs md:grid-cols-3">
          <div className="rounded-md border p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
              Supported systems
            </div>
            <div className="mt-0.5 font-medium">{guidance.supported}</div>
            <div className="mt-1 text-[10px] text-muted-foreground">
              Architectures: {architectures.join(', ')}
            </div>
          </div>
          <div className="rounded-md border p-2.5 md:col-span-2">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
              Requirements and privileges
            </div>
            <div className="mt-0.5">{guidance.adminRequirement}</div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-row items-start justify-between">
          <div>
            <CardTitle>Enrollment token</CardTitle>
            <CardDescription>
              Short-lived, single-use token. Use a recovery token to re-enroll an existing machine
              identity.
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <RackyBrand
              size={38}
              status={create.isPending ? 'checking' : 'idle'}
              reaction={create.isSuccess ? 'success' : create.isError ? 'failure' : null}
              reactionKey={create.submittedAt}
              label={
                create.isPending
                  ? 'Racky is creating an enrollment token'
                  : 'Racky enrollment assistant'
              }
            />
            <Button size="sm" onClick={() => setDialog(true)}>
              <KeyRoundIcon /> New token
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          {created ? (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/5 p-3">
              <div className="mb-1 flex items-center justify-between gap-2">
                <div className="text-xs font-medium">
                  Token created — shown once ({platformLabel(platform)} onboarding)
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Copy enrollment token"
                  onClick={() => copyText(created.token).then(() => toast.success('Token copied'))}
                >
                  <CopyIcon />
                </Button>
              </div>
              <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-[10px]">
                {created.token}
              </code>
              <p className="mt-1 text-[10px] text-muted-foreground">
                {created.expiresAt ? `Expires ${formatRelativeTime(created.expiresAt)}. ` : ''}
                This token cannot be viewed again after you leave or create another token.
              </p>
              {platform === 'windows' ? (
                <div className="mt-2 rounded border border-amber-500/30 bg-amber-500/5 p-2 text-[10px]">
                  <div className="flex items-start gap-1.5">
                    <ShieldCheckIcon className="mt-0.5 size-3 shrink-0 text-amber-600" />
                    <span>
                      Paste this token only when the installer shows the hidden{' '}
                      <code>Enrollment token</code> prompt. It is not part of the PowerShell command
                      below.
                    </span>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Create a token to generate the {platformLabel(platform)} installer command for a
              machine you can access directly. The token expires automatically and is invalidated
              after use.
            </p>
          )}

          <div className="rounded-md border bg-muted/20 p-3 text-[11px] leading-relaxed">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium">
                <TerminalIcon className="mr-1 inline size-3" />
                {platform === 'windows' ? 'PowerShell install command' : 'Install command'}
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => copyText(installCommand).then(() => toast.success('Command copied'))}
              >
                <CopyIcon className="size-3" /> Copy command
              </Button>
            </div>
            <code
              className="block break-all rounded bg-background px-2 py-1 font-mono text-[10px]"
              data-testid="install-command"
            >
              {installCommand}
            </code>
            {platform === 'windows' ? (
              <p className="mt-1 text-[10px] text-muted-foreground">
                Paste directly into an elevated Windows PowerShell 5.1 or PowerShell 7+ session. It
                downloads to a fresh unique temp file and only runs the installer after a successful
                download; a failed download cleans up and never runs an older temp script.
              </p>
            ) : null}
            {platform === 'windows' ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button asChild size="sm" variant="outline">
                  <a href={installerUrl} download="install-rackonte.ps1">
                    <DownloadIcon /> Download installer script (install.ps1)
                  </a>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!created || downloading !== null}
                  title={
                    created
                      ? 'Download monitoring-agent.exe using the token header (never a URL query)'
                      : 'Create an enrollment token first; the agent download is token-gated'
                  }
                  onClick={() => void downloadAgentBinary()}
                >
                  {downloading ? <Loader2Icon className="animate-spin" /> : <DownloadIcon />}
                  Download agent .exe
                </Button>
              </div>
            ) : (
              <div className="mt-2 text-[10px] text-muted-foreground">
                The Linux installer requires the token in the install URL; use a short lifetime and
                revoke unused tokens.
              </div>
            )}
          </div>

          <div className="rounded-md border p-3 text-[11px]">
            <div className="mb-1 font-medium">Step-by-step</div>
            <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
              {guidance.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <div className="mt-2 rounded border border-amber-500/30 bg-amber-500/5 p-2 text-[10px]">
              <AlertTriangleIcon className="mr-1 inline size-3 text-amber-600" />
              {guidance.tokenHandling}
            </div>
          </div>

          <div className="grid gap-2 text-[11px] sm:grid-cols-2">
            <div className="rounded-md border p-2.5">
              <div className="mb-1 flex items-center gap-1 font-medium">
                <ShieldCheckIcon className="size-3" /> Verify the connection
              </div>
              <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
                {guidance.verification.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <div className="rounded-md border p-2.5">
              <div className="mb-1 font-medium">Troubleshooting</div>
              <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
                {guidance.troubleshooting.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              Uninstall ({platformLabel(platform)})
            </div>
            <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-[10px]">
              {uninstallCommand}
            </code>
            <p className="text-[10px] text-muted-foreground">
              {platform === 'windows'
                ? uninstallCommand
                  ? 'Run from an elevated PowerShell. This command includes --purge, which removes local configuration and data as well as the Windows services and binary; omit --purge to keep local configuration.'
                  : 'Use the Windows installer with -Uninstall (add -Purge to remove local configuration and data) or run monitoring-agent.exe service uninstall from an elevated PowerShell.'
                : 'Run on the Linux host with sudo. The command removes the agent service, binary, helper, configuration and local data.'}
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Active tokens</CardTitle>
          <CardDescription>
            Tokens remain visible until expiry. Revoke any unused or exposed token.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!tokens.data?.length ? (
            <EmptyState
              title="No enrollment tokens"
              description="Create one to enroll a machine."
            />
          ) : (
            <div className="divide-y rounded-md border">
              {tokens.data.map((token) => (
                <div
                  key={token.id}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div>
                    <div className="font-medium">{token.label}</div>
                    <div className="font-mono text-[10px] text-muted-foreground">
                      {token.prefix}… · expires {formatRelativeTime(token.expiresAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge
                      variant={
                        token.usedAt
                          ? 'secondary'
                          : Date.now() > token.expiresAt
                            ? 'outline'
                            : 'success'
                      }
                    >
                      {token.usedAt ? 'used' : Date.now() > token.expiresAt ? 'expired' : 'active'}
                    </Badge>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={!!token.usedAt}
                      onClick={() => revoke.mutate(token.id)}
                    >
                      Revoke
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
      <Dialog open={dialog} onOpenChange={setDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create enrollment token</DialogTitle>
            <DialogDescription>
              Tokens are stored hashed and can only be viewed once. This token can enroll either a
              Linux or Windows machine; the selected onboarding platform is{' '}
              {platformLabel(platform)}.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1">
              <Label htmlFor="enrollment-token-label">Label</Label>
              <Input
                id="enrollment-token-label"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder={
                  platform === 'windows' ? 'e.g. Windows workstation' : 'e.g. workstation reinstall'
                }
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1">
                <Label>Lifetime</Label>
                <Select value={ttl} onValueChange={setTtl}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="900">15 minutes</SelectItem>
                    <SelectItem value="3600">1 hour</SelectItem>
                    <SelectItem value="21600">6 hours</SelectItem>
                    <SelectItem value="86400">24 hours</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1">
                <Label>Kind</Label>
                <Select
                  value={kind}
                  onValueChange={(value) => setKind(value as 'enroll' | 'recover')}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="enroll">New enrollment</SelectItem>
                    <SelectItem value="recover">Identity recovery</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {kind === 'recover' ? (
              <div className="grid gap-1">
                <Label>Existing machine</Label>
                <Select value={machineId} onValueChange={setMachineId}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select the machine to re-enroll" />
                  </SelectTrigger>
                  <SelectContent>
                    {(machines.data?.machines ?? []).map((machine: MachineSummary) => (
                      <SelectItem key={machine.id} value={machine.id}>
                        {machine.displayName} · {machine.hostname}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">
                  Recovery rotates this machine&apos;s credential while preserving its identity and
                  history.
                </p>
              </div>
            ) : null}
            <div className="flex items-center justify-between rounded-md border p-3 text-xs">
              <span>
                <span className="font-medium">Auto-approve</span>
                <div className="text-muted-foreground">
                  Skip the pending review. Only use for a machine you control.
                </div>
              </span>
              <Switch
                aria-label="Auto-approve enrollment"
                checked={autoApprove}
                onCheckedChange={setAutoApprove}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(false)}>
              Cancel
            </Button>
            <Button
              disabled={create.isPending || (kind === 'recover' && !machineId)}
              onClick={() => create.mutate()}
            >
              {create.isPending ? <Loader2Icon className="animate-spin" /> : null}Create token
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
