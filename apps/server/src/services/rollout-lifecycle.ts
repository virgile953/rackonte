import type { AppDatabase } from '@monitoring/database'
import { provisioningJobs, rollouts } from '@monitoring/database'
import { and, eq, inArray } from 'drizzle-orm'

type Tx = Parameters<Parameters<AppDatabase['transaction']>[0]>[0]
type DbLike = AppDatabase | Tx

const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled'])

export interface RolloutFinalization {
  status: 'completed' | 'paused'
  finishedAt: number | null
  updatedAt: number
}

/**
 * Records the terminal rollout state once every job has reached a terminal
 * status. A failed job keeps the rollout paused for retry or cancellation.
 */
export function finalizeTerminalRollout(
  db: DbLike,
  rolloutId: string,
  now = Date.now(),
): RolloutFinalization | null {
  const rollout = db.select().from(rollouts).where(eq(rollouts.id, rolloutId)).get()
  if (!rollout || !['running', 'paused'].includes(rollout.status)) return null
  const jobs = db
    .select({ status: provisioningJobs.status })
    .from(provisioningJobs)
    .where(eq(provisioningJobs.rolloutId, rolloutId))
    .all()
  if (!jobs.length || !jobs.every((job) => TERMINAL_JOB_STATUSES.has(job.status))) return null
  const failed = jobs.some((job) => job.status === 'failed')
  const status: RolloutFinalization['status'] = failed ? 'paused' : 'completed'
  const finishedAt = failed ? null : now
  if (rollout.status === status && rollout.finishedAt === finishedAt) return null
  db.update(rollouts)
    .set({ status, finishedAt, updatedAt: now })
    .where(and(eq(rollouts.id, rolloutId), inArray(rollouts.status, ['running', 'paused'])))
    .run()
  return { status, finishedAt, updatedAt: now }
}
