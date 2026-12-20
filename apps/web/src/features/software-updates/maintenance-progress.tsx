import { useQuery } from '@tanstack/react-query'
import { queryKeys } from '@/lib/api'

export interface UpdateProgress {
  active: boolean
  stage: string | null
  previous: string | null
  target: string | null
  at: number | null
  updatedAt: number | null
  serverTime: number
}

interface StageInfo {
  title: string
  detail: string
  percent: number
  step: number
  tone?: 'warn' | 'error' | 'ok'
}

export const maintenanceStageInfo: Record<string, StageInfo> = {
  scheduled: {
    title: 'Update scheduled',
    detail: 'Waiting for the scheduled maintenance window.',
    percent: 10,
    step: 0,
  },
  preparing: {
    title: 'Preparing update',
    detail: 'Verifying the release and preparing files.',
    percent: 15,
    step: 0,
  },
  backup: {
    title: 'Backing up data',
    detail: 'Creating and verifying a database backup. Large databases can take several minutes.',
    percent: 35,
    step: 1,
  },
  activating: {
    title: 'Activating new release',
    detail: 'Switching to the new release and applying changes.',
    percent: 60,
    step: 2,
  },
  checking: {
    title: 'Checking server health',
    detail: 'Starting Rackonte and verifying the new version is ready.',
    percent: 85,
    step: 3,
  },
  recovering: {
    title: 'Restoring previous release',
    detail: 'The new release did not pass checks. Rackonte is rolling back.',
    percent: 70,
    step: -1,
    tone: 'warn',
  },
  recovered: {
    title: 'Previous release restored',
    detail: 'The update failed and the previous release is running again. Reloading Rackonte…',
    percent: 100,
    step: -1,
    tone: 'warn',
  },
  completed: {
    title: 'Update complete',
    detail: 'The new release is ready. Reloading Rackonte…',
    percent: 100,
    step: 4,
    tone: 'ok',
  },
  failed: {
    title: 'Update failed',
    detail: 'No further changes were applied. Check the coordinator journal for details.',
    percent: 100,
    step: -1,
    tone: 'error',
  },
  cancelled: {
    title: 'Update cancelled',
    detail: 'No further changes will be applied.',
    percent: 100,
    step: -1,
    tone: 'warn',
  },
  intervention: {
    title: 'Manual intervention required',
    detail:
      'Automatic recovery did not complete. Inspect the coordinator journal and service status.',
    percent: 100,
    step: -1,
    tone: 'error',
  },
}

const maintenanceSteps = [
  'Preparing release',
  'Backing up database',
  'Activating release',
  'Checking health',
]

async function fetchMaintenanceProgress(): Promise<UpdateProgress | null> {
  try {
    const response = await fetch('/api/v1/update-progress', {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    })
    if (!response.ok || response.headers.get('x-rackonte-maintenance') !== '1') return null
    const body = (await response.json()) as Partial<UpdateProgress> | null
    if (!body || typeof body !== 'object') return null
    return body as UpdateProgress
  } catch {
    return null
  }
}

export function useMaintenanceProgress(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.softwareUpdates.progress,
    queryFn: fetchMaintenanceProgress,
    enabled,
    refetchInterval: 1000,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  })
}

export function MaintenanceProgress({
  progress,
  elapsed,
}: {
  progress: UpdateProgress
  elapsed?: number
}) {
  const info = progress.stage ? maintenanceStageInfo[progress.stage] : undefined
  if (!info) return null
  const toneClass =
    info.tone === 'error'
      ? 'text-destructive'
      : info.tone === 'warn'
        ? 'text-amber-600 dark:text-amber-400'
        : info.tone === 'ok'
          ? 'text-emerald-600 dark:text-emerald-400'
          : 'text-muted-foreground'
  return (
    <div className="mx-auto w-full max-w-md space-y-2 text-left text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{info.title}</span>
        <span className="font-mono">{info.percent}%</span>
      </div>
      <div
        className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label="Server update progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={info.percent}
      >
        <div
          className="h-full rounded-full bg-gradient-to-r from-orange-400 to-orange-600 transition-[width] duration-500 motion-reduce:transition-none"
          style={{ width: `${info.percent}%` }}
        />
      </div>
      <p className={toneClass}>{info.detail}</p>
      <p className="text-muted-foreground">
        {progress.target ? (
          <>
            Target version <span className="font-mono">v{progress.target}</span>
          </>
        ) : (
          'Server maintenance'
        )}
        {typeof elapsed === 'number' ? ` · ${elapsed}s elapsed` : ''}
      </p>
      <ol className="grid gap-1 text-[11px] sm:grid-cols-4" aria-label="Update stages">
        {maintenanceSteps.map((label, index) => {
          const done = info.step === 4 || info.step > index
          const current = info.step === index
          return (
            <li
              key={label}
              className={
                done
                  ? 'text-foreground'
                  : current
                    ? 'font-semibold text-orange-600 dark:text-orange-400'
                    : 'text-muted-foreground'
              }
            >
              {done ? '✓ ' : current ? '● ' : '○ '}
              {label}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
