import type { AppSettingsDTO, BackupDTO } from '@monitoring/protocol'
import { formatBytes, formatDate } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createRoute } from '@tanstack/react-router'
import { DatabaseBackupIcon, HardDriveIcon } from 'lucide-react'
import { toast } from 'sonner'
import { RackyBrand } from '@/components/branding/racky-brand'
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { BackupRowActions } from '@/features/backups/backup-row-actions'
import { BackupSettingsCard } from '@/features/backups/backup-settings'
import { api, queryKeys, type StorageStats } from '@/lib/api'
import { useSessionQuery } from '@/lib/session'
import { rootRoute } from '@/routes/root'
import { SettingsTabs } from './settings-layout'

export const backupsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/backups',
  component: BackupsPage,
})

function BackupsPage() {
  const queryClient = useQueryClient()
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const backups = useQuery({
    queryKey: queryKeys.backups,
    queryFn: () => api.get<BackupDTO[]>('/backups'),
  })
  const storage = useQuery({
    queryKey: queryKeys.storage,
    queryFn: () => api.get<StorageStats>('/system/storage'),
  })
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: () => api.get<AppSettingsDTO>('/settings'),
  })
  const refreshBackups = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.backups })
    void queryClient.invalidateQueries({ queryKey: queryKeys.storage })
  }
  const create = useMutation({
    mutationFn: () => api.post<BackupDTO>('/backups', {}),
    onSuccess: () => {
      toast.success('Backup created and verified')
      refreshBackups()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Backup failed'),
  })
  const sync = useMutation({
    mutationFn: (id: string) => api.post<BackupDTO>(`/backups/${id}/sync`, {}),
    onSuccess: () => {
      toast.success('Backup synced to offsite storage')
      refreshBackups()
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : 'Offsite upload failed')
      refreshBackups()
    },
  })
  const retry = useMutation({
    mutationFn: (id: string) => api.post<BackupDTO>(`/backups/${id}/retry`, {}),
    onSuccess: () => {
      toast.success('Backup retried and verified')
      refreshBackups()
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : 'Backup retry failed')
      refreshBackups()
    },
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/backups/${id}`),
    onSuccess: () => {
      toast.success('Backup deleted')
      refreshBackups()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Delete failed'),
  })
  const rowBusy = sync.isPending || retry.isPending || remove.isPending
  if (backups.isLoading) return <LoadingState />
  if (backups.error) return <ErrorState error={backups.error} onRetry={() => backups.refetch()} />
  return (
    <div>
      <PageHeader
        title="Backups"
        description="Consistent SQLite snapshots created with VACUUM INTO, then integrity-checked and checksummed. Restore documentation is in docs/backups.md."
        actions={
          <>
            <RackyBrand
              size={42}
              status={create.isPending ? 'updating' : 'idle'}
              reaction={create.isSuccess ? 'success' : create.isError ? 'failure' : null}
              reactionKey={create.submittedAt}
              label={create.isPending ? 'Racky is creating a backup' : 'Racky backup assistant'}
            />
            <Button size="sm" onClick={() => create.mutate()} disabled={create.isPending}>
              <DatabaseBackupIcon /> {create.isPending ? 'Creating…' : 'Create backup'}
            </Button>
          </>
        }
      />
      <SettingsTabs active="backups" />
      <BackupSettingsCard />
      <div className="mb-3 grid gap-2 sm:grid-cols-3">
        <Card>
          <CardContent className="p-3">
            <div className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-muted-foreground">
              <HardDriveIcon className="size-3.5" /> Database
            </div>
            <div className="mt-1 text-lg font-semibold">
              {formatBytes(storage.data?.databaseBytes)}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">WAL</div>
            <div className="mt-1 text-lg font-semibold">{formatBytes(storage.data?.walBytes)}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
              Telemetry rows
            </div>
            <div className="mt-1 text-lg font-semibold">
              {storage.data?.tableRows?.toLocaleString() ?? '—'}
            </div>
          </CardContent>
        </Card>
      </div>
      {!backups.data?.length ? (
        <EmptyState
          title="No backups yet"
          description="Scheduled backups run according to server configuration. Create one manually to verify the pipeline."
        />
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-xs">
            <thead className="bg-muted/40 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Created</th>
                <th className="px-3 py-2">Trigger</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Size</th>
                <th className="px-3 py-2">Verified</th>
                <th className="px-3 py-2">Checksum</th>
                <th className="px-3 py-2">Offsite</th>
                <th className="w-12 px-3 py-2 text-right">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {backups.data.map((backup) => (
                <tr key={backup.id} className="group border-t">
                  <td className="px-3 py-2">{formatDate(backup.createdAt)}</td>
                  <td className="px-3 py-2 capitalize">{backup.trigger}</td>
                  <td className="px-3 py-2">
                    <Badge
                      variant={
                        backup.status === 'verified'
                          ? 'success'
                          : backup.status === 'failed'
                            ? 'destructive'
                            : 'secondary'
                      }
                    >
                      {backup.status}
                    </Badge>
                    {backup.error ? (
                      <div className="mt-1 max-w-52 text-[10px] text-destructive">
                        {backup.error}
                      </div>
                    ) : null}
                  </td>
                  <td className="px-3 py-2">{formatBytes(backup.sizeBytes)}</td>
                  <td className="px-3 py-2">{formatDate(backup.verifiedAt)}</td>
                  <td className="px-3 py-2">
                    <code className="text-[10px]">{backup.checksum.slice(0, 16)}…</code>
                  </td>
                  <td className="px-3 py-2">
                    {backup.s3Key ? (
                      <Badge variant="success" title={backup.s3Key}>
                        uploaded
                      </Badge>
                    ) : backup.s3Error ? (
                      <div className="max-w-40 text-[10px] text-destructive" title={backup.s3Error}>
                        upload failed
                      </div>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-right">
                    <BackupRowActions
                      backup={backup}
                      canMutate={isAdmin}
                      offsiteEnabled={settings.data?.backups.s3Enabled ?? false}
                      busy={rowBusy}
                      onDelete={(target) => remove.mutate(target.id)}
                      onRetry={(target) => retry.mutate(target.id)}
                      onSync={(target) => sync.mutate(target.id)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-3 text-[11px] text-muted-foreground">
        Backups contain infrastructure inventory and authentication data. Protect them as sensitive.
        Do not copy a live SQLite file while ignoring its WAL. When offsite storage is configured,
        snapshots are uploaded to your S3-compatible bucket; keep that bucket private.
      </p>
    </div>
  )
}
