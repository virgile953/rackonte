import type { AppSettingsDTO } from '@monitoring/protocol'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ErrorState, LoadingState, PageHeader } from '@/components/page'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { RackySettingsCard } from '@/features/racky-settings-card'
import { ApiError, api, queryKeys } from '@/lib/api'
import { useSessionQuery } from '@/lib/session'
import { cn } from '@/lib/utils'

export type SettingsSection = keyof AppSettingsDTO

const TABS: Array<{ section: string; label: string; path: string }> = [
  { section: 'general', label: 'General', path: '/settings/general' },
  { section: 'authentication', label: 'Authentication', path: '/settings/authentication' },
  { section: 'monitoring', label: 'Monitoring', path: '/settings/monitoring' },
  { section: 'charts', label: 'Charts', path: '/settings/charts' },
  { section: 'retention', label: 'Data retention', path: '/settings/retention' },
  { section: 'speedtest', label: 'Speedtests', path: '/settings/speedtests' },
  {
    section: 'agent-configuration',
    label: 'Agent configuration',
    path: '/settings/agent-configuration',
  },
]

export function SettingsTabs({ active }: { active: string }) {
  return (
    <div className="mb-4 flex flex-wrap gap-1 border-b pb-2">
      {TABS.map((tab) => (
        <Link
          key={tab.path}
          to={tab.path}
          className={cn(
            'rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground',
            active === tab.section && 'bg-muted text-foreground',
          )}
        >
          {tab.label}
        </Link>
      ))}
      <Link
        to="/settings/provider-quotas"
        className={cn(
          'rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground',
          active === 'quotas' && 'bg-muted text-foreground',
        )}
      >
        Provider quotas
      </Link>
      <Link
        to="/settings/notifications"
        className={cn(
          'rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground',
          active === 'notifications' && 'bg-muted text-foreground',
        )}
      >
        Notifications
      </Link>
      <Link
        to="/settings/backups"
        className={cn(
          'rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground',
          active === 'backups' && 'bg-muted text-foreground',
        )}
      >
        Backups
      </Link>
      <Link
        to="/settings/software-updates"
        className={cn(
          'rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground',
          active === 'software-updates' && 'bg-muted text-foreground',
        )}
      >
        Software updates
      </Link>
    </div>
  )
}

interface FieldDef {
  key: string
  label: string
  description?: string
  kind: 'text' | 'number' | 'boolean' | 'url'
  suffix?: string
}

const FIELDS: Record<SettingsSection, FieldDef[]> = {
  general: [
    { key: 'instanceName', label: 'Instance name', kind: 'text' },
    {
      key: 'publicUrl',
      label: 'Public URL',
      kind: 'url',
      description:
        'Used in install commands and external links. Changing it does not reconfigure the web server.',
    },
    {
      key: 'defaultTimezone',
      label: 'Default timezone',
      kind: 'text',
      description: 'IANA timezone, for example Europe/Paris.',
    },
    {
      key: 'dashboardPublic',
      label: 'Allow public dashboard access',
      kind: 'boolean',
      description:
        'When disabled, requests originating outside private or trusted networks are rejected before authentication.',
    },
  ],
  monitoring: [
    {
      key: 'unreachableAfterSeconds',
      label: 'Unreachable after',
      kind: 'number',
      suffix: 'seconds',
    },
    { key: 'offlineAfterSeconds', label: 'Offline after', kind: 'number', suffix: 'seconds' },
    {
      key: 'incidentGraceSeconds',
      label: 'Standard resolution time',
      kind: 'number',
      suffix: 'seconds',
      description:
        'Machine-unavailable incidents open after this much heartbeat silence. Twice this window escalates a warning to critical.',
    },
    {
      key: 'agentOutdatedAfterDays',
      label: 'Agent outdated after',
      kind: 'number',
      suffix: 'days',
    },
    {
      key: 'simulatorEnabled',
      label: 'Development simulator',
      kind: 'boolean',
      description:
        'Development-only. Simulated machines are marked and must never be enabled in production.',
    },
  ],
  retention: [
    { key: 'rawHours', label: 'Raw telemetry', kind: 'number', suffix: 'hours' },
    { key: 'oneMinuteDays', label: '1-minute rollups', kind: 'number', suffix: 'days' },
    { key: 'fifteenMinuteDays', label: '15-minute rollups', kind: 'number', suffix: 'days' },
    { key: 'hourlyDays', label: 'Hourly rollups', kind: 'number', suffix: 'days' },
    { key: 'availabilityEventDays', label: 'Availability events', kind: 'number', suffix: 'days' },
    { key: 'monitorCheckDays', label: 'Synthetic monitor checks', kind: 'number', suffix: 'days' },
  ],
  authentication: [
    {
      key: 'twoFactorRequiredForAdmins',
      label: 'Require two-factor authentication for admins',
      description:
        'Administrators must enroll TOTP before using administrator API actions. Takes effect immediately.',
      kind: 'boolean',
    },
    {
      key: 'sessionExpiryDays',
      label: 'Session lifetime',
      description: 'Applied to new sessions after the server restarts.',
      kind: 'number',
      suffix: 'days',
    },
  ],
  speedtest: [],
  backups: [],
}

interface SystemModeSummary {
  operatingMode: 'monitoring' | 'managed' | 'provisioning'
  managementEnabled: boolean
  demoMode: boolean
  speedtestEnabled: boolean
  features: {
    telemetry: boolean
    alerts: boolean
    remoteOperations: boolean
    sshManagement: boolean
    provisioning: boolean
    agentUpdates: boolean
    speedtests: boolean
    syntheticMonitors: boolean
  }
}

function OperatingModeCard() {
  const mode = useQuery({
    queryKey: queryKeys.systemMode,
    queryFn: () => api.get<SystemModeSummary>('/system/mode'),
    staleTime: Number.POSITIVE_INFINITY,
  })
  if (!mode.data) return null
  const data = mode.data
  const enabled: string[] = []
  if (data.features.telemetry) enabled.push('Telemetry and inventory')
  if (data.features.alerts) enabled.push('Alerts and notifications')
  if (data.features.remoteOperations) enabled.push('Machine operations')
  if (data.features.sshManagement) enabled.push('SSH management worker')
  if (data.features.provisioning) enabled.push('Agent provisioning and updates')
  if (data.features.agentUpdates) enabled.push('Rollout-based agent updates')
  if (data.features.speedtests) enabled.push('Speedtests')
  if (data.features.syntheticMonitors) enabled.push('Synthetic monitors')
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="text-sm">Operating mode: {data.operatingMode}</CardTitle>
        <CardDescription>
          Configured by the server environment (<code>OPERATING_MODE</code>). Restart the server
          after changing it. Monitoring-only is the default for new installations.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-xs">
        <div className="flex flex-wrap gap-1.5">
          {enabled.map((feature) => (
            <span key={feature} className="rounded-md bg-muted px-2 py-1">
              {feature}
            </span>
          ))}
        </div>
        {data.demoMode ? (
          <p className="text-muted-foreground">
            Demonstration mode is active: external actions and real delivery are disabled.
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}

export function SettingsFormPage({
  section,
  title,
  description,
  children,
}: {
  section: SettingsSection
  title: string
  description: string
  children?: ReactNode
}) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.settings,
    queryFn: () => api.get<AppSettingsDTO>('/settings'),
  })
  const fields = FIELDS[section]
  const [values, setValues] = useState<Record<string, string | number | boolean>>({})
  useEffect(() => {
    if (query.data)
      setValues(query.data[section] as unknown as Record<string, string | number | boolean>)
  }, [query.data, section])
  const save = useMutation({
    mutationFn: () => api.patch(`/settings/${section}`, values),
    onSuccess: () => {
      toast.success('Settings saved')
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Save failed'),
  })
  if (query.isLoading) return <LoadingState />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  return (
    <div>
      <PageHeader
        title={title}
        description={description}
        actions={
          <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending ? 'Saving…' : 'Save changes'}
          </Button>
        }
      />
      <SettingsTabs active={section} />
      <Card>
        <CardContent className="divide-y p-0">
          {fields.map((field) => (
            <div
              key={field.key}
              className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] sm:items-center"
            >
              <div>
                <Label htmlFor={field.key} className="text-xs">
                  {field.label}
                </Label>
                {field.description ? (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">{field.description}</p>
                ) : null}
              </div>
              {field.kind === 'boolean' ? (
                <div className="flex sm:justify-end">
                  <Switch
                    id={field.key}
                    checked={Boolean(values[field.key])}
                    onCheckedChange={(checked) =>
                      setValues((current) => ({ ...current, [field.key]: checked }))
                    }
                  />
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <Input
                    id={field.key}
                    type={
                      field.kind === 'number' ? 'number' : field.kind === 'url' ? 'url' : 'text'
                    }
                    className="h-8 text-xs"
                    value={String(values[field.key] ?? '')}
                    onChange={(event) =>
                      setValues((current) => ({
                        ...current,
                        [field.key]:
                          field.kind === 'number' ? Number(event.target.value) : event.target.value,
                      }))
                    }
                  />
                  {field.suffix ? (
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {field.suffix}
                    </span>
                  ) : null}
                </div>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
      {section === 'general' ? <OperatingModeCard /> : null}
      {children}
    </div>
  )
}

const sectionCopy: Record<SettingsSection, { title: string; description: string }> = {
  general: {
    title: 'General settings',
    description: 'Instance identity, external URL and access defaults.',
  },
  monitoring: {
    title: 'Monitoring configuration',
    description:
      'Default availability thresholds and agent expectations. Per-machine overrides take precedence.',
  },
  retention: {
    title: 'Data retention',
    description:
      'Raw samples are only deleted after the next rollup is durable. Aggregate ranges are resolved automatically by the API.',
  },
  authentication: {
    title: 'Authentication',
    description: 'Session policy and two-factor requirements for administrator accounts.',
  },
  speedtest: {
    title: 'Speedtests',
    description: 'Centralized external iperf3 configuration, server registry and safety limits.',
  },
  backups: {
    title: 'Backups',
    description: 'Database backup schedule, retention and optional S3-compatible offsite storage.',
  },
}

export function GenericSettingsPage({ section }: { section: SettingsSection }) {
  const copy = sectionCopy[section]
  return (
    <SettingsFormPage section={section} title={copy.title} description={copy.description}>
      {section === 'general' ? <RackySettingsCard /> : null}
      {section === 'authentication' ? (
        <>
          <ChangePasswordCard />
          <TwoFactorCard />
        </>
      ) : null}
    </SettingsFormPage>
  )
}

function ChangePasswordCard() {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState<string | null>(null)
  const mutation = useMutation({
    mutationFn: () =>
      api.post('/api/auth/change-password', {
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      }),
    onSuccess: () => {
      setCurrentPassword('')
      setNewPassword('')
      setConfirmation('')
      setError(null)
      toast.success('Password changed. Other sessions have been signed out.')
    },
    onError: (cause) => {
      if (cause instanceof ApiError && (cause.status === 400 || cause.status === 401)) {
        setError(
          'Current password is incorrect, or your session has expired. Sign out and sign in again if it persists.',
        )
        return
      }
      setError(cause instanceof Error ? cause.message : 'Unable to change password')
    },
  })
  const mismatch = confirmation.length > 0 && newPassword !== confirmation
  const valid = newPassword.length >= 12 && !mismatch && confirmation.length > 0

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="text-sm">Password</CardTitle>
        <CardDescription>
          Choose a long, unique passphrase you can remember. Changing it signs out other sessions.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="grid max-w-lg gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!valid || mutation.isPending) return
            setError(null)
            mutation.mutate()
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="current-password">Current password</Label>
            <Input
              id="current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="new-password">New password</Label>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                minLength={12}
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="confirm-password">Confirm new password</Label>
              <Input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                minLength={12}
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">
            At least 12 characters. A memorable multi-word passphrase is fine, but do not reuse a
            password from another service.
          </p>
          {mismatch ? (
            <p role="alert" className="text-[11px] text-destructive">
              The new passwords do not match.
            </p>
          ) : null}
          {error ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
            >
              {error}
            </p>
          ) : null}
          <div>
            <Button
              type="submit"
              size="sm"
              disabled={
                !valid ||
                mutation.isPending ||
                currentPassword.length === 0 ||
                newPassword === currentPassword
              }
            >
              {mutation.isPending ? 'Changing…' : 'Change password'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

function TwoFactorCard() {
  const queryClient = useQueryClient()
  const session = useSessionQuery()
  const [enableData, setEnableData] = useState<{ totpURI: string; backupCodes: string[] } | null>(
    null,
  )
  const [code, setCode] = useState('')
  const enable = useMutation({
    mutationFn: () =>
      api.post<{ totpURI: string; backupCodes: string[] }>('/api/auth/two-factor/enable', {
        password: prompt('Confirm your password to enable two-factor authentication') ?? '',
      }),
    onSuccess: (data) => setEnableData(data),
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : 'Unable to enable 2FA'),
  })
  const verify = useMutation({
    mutationFn: () => api.post('/api/auth/two-factor/verify-totp', { code }),
    onSuccess: () => {
      toast.success('Two-factor authentication enabled')
      setEnableData(null)
      setCode('')
      void queryClient.invalidateQueries({ queryKey: queryKeys.session })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Invalid code'),
  })
  const disable = useMutation({
    mutationFn: () =>
      api.post('/api/auth/two-factor/disable', {
        password: prompt('Confirm your password to disable two-factor authentication') ?? '',
      }),
    onSuccess: () => {
      toast.success('Two-factor authentication disabled')
      void queryClient.invalidateQueries({ queryKey: queryKeys.session })
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : 'Unable to disable 2FA'),
  })
  const enabled = Boolean(session.data?.user.twoFactorEnabled)
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="text-sm">Two-factor authentication</CardTitle>
        <CardDescription>
          Add a TOTP authenticator as a second factor for this administrator account.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {enabled ? (
          <div className="space-y-3">
            <p className="text-emerald-500">
              Two-factor authentication is enabled for this account.
            </p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => disable.mutate()}
              disabled={disable.isPending}
            >
              Disable two-factor authentication
            </Button>
          </div>
        ) : enableData ? (
          <>
            <p>
              Add this URI to your authenticator, then enter the six-digit code. Backup codes are
              shown only once.
            </p>
            <code className="block break-all rounded-md border bg-muted/40 p-2 text-[10px]">
              {enableData.totpURI}
            </code>
            <div className="grid grid-cols-2 gap-1 rounded-md border p-2 font-mono text-[10px] sm:grid-cols-4">
              {enableData.backupCodes.map((backup) => (
                <span key={backup}>{backup}</span>
              ))}
            </div>
            <div className="flex max-w-xs gap-2">
              <Input
                className="h-8"
                inputMode="numeric"
                maxLength={6}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder="000000"
              />
              <Button
                size="sm"
                disabled={code.length < 6 || verify.isPending}
                onClick={() => verify.mutate()}
              >
                Verify
              </Button>
            </div>
          </>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => enable.mutate()}
            disabled={enable.isPending}
          >
            Enable two-factor authentication
          </Button>
        )}
      </CardContent>
    </Card>
  )
}
