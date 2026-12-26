import type { AppSettingsDTO, BackupSettingsDTO } from '@monitoring/protocol'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ErrorState, LoadingState } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { api, queryKeys } from '@/lib/api'
import { useSessionQuery } from '@/lib/session'
import { type BackupDraft, buildPatch, toDraft, validateBackupDraft } from './backup-settings-form'

function SettingRow({
  id,
  label,
  description,
  children,
}: {
  id: string
  label: string
  description?: string
  children: ReactNode
}) {
  return (
    <div className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] sm:items-center">
      <div>
        <Label htmlFor={id} className="text-xs">
          {label}
        </Label>
        {description ? (
          <p className="mt-0.5 text-[11px] text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {children}
    </div>
  )
}

export function BackupSettingsCard() {
  const queryClient = useQueryClient()
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const query = useQuery({
    queryKey: queryKeys.settings,
    queryFn: () => api.get<AppSettingsDTO>('/settings'),
  })
  const current = query.data?.backups
  const [draft, setDraft] = useState<BackupDraft | null>(null)

  useEffect(() => {
    if (current) setDraft(toDraft(current))
  }, [current])

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api.patch<BackupSettingsDTO>('/settings/backups', patch),
    onSuccess: () => {
      toast.success('Backup settings saved')
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Save failed'),
  })

  if (query.isLoading) return <LoadingState />
  if (query.error) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  if (!current || !draft) return null

  const baseline = toDraft(current)
  const dirty =
    draft.s3SecretAccessKey.trim() !== '' ||
    (Object.keys(baseline) as Array<keyof BackupDraft>).some((key) => draft[key] !== baseline[key])
  const validationError = validateBackupDraft(draft, current.s3SecretAccessKeyConfigured)
  const update = <K extends keyof BackupDraft>(key: K, value: BackupDraft[K]) =>
    setDraft((previous) => (previous ? { ...previous, [key]: value } : previous))

  return (
    <Card className="mb-4">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="text-sm">Backup and offsite storage settings</CardTitle>
              <Badge variant={current.source === 'database' ? 'default' : 'outline'}>
                {current.source === 'database'
                  ? 'Using saved settings'
                  : 'Using environment defaults'}
              </Badge>
            </div>
            <CardDescription>
              Environment values configure defaults until you save settings here. Once saved, the
              stored configuration takes precedence over BACKUP_* environment variables. The S3
              secret is encrypted at rest and never returned by the API.
            </CardDescription>
          </div>
          <Button
            size="sm"
            onClick={() => save.mutate(buildPatch(draft))}
            disabled={!isAdmin || !dirty || save.isPending || validationError !== null}
          >
            {save.isPending ? 'Saving…' : 'Save backup settings'}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <div className="border-t">
          <div className="border-b px-4 py-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Local backups
          </div>
          <div className="divide-y">
            <SettingRow
              id="backup-schedule-hours"
              label="Backup schedule"
              description="Hours between scheduled backups. Restarts the scheduler after saving."
            >
              <div className="flex items-center gap-2">
                <Input
                  id="backup-schedule-hours"
                  type="number"
                  min={1}
                  max={8760}
                  className="h-8 text-xs"
                  disabled={!isAdmin}
                  value={draft.scheduleHours}
                  onChange={(event) => update('scheduleHours', event.target.value)}
                />
                <span className="shrink-0 text-[11px] text-muted-foreground">hours</span>
              </div>
            </SettingRow>
            <SettingRow
              id="backup-retention-days"
              label="Retention"
              description="Delete local-only backups older than this many days."
            >
              <div className="flex items-center gap-2">
                <Input
                  id="backup-retention-days"
                  type="number"
                  min={1}
                  max={3650}
                  className="h-8 text-xs"
                  disabled={!isAdmin}
                  value={draft.retentionDays}
                  onChange={(event) => update('retentionDays', event.target.value)}
                />
                <span className="shrink-0 text-[11px] text-muted-foreground">days</span>
              </div>
            </SettingRow>
            <SettingRow
              id="backup-local-keep"
              label="Local backups to keep"
              description="Newest backups kept on disk; older verified copies upload offsite first."
            >
              <div className="flex items-center gap-2">
                <Input
                  id="backup-local-keep"
                  type="number"
                  min={1}
                  max={365}
                  className="h-8 text-xs"
                  disabled={!isAdmin}
                  value={draft.localKeep}
                  onChange={(event) => update('localKeep', event.target.value)}
                />
                <span className="shrink-0 text-[11px] text-muted-foreground">backups</span>
              </div>
            </SettingRow>
          </div>
        </div>
        <div className="border-t">
          <div className="flex items-center justify-between border-b px-4 py-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            <span>S3-compatible offsite storage</span>
            <Badge variant={draft.s3Enabled ? 'success' : 'outline'}>
              {draft.s3Enabled ? 'enabled' : 'disabled'}
            </Badge>
          </div>
          <div className="divide-y">
            <SettingRow
              id="backup-s3-enabled"
              label="Offsite uploads"
              description="Upload verified backups after each run. Failures are recorded without failing the local backup."
            >
              <div className="flex sm:justify-end">
                <Switch
                  id="backup-s3-enabled"
                  checked={draft.s3Enabled}
                  disabled={!isAdmin}
                  onCheckedChange={(checked) => update('s3Enabled', checked)}
                />
              </div>
            </SettingRow>
            <SettingRow
              id="backup-s3-endpoint"
              label="Endpoint URL"
              description="Optional. Leave blank for AWS S3."
            >
              <Input
                id="backup-s3-endpoint"
                type="url"
                className="h-8 text-xs"
                disabled={!isAdmin}
                placeholder="https://s3.example.com"
                value={draft.s3Endpoint}
                onChange={(event) => update('s3Endpoint', event.target.value)}
              />
            </SettingRow>
            <SettingRow id="backup-s3-region" label="Region">
              <Input
                id="backup-s3-region"
                className="h-8 text-xs"
                disabled={!isAdmin}
                placeholder="eu-west-1"
                value={draft.s3Region}
                onChange={(event) => update('s3Region', event.target.value)}
              />
            </SettingRow>
            <SettingRow id="backup-s3-bucket" label="Bucket">
              <Input
                id="backup-s3-bucket"
                className="h-8 text-xs"
                disabled={!isAdmin}
                placeholder="monitoring-backups"
                value={draft.s3Bucket}
                onChange={(event) => update('s3Bucket', event.target.value)}
              />
            </SettingRow>
            <SettingRow id="backup-s3-access-key" label="Access key ID">
              <Input
                id="backup-s3-access-key"
                className="h-8 text-xs"
                disabled={!isAdmin}
                autoComplete="off"
                value={draft.s3AccessKeyId}
                onChange={(event) => update('s3AccessKeyId', event.target.value)}
              />
            </SettingRow>
            <SettingRow
              id="backup-s3-secret"
              label="Secret access key"
              description="Write-only. Leave blank to keep the configured secret."
            >
              <Input
                id="backup-s3-secret"
                type="password"
                className="h-8 text-xs"
                disabled={!isAdmin}
                autoComplete="new-password"
                placeholder={
                  current.s3SecretAccessKeyConfigured
                    ? 'Configured — leave blank to keep'
                    : 'Enter S3 secret access key'
                }
                value={draft.s3SecretAccessKey}
                onChange={(event) => update('s3SecretAccessKey', event.target.value)}
              />
            </SettingRow>
            <SettingRow
              id="backup-s3-prefix"
              label="Key prefix"
              description="Optional object key prefix inside the bucket."
            >
              <Input
                id="backup-s3-prefix"
                className="h-8 text-xs"
                disabled={!isAdmin}
                placeholder="backups/"
                value={draft.s3Prefix}
                onChange={(event) => update('s3Prefix', event.target.value)}
              />
            </SettingRow>
            <SettingRow
              id="backup-s3-virtual-hosted"
              label="Virtual-hosted-style URLs"
              description="Enable when the S3-compatible provider requires bucket subdomain addressing."
            >
              <div className="flex sm:justify-end">
                <Switch
                  id="backup-s3-virtual-hosted"
                  checked={draft.s3VirtualHostedStyle}
                  disabled={!isAdmin}
                  onCheckedChange={(checked) => update('s3VirtualHostedStyle', checked)}
                />
              </div>
            </SettingRow>
          </div>
        </div>
        {validationError ? (
          <p className="border-t px-4 py-2 text-[11px] text-destructive">{validationError}</p>
        ) : null}
        {!isAdmin ? (
          <p className="border-t px-4 py-2 text-[11px] text-muted-foreground">
            Only administrators can change backup settings.
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}
