import type { AppDatabase } from '@monitoring/database'
import { maintenanceSuppressions, provisioningJobs, rollouts } from '@monitoring/database'
import { AGENT_COMMAND_ACTIONS } from '@monitoring/provisioning'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { changesOf } from '../../../db-utils.ts'
import type { EventBus } from '../../../events.ts'
import type { Logger } from '../../../logger.ts'
import { ProvisionError } from '../../../modules/provisioning/errors.ts'
import type { Step } from '../../../modules/provisioning/lifecycle.ts'
import { redact } from '../../../modules/provisioning/ssh.ts'
import { AuditService } from '../../audit.ts'
import { finalizeTerminalRollout } from '../../rollout-lifecycle.ts'

export type ProvisioningJobRow = typeof provisioningJobs.$inferSelect

/** Owns provisioning job state transitions and lease claiming. */
export class ProvisioningJobStore {
  private readonly audit: AuditService

  constructor(
    private readonly db: AppDatabase,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    audit?: AuditService,
  ) {
    this.audit = audit ?? new AuditService(db)
  }

  recoverInterrupted(): void {
    const now = Date.now()
    const rows = this.db
      .select()
      .from(provisioningJobs)
      .where(eq(provisioningJobs.status, 'running'))
      .all()
    for (const row of rows) {
      if (!row.leaseUntil || row.leaseUntil < now) {
        this.db
          .update(provisioningJobs)
          .set({
            status: row.cancelRequested ? 'cancelled' : 'retrying',
            leaseUntil: null,
            updatedAt: now,
          })
          .where(eq(provisioningJobs.id, row.id))
          .run()
        this.logger.warn('provisioning.job.recovered', { jobId: row.id })
      }
    }
  }

  claim(now: number): ProvisioningJobRow | null {
    // Evaluate again in the lease UPDATE so concurrent workers cannot cross
    // the same canary gate even when their initial reads race.
    const gate = sql`(${provisioningJobs.rolloutId} IS NULL OR EXISTS (
      SELECT 1 FROM rollouts r WHERE r.id=${provisioningJobs.rolloutId} AND r.status='running'
      AND (json_extract(r.options,'$.grouped') IS NOT 1 OR (
         NOT EXISTS (SELECT 1 FROM provisioning_jobs other WHERE other.rollout_id=r.id AND other.status='running')
         AND (json_extract(r.options,'$.stopOnFailure')=0 OR (
           NOT EXISTS (SELECT 1 FROM provisioning_jobs failed WHERE failed.rollout_id=r.id AND failed.status='failed')
           AND (${provisioningJobs.machineId}=json_extract(r.options,'$.canaryMachineId') OR EXISTS (
             SELECT 1 FROM provisioning_jobs canary WHERE canary.rollout_id=r.id AND canary.machine_id=json_extract(r.options,'$.canaryMachineId') AND canary.status='completed'
           ))
         ))
      ))
    ))`
    const candidates = this.db
      .select()
      .from(provisioningJobs)
      .where(and(gate, inArray(provisioningJobs.status, ['queued', 'retrying'])))
      .orderBy(provisioningJobs.createdAt)
      .limit(20)
      .all()
    const job = candidates.find(
      (candidate) =>
        (!candidate.deferredUntil || candidate.deferredUntil <= now) &&
        !(
          candidate.type === 'operation' &&
          candidate.action &&
          AGENT_COMMAND_ACTIONS.has(candidate.action)
        ),
    )
    if (!job) return null
    const leased = this.db
      .update(provisioningJobs)
      .set({
        status: 'running',
        startedAt: job.startedAt ?? now,
        leaseUntil: now + 10 * 60_000,
        attempt: job.attempt + 1,
        updatedAt: now,
      })
      .where(
        and(
          gate,
          eq(provisioningJobs.id, job.id),
          inArray(provisioningJobs.status, ['queued', 'retrying']),
        ),
      )
      .run()
    if (changesOf(leased) === 0) return null
    return (
      this.db.select().from(provisioningJobs).where(eq(provisioningJobs.id, job.id)).get() ?? null
    )
  }

  get(id: string): ProvisioningJobRow | null {
    return this.db.select().from(provisioningJobs).where(eq(provisioningJobs.id, id)).get() ?? null
  }

  ensureNotCancelled(row: ProvisioningJobRow): void {
    const current = this.db
      .select({ cancelRequested: provisioningJobs.cancelRequested })
      .from(provisioningJobs)
      .where(eq(provisioningJobs.id, row.id))
      .get()
    if (current?.cancelRequested) {
      throw new ProvisionError('cancelled', 'Provisioning cancelled by administrator')
    }
  }

  recordOutput(jobId: string, output: string): void {
    const sanitized = redact(output).slice(-20_000)
    this.db
      .update(provisioningJobs)
      .set({ output: sanitized, updatedAt: Date.now() })
      .where(eq(provisioningJobs.id, jobId))
      .run()
    this.bus.emit('provisioning.changed', { jobId })
  }

  setStep(
    jobId: string,
    steps: Step[],
    key: string,
    status: Step['status'],
    detail: string | null = null,
  ): void {
    const step = steps.find((entry) => entry.key === key)
    if (step) {
      step.status = status
      step.detail = detail
      step.at = Date.now()
    }
    this.db
      .update(provisioningJobs)
      .set({ steps, updatedAt: Date.now() })
      .where(eq(provisioningJobs.id, jobId))
      .run()
    this.bus.emit('provisioning.changed', { jobId })
  }

  succeed(jobId: string, steps: Step[]): void {
    const now = Date.now()
    const changed = this.db.transaction((tx) => {
      const updated = tx
        .update(provisioningJobs)
        .set({
          status: 'completed',
          steps,
          leaseUntil: null,
          finishedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(provisioningJobs.id, jobId),
            inArray(provisioningJobs.status, ['queued', 'running', 'retrying']),
          ),
        )
        .run()
      if (changesOf(updated) === 0) return false
      const job = tx
        .select({ rolloutId: provisioningJobs.rolloutId })
        .from(provisioningJobs)
        .where(eq(provisioningJobs.id, jobId))
        .get()
      if (job?.rolloutId) finalizeTerminalRollout(tx, job.rolloutId, now)
      return true
    })
    if (!changed) return
    this.releaseSuppression(jobId)
    this.audit.log({ type: 'provisioner' }, 'provisioning.job.completed', {
      type: 'provisioning_job',
      id: jobId,
    })
    this.bus.emit('provisioning.changed', { jobId })
    this.logger.info('provisioning.job.completed', { jobId })
  }

  fail(jobId: string, steps: Step[] | null, message: string, detail?: string): void {
    if (steps) {
      const running = steps.find((step) => step.status === 'running')
      if (running) {
        running.status = 'failed'
        running.detail = redact(detail ?? message).slice(0, 500)
        running.at = Date.now()
      }
    }
    const cancelled = message.toLowerCase().includes('cancelled')
    const now = Date.now()
    const changed = this.db.transaction((tx) => {
      const updated = tx
        .update(provisioningJobs)
        .set({
          status: cancelled ? 'cancelled' : 'failed',
          ...(steps ? { steps } : {}),
          error: redact(message).slice(0, 1000),
          leaseUntil: null,
          finishedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(provisioningJobs.id, jobId),
            inArray(provisioningJobs.status, ['queued', 'running', 'retrying']),
          ),
        )
        .run()
      if (changesOf(updated) === 0) return false
      const job = tx
        .select({ rolloutId: provisioningJobs.rolloutId })
        .from(provisioningJobs)
        .where(eq(provisioningJobs.id, jobId))
        .get()
      if (!job?.rolloutId) return true
      const rollout = tx.select().from(rollouts).where(eq(rollouts.id, job.rolloutId)).get()
      if (rollout?.status !== 'running') return true
      const options = (rollout.options ?? {}) as { stopOnFailure?: boolean }
      if (options.stopOnFailure !== false) {
        tx.update(rollouts)
          .set({ status: 'paused', updatedAt: now })
          .where(eq(rollouts.id, rollout.id))
          .run()
        tx.update(provisioningJobs)
          .set({ status: 'paused', updatedAt: now })
          .where(
            and(eq(provisioningJobs.rolloutId, rollout.id), eq(provisioningJobs.status, 'queued')),
          )
          .run()
      } else {
        finalizeTerminalRollout(tx, rollout.id, now)
      }
      return true
    })
    if (!changed) return
    this.releaseSuppression(jobId)
    this.audit.log(
      { type: 'provisioner' },
      'provisioning.job.failed',
      { type: 'provisioning_job', id: jobId },
      { cancelled, error: redact(message).slice(0, 500) },
    )
    this.bus.emit('provisioning.changed', { jobId })
    this.logger.warn('provisioning.job.failed', { jobId, error: redact(message) })
  }

  private releaseSuppression(jobId: string): void {
    this.db
      .update(maintenanceSuppressions)
      .set({ releasedAt: Date.now() })
      .where(
        and(eq(maintenanceSuppressions.jobId, jobId), isNull(maintenanceSuppressions.releasedAt)),
      )
      .run()
  }
}
